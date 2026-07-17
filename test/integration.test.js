'use strict'

const { expect } = require('chai')
const { Orderbook } = require('../src/orderbook')
const { ProtocolHandler } = require('../src/protocol')
const { MatchingEngine } = require('../src/engine')
const { PriceScaler, IdGenerator } = require('../src/utils')
const toScaled = PriceScaler.toScaled
const fromScaled = PriceScaler.fromScaled
const displayPrice = PriceScaler.displayPrice
const generateId = IdGenerator.generateId

// Helper to construct a test order object
function makeOrder (overrides = {}) {
  return {
    id: overrides.id || `order-${Math.random().toString(36).slice(2, 8)}`,
    type: overrides.type || 'BUY',
    price: overrides.price != null ? overrides.price : toScaled(100),
    quantity: overrides.quantity != null ? overrides.quantity : toScaled(5),
    owner: overrides.owner || '127.0.0.1:1337',
    timestamp: Date.now()
  }
}

describe('P2P Exchange Integration & Protocol Verification', function () {

  describe('Utils & Financial Precision Requirements', function () {
    it('should correctly scale floats to Satoshi-precision integers', function () {
      expect(toScaled(100.5)).to.equal(10050000000)
      expect(toScaled(0.00000001)).to.equal(1) // 1 Satoshi unit
    })

    it('should format scaled integers back to floats with 8 decimal points', function () {
      expect(fromScaled(10050000000)).to.equal('100.50000000')
      expect(fromScaled(1)).to.equal('0.00000001')
    })

    it('should strip trailing zeroes for display friendly output', function () {
      expect(displayPrice(10050000000)).to.equal('100.5')
      expect(displayPrice(100000000)).to.equal('1')
    })

    it('should generate valid UUID v4 strings for order and trade IDs', function () {
      const id = generateId()
      expect(id).to.be.a('string')
      expect(id).to.have.lengthOf(36)
      // Assert UUIDv4 shape using regex
      expect(id).to.match(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    })
  })

  describe('ProtocolHandler (Lock Authority RPCs)', function () {
    let orderbook, protocolHandler, mockHandler, lastReply

    beforeEach(function () {
      orderbook = new Orderbook()
      protocolHandler = new ProtocolHandler({ port: 1337, orderbook, network: {} })
      lastReply = null
      mockHandler = {
        reply: (err, data) => {
          lastReply = { err, data }
        }
      }
    })

    it('should reject reserve_order request if the order does not exist', function () {
      const payload = {
        action: 'reserve_order',
        tradeId: 'trade-1',
        orderId: 'non-existent',
        quantity: toScaled(5)
      }
      protocolHandler.handleRequest('rid-1', 'key', payload, mockHandler)

      expect(lastReply.data.approved).to.be.false
      expect(lastReply.data.reason).to.equal('not_found')
    })

    it('should reject reserve_order request if we do not own the order', function () {
      const remoteOrder = makeOrder({ owner: '127.0.0.1:1338' })
      orderbook.insertOnly(remoteOrder)

      const payload = {
        action: 'reserve_order',
        tradeId: 'trade-2',
        orderId: remoteOrder.id,
        quantity: toScaled(5)
      }
      protocolHandler.handleRequest('rid-2', 'key', payload, mockHandler)

      expect(lastReply.data.approved).to.be.false
      expect(lastReply.data.reason).to.equal('not_owner')
    })

    it('should reject reserve_order request if requested quantity exceeds available quantity', function () {
      const order = makeOrder({ owner: '127.0.0.1:1337', quantity: toScaled(5) })
      orderbook.insertOnly(order)

      const payload = {
        action: 'reserve_order',
        tradeId: 'trade-3',
        orderId: order.id,
        quantity: toScaled(10)
      }
      protocolHandler.handleRequest('rid-3', 'key', payload, mockHandler)

      expect(lastReply.data.approved).to.be.false
      expect(lastReply.data.reason).to.equal('insufficient_quantity')
    })

    it('should approve reserve_order and reduce order quantity if lock criteria matches', function () {
      const order = makeOrder({ owner: '127.0.0.1:1337', quantity: toScaled(5) })
      orderbook.insertOnly(order)

      const payload = {
        action: 'reserve_order',
        tradeId: 'trade-4',
        orderId: order.id,
        quantity: toScaled(3)
      }
      protocolHandler.handleRequest('rid-4', 'key', payload, mockHandler)

      expect(lastReply.data.approved).to.be.true
      expect(lastReply.data.quantity).to.equal(toScaled(3))

      // Order in book should be reduced to 2
      const updatedOrder = orderbook.getOrder(order.id)
      expect(updatedOrder.quantity).to.equal(toScaled(2))
    })

    it('should prevent double-reduction in trade_executed handler for own orders', function () {
      const order = makeOrder({ owner: '127.0.0.1:1337', quantity: toScaled(10) })
      orderbook.insertOnly(order)
      orderbook.reserve('trade-own-1', order.id, toScaled(5))

      const payload = {
        action: 'trade_executed',
        trade: {
          id: 'trade-own-1',
          bidId: order.id,
          askId: 'remote-1',
          bidOwner: '127.0.0.1:1337',
          askOwner: '127.0.0.1:1338',
          quantity: toScaled(5),
          price: toScaled(100)
        }
      }
      protocolHandler.handleRequest('rid-5', 'key', payload, mockHandler)

      expect(lastReply.data.status).to.equal('applied')
      // Quantity should still be the post-reservation 5, not double-reduced to 0.
      const checked = orderbook.getOrder(order.id)
      expect(checked.quantity).to.equal(toScaled(5))
    })

    it('should reject trade_executed for an owned order without an active reservation', function () {
      const order = makeOrder({ owner: '127.0.0.1:1337', quantity: toScaled(10) })
      orderbook.insertOnly(order)

      const payload = {
        action: 'trade_executed',
        trade: {
          id: 'trade-missing-reservation',
          bidId: order.id,
          askId: 'remote-1',
          bidOwner: '127.0.0.1:1337',
          askOwner: '127.0.0.1:1338',
          quantity: toScaled(5),
          price: toScaled(100)
        }
      }

      protocolHandler.handleRequest('rid-missing-reservation', 'key', payload, mockHandler)

      expect(lastReply.data.status).to.equal('failed')
      expect(lastReply.data.reason).to.equal('reservation_not_found')
      expect(orderbook.getOrder(order.id).quantity).to.equal(toScaled(10))
    })

    it('should return cached response on duplicate new_order request', function () {
      const order = makeOrder({ id: 'order-dup', owner: '127.0.0.1:1338' })
      const payload = {
        action: 'new_order',
        order,
        from: 1338
      }
      
      protocolHandler.handleRequest('rid-no-1', 'key', payload, mockHandler)
      expect(lastReply.data.status).to.equal('received')
      expect(orderbook.bids).to.have.lengthOf(1)

      protocolHandler.handleRequest('rid-no-2', 'key', payload, mockHandler)
      expect(lastReply.data.status).to.equal('received')
      expect(orderbook.bids).to.have.lengthOf(1)
    })

    it('should return cached response on duplicate reserve_order request', function () {
      const order = makeOrder({ id: 'order-res-dup', owner: '127.0.0.1:1337', quantity: toScaled(10) })
      orderbook.insertOnly(order)

      const payload = {
        action: 'reserve_order',
        tradeId: 'trade-dup',
        orderId: order.id,
        quantity: toScaled(3)
      }

      protocolHandler.handleRequest('rid-ro-1', 'key', payload, mockHandler)
      expect(lastReply.data.approved).to.be.true
      expect(lastReply.data.quantity).to.equal(toScaled(3))
      expect(orderbook.getOrder(order.id).quantity).to.equal(toScaled(7))

      protocolHandler.handleRequest('rid-ro-2', 'key', payload, mockHandler)
      expect(lastReply.data.approved).to.be.true
      expect(lastReply.data.quantity).to.equal(toScaled(3))
      expect(orderbook.getOrder(order.id).quantity).to.equal(toScaled(7))
    })

    it('should return cached response on duplicate rollback_reservation request', function () {
      const order = makeOrder({ id: 'order-roll-dup', owner: '127.0.0.1:1337', quantity: toScaled(10) })
      orderbook.insertOnly(order)
      orderbook.reserve('trade-roll-dup', order.id, toScaled(4))
      expect(orderbook.getOrder(order.id).quantity).to.equal(toScaled(6))

      const payload = {
        action: 'rollback_reservation',
        tradeId: 'trade-roll-dup'
      }

      protocolHandler.handleRequest('rid-roll-1', 'key', payload, mockHandler)
      expect(lastReply.data.status).to.equal('rolled_back')
      expect(orderbook.getOrder(order.id).quantity).to.equal(toScaled(10))

      protocolHandler.handleRequest('rid-roll-2', 'key', payload, mockHandler)
      expect(lastReply.data.status).to.equal('rolled_back')
      expect(orderbook.getOrder(order.id).quantity).to.equal(toScaled(10))
    })

    it('should return cached response on duplicate trade_executed request for remote orders', function () {
      const order = makeOrder({ id: 'order-exec-dup', owner: '127.0.0.1:1338', quantity: toScaled(10) })
      orderbook.insertOnly(order)

      const payload = {
        action: 'trade_executed',
        trade: {
          id: 'trade-exec-dup',
          bidId: 'some-bid',
          askId: order.id,
          bidOwner: '127.0.0.1:1339',
          askOwner: '127.0.0.1:1338',
          quantity: toScaled(4),
          price: toScaled(100)
        }
      }

      protocolHandler.handleRequest('rid-exec-1', 'key', payload, mockHandler)
      expect(lastReply.data.status).to.equal('applied')
      expect(orderbook.getOrder(order.id).quantity).to.equal(toScaled(6))

      protocolHandler.handleRequest('rid-exec-2', 'key', payload, mockHandler)
      expect(lastReply.data.status).to.equal('applied')
      expect(orderbook.getOrder(order.id).quantity).to.equal(toScaled(6))
    })

    it('should reject trade_executed request if the reservation has rolled back/expired', function () {
      const order = makeOrder({ id: 'order-expired-dup', owner: '127.0.0.1:1337', quantity: toScaled(10) })
      orderbook.insertOnly(order)

      // 1. Reserve order
      protocolHandler.handleRequest('rid-ro', 'key', {
        action: 'reserve_order',
        tradeId: 'trade-expired-dup',
        orderId: order.id,
        quantity: toScaled(4)
      }, mockHandler)

      // 2. Explicitly rollback
      protocolHandler.handleRequest('rid-roll', 'key', {
        action: 'rollback_reservation',
        tradeId: 'trade-expired-dup'
      }, mockHandler)

      // 3. Attempt trade commit (should fail)
      protocolHandler.handleRequest('rid-commit', 'key', {
        action: 'trade_executed',
        trade: {
          id: 'trade-expired-dup',
          bidId: 'some-bid',
          askId: order.id,
          bidOwner: '127.0.0.1:1339',
          askOwner: '127.0.0.1:1337',
          quantity: toScaled(4),
          price: toScaled(100)
        }
      }, mockHandler)

      expect(lastReply.data.status).to.equal('failed')
      expect(lastReply.data.reason).to.equal('reservation_expired')
    })
  })

  describe('MatchingEngine (Order Serialization & Distributed Matches)', function () {
    let orderbook, matchingEngine, mockNetwork, broadcastedActions, targetRequests

    beforeEach(function () {
      orderbook = new Orderbook()
      broadcastedActions = []
      targetRequests = []

      mockNetwork = {
        broadcastToAll: (payload) => {
          broadcastedActions.push(payload)
          return Promise.resolve()
        },
        sendRequestToPeer: (port, payload) => {
          targetRequests.push({ port, payload })
          if (payload.action === 'reserve_order') {
            return Promise.resolve({ approved: true, quantity: payload.quantity })
          }
          return Promise.resolve({ status: 'ok' })
        }
      }

      matchingEngine = new MatchingEngine({
        orderbook,
        network: mockNetwork,
        port: 1337
      })
    })

    it('should process submitOrder calls sequentially (queue verification)', async function () {
      const executions = []

      // Override processOrder to trace sequence timings
      const originalProcess = matchingEngine._processOrder
      matchingEngine._processOrder = async (order) => {
        executions.push(`start-${order.id}`)
        // Artificially yield event loop to verify sequence locking
        await new Promise(resolve => setTimeout(resolve, 50))
        executions.push(`end-${order.id}`)
      }

      const order1 = makeOrder({ id: '1' })
      const order2 = makeOrder({ id: '2' })

      // Dispatch concurrently
      const p1 = matchingEngine.submitOrder(order1)
      const p2 = matchingEngine.submitOrder(order2)

      await Promise.all([p1, p2])

      // Confirm order 1 ended before order 2 started
      expect(executions).to.deep.equal([
        'start-1',
        'end-1',
        'start-2',
        'end-2'
      ])

      matchingEngine._processOrder = originalProcess // restore
    })

    it('should complete local matches synchronously without sending reservation RPCs', async function () {
      // Set up resting local ask
      const localAsk = makeOrder({ id: 'ask-1', type: 'SELL', owner: '127.0.0.1:1337', quantity: toScaled(5) })
      orderbook.insertOnly(localAsk)

      const localBid = makeOrder({ id: 'bid-1', type: 'BUY', owner: '127.0.0.1:1338', quantity: toScaled(5) })
      await matchingEngine.submitOrder(localBid)

      // Verify no direct reservation requests were sent to the network
      expect(targetRequests).to.have.lengthOf(0)

      // Verify local book is correctly updated (resting order consumed)
      expect(orderbook.asks).to.have.lengthOf(0)

      // Verify trade execution was broadcasted
      expect(broadcastedActions).to.have.lengthOf(1)
      expect(broadcastedActions[0].action).to.equal('trade_executed')
      expect(broadcastedActions[0].trade.askId).to.equal('ask-1')
    })

    it('should prevent self-matching by cancelling the incoming order (Self-Match Prevention)', async function () {
      // Set up resting local ask
      const restingAsk = makeOrder({ id: 'ask-1', type: 'SELL', owner: '127.0.0.1:1337', quantity: toScaled(5) })
      orderbook.insertOnly(restingAsk)

      // Submit an incoming bid from the SAME owner
      const incomingBid = makeOrder({ id: 'bid-1', type: 'BUY', owner: '127.0.0.1:1337', quantity: toScaled(5) })
      await matchingEngine.submitOrder(incomingBid)

      // Verify no trade execution broadcast was sent
      expect(broadcastedActions.filter(a => a.action === 'trade_executed')).to.have.lengthOf(0)

      // Verify resting order is still in the book with full quantity
      expect(orderbook.asks).to.have.lengthOf(1)
      expect(orderbook.asks[0].quantity).to.equal(toScaled(5))

      // Verify incoming bid order was cancelled and NOT inserted into the book
      expect(orderbook.bids).to.have.lengthOf(0)
    })

    it('should execute remote matches using reservation request and trade execution broadcast', async function () {
      // Set up resting remote ask (owned by Peer 1338)
      const remoteAsk = makeOrder({ id: 'ask-remote', type: 'SELL', owner: '127.0.0.1:1338', quantity: toScaled(5) })
      orderbook.insertOnly(remoteAsk)

      const localBid = makeOrder({ id: 'bid-1', type: 'BUY', owner: '127.0.0.1:1337', quantity: toScaled(5) })
      await matchingEngine.submitOrder(localBid)

      // Assert reserve_order RPC request parameters
      expect(targetRequests).to.have.lengthOf(2)
      expect(targetRequests[0].port).to.equal(1338)
      expect(targetRequests[0].payload.action).to.equal('reserve_order')
      expect(targetRequests[0].payload.orderId).to.equal('ask-remote')

      // Assert direct commit trade_executed RPC request parameters
      expect(targetRequests[1].port).to.equal(1338)
      expect(targetRequests[1].payload.action).to.equal('trade_executed')
      expect(targetRequests[1].payload.trade.askId).to.equal('ask-remote')

      // Assert trade was broadcasted to network
      expect(broadcastedActions).to.have.lengthOf(1)
      expect(broadcastedActions[0].action).to.equal('trade_executed')
      expect(broadcastedActions[0].trade.askId).to.equal('ask-remote')

      // Assert local orderbook prunes the matched remote order
      expect(orderbook.asks).to.have.lengthOf(0)
    })

    it('should remove remote order from local book if reservation request is rejected', async function () {
      // Configure network mock to reject reservation
      mockNetwork.sendRequestToPeer = () => Promise.resolve({ approved: false, reason: 'stale' })

      const remoteAsk = makeOrder({ id: 'ask-remote', type: 'SELL', owner: '127.0.0.1:1338', quantity: toScaled(5) })
      orderbook.insertOnly(remoteAsk)

      const localBid = makeOrder({ id: 'bid-1', type: 'BUY', owner: '127.0.0.1:1337', quantity: toScaled(5) })
      await matchingEngine.submitOrder(localBid)

      // Confirm stale ask was pruned from local book
      expect(orderbook.asks).to.have.lengthOf(0)

      // No trade executed or broadcasted
      expect(broadcastedActions).to.have.lengthOf(1)
      expect(broadcastedActions[0].action).to.equal('new_order') // Only the unmatched remainder is broadcasted
    })

    it('should remove remote order from local book if reservation request fails (network error)', async function () {
      // Configure network mock to throw connection error
      mockNetwork.sendRequestToPeer = () => Promise.reject(new Error('Connection timeout'))

      const remoteAsk = makeOrder({ id: 'ask-remote', type: 'SELL', owner: '127.0.0.1:1338', quantity: toScaled(5) })
      orderbook.insertOnly(remoteAsk)

      const localBid = makeOrder({ id: 'bid-1', type: 'BUY', owner: '127.0.0.1:1337', quantity: toScaled(5) })
      await matchingEngine.submitOrder(localBid)

      // Confirm stale ask was pruned from local book to keep it clean
      expect(orderbook.asks).to.have.lengthOf(0)

      // Remainder order broadcasted
      expect(broadcastedActions).to.have.lengthOf(1)
      expect(broadcastedActions[0].action).to.equal('new_order')
    })
  })

  describe('Concurrency & Resiliency Features', function () {
    let orderbook

    beforeEach(function () {
      orderbook = new Orderbook()
    })

    it('should rollback reservation and restore quantity after 3 seconds', async function () {
      this.timeout(5000)
      const order = makeOrder({ id: 'order-1', owner: '127.0.0.1:1337', quantity: toScaled(10) })
      orderbook.insertOnly(order)

      // Reserve 4 units
      const reserved = orderbook.reserve('trade-1', 'order-1', toScaled(4))
      expect(reserved).to.be.true
      expect(orderbook.getOrder('order-1').quantity).to.equal(toScaled(6))

      // Wait 3.1 seconds for timeout
      await new Promise(resolve => setTimeout(resolve, 3100))

      // Verify rollback occurred and quantity is back to 10
      const restored = orderbook.getOrder('order-1')
      expect(restored.quantity).to.equal(toScaled(10))
    })

    it('should clear timeout and keep quantity reduced when committed', async function () {
      const order = makeOrder({ id: 'order-1', owner: '127.0.0.1:1337', quantity: toScaled(10) })
      orderbook.insertOnly(order)

      // Reserve 4 units
      orderbook.reserve('trade-1', 'order-1', toScaled(4))
      expect(orderbook.getOrder('order-1').quantity).to.equal(toScaled(6))

      // Commit reservation
      const committed = orderbook.commit('trade-1')
      expect(committed).to.be.true

      // Wait 3.1 seconds to verify NO rollback happens
      await new Promise(resolve => setTimeout(resolve, 3100))

      // Verify quantity is still 6
      expect(orderbook.getOrder('order-1').quantity).to.equal(toScaled(6))
    })

    it('should verify state hashes align for identical books and mismatch for different ones', function () {
      const orderbook2 = new Orderbook()

      const o1 = makeOrder({ id: 'o-1', price: toScaled(100), quantity: toScaled(5) })
      const o2 = makeOrder({ id: 'o-2', price: toScaled(95), quantity: toScaled(10) })

      orderbook.insertOnly(o1)
      orderbook.insertOnly(o2)

      orderbook2.insertOnly(o1)
      orderbook2.insertOnly(o2)

      // Hashes should be identical
      expect(orderbook.getStateHash()).to.equal(orderbook2.getStateHash())

      // Modify one book
      orderbook2.reduceOrder('o-1', toScaled(2))
      expect(orderbook.getStateHash()).to.not.equal(orderbook2.getStateHash())
    })

    it('should track transaction logs and support delta synchronization', function () {
      const o1 = makeOrder({ id: 'o-1', price: toScaled(100), quantity: toScaled(5) })
      const o2 = makeOrder({ id: 'o-2', price: toScaled(95), quantity: toScaled(10) })

      orderbook.insertOnly(o1)
      orderbook.insertOnly(o2)
      orderbook.reduceOrder('o-1', toScaled(2))
      orderbook.removeOrder('o-2')

      // Should have 4 logs
      expect(orderbook.transactionHistory).to.have.lengthOf(4)
      expect(orderbook.lastSequenceId).to.equal(4)

      const deltas = orderbook.getDeltas(2) // since sequence 2 (i.e. sequences 3 and 4)
      expect(deltas).to.have.lengthOf(2)
      expect(deltas[0].action).to.equal('reduce')
      expect(deltas[1].action).to.equal('remove')

      // Sync to empty book using deltas
      const targetBook = new Orderbook()
      // Initial state sync (e.g. sequence 2 snapshot equivalent)
      const initialO1 = { ...o1, quantity: toScaled(5) }
      const initialO2 = { ...o2, quantity: toScaled(10) }
      targetBook.insertOnly(initialO1)
      targetBook.insertOnly(initialO2)
      targetBook.lastSequenceId = 2

      // Apply deltas 3 and 4
      for (const delta of deltas) {
        targetBook.applyDeltaDirect(delta)
      }

      // Verify books are in sync
      expect(targetBook.lastSequenceId).to.equal(4)
      expect(targetBook.getStateHash()).to.equal(orderbook.getStateHash())
    })

    it('should fallback to full sync when delta request sequence is too old', function () {
      const o1 = makeOrder({ id: 'o-1' })
      orderbook.insertOnly(o1)

      // We prune older history in our implementation (bounded at 1000 items)
      // For this test, we can simulate an empty/pruned history
      orderbook.transactionHistory = []

      const deltas = orderbook.getDeltas(0)
      expect(deltas).to.be.null // should trigger fallback snapshot sync
    })

    it('should prune orders belonging to offline peers but keep online ones', function () {
      const myAddress = '127.0.0.1:1337'
      const peerAddress = '127.0.0.1:1338'
      const offlineAddress = '127.0.0.1:1339'

      const myOrder = makeOrder({ id: 'my-1', owner: myAddress })
      const peerOrder = makeOrder({ id: 'peer-1', owner: peerAddress })
      const offlineOrder = makeOrder({ id: 'offline-1', owner: offlineAddress })

      orderbook.insertOnly(myOrder)
      orderbook.insertOnly(peerOrder)
      orderbook.insertOnly(offlineOrder)

      expect(orderbook.bids).to.have.lengthOf(3)

      // Simulate a lookup returning active peers: ['127.0.0.1:1338']
      const activePeers = [peerAddress]
      const activeOwners = new Set(activePeers)
      activeOwners.add(myAddress)

      // run custom pruning logic
      const allBids = [...orderbook.bids]
      for (const bid of allBids) {
        if (!activeOwners.has(bid.owner)) {
          orderbook.removeOrder(bid.id)
        }
      }

      // Verify offline order was pruned, others kept
      expect(orderbook.getOrder('my-1')).to.not.be.null
      expect(orderbook.getOrder('peer-1')).to.not.be.null
      expect(orderbook.getOrder('offline-1')).to.be.null
    })
  })
})
