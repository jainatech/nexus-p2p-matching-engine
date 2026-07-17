'use strict'

const crypto = require('crypto')
const { IdGenerator, Logger, PriceScaler } = require('./utils')
const { AuditLogger } = require('./auditLogger')

class Orderbook {
  constructor () {
    this.bids = []
    this.asks = []
    this.pendingReservations = new Map()
    this.transactionHistory = []
    this.processedRequests = new Map()
    this.lastSequenceId = 0
  }

  // This is kind of idempotency added, real world cases it would not be like this 
  // Currently its just store request id and response in memory
  saveResponse (id, response) {
    this.processedRequests.set(id, response)
    if (this.processedRequests.size > 5000) { 
      const oldestKey = this.processedRequests.keys().next().value
      this.processedRequests.delete(oldestKey)
    }
  }

  getResponse (id) {
    return this.processedRequests.get(id) || null
  }


  getMatchingOrders (order) {
    const matches = []
    const side = order.type === 'BUY' ? this.asks : this.bids

    for (const resting of side) {
      const isMatch = order.type === 'BUY'
        ? order.price >= resting.price
        : order.price <= resting.price

      if (isMatch) {
        matches.push({ ...resting })
      } else {
        break
      }
    }

    return matches
  }

  insertOnly (order) {
    if (this.getOrder(order.id)) return

    if (!order.timestamp) order.timestamp = Date.now()

    const orderCopy = { ...order }
    if (order.type === 'BUY') {
      this._insertSorted(this.bids, orderCopy, (a, b) => b.price - a.price)
    } else {
      this._insertSorted(this.asks, orderCopy, (a, b) => a.price - b.price)
    }

    this._logTransaction('insert', { order: orderCopy })
  }

  _logTransaction (action, payload) {
    this.lastSequenceId++
    const logEntry = {
      sequenceId: this.lastSequenceId,
      action,
      ...payload,
      timestamp: Date.now()
    }
    this.transactionHistory.push(logEntry)
    if (this.transactionHistory.length > 1000) {
      this.transactionHistory.shift()
    }
  }



  removeOrder (orderId) {
    let idx = this.bids.findIndex(o => o.id === orderId)
    if (idx !== -1) {
      this.bids.splice(idx, 1)
      this._logTransaction('remove', { orderId })
      return true
    }

    idx = this.asks.findIndex(o => o.id === orderId)
    if (idx !== -1) {
      this.asks.splice(idx, 1)
      this._logTransaction('remove', { orderId })
      return true
    }

    return false
  }

  reduceOrder (orderId, quantity) {
    const order = this.getOrder(orderId)
    if (!order) return false

    order.quantity -= quantity
    this._logTransaction('reduce', { orderId, quantity })

    if (order.quantity <= 0) {
      let idx = this.bids.findIndex(o => o.id === orderId)
      if (idx !== -1) {
        this.bids.splice(idx, 1)
      } else {
        idx = this.asks.findIndex(o => o.id === orderId)
        if (idx !== -1) {
          this.asks.splice(idx, 1)
        }
      }
    }
    return true
  }

  reserve (tradeId, orderId, quantity) {
    const order = this.getOrder(orderId)
    if (!order) return false

    const orderCopy = { ...order }
    this.reduceOrder(orderId, quantity)

    const timeoutId = setTimeout(() => {
      this.rollback(tradeId)
    }, 3000)

    this.pendingReservations.set(tradeId, {
      orderId,
      quantity,
      timeoutId,
      orderCopy
    })

    return true
  }

  commit (tradeId) {
    const reservation = this.pendingReservations.get(tradeId)
    if (!reservation) return false

    clearTimeout(reservation.timeoutId)
    this.pendingReservations.delete(tradeId)
    return true
  }

  hasReservation (tradeId) {
    return this.pendingReservations.has(tradeId)
  }

  rollback (tradeId) {
    const reservation = this.pendingReservations.get(tradeId)
    if (!reservation) return false

    clearTimeout(reservation.timeoutId)
    this.pendingReservations.delete(tradeId)

    const { orderId, quantity, orderCopy } = reservation
    AuditLogger.audit('reservation_lease_rollback', {
      tradeId,
      orderId,
      restoredQuantity: PriceScaler.fromScaled(quantity)
    })

    const existing = this.getOrder(orderId)
    const restoredQty = (existing ? existing.quantity : 0) + quantity

    this.removeOrder(orderId)

    const restoredOrder = {
      ...orderCopy,
      quantity: restoredQty
    }
    this.insertOnly(restoredOrder)

    this.saveResponse(`reserve_order:${tradeId}`, { approved: false, reason: 'expired' })

    return true
  }

  getStateHash () {
    const bidsData = this.bids.map(o => `${o.id}:${o.price}:${o.quantity}`).join(',')
    const asksData = this.asks.map(o => `${o.id}:${o.price}:${o.quantity}`).join(',')
    const data = `bids[${bidsData}]asks[${asksData}]`
    return crypto.createHash('sha256').update(data).digest('hex')
  }

  getDeltas (sinceSequenceId) {
    if (this.transactionHistory.length === 0) {
      if (sinceSequenceId === this.lastSequenceId) return []
      return null
    }
    const firstSeq = this.transactionHistory[0].sequenceId
    if (sinceSequenceId < firstSeq - 1) {
      return null
    }
    return this.transactionHistory.filter(log => log.sequenceId > sinceSequenceId)
  }

  applyDeltaDirect (delta) {
    if (delta.sequenceId <= this.lastSequenceId) {
      return
    }

    if (delta.action === 'insert') {
      const order = delta.order
      if (!this.getOrder(order.id)) {
        if (order.type === 'BUY') {
          this._insertSorted(this.bids, order, (a, b) => b.price - a.price)
        } else {
          this._insertSorted(this.asks, order, (a, b) => a.price - b.price)
        }
      }
    } else if (delta.action === 'reduce') {
      const { orderId, quantity } = delta
      const order = this.getOrder(orderId)
      if (order) {
        order.quantity -= quantity
        if (order.quantity <= 0) {
          let idx = this.bids.findIndex(o => o.id === orderId)
          if (idx !== -1) {
            this.bids.splice(idx, 1)
          } else {
            idx = this.asks.findIndex(o => o.id === orderId)
            if (idx !== -1) {
              this.asks.splice(idx, 1)
            }
          }
        }
      }
    } else if (delta.action === 'remove') {
      const { orderId } = delta
      let idx = this.bids.findIndex(o => o.id === orderId)
      if (idx !== -1) {
        this.bids.splice(idx, 1)
      } else {
        idx = this.asks.findIndex(o => o.id === orderId)
        if (idx !== -1) {
          this.asks.splice(idx, 1)
        }
      }
    }

    this.lastSequenceId = delta.sequenceId
    this.transactionHistory.push(delta)
    if (this.transactionHistory.length > 1000) {
      this.transactionHistory.shift()
    }
  }

  getOrder (orderId) {
    return (
      this.bids.find(o => o.id === orderId) ||
      this.asks.find(o => o.id === orderId) ||
      null
    )
  }

  getSnapshot () {
    return {
      bids: this.bids.map(o => ({ ...o })),
      asks: this.asks.map(o => ({ ...o })),
      lastSequenceId: this.lastSequenceId
    }
  }

  loadSnapshot (snapshot) {
    this.bids = (snapshot.bids || []).map(o => ({ ...o }))
    this.asks = (snapshot.asks || []).map(o => ({ ...o }))
    this.lastSequenceId = snapshot.lastSequenceId || 0
    this.transactionHistory = []
    Logger.info(`Loaded snapshot: ${this.bids.length} bids, ${this.asks.length} asks at sequence ${this.lastSequenceId}`)
  }

  _insertSorted (arr, order, comparator) {
    let low = 0
    let high = arr.length

    while (low < high) {
      const mid = (low + high) >>> 1
      if (comparator(arr[mid], order) <= 0) {
        low = mid + 1
      } else {
        high = mid
      }
    }

    arr.splice(low, 0, order)
  }

  print () {
    console.log('\n┌─────────────────── ORDERBOOK ───────────────────┐')

    if (this.asks.length > 0) {
      console.log('│  ASKS (Sell Orders):                             │')
      for (let i = 0; i < this.asks.length; i++) {
        const a = this.asks[i]
        console.log(`│    $${PriceScaler.displayPrice(a.price).padEnd(12)} qty: ${PriceScaler.displayPrice(a.quantity).padEnd(12)} [${a.owner}] │`)
      }
    } else {
      console.log('│  ASKS: (empty)                                   │')
    }

    console.log('│─────────────────── spread ────────────────────────│')

    if (this.bids.length > 0) {
      console.log('│  BIDS (Buy Orders):                              │')
      for (const b of this.bids) {
        console.log(`│    $${PriceScaler.displayPrice(b.price).padEnd(12)} qty: ${PriceScaler.displayPrice(b.quantity).padEnd(12)} [${b.owner}] │`)
      }
    } else {
      console.log('│  BIDS: (empty)                                   │')
    }

    console.log('└──────────────────────────────────────────────────┘\n')
  }
}

module.exports = { Orderbook }
