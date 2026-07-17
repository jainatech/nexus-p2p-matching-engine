'use strict'

const { Logger, PriceScaler } = require('./utils')
const { AuditLogger } = require('./auditLogger')

class ProtocolHandler {
  constructor ({ port, orderbook, network, myAddress }) {
    this.port = port
    this.orderbook = orderbook
    this.network = network
    this.myAddress = myAddress || `127.0.0.1:${port}`
  }

  getHandler () {
    return (rid, key, payload, handler) => {
      this.handleRequest(rid, key, payload, handler)
    }
  }

  handleRequest (rid, key, payload, handler) {
    const action = payload && payload.action

    switch (action) {
      case 'ping':
        if (payload.from === this.port) {
          return handler.reply(null, {
            action: 'pong',
            from: this.port,
            stateHash: this.orderbook.getStateHash(),
            lastSequenceId: this.orderbook.lastSequenceId
          })
        }
        Logger.info(`Ping received from port ${payload.from} (rid: ${rid})`)
        handler.reply(null, {
          action: 'pong',
          from: this.port,
          stateHash: this.orderbook.getStateHash(),
          lastSequenceId: this.orderbook.lastSequenceId,
          timestamp: Date.now()
        })
        break

      case 'new_order': {
        if (payload.from === this.port) {
          return handler.reply(null, { status: 'self' })
        }

        const order = payload.order
        if (!order || !order.id) {
          return handler.reply(null, { status: 'invalid' })
        }

        const cached = this.orderbook.getResponse(`new_order:${order.id}`)
        if (cached) {
          return handler.reply(null, cached)
        }

        this.orderbook.insertOnly(order)

        Logger.info(
          `Received ${order.type} order: ${PriceScaler.displayPrice(order.quantity)} @ $${PriceScaler.displayPrice(order.price)} ` +
          `from peer :${payload.from} (id:${order.id.slice(0, 8)})`
        )

        const resp = { status: 'received' }
        this.orderbook.saveResponse(`new_order:${order.id}`, resp)
        handler.reply(null, resp)
        break
      }

      case 'reserve_order': {
        const { tradeId, orderId, quantity } = payload

        if (!tradeId || !orderId || !quantity) {
          return handler.reply(null, { approved: false, reason: 'invalid_parameters' })
        }

        const cached = this.orderbook.getResponse(`reserve_order:${tradeId}`)
        if (cached) {
          return handler.reply(null, cached)
        }

        AuditLogger.audit('inbound_reservation_request', {
          tradeId,
          orderId,
          quantity: PriceScaler.fromScaled(quantity)
        })

        const order = this.orderbook.getOrder(orderId)
        if (!order) {
          AuditLogger.audit('inbound_reservation_failed', { tradeId, orderId, reason: 'not_found' })
          const resp = { approved: false, reason: 'not_found' }
          this.orderbook.saveResponse(`reserve_order:${tradeId}`, resp)
          return handler.reply(null, resp)
        }

        if (order.owner !== this.myAddress) {
          AuditLogger.audit('inbound_reservation_failed', { tradeId, orderId, reason: 'not_owner' })
          const resp = { approved: false, reason: 'not_owner' }
          this.orderbook.saveResponse(`reserve_order:${tradeId}`, resp)
          return handler.reply(null, resp)
        }

        if (order.quantity < quantity) {
          AuditLogger.audit('inbound_reservation_failed', {
            tradeId,
            orderId,
            reason: 'insufficient_quantity',
            available: PriceScaler.fromScaled(order.quantity)
          })
          const resp = { approved: false, reason: 'insufficient_quantity', available: order.quantity }
          this.orderbook.saveResponse(`reserve_order:${tradeId}`, resp)
          return handler.reply(null, resp)
        }

        const reserved = this.orderbook.reserve(tradeId, orderId, quantity)
        if (!reserved) {
          AuditLogger.audit('inbound_reservation_failed', { tradeId, orderId, reason: 'reservation_failed' })
          const resp = { approved: false, reason: 'reservation_failed' }
          this.orderbook.saveResponse(`reserve_order:${tradeId}`, resp)
          return handler.reply(null, resp)
        }

        AuditLogger.audit('inbound_reservation_approved', {
          tradeId,
          orderId,
          quantity: PriceScaler.fromScaled(quantity)
        })

        const resp = { approved: true, quantity }
        this.orderbook.saveResponse(`reserve_order:${tradeId}`, resp)
        handler.reply(null, resp)
        break
      }

      case 'rollback_reservation': {
        const { tradeId } = payload
        if (!tradeId) {
          return handler.reply(null, { approved: false, reason: 'invalid_parameters' })
        }

        const cachedRollback = this.orderbook.getResponse(`rollback_reservation:${tradeId}`)
        if (cachedRollback) {
          return handler.reply(null, cachedRollback)
        }

        const cachedCommit = this.orderbook.getResponse(`trade_executed:${tradeId}`)
        if (cachedCommit) {
          return handler.reply(null, { status: 'applied' })
        }

        const rolledBack = this.orderbook.rollback(tradeId)
        const resp = { status: rolledBack ? 'rolled_back' : 'not_found' }
        this.orderbook.saveResponse(`rollback_reservation:${tradeId}`, resp)
        handler.reply(null, resp)
        break
      }

      case 'trade_executed': {
        if (payload.from === this.port) {
          return handler.reply(null, { status: 'self' })
        }

        const trade = payload.trade
        if (!trade || !trade.id) {
          return handler.reply(null, { status: 'invalid' })
        }

        const cached = this.orderbook.getResponse(`trade_executed:${trade.id}`)
        if (cached) {
          return handler.reply(null, cached)
        }

        const resCached = this.orderbook.getResponse(`reserve_order:${trade.id}`)
        if (resCached && !resCached.approved) {
          return handler.reply(null, { status: 'failed', reason: 'reservation_expired' })
        }

        const ownsTradeSide = trade.bidOwner === this.myAddress || trade.askOwner === this.myAddress
        if (ownsTradeSide && !this.orderbook.hasReservation(trade.id)) {
          return handler.reply(null, { status: 'failed', reason: 'reservation_not_found' })
        }

        AuditLogger.audit('inbound_trade_executed', {
          tradeId: trade.id,
          bidId: trade.bidId,
          askId: trade.askId,
          quantity: PriceScaler.fromScaled(trade.quantity),
          price: PriceScaler.fromScaled(trade.price)
        })

        if (ownsTradeSide) {
          this.orderbook.commit(trade.id)
        }

        if (trade.bidOwner !== this.myAddress) {
          this.orderbook.reduceOrder(trade.bidId, trade.quantity)
        }
        if (trade.askOwner !== this.myAddress) {
          this.orderbook.reduceOrder(trade.askId, trade.quantity)
        }

        const resp = { status: 'applied' }
        this.orderbook.saveResponse(`trade_executed:${trade.id}`, resp)
        handler.reply(null, resp)
        break
      }

      case 'sync_deltas': {
        const { sinceSequenceId } = payload
        if (sinceSequenceId === undefined) {
          return handler.reply(null, { status: 'invalid' })
        }
        const deltas = this.orderbook.getDeltas(sinceSequenceId)
        if (deltas === null) {
          handler.reply(null, { status: 'fallback_snapshot' })
        } else {
          handler.reply(null, { status: 'ok', type: 'deltas', deltas })
        }
        break
      }

      case 'sync_orderbook': {
        const snapshot = this.orderbook.getSnapshot()
        Logger.info(
          `Sync requested — sending ${snapshot.bids.length} bids, ${snapshot.asks.length} asks`
        )
        handler.reply(null, {
          status: 'ok',
          snapshot
        })
        break
      }

      default:
        Logger.warn(`Unknown action received: "${action}" (rid: ${rid})`)
        handler.reply(null, { error: 'unknown_action', action })
        break
    }
  }
}

module.exports = { ProtocolHandler }
