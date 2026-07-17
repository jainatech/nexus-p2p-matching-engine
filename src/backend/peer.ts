import WebSocket, { WebSocketServer } from 'ws';
import { v4 as uuidv4 } from 'uuid';
import * as readline from 'readline';

// Types & Interfaces

export interface Order {
  id: string;
  type: 'BUY' | 'SELL';
  price: number;      // Scaled integer (price * 1e8) to avoid floating-point drift
  quantity: number;   // Scaled integer (qty * 1e8)
  owner: string;      // e.g. "127.0.0.1:10001"
  timestamp: number;
}

export interface Trade {
  id: string;
  bidId: string;
  askId: string;
  bidOwner: string;
  askOwner: string;
  price: number;      // Scaled integer
  quantity: number;   // Scaled integer
  timestamp: number;
}

interface RPCRequest {
  rid: string;
  type: 'rpc';
  action: string;
  payload: any;
}

interface RPCResponse {
  rid: string;
  type: 'response';
  payload: any;
}

interface RPCBroadcast {
  rid: string;
  type: 'broadcast';
  action: string;
  payload: any;
}

type RPCMessage = RPCRequest | RPCResponse | RPCBroadcast;

interface PendingRequest {
  resolve: (value: any) => void;
  reject: (reason: Error) => void;
  timer: NodeJS.Timeout;
}

interface Reservation {
  orderId: string;
  quantity: number;
  timeoutId: NodeJS.Timeout;
  originalOrder: Order;
}

// Helper to handle high-precision math
const SCALE = 100_000_000;
const scaleVal = (v: number) => Math.round(v * SCALE);
const unscaleVal = (v: number) => v / SCALE;

export class PeerNode {
  public port: number;
  private myAddress: string;
  private peerTargets: string[];
  private telemetryUrl: string;

  // Network State
  private wss: WebSocketServer | null = null;
  private connections: Map<string, WebSocket> = new Map(); // Target address -> socket
  private telemetryWs: WebSocket | null = null;
  private isConnectingTelemetry = false;

  // RPC State
  private pendingRequests: Map<string, PendingRequest> = new Map();
  
  // Distributed Engine State
  private bids: Order[] = [];
  private asks: Order[] = [];
  private pendingReservations: Map<string, Reservation> = new Map(); // tradeId -> Reservation
  
    Idempotency & Replay Protection Cache
    // We cache the IDs of processed messages. Any broadcast or RPC request that
  // matches a cached ID is discarded immediately to prevent message replay loops.
    private processedMessages: Set<string> = new Set();
  private processedResponses: Map<string, any> = new Map(); // rid -> response payload

  constructor(port: number, peers: string[] = [], telemetryUrl = 'ws://localhost:8000') {
    this.port = port;
    this.myAddress = `127.0.0.1:${port}`;
    this.peerTargets = peers.map(p => p.includes(':') ? p : `127.0.0.1:${p}`);
    this.telemetryUrl = telemetryUrl;
  }

    // Network Setup
  
  public async start(): Promise<void> {
    this.log(`Starting P2P Node on port ${this.port}...`);

    // 1. Start WebSocket Server for incoming peer connections
    this.wss = new WebSocketServer({ port: this.port });
    this.wss.on('connection', (socket, req) => {
      // Temporary address for incoming connection, will be resolved during handshake
      const remoteIp = req.socket.remoteAddress === '::1' ? '127.0.0.1' : req.socket.remoteAddress;
      this.log(`Incoming connection request from ${remoteIp}:${req.socket.remotePort}`);
      this.handleSocketConnection(socket, null);
    });

    // 2. Connect to central Telemetry visualizer server
    this.connectTelemetry();

    // 3. Connect to outbound seed peers listed in targets
    for (const target of this.peerTargets) {
      this.connectToPeer(target);
    }

    // 4. Send connected status to telemetry
    this.streamTelemetry('PEER_CONNECTED', { address: this.myAddress, port: this.port });

    // 5. Initialize Interactive CLI Console
    this.initCLI();
  }

  private connectToPeer(targetAddress: string) {
    if (this.connections.has(targetAddress) || targetAddress === this.myAddress) {
      return;
    }

    this.log(`Attempting to connect to peer at ${targetAddress}...`);
    const socket = new WebSocket(`ws://${targetAddress}`);

    socket.on('open', () => {
      // Send handshake identifying ourselves
      const handshakeMsg: RPCBroadcast = {
        rid: uuidv4(),
        type: 'broadcast',
        action: 'handshake',
        payload: { address: this.myAddress }
      };
      socket.send(JSON.stringify(handshakeMsg));
      this.handleSocketConnection(socket, targetAddress);
    });

    socket.on('error', (err) => {
      // Silently catch and retry later to avoid crashing during startup races
      setTimeout(() => this.connectToPeer(targetAddress), 5000);
    });
  }

  private handleSocketConnection(socket: WebSocket, knownAddress: string | null) {
    let peerAddress = knownAddress;

    socket.on('message', async (data) => {
      try {
        const message: RPCMessage = JSON.parse(data.toString());

        // Handshake special handling
        if (message.type === 'broadcast' && message.action === 'handshake') {
          const remoteAddress = message.payload.address;
          
                    Connection Deduplication
                    // If two nodes concurrently open sockets to each other, we deduplicate
          // by letting the peer with the lower lexicographical address keep its socket
          // and terminate the other socket. This avoids split-brain connection paths.
                    if (this.connections.has(remoteAddress)) {
            if (this.myAddress < remoteAddress) {
              this.log(`Closing duplicate socket to peer ${remoteAddress} (Lexical priority)`);
              socket.close();
              return;
            } else {
              const oldSocket = this.connections.get(remoteAddress);
              if (oldSocket) oldSocket.close();
            }
          }

          peerAddress = remoteAddress;
          this.connections.set(peerAddress, socket);
          this.log(`Handshake completed with peer ${peerAddress}`);
          this.streamTelemetry('PEER_CONNECTED', { 
            address: this.myAddress, 
            peerAddress 
          });
          return;
        }

        // Apply idempotency check
        if (this.processedMessages.has(message.rid)) {
          // If it was an RPC request and we already processed it, replay the response
          if (message.type === 'rpc' && this.processedResponses.has(message.rid)) {
            const cachedRes: RPCResponse = {
              rid: message.rid,
              type: 'response',
              payload: this.processedResponses.get(message.rid)
            };
            socket.send(JSON.stringify(cachedRes));
          }
          return;
        }

        // Cache message ID to prevent replay
        this.processedMessages.add(message.rid);
        if (this.processedMessages.size > 10000) {
          const firstVal = this.processedMessages.values().next().value;
          if (firstVal !== undefined) this.processedMessages.delete(firstVal);
        }

        // Route message by type
        if (message.type === 'response') {
          this.handleRPCResponse(message);
        } else if (message.type === 'rpc') {
          const result = await this.handleRPCRequest(message.action, message.payload, peerAddress);
          this.processedResponses.set(message.rid, result);
          
          // Clean cached responses after a while
          setTimeout(() => this.processedResponses.delete(message.rid), 60000);

          const response: RPCResponse = {
            rid: message.rid,
            type: 'response',
            payload: result
          };
          socket.send(JSON.stringify(response));
        } else if (message.type === 'broadcast') {
          this.handleBroadcast(message.action, message.payload);
        }
      } catch (err: any) {
        this.log(`Error parsing network frame: ${err.message}`);
      }
    });

    socket.on('close', () => {
      if (peerAddress) {
        this.connections.delete(peerAddress);
        this.log(`Connection to peer ${peerAddress} closed.`);
        this.streamTelemetry('PEER_DISCONNECTED', {
          address: this.myAddress,
          peerAddress
        });
      }
    });

    socket.on('error', (err) => {
      this.log(`Socket error on peer socket: ${err.message}`);
    });
  }

    // Telemetry Connection
  
  private connectTelemetry() {
    if (this.isConnectingTelemetry || this.telemetryWs?.readyState === WebSocket.OPEN) {
      return;
    }

    this.isConnectingTelemetry = true;
    this.telemetryWs = new WebSocket(this.telemetryUrl);

    this.telemetryWs.on('open', () => {
      this.isConnectingTelemetry = false;
      this.log(`Connected to central telemetry server at ${this.telemetryUrl}`);
      // Send register event
      this.streamTelemetry('PEER_CONNECTED', { address: this.myAddress, port: this.port });
    });

    this.telemetryWs.on('error', () => {
      this.isConnectingTelemetry = false;
      // Retry in 5 seconds
      setTimeout(() => this.connectTelemetry(), 5000);
    });

    this.telemetryWs.on('close', () => {
      this.isConnectingTelemetry = false;
      setTimeout(() => this.connectTelemetry(), 5000);
    });
  }

  private streamTelemetry(event: string, payload: any) {
    if (this.telemetryWs?.readyState === WebSocket.OPEN) {
      const data = {
        event,
        node: this.myAddress,
        port: this.port,
        timestamp: Date.now(),
        data: payload
      };
      this.telemetryWs.send(JSON.stringify(data));
    }
  }

    // RPC Client Core
  
  private sendRPC(targetAddress: string, action: string, payload: any): Promise<any> {
    const socket = this.connections.get(targetAddress);
    if (!socket || socket.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error(`No open connection to peer ${targetAddress}`));
    }

    const rid = uuidv4();
    const request: RPCRequest = {
      rid,
      type: 'rpc',
      action,
      payload
    };

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRequests.delete(rid);
        reject(new Error(`RPC request ${action} to ${targetAddress} timed out.`));
      }, 5000);

      this.pendingRequests.set(rid, { resolve, reject, timer });
      socket.send(JSON.stringify(request));
    });
  }

  private handleRPCResponse(response: RPCResponse) {
    const pending = this.pendingRequests.get(response.rid);
    if (pending) {
      clearTimeout(pending.timer);
      this.pendingRequests.delete(response.rid);
      pending.resolve(response.payload);
    }
  }

  private broadcast(action: string, payload: any) {
    const rid = uuidv4();
    const broadcastMsg: RPCBroadcast = {
      rid,
      type: 'broadcast',
      action,
      payload
    };
    const serialized = JSON.stringify(broadcastMsg);

    for (const socket of this.connections.values()) {
      if (socket.readyState === WebSocket.OPEN) {
        socket.send(serialized);
      }
    }
  }

    // P2P Matching Protocol
  
  private async handleRPCRequest(action: string, payload: any, senderAddress?: string): Promise<any> {
    switch (action) {
            Lock Reservation Protocol
            // When a peer matches against an order we own, it sends a `reserve_order` request.
      // We check if the order exists, has enough quantity, and lock it by decreasing
      // the orderbook quantity and saving the reserved amount in `pendingReservations`.
      // If the reservation is not committed, a timeout of 3000ms automatically rolls it back.
      // This solves the concurrent double-fill race problem.
            case 'reserve_order': {
        const { tradeId, orderId, quantity } = payload;
        const order = this.getOrderLocal(orderId);

        if (!order) {
          return { approved: false, reason: 'order_not_found' };
        }

        if (order.owner !== this.myAddress) {
          return { approved: false, reason: 'not_order_owner' };
        }

        if (order.quantity < quantity) {
          return { approved: false, reason: 'insufficient_quantity' };
        }

        // Lock the quantity inside the orderbook
        order.quantity -= quantity;
        
        // Remove order if fully depleted
        if (order.quantity <= 0) {
          this.removeOrderLocal(order.id);
        }

        // Setup lease rollback timer
        const timeoutId = setTimeout(() => {
          this.rollbackReservation(tradeId);
        }, 3000);

        this.pendingReservations.set(tradeId, {
          orderId,
          quantity,
          timeoutId,
          originalOrder: { ...order, quantity: order.quantity + quantity } // preserve state
        });

        this.log(`Locked ${unscaleVal(quantity)} units on order ${orderId.slice(0,8)} (TradeID: ${tradeId.slice(0,8)})`);
        return { approved: true };
      }

      case 'commit_trade': {
        const { tradeId } = payload;
        const reservation = this.pendingReservations.get(tradeId);

        if (!reservation) {
          return { status: 'failed', reason: 'reservation_expired_or_not_found' };
        }

        // Cancel lease rollback timer
        clearTimeout(reservation.timeoutId);
        this.pendingReservations.delete(tradeId);

        this.log(`Committed trade execution for TradeID: ${tradeId.slice(0, 8)}`);
        return { status: 'ok' };
      }

      case 'rollback_reservation': {
        const { tradeId } = payload;
        const rolledBack = this.rollbackReservation(tradeId);
        return { status: rolledBack ? 'ok' : 'not_found' };
      }

      default:
        return { error: 'unknown_action' };
    }
  }

  private rollbackReservation(tradeId: string): boolean {
    const reservation = this.pendingReservations.get(tradeId);
    if (!reservation) return false;

    clearTimeout(reservation.timeoutId);
    this.pendingReservations.delete(tradeId);

    const { orderId, quantity, originalOrder } = reservation;
    this.log(`[LEASE EXPIRED/ROLLBACK] Restoring ${unscaleVal(quantity)} units to order ${orderId.slice(0, 8)}`);

    // Restore quantity to local book
    const order = this.getOrderLocal(orderId);
    if (order) {
      order.quantity += quantity;
    } else {
      // Re-insert order if it was removed due to full depletion
      const restoredOrder = { ...originalOrder, quantity };
      this.insertOrderLocal(restoredOrder);
    }

    // Broadcast update to peers so their orderbooks match
    this.broadcast('order_book_sync', {
      bids: this.bids,
      asks: this.asks
    });

    return true;
  }

  private handleBroadcast(action: string, payload: any) {
    switch (action) {
      case 'new_order': {
        const order: Order = payload.order;
        this.insertOrderLocal(order);
        this.log(`Broadcast: New ${order.type} placed by :${order.owner.split(':')[1]} | ${unscaleVal(order.quantity)} @ $${unscaleVal(order.price)}`);
        break;
      }
      case 'trade_executed': {
        const trade: Trade = payload.trade;
        this.applyTradeLocally(trade);
        this.log(`Broadcast: Trade Executed! ${unscaleVal(trade.quantity)} @ $${unscaleVal(trade.price)} between :${trade.bidOwner.split(':')[1]} and :${trade.askOwner.split(':')[1]}`);
        break;
      }
      case 'order_book_sync': {
        this.bids = payload.bids;
        this.asks = payload.asks;
        break;
      }
    }
  }

    // Matching Engine Core Logic
  
  public async submitOrder(type: 'BUY' | 'SELL', priceDecimal: number, qtyDecimal: number): Promise<void> {
    const order: Order = {
      id: uuidv4(),
      type,
      price: scaleVal(priceDecimal),
      quantity: scaleVal(qtyDecimal),
      owner: this.myAddress,
      timestamp: Date.now()
    };

    this.log(`Local Submission: ${order.type} ${qtyDecimal} @ $${priceDecimal} (ID: ${order.id.slice(0, 8)})`);
    
    // Broadcast order placement to telemetry visualizer
    this.streamTelemetry('ORDER_PLACED', {
      orderId: order.id,
      type: order.type,
      price: priceDecimal,
      quantity: qtyDecimal,
      owner: order.owner
    });

    await this.processOrder(order);
  }

  private async processOrder(order: Order) {
    let remainingQty = order.quantity;
    const trades: Trade[] = [];

    // Find crossing orders
    const bookSide = order.type === 'BUY' ? this.asks : this.bids;
    
    for (const resting of [...bookSide]) {
      if (remainingQty <= 0) break;

      // Check if prices cross
      const crosses = order.type === 'BUY' 
        ? order.price >= resting.price 
        : order.price <= resting.price;

      if (!crosses) break;

            Self-Matching / Wash Trading Defenses
            // If the incoming order matches an order owned by the same peer instance,
      // we immediately cancel/reject the matching attempt. Wash trading is banned
      // inside our engine validation layers.
            if (resting.owner === order.owner) {
        this.log(`[WASH TRADING BLOCK] Dropping order ${order.id.slice(0, 8)} to prevent self-matching with ${resting.id.slice(0,8)}.`);
        this.streamTelemetry('WASH_BLOCK', {
          orderId: order.id,
          restingId: resting.id,
          owner: order.owner
        });
        remainingQty = 0;
        break;
      }

      const matchQty = Math.min(remainingQty, resting.quantity);
      const tradeId = uuidv4();
      let matchApproved = false;

      // 1. Lock/Reservation Phase
      if (resting.owner === this.myAddress) {
        // Local match: We can lock locally without RPC network overhead
        const localResting = this.getOrderLocal(resting.id);
        if (localResting && localResting.quantity >= matchQty) {
          localResting.quantity -= matchQty;
          if (localResting.quantity <= 0) {
            this.removeOrderLocal(localResting.id);
          }
          matchApproved = true;
        }
      } else {
        // Remote match: Send reserve lock RPC request to the remote peer
        try {
          this.log(`Sending reservation lock request for ${unscaleVal(matchQty)} units of remote order ${resting.id.slice(0,8)} to ${resting.owner}`);
          const res = await this.sendRPC(resting.owner, 'reserve_order', {
            tradeId,
            orderId: resting.id,
            quantity: matchQty
          });

          if (res && res.approved) {
            matchApproved = true;
            this.log(`Remote reservation APPROVED by ${resting.owner} for TradeID: ${tradeId.slice(0,8)}`);
          } else {
            this.log(`Remote reservation REJECTED by ${resting.owner}. Order book stale. Pruning order.`);
            this.removeOrderLocal(resting.id);
          }
        } catch (err: any) {
          this.log(`Reservation RPC Error to ${resting.owner}: ${err.message}. Stale order pruned.`);
          this.removeOrderLocal(resting.id);
        }
      }

      // 2. Commit / Execute Phase
      if (matchApproved) {
        const trade: Trade = {
          id: tradeId,
          bidId: order.type === 'BUY' ? order.id : resting.id,
          askId: order.type === 'BUY' ? resting.id : order.id,
          bidOwner: order.type === 'BUY' ? order.owner : resting.owner,
          askOwner: order.type === 'BUY' ? resting.owner : order.owner,
          price: resting.price,
          quantity: matchQty,
          timestamp: Date.now()
        };

        let commitSuccess = true;

        if (resting.owner !== this.myAddress) {
          // Send explicit commit transaction to the owner peer
          try {
            const commitRes = await this.sendRPC(resting.owner, 'commit_trade', { tradeId });
            if (!commitRes || commitRes.status !== 'ok') {
              throw new Error(commitRes?.reason || 'unacknowledged');
            }
          } catch (err: any) {
            this.log(`Commit failed on peer ${resting.owner}: ${err.message}. Rolling back reservation...`);
            commitSuccess = false;
            // Send rollback notification
            this.sendRPC(resting.owner, 'rollback_reservation', { tradeId }).catch(() => {});
          }
        }

        if (commitSuccess) {
          remainingQty -= matchQty;
          this.applyTradeLocally(trade);
          trades.push(trade);

          // Broadcast execution to other peers
          this.broadcast('trade_executed', { trade });

          // Stream execution event to telemetry server
          this.streamTelemetry('TRADE_EXECUTED', {
            tradeId: trade.id,
            bidId: trade.bidId,
            askId: trade.askId,
            bidOwner: trade.bidOwner,
            askOwner: trade.askOwner,
            price: unscaleVal(trade.price),
            quantity: unscaleVal(trade.quantity),
            timestamp: trade.timestamp
          });
        }
      }
    }

    // 3. Resting Order Insertion
    if (remainingQty > 0) {
      const restingOrder: Order = {
        ...order,
        quantity: remainingQty
      };
      this.insertOrderLocal(restingOrder);
      this.broadcast('new_order', { order: restingOrder });
    }

    if (trades.length > 0) {
      this.log(`Transaction successful: Executed ${trades.length} trades.`);
    }
  }

    // Orderbook Helpers
  
  private getOrderLocal(id: string): Order | undefined {
    return this.bids.find(o => o.id === id) || this.asks.find(o => o.id === id);
  }

  private insertOrderLocal(order: Order) {
    if (this.getOrderLocal(order.id)) return;

    if (order.type === 'BUY') {
      this.bids.push(order);
      this.bids.sort((a, b) => b.price - a.price || a.timestamp - b.timestamp);
    } else {
      this.asks.push(order);
      this.asks.sort((a, b) => a.price - b.price || a.timestamp - b.timestamp);
    }
  }

  private removeOrderLocal(id: string) {
    this.bids = this.bids.filter(o => o.id !== id);
    this.asks = this.asks.filter(o => o.id !== id);
  }

  private applyTradeLocally(trade: Trade) {
    const bidOrder = this.getOrderLocal(trade.bidId);
    const askOrder = this.getOrderLocal(trade.askId);

    if (bidOrder) {
      bidOrder.quantity -= trade.quantity;
      if (bidOrder.quantity <= 0) this.removeOrderLocal(trade.bidId);
    }
    if (askOrder) {
      askOrder.quantity -= trade.quantity;
      if (askOrder.quantity <= 0) this.removeOrderLocal(trade.askId);
    }
  }

  private printBook() {
    console.log('\n--- ORDER BOOK ---');
    console.log('--- ASKS (SELLS) ---');
    if (this.asks.length === 0) console.log('  (empty)');
    else {
      for (let i = this.asks.length - 1; i >= 0; i--) {
        const ask = this.asks[i];
        console.log(`  $${unscaleVal(ask.price).toFixed(2)} | Qty: ${unscaleVal(ask.quantity)} | Owner: :${ask.owner.split(':')[1]}`);
      }
    }
    console.log('--------------------');
    console.log('--- BIDS (BUYS) ---');
    if (this.bids.length === 0) console.log('  (empty)');
    else {
      for (const bid of this.bids) {
        console.log(`  $${unscaleVal(bid.price).toFixed(2)} | Qty: ${unscaleVal(bid.quantity)} | Owner: :${bid.owner.split(':')[1]}`);
      }
    }
    console.log('-------------------\n');
  }

    // CLI Interface
  
  private initCLI() {
    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
      prompt: `peer:${this.port}> `
    });

    rl.prompt();

    rl.on('line', async (line) => {
      const input = line.trim();
      if (!input) {
        rl.prompt();
        return;
      }

      const [cmd, ...args] = input.split(/\s+/);

      switch (cmd.toLowerCase()) {
        case 'buy': {
          const price = parseFloat(args[0]);
          const qty = parseFloat(args[1]);
          if (isNaN(price) || isNaN(qty) || price <= 0 || qty <= 0) {
            console.log('Usage: buy <price> <quantity>  (e.g., buy 150.50 2)');
          } else {
            await this.submitOrder('BUY', price, qty);
          }
          break;
        }
        case 'sell': {
          const price = parseFloat(args[0]);
          const qty = parseFloat(args[1]);
          if (isNaN(price) || isNaN(qty) || price <= 0 || qty <= 0) {
            console.log('Usage: sell <price> <quantity>  (e.g., sell 150.50 2)');
          } else {
            await this.submitOrder('SELL', price, qty);
          }
          break;
        }
        case 'book':
          this.printBook();
          break;
        case 'peers':
          console.log(`Connected to ${this.connections.size} peers:`);
          for (const addr of this.connections.keys()) {
            console.log(`  → ${addr}`);
          }
          break;
        case 'help':
          console.log('\nAvailable commands:');
          console.log('  buy <price> <qty>   - Place a buying limit order');
          console.log('  sell <price> <qty>  - Place a selling limit order');
          console.log('  book                - Print the local order book state');
          console.log('  peers               - Print the addresses of connected mesh peers');
          console.log('  help                - Show this menu');
          console.log('');
          break;
        default:
          console.log(`Unknown command: "${cmd}". Type "help" for a list of commands.`);
      }
      rl.prompt();
    }).on('close', () => {
      this.log('Shutdown CLI.');
      process.exit(0);
    });
  }

  private log(msg: string) {
    console.log(`[NODE:${this.port}] ${msg}`);
  }
}

// Launcher

if (require.main === module) {
  const args = process.argv.slice(2);
  let port = 10001;
  const peers: string[] = [];
  let telemetry = 'ws://localhost:8000';

  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--port' && args[i + 1]) {
      port = parseInt(args[i + 1], 10);
    }
    if (args[i] === '--peers' && args[i + 1]) {
      peers.push(...args[i + 1].split(','));
    }
    if (args[i] === '--telemetry' && args[i + 1]) {
      telemetry = args[i + 1];
    }
  }

  const node = new PeerNode(port, peers, telemetry);
  node.start();
}
