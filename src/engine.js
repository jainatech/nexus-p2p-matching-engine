'use strict'

const { IdGenerator, Logger, PriceScaler } = require('./utils')
const { AuditLogger } = require('./auditLogger')

class MatchingEngine {
  constructor ({ orderbook, network, port, myAddress }) {
    this.orderbook = orderbook
    this.network = network
    this.port = port
    this.myAddress = myAddress || `127.0.0.1:${port}`
    this.orderQueue = Promise.resolve()
  }

  submitOrder (order) {
    this.orderQueue = this.orderQueue.then(async () => {
      try {
        await this._processOrder(order)
      } catch (err) {
        Logger.error(`Error processing order ${order.id}: ${err.message}`)
      }
    })
    return this.orderQueue
  }

  async _processOrder (order) {
    const trades = []
    let remainingQuantity = order.quantity

    const matchingOrders = this.orderbook.getMatchingOrders(order)

    for (const resting of matchingOrders) {
      if (remainingQuantity <= 0) break

      if (resting.owner === order.owner) {
        AuditLogger.audit('self_match_prevention_triggered', {
          orderId: order.id,
          restingId: resting.id,
          owner: order.owner,
          action: 'cancel_incoming'
        })
        Logger.info(`Self-match prevention triggered for order ${order.id} against resting ${resting.id}. Cancelling incoming order.`)
        remainingQuantity = 0
        break
      }

      const tradeQuantity = Math.min(remainingQuantity, resting.quantity)
      const tradePrice = resting.price

      const tradeId = IdGenerator.generateId()
      let matchApproved = false

      AuditLogger.audit('match_attempt', {
        orderId: order.id,
        restingId: resting.id,
        quantity: PriceScaler.fromScaled(tradeQuantity),
        price: PriceScaler.fromScaled(tradePrice),
        restingOwner: resting.owner
      })

      if (resting.owner === this.myAddress) {
        matchApproved = true
      } else {
        try {
          const parts = resting.owner.split(':')
          const targetPort = parseInt(parts[parts.length - 1], 10)

          AuditLogger.audit('sending_reservation_request', {
            tradeId,
            orderId: resting.id,
            quantity: PriceScaler.fromScaled(tradeQuantity),
            targetOwner: resting.owner
          })

          const res = await this.network.sendRequestToPeer(targetPort, {
            action: 'reserve_order',
            tradeId,
            orderId: resting.id,
            quantity: tradeQuantity,
            from: this.port
          })

          if (res && res.approved) {
            matchApproved = true
            AuditLogger.audit('reservation_approved', { tradeId, orderId: resting.id })
          } else {
            AuditLogger.audit('reservation_rejected', {
              tradeId,
              orderId: resting.id,
              reason: res ? res.reason : 'unknown'
            })
            this.orderbook.removeOrder(resting.id)
          }
        } catch (err) {
          AuditLogger.audit('reservation_error', {
            tradeId,
            orderId: resting.id,
            error: err.message
          })
          this.orderbook.removeOrder(resting.id)
        }
      }

      if (matchApproved) {
        const currentResting = this.orderbook.getOrder(resting.id)
        if (!currentResting) {
          AuditLogger.audit('match_validation_failed', {
            tradeId,
            orderId: resting.id,
            reason: 'order_removed_during_await'
          })
          if (resting.owner !== this.myAddress) {
            try {
              const parts = resting.owner.split(':')
              const targetPort = parseInt(parts[parts.length - 1], 10)
              this.network.sendRequestToPeer(targetPort, {
                action: 'rollback_reservation',
                tradeId,
                from: this.port
              }).catch(() => {})
            } catch (err) { /* ignore */ }
          }
          continue
        }

        const finalQuantity = Math.min(tradeQuantity, currentResting.quantity)
        if (finalQuantity <= 0) {
          AuditLogger.audit('match_validation_failed', {
            tradeId,
            orderId: resting.id,
            reason: 'order_depleted_during_await'
          })
          if (resting.owner !== this.myAddress) {
            try {
              const parts = resting.owner.split(':')
              const targetPort = parseInt(parts[parts.length - 1], 10)
              this.network.sendRequestToPeer(targetPort, {
                action: 'rollback_reservation',
                tradeId,
                from: this.port
              }).catch(() => {})
            } catch (err) { /* ignore */ }
          }
          continue
        }

        let commitSuccess = true
        const trade = {
          id: tradeId,
          bidId: order.type === 'BUY' ? order.id : resting.id,
          askId: order.type === 'BUY' ? resting.id : order.id,
          bidOwner: order.type === 'BUY' ? order.owner : resting.owner,
          askOwner: order.type === 'BUY' ? resting.owner : order.owner,
          price: tradePrice,
          quantity: finalQuantity,
          timestamp: Date.now()
        }

        if (resting.owner !== this.myAddress) {
          try {
            const parts = resting.owner.split(':')
            const targetPort = parseInt(parts[parts.length - 1], 10)
            
            AuditLogger.audit('sending_explicit_commit', { tradeId, targetOwner: resting.owner })
            const commitRes = await this.network.sendRequestToPeer(targetPort, {
              action: 'trade_executed',
              trade,
              from: this.port
            })
            
            if (!commitRes || (commitRes.status !== 'applied' && commitRes.status !== 'ok')) {
              throw new Error(commitRes ? commitRes.reason || 'not_applied' : 'no_response')
            }
            AuditLogger.audit('commit_success', { tradeId, targetOwner: resting.owner })
          } catch (err) {
            AuditLogger.audit('commit_failed', { tradeId, targetOwner: resting.owner, error: err.message })
            Logger.warn(`Failed to commit trade ${tradeId} on owner ${resting.owner}: ${err.message}`)
            commitSuccess = false
            
            try {
              const parts = resting.owner.split(':')
              const targetPort = parseInt(parts[parts.length - 1], 10)
              this.network.sendRequestToPeer(targetPort, {
                action: 'rollback_reservation',
                tradeId,
                from: this.port
              }).catch(() => {})
            } catch (e) { /* ignore */ }
          }
        }

        if (commitSuccess) {
          remainingQuantity -= finalQuantity
          this.orderbook.reduceOrder(resting.id, finalQuantity)
          trades.push(trade)

          AuditLogger.audit('match_execution', {
            tradeId,
            bidId: trade.bidId,
            askId: trade.askId,
            price: PriceScaler.fromScaled(trade.price),
            quantity: PriceScaler.fromScaled(trade.quantity)
          })

          await this.network.broadcastToAll({ action: 'trade_executed', trade, from: this.port })
        }
      }
    }

    if (remainingQuantity > 0) {
      const remainderOrder = {
        ...order,
        quantity: remainingQuantity
      }
      this.orderbook.insertOnly(remainderOrder)
      Logger.info(`Remainder in book: ${PriceScaler.displayPrice(remainingQuantity)} @ $${PriceScaler.displayPrice(order.price)}`)

      await this.network.broadcastToAll({ action: 'new_order', order: remainderOrder, from: this.port })
    }

    if (trades.length > 0) {
      Logger.info(`${trades.length} trade(s) executed.`)
    }
  }
}

module.exports = { MatchingEngine }
