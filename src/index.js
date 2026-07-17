'use strict'

const Decimal = require('decimal.js')
const { NetworkManager } = require('./network')
const { Orderbook } = require('./orderbook')
const { MatchingEngine } = require('./engine')
const { ProtocolHandler } = require('./protocol')
const { Logger, IdGenerator, PriceScaler } = require('./utils')
const { AuditLogger } = require('./auditLogger')

class OrderbookApp {
  constructor (port, grape, opts = {}) {
    this.port = port
    this.grape = grape
    this.myAddress = `127.0.0.1:${port}`
    this.enableCLI = opts.enableCLI !== false

    AuditLogger.init(port)

    this.orderbook = new Orderbook()
    this.network = new NetworkManager({ port: this.port, grape: this.grape })
    this.matchingEngine = new MatchingEngine({ orderbook: this.orderbook, network: this.network, port: this.port, myAddress: this.myAddress })
    this.protocolHandler = new ProtocolHandler({ port: this.port, orderbook: this.orderbook, network: this.network, myAddress: this.myAddress })

    this.orphanPruningInterval = null
    this.heartbeatInterval = null
    this.resolveInterval = null
  }

  start () {
    AuditLogger.audit('peer_startup', { port: this.port, grape: this.grape, myAddress: this.myAddress })
    try {
      this.network.start(this.protocolHandler.getHandler())
    } catch (err) {
      Logger.error(`Failed to start peer: ${err.message}`)
      if (this.enableCLI) process.exit(1)
      throw err
    }

    this.resolveInterval = setInterval(async () => {
      try {
        const selfAddr = await this.network.lookupSelf()
        if (selfAddr) {
          if (selfAddr !== this.myAddress) {
            Logger.info(`Resolved external address to ${selfAddr} (was ${this.myAddress})`)
            this.myAddress = selfAddr
            this.matchingEngine.myAddress = selfAddr
            this.protocolHandler.myAddress = selfAddr
          }
          clearInterval(this.resolveInterval)
          this.resolveInterval = null
        }
      } catch (e) {
      }
    }, 500)
    setTimeout(() => {
      if (this.resolveInterval) {
        clearInterval(this.resolveInterval)
        this.resolveInterval = null
      }
    }, 15000)

    setTimeout(async () => {
      try {
        const peers = await this.network.lookupPeers()
        const otherPeers = peers.filter(p => !p.includes(':' + this.port))

        if (otherPeers.length === 0) {
          Logger.info('No existing peers found for sync. Starting with empty orderbook.')
          return
        }

        // Shuffle peers so we try them in a random order
        const shuffled = [...otherPeers].sort(() => Math.random() - 0.5)
        let success = false

        for (const peer of shuffled) {
          const parts = peer.split(':')
          const targetPort = parseInt(parts[parts.length - 1], 10)

          Logger.info(`Bootstrapping sync from peer on port ${targetPort}...`)
          try {
            const result = await this.network.sendRequestToPeer(targetPort, { action: 'sync_orderbook' })
            if (result && result.snapshot) {
              this.orderbook.loadSnapshot(result.snapshot)
              Logger.info(`Bootstrap sync complete — loaded orderbook from peer :${targetPort}.`)
              success = true
              break
            }
          } catch (err) {
            Logger.info(`Failed to bootstrap from peer :${targetPort}: ${err.message}. Trying next peer...`)
          }
        }

        if (!success) {
          Logger.info(`No active peers responded to sync. Starting with empty orderbook.`)
        }
      } catch (err) {
        Logger.error(`Error during bootstrap sync: ${err.message}`)
      }
    }, 3000)

    this.orphanPruningInterval = setInterval(() => this.pruneOrphanOrders(), 10000)
    this.heartbeatInterval = setInterval(() => this.runHeartbeatCheck(), 15000)

    if (this.enableCLI) {
      this.setupCLI()

      process.on('SIGINT', () => this.shutdown())
      process.on('SIGTERM', () => this.shutdown())

      console.log('')
      console.log('======================================================')
      console.log(`  P2P Orderbook Peer — Port ${this.port}`)
      console.log(`  Grape: ${this.grape}`)
      console.log(`  Owner: ${this.myAddress}`)
      console.log('  Type "help" for available commands.')
      console.log('======================================================')
      console.log('')
    }
  }

  async triggerSyncWithPeer (targetPort, peerSequenceId) {
    AuditLogger.audit('state_mismatch_detected', {
      peerPort: targetPort,
      peerSequenceId,
      localSequenceId: this.orderbook.lastSequenceId,
      localStateHash: this.orderbook.getStateHash()
    })
    try {
      const res = await this.network.sendRequestToPeer(targetPort, {
        action: 'sync_deltas',
        sinceSequenceId: this.orderbook.lastSequenceId
      })

      if (res && res.status === 'ok' && res.type === 'deltas') {
        AuditLogger.audit('applying_delta_sync', {
          peerPort: targetPort,
          deltaCount: res.deltas.length
        })
        for (const delta of res.deltas) {
          this.orderbook.applyDeltaDirect(delta)
        }
        AuditLogger.audit('sync_success', {
          type: 'delta',
          peerPort: targetPort,
          newSequenceId: this.orderbook.lastSequenceId,
          newStateHash: this.orderbook.getStateHash()
        })
      } else if (res && res.status === 'fallback_snapshot') {
        AuditLogger.audit('fallback_to_snapshot_sync', { peerPort: targetPort })
        const result = await this.network.sendRequestToPeer(targetPort, { action: 'sync_orderbook' })
        if (result && result.snapshot) {
          this.orderbook.loadSnapshot(result.snapshot)
          AuditLogger.audit('sync_success', {
            type: 'snapshot',
            peerPort: targetPort,
            newSequenceId: this.orderbook.lastSequenceId,
            newStateHash: this.orderbook.getStateHash()
          })
        }
      } else {
        AuditLogger.audit('sync_failure', { peerPort: targetPort, reason: 'unexpected_response', response: res })
      }
    } catch (err) {
      AuditLogger.audit('sync_error', { peerPort: targetPort, error: err.message })
    }
  }

  async pruneOrphanOrders () {
    try {
      const peers = await this.network.lookupPeers()
      const activeOwners = new Set(peers)
      activeOwners.add(this.myAddress)

      let prunedAny = false

      const allBids = [...this.orderbook.bids]
      for (const bid of allBids) {
        if (!activeOwners.has(bid.owner)) {
          Logger.info(`Pruning orphan bid ${bid.id.slice(0, 8)} from offline owner ${bid.owner}`)
          this.orderbook.removeOrder(bid.id)
          prunedAny = true
        }
      }

      const allAsks = [...this.orderbook.asks]
      for (const ask of allAsks) {
        if (!activeOwners.has(ask.owner)) {
          Logger.info(`Pruning orphan ask ${ask.id.slice(0, 8)} from offline owner ${ask.owner}`)
          this.orderbook.removeOrder(ask.id)
          prunedAny = true
        }
      }

      if (prunedAny) {
        Logger.info('Orphan order pruning complete.')
      }
    } catch (err) {
      Logger.error(`Error during orphan pruning: ${err.message}`)
    }
  }

  async runHeartbeatCheck () {
    try {
      const peers = await this.network.lookupPeers()
      const otherPeers = peers.filter(p => !p.includes(':' + this.port))
      if (otherPeers.length === 0) return

      const localHash = this.orderbook.getStateHash()
      const results = await this.network.broadcastToAll({ action: 'ping', from: this.port })
      const others = results.filter(r => r && r.from !== this.port)

      let mismatchPeer = null
      for (const r of others) {
        if (r.stateHash !== localHash) {
          mismatchPeer = r
          break
        }
      }

      if (mismatchPeer) {
        Logger.info(`Heartbeat: state mismatch detected with peer on port ${mismatchPeer.from}. Initiating sync...`)
        await this.triggerSyncWithPeer(mismatchPeer.from, mismatchPeer.lastSequenceId)
      }
    } catch (err) {
      Logger.error(`Heartbeat error: ${err.message}`)
    }
  }

  async handleOrderSubmission (type, priceStr, quantityStr) {
    let price, quantity
    try {
      price = new Decimal(priceStr).toNumber()
      quantity = new Decimal(quantityStr).toNumber()
    } catch (err) {
      price = NaN
      quantity = NaN
    }

    if (isNaN(price) || isNaN(quantity) || price <= 0 || quantity <= 0) {
      console.log(`Usage: ${type.toLowerCase()} <price> <quantity>  (e.g. "${type.toLowerCase()} 100 5")`)
      return
    }

    const order = {
      id: IdGenerator.generateId(),
      type,
      price: PriceScaler.toScaled(price),
      quantity: PriceScaler.toScaled(quantity),
      owner: this.myAddress,
      timestamp: Date.now()
    }

    AuditLogger.audit('order_submitted', {
      orderId: order.id,
      type: order.type,
      price: price,
      quantity: quantity
    })
    await this.matchingEngine.submitOrder(order)
  }

  setupCLI () {
    process.stdin.setEncoding('utf8')
    process.stdin.on('data', async (input) => {
      const line = input.trim()
      if (!line) return

      const [command, ...args] = line.split(/\s+/)

      switch (command.toLowerCase()) {
        case 'buy':
          await this.handleOrderSubmission('BUY', args[0], args[1])
          break

        case 'sell':
          await this.handleOrderSubmission('SELL', args[0], args[1])
          break

        case 'book':
          this.orderbook.print()
          break

        case 'ping': {
          Logger.info('Sending ping to all peers...')
          const localHash = this.orderbook.getStateHash()
          const results = await this.network.broadcastToAll({ action: 'ping', from: this.port })
          const others = results.filter(r => r && r.from !== this.port)
          
          let mismatchPeer = null
          others.forEach((r) => {
            const isMatch = r.stateHash === localHash
            Logger.info(
              `  Pong from port ${r.from} | ` +
              `seq: ${r.lastSequenceId} | ` +
              `hash: ${r.stateHash ? r.stateHash.slice(0, 8) : 'none'} ` +
              `(${isMatch ? 'IN SYNC' : 'OUT OF SYNC'})`
            )
            if (!isMatch) {
              mismatchPeer = r
            }
          })

          if (others.length === 0) {
            Logger.info('  No other peers responded.')
          } else if (mismatchPeer) {
            await this.triggerSyncWithPeer(mismatchPeer.from, mismatchPeer.lastSequenceId)
          }
          break
        }

        case 'peers': {
          const peers = await this.network.lookupPeers()
          const others = peers.filter(p => !p.includes(':' + this.port))
          Logger.info(`Discovered ${peers.length} total peer(s), ${others.length} other(s):`)
          others.forEach(p => Logger.info(`  → ${p}`))
          if (others.length === 0) {
            Logger.info('  (only this peer is online)')
          }
          break
        }

        case 'help':
          console.log('\nAvailable commands:')
          console.log('  buy <price> <qty>   — Submit a buy order (e.g. "buy 100 5")')
          console.log('  sell <price> <qty>  — Submit a sell order (e.g. "sell 95 3")')
          console.log('  book                — Show current orderbook')
          console.log('  ping                — Ping all peers')
          console.log('  peers               — List discovered peers')
          console.log('  help                — Show this help')
          console.log('')
          break

        default:
          Logger.warn(`Unknown command: "${command}". Type "help" for available commands.`)
          break
      }
    })
  }

  shutdown () {
    console.log('\nShutting down peer...')
    if (this.resolveInterval) {
      clearInterval(this.resolveInterval)
      this.resolveInterval = null
    }
    clearInterval(this.orphanPruningInterval)
    clearInterval(this.heartbeatInterval)
    this.network.stop()
    AuditLogger.audit('peer_shutdown', { port: this.port })
    AuditLogger.shutdown()
    console.log('Clean exit.')
    process.exit(0)
  }

  stop () {
    if (this.resolveInterval) {
      clearInterval(this.resolveInterval)
      this.resolveInterval = null
    }
    clearInterval(this.orphanPruningInterval)
    clearInterval(this.heartbeatInterval)
    this.orphanPruningInterval = null
    this.heartbeatInterval = null
    this.network.stop()
  }
}

module.exports = { OrderbookApp }

if (require.main === module) {
  const port = parseInt(process.argv[2], 10)
  const grape = process.argv[3] || 'http://127.0.0.1:30001'

  if (!port || isNaN(port)) {
    console.error('Usage: node src/index.js <port> [grape-url]')
    console.error('  port       Required. The port this peer listens on (e.g. 1337)')
    console.error('  grape-url  Optional. Grape API endpoint (default: http://127.0.0.1:30001)')
    process.exit(1)
  }

  const app = new OrderbookApp(port, grape)
  app.start()
}
