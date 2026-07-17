import WebSocket, { WebSocketServer } from 'ws';

interface TelemetryMessage {
  event: 'PEER_CONNECTED' | 'PEER_DISCONNECTED' | 'ORDER_PLACED' | 'TRADE_EXECUTED' | 'WASH_BLOCK';
  node: string;
  port: number;
  timestamp: number;
  data: any;
}

export class VisualizerServer {
  private port: number;
  private wss: WebSocketServer | null = null;
  private dashboardClients: Set<WebSocket> = new Set();
  private peerClients: Set<WebSocket> = new Set();

  // Topology state cache to synchronize late-joining dashboards
  private activePeers: Set<string> = new Set();
  private activeLinks: Set<string> = new Set(); // Format: "nodeA-nodeB" where nodeA < nodeB
  private recentEvents: TelemetryMessage[] = [];

  constructor(port = 8000) {
    this.port = port;
  }

  public start(runMockSimulation = false): void {
    this.wss = new WebSocketServer({ port: this.port });

    console.log(`[TELEMETRY SERVER] Listening on ws://localhost:${this.port}`);

    this.wss.on('connection', (socket, req) => {
      const url = req.url || '';
      
      if (url.includes('/dashboard')) {
        // Frontend Client
        this.dashboardClients.add(socket);
        console.log(`[TELEMETRY SERVER] Dashboard visualizer client connected.`);

        // Synchronize initial state with new dashboard
        this.syncInitialState(socket);

        socket.on('close', () => {
          this.dashboardClients.delete(socket);
          console.log(`[TELEMETRY SERVER] Dashboard visualizer client disconnected.`);
        });
      } else {
        // P2P Peer Node Client
        this.peerClients.add(socket);
        
        socket.on('message', (message) => {
          try {
            const data: TelemetryMessage = JSON.parse(message.toString());
            this.handleTelemetryEvent(data);
          } catch (err: any) {
            console.log(`[TELEMETRY SERVER] Error processing peer payload: ${err.message}`);
          }
        });

        socket.on('close', () => {
          this.peerClients.delete(socket);
        });
      }
    });

    if (runMockSimulation) {
      this.startMockSimulation();
    }
  }

  private handleTelemetryEvent(data: TelemetryMessage) {
    // 1. Maintain topology cache
    const nodeAddr = data.node;
    
    if (data.event === 'PEER_CONNECTED') {
      this.activePeers.add(nodeAddr);
      if (data.data.peerAddress) {
        const linkKey = [nodeAddr, data.data.peerAddress].sort().join('--');
        this.activeLinks.add(linkKey);
      }
    } else if (data.event === 'PEER_DISCONNECTED') {
      if (data.data.peerAddress) {
        const linkKey = [nodeAddr, data.data.peerAddress].sort().join('--');
        this.activeLinks.delete(linkKey);
      } else {
        this.activePeers.delete(nodeAddr);
        // Clear all links related to this node
        for (const link of this.activeLinks) {
          if (link.includes(nodeAddr)) {
            this.activeLinks.delete(link);
          }
        }
      }
    }

    // 2. Cache recent events list
    this.recentEvents.push(data);
    if (this.recentEvents.length > 50) {
      this.recentEvents.shift();
    }

    // 3. Broadcast to all active visualizer dashboard clients
    this.broadcastToDashboards(data);
  }

  private broadcastToDashboards(data: any) {
    const payload = JSON.stringify(data);
    for (const client of this.dashboardClients) {
      if (client.readyState === WebSocket.OPEN) {
        client.send(payload);
      }
    }
  }

  private syncInitialState(socket: WebSocket) {
    const syncData = {
      event: 'SNAPSHOT_SYNC',
      timestamp: Date.now(),
      data: {
        peers: Array.from(this.activePeers),
        links: Array.from(this.activeLinks).map(link => {
          const [source, target] = link.split('--');
          return { source, target };
        }),
        recentEvents: this.recentEvents
      }
    };
    socket.send(JSON.stringify(syncData));
  }

    // Mock Simulation Engine
  
  private startMockSimulation() {
    console.log('[TELEMETRY SERVER] Starting Live P2P Mock Simulation Mode...');

    const mockPorts = [10001, 10002, 10003, 10004, 10005, 10006];
    const mockNodes = mockPorts.map(p => `127.0.0.1:${p}`);

    interface SimOrder {
      id: string;
      type: 'BUY' | 'SELL';
      price: number;
      quantity: number;
      owner: string;
      port: number;
    }
    let simBids: SimOrder[] = [];
    let simAsks: SimOrder[] = [];
    
    // Step-by-step connection sequences
    let step = 0;

    const runSimStep = () => {
      // 1. Simulate peers joining & mesh links forming
      if (step < mockNodes.length) {
        const node = mockNodes[step];
        const port = mockPorts[step];
        
        // Peer joins
        this.handleTelemetryEvent({
          event: 'PEER_CONNECTED',
          node,
          port,
          timestamp: Date.now(),
          data: { address: node, port }
        });

        // Form links to previously joined nodes
        for (let i = 0; i < step; i++) {
          this.handleTelemetryEvent({
            event: 'PEER_CONNECTED',
            node,
            port,
            timestamp: Date.now(),
            data: { address: node, peerAddress: mockNodes[i] }
          });
        }
        
        step++;
        setTimeout(runSimStep, 1500);
        return;
      }

      // 2. Continuous trading cycle simulation
      const randomNode = () => mockNodes[Math.floor(Math.random() * mockNodes.length)];
      const randomPort = (n: string) => parseInt(n.split(':')[1], 10);
      
      const rand = Math.random();
      
      const sender = randomNode();
      const senderPort = randomPort(sender);
      
      if (rand < 0.90) {
        const side = Math.random() > 0.5 ? 'BUY' : 'SELL';
        
        // Generate prices centered around 150.00
        // BUY: 147.00 - 150.50
        // SELL: 149.50 - 153.00
        const price = side === 'BUY'
          ? parseFloat((147 + Math.random() * 3.5).toFixed(2))
          : parseFloat((149.5 + Math.random() * 3.5).toFixed(2));
        
        const qty = parseFloat((1 + Math.random() * 4).toFixed(1));
        const orderId = `mock-order-${Math.floor(Math.random() * 100000)}`;

        let remainingQty = qty;

        if (side === 'BUY') {
          simAsks.sort((a: SimOrder, b: SimOrder) => a.price - b.price);

          for (const ask of [...simAsks]) {
            if (remainingQty <= 0) break;
            if (price >= ask.price) {
              if (ask.owner === sender) {
                this.handleTelemetryEvent({
                  event: 'WASH_BLOCK',
                  node: sender,
                  port: senderPort,
                  timestamp: Date.now(),
                  data: {
                    orderId,
                    restingId: ask.id,
                    owner: sender
                  }
                });
                remainingQty = 0;
                break;
              }

              const matchQty = Math.min(remainingQty, ask.quantity);

              this.handleTelemetryEvent({
                event: 'TRADE_EXECUTED',
                node: sender,
                port: senderPort,
                timestamp: Date.now(),
                data: {
                  tradeId: `mock-trade-${Math.floor(Math.random() * 100000)}`,
                  bidId: orderId,
                  askId: ask.id,
                  bidOwner: sender,
                  askOwner: ask.owner,
                  price: ask.price,
                  quantity: matchQty,
                  timestamp: Date.now()
                }
              });

              remainingQty -= matchQty;
              ask.quantity -= matchQty;
            }
          }

          simAsks = simAsks.filter((o: SimOrder) => o.quantity > 0.001);

          if (remainingQty > 0) {
            simBids.push({
              id: orderId,
              type: 'BUY',
              price,
              quantity: remainingQty,
              owner: sender,
              port: senderPort
            });

            this.handleTelemetryEvent({
              event: 'ORDER_PLACED',
              node: sender,
              port: senderPort,
              timestamp: Date.now(),
              data: {
                orderId,
                type: 'BUY',
                price,
                quantity: remainingQty,
                owner: sender
              }
            });
          }
        } else {
          simBids.sort((a: SimOrder, b: SimOrder) => b.price - a.price);

          for (const bid of [...simBids]) {
            if (remainingQty <= 0) break;
            if (price <= bid.price) {
              if (bid.owner === sender) {
                this.handleTelemetryEvent({
                  event: 'WASH_BLOCK',
                  node: sender,
                  port: senderPort,
                  timestamp: Date.now(),
                  data: {
                    orderId,
                    restingId: bid.id,
                    owner: sender
                  }
                });
                remainingQty = 0;
                break;
              }

              const matchQty = Math.min(remainingQty, bid.quantity);

              this.handleTelemetryEvent({
                event: 'TRADE_EXECUTED',
                node: bid.owner,
                port: bid.port,
                timestamp: Date.now(),
                data: {
                  tradeId: `mock-trade-${Math.floor(Math.random() * 100000)}`,
                  bidId: bid.id,
                  askId: orderId,
                  bidOwner: bid.owner,
                  askOwner: sender,
                  price: bid.price,
                  quantity: matchQty,
                  timestamp: Date.now()
                }
              });

              remainingQty -= matchQty;
              bid.quantity -= matchQty;
            }
          }

          simBids = simBids.filter((o: SimOrder) => o.quantity > 0.001);

          if (remainingQty > 0) {
            simAsks.push({
              id: orderId,
              type: 'SELL',
              price,
              quantity: remainingQty,
              owner: sender,
              port: senderPort
            });

            this.handleTelemetryEvent({
              event: 'ORDER_PLACED',
              node: sender,
              port: senderPort,
              timestamp: Date.now(),
              data: {
                orderId,
                type: 'SELL',
                price,
                quantity: remainingQty,
                owner: sender
              }
            });
          }
        }
      } else {
        this.handleTelemetryEvent({
          event: 'WASH_BLOCK',
          node: sender,
          port: senderPort,
          timestamp: Date.now(),
          data: {
            orderId: `mock-order-${Math.floor(Math.random() * 100000)}`,
            restingId: `mock-order-${Math.floor(Math.random() * 100000)}`,
            owner: sender
          }
        });
      }

      // Schedule next simulated event
      setTimeout(runSimStep, 800 + Math.random() * 1500);
    };

    // Kickoff simulation
    setTimeout(runSimStep, 1000);
  }
}

if (require.main === module) {
  const args = process.argv.slice(2);
  let port = 8000;
  let runMock = false;

  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--port' && args[i + 1]) {
      port = parseInt(args[i + 1], 10);
    }
    if (args[i] === '--mock') {
      runMock = true;
    }
  }

  const server = new VisualizerServer(port);
  server.start(runMock);
}
