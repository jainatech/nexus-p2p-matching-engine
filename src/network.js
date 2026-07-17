'use strict'

const { PeerRPCServer, PeerRPCClient } = require('grenache-nodejs-http')
const Link = require('grenache-nodejs-link')
const { Logger } = require('./utils')

const SERVICE_NAME = 'orderbook_peer'

class NetworkManager {
  constructor ({ port, grape }) {
    this.port = port
    this.grape = grape
    this.link = null
    this.peer = null
    this.service = null
    this.client = null
    this.announceInterval = null
  }

  start (requestHandler) {
    this.link = new Link({ grape: this.grape })
    this.link.start()

    this.peer = new PeerRPCServer(this.link, { timeout: 300000 })
    this.peer.init()

    this.service = this.peer.transport('server')
    this.service.listen(this.port)

    this.client = new PeerRPCClient(this.link, {})
    this.client.init()

    this.announceInterval = setInterval(() => {
      this.link.announce(SERVICE_NAME, this.service.port, {}, (err) => {
        if (err) {
          Logger.error(`Announce failed: ${err.message}`)
        }
      })
      this.link.announce(`${SERVICE_NAME}_${this.port}`, this.service.port, {}, (err) => {
        if (err) {
          Logger.error(`Announce unique failed: ${err.message}`)
        }
      })
    }, 1000)

    if (requestHandler) {
      this.service.on('request', requestHandler)
    }

    Logger.info(`Peer listening on port ${this.port}, announcing to Grape at ${this.grape}`)
  }

  lookupPeers () {
    return new Promise((resolve) => {
      this.link.lookup(SERVICE_NAME, {}, (err, peers) => {
        if (err || !peers) {
          resolve([])
        } else {
          resolve(peers)
        }
      })
    })
  }

  lookupSelf () {
    return new Promise((resolve) => {
      this.link.lookup(`${SERVICE_NAME}_${this.port}`, {}, (err, peers) => {
        if (err || !peers || peers.length === 0) {
          resolve(null)
        } else {
          resolve(peers[0])
        }
      })
    })
  }

  sendRequest (payload, timeout = 10000) {
    if (payload && !payload.timestamp) {
      payload.timestamp = Date.now()
    }
    return new Promise((resolve, reject) => {
      this.client.request(
        SERVICE_NAME,
        payload,
        { timeout },
        (err, data) => {
          if (err) {
            reject(err)
          } else {
            resolve(data)
          }
        }
      )
    })
  }

  sendRequestToPeer (targetPort, payload, timeout = 10000) {
    if (payload && !payload.timestamp) {
      payload.timestamp = Date.now()
    }
    return new Promise((resolve, reject) => {
      this.client.request(
        `${SERVICE_NAME}_${targetPort}`,
        payload,
        { timeout },
        (err, data) => {
          if (err) {
            reject(err)
          } else {
            resolve(data)
          }
        }
      )
    })
  }

  async broadcastToAll (payload, timeout = 10000) {
    try {
      const peers = await this.lookupPeers()
      const otherPeers = peers.filter(p => !p.includes(':' + this.port))
      
      const promises = otherPeers.map(async (peerStr) => {
        const parts = peerStr.split(':')
        const targetPort = parseInt(parts[parts.length - 1], 10)
        try {
          return await this.sendRequestToPeer(targetPort, payload, timeout)
        } catch (err) {
          Logger.warn(`Failed to send broadcast item to peer ${targetPort}: ${err.message}`)
          return null
        }
      })
      
      const results = await Promise.all(promises)
      return results.filter(r => r !== null)
    } catch (err) {
      Logger.warn(`Broadcast failed: ${err.message}`)
      return []
    }
  }

  stop () {
    if (this.announceInterval) {
      clearInterval(this.announceInterval)
      this.announceInterval = null
    }

    try { if (this.service) this.service.stop() } catch (e) { /* ignore */ }
    try { if (this.peer) this.peer.stop() } catch (e) { /* ignore */ }
    try { if (this.client) this.client.stop() } catch (e) { /* ignore */ }
    try { if (this.link) this.link.stop() } catch (e) { /* ignore */ }

    Logger.info('Network manager stopped.')
  }
}

module.exports = { NetworkManager, SERVICE_NAME }
