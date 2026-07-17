'use strict'

const { expect } = require('chai')
const { Orderbook } = require('../src/orderbook')
const { MatchingEngine } = require('../src/engine')
const { PriceScaler } = require('../src/utils')
const toScaled = PriceScaler.toScaled

// Helper: create a minimal order object
function makeOrder (overrides = {}) {
  return {
    id: overrides.id || `test-${Math.random().toString(36).slice(2, 8)}`,
    type: overrides.type || 'BUY',
    price: overrides.price != null ? overrides.price : toScaled(100),
    quantity: overrides.quantity != null ? overrides.quantity : toScaled(5),
    owner: overrides.owner || 'test-peer',
    timestamp: Date.now()
  }
}

describe('Orderbook & Matching', function () {
  let ob, matchingEngine, mockNetwork, broadcastedActions

  beforeEach(function () {
    ob = new Orderbook()
    broadcastedActions = []
    mockNetwork = {
      broadcastToAll: (payload) => {
        broadcastedActions.push(payload)
        return Promise.resolve()
      },
      sendRequestToPeer: (port, payload) => {
        if (payload.action === 'reserve_order') {
          return Promise.resolve({ approved: true, quantity: payload.quantity })
        }
        return Promise.resolve({ status: 'ok' })
      }
    }
    matchingEngine = new MatchingEngine({
      orderbook: ob,
      network: mockNetwork,
      port: 1337,
      myAddress: '127.0.0.1:1337'
    })
  })

  it('should sort bids in descending order (highest price first)', function () {
    ob.insertOnly(makeOrder({ id: 'b1', type: 'BUY', price: toScaled(90) }))
    ob.insertOnly(makeOrder({ id: 'b2', type: 'BUY', price: toScaled(110) }))
    ob.insertOnly(makeOrder({ id: 'b3', type: 'BUY', price: toScaled(100) }))

    expect(ob.bids).to.have.length(3)
    expect(ob.bids[0].price).to.equal(toScaled(110))
    expect(ob.bids[1].price).to.equal(toScaled(100))
    expect(ob.bids[2].price).to.equal(toScaled(90))
  })

  it('should sort asks in ascending order (lowest price first)', function () {
    ob.insertOnly(makeOrder({ id: 'a1', type: 'SELL', price: toScaled(105) }))
    ob.insertOnly(makeOrder({ id: 'a2', type: 'SELL', price: toScaled(95) }))
    ob.insertOnly(makeOrder({ id: 'a3', type: 'SELL', price: toScaled(100) }))

    expect(ob.asks).to.have.length(3)
    expect(ob.asks[0].price).to.equal(toScaled(95))
    expect(ob.asks[1].price).to.equal(toScaled(100))
    expect(ob.asks[2].price).to.equal(toScaled(105))
  })

  it('should execute an exact match (same price, same quantity)', async function () {
    // Note: We use different owners to avoid self-match prevention cancelation!
    await matchingEngine.submitOrder(makeOrder({ id: 'sell1', type: 'SELL', price: toScaled(100), quantity: toScaled(5), owner: '127.0.0.1:1338' }))
    await matchingEngine.submitOrder(makeOrder({ id: 'buy1', type: 'BUY', price: toScaled(100), quantity: toScaled(5), owner: '127.0.0.1:1337' }))

    const trades = broadcastedActions.filter(a => a.action === 'trade_executed').map(a => a.trade)
    expect(trades).to.have.length(1)
    expect(trades[0].bidId).to.equal('buy1')
    expect(trades[0].askId).to.equal('sell1')
    expect(trades[0].price).to.equal(toScaled(100))
    expect(trades[0].quantity).to.equal(toScaled(5))

    // Both orders should be fully consumed
    expect(ob.bids).to.have.length(0)
    expect(ob.asks).to.have.length(0)
  })

  it('should handle partial fills (remainder stays in book)', async function () {
    await matchingEngine.submitOrder(makeOrder({ id: 'sell1', type: 'SELL', price: toScaled(100), quantity: toScaled(3), owner: '127.0.0.1:1338' }))
    await matchingEngine.submitOrder(makeOrder({ id: 'buy1', type: 'BUY', price: toScaled(100), quantity: toScaled(10), owner: '127.0.0.1:1337' }))

    const trades = broadcastedActions.filter(a => a.action === 'trade_executed').map(a => a.trade)
    expect(trades).to.have.length(1)
    expect(trades[0].quantity).to.equal(toScaled(3))

    // The sell should be fully consumed
    expect(ob.asks).to.have.length(0)

    // The buy should have 7 remaining in bids
    expect(ob.bids).to.have.length(1)
    expect(ob.bids[0].id).to.equal('buy1')
    expect(ob.bids[0].quantity).to.equal(toScaled(7))
  })

  it('should not match when buy price < sell price', async function () {
    await matchingEngine.submitOrder(makeOrder({ id: 'sell1', type: 'SELL', price: toScaled(100), quantity: toScaled(5), owner: '127.0.0.1:1338' }))
    await matchingEngine.submitOrder(makeOrder({ id: 'buy1', type: 'BUY', price: toScaled(90), quantity: toScaled(5), owner: '127.0.0.1:1337' }))

    const trades = broadcastedActions.filter(a => a.action === 'trade_executed').map(a => a.trade)
    expect(trades).to.have.length(0)
    expect(ob.bids).to.have.length(1)
    expect(ob.asks).to.have.length(1)
  })

  it('should cascade through multiple matching orders', async function () {
    // Three sell orders at different prices
    await matchingEngine.submitOrder(makeOrder({ id: 's1', type: 'SELL', price: toScaled(95), quantity: toScaled(5), owner: '127.0.0.1:1338' }))
    await matchingEngine.submitOrder(makeOrder({ id: 's2', type: 'SELL', price: toScaled(98), quantity: toScaled(8), owner: '127.0.0.1:1338' }))
    await matchingEngine.submitOrder(makeOrder({ id: 's3', type: 'SELL', price: toScaled(100), quantity: toScaled(10), owner: '127.0.0.1:1338' }))

    // One large buy that should eat through all three sells
    await matchingEngine.submitOrder(makeOrder({ id: 'b1', type: 'BUY', price: toScaled(100), quantity: toScaled(20), owner: '127.0.0.1:1337' }))

    const trades = broadcastedActions.filter(a => a.action === 'trade_executed').map(a => a.trade)
    expect(trades).to.have.length(3)

    // First trade: buy eats s1 (5 @ $95)
    expect(trades[0].askId).to.equal('s1')
    expect(trades[0].price).to.equal(toScaled(95))
    expect(trades[0].quantity).to.equal(toScaled(5))

    // Second trade: buy eats s2 (8 @ $98)
    expect(trades[1].askId).to.equal('s2')
    expect(trades[1].price).to.equal(toScaled(98))
    expect(trades[1].quantity).to.equal(toScaled(8))

    // Third trade: buy eats s3 (7 @ $100, partial fill since only 7 left of buy)
    expect(trades[2].askId).to.equal('s3')
    expect(trades[2].price).to.equal(toScaled(100))
    expect(trades[2].quantity).to.equal(toScaled(7))

    // All sells consumed, s3 has 3 remaining
    expect(ob.bids).to.have.length(0)
    expect(ob.asks).to.have.length(1)
    expect(ob.asks[0].quantity).to.equal(toScaled(3))
  })

  it('should maintain precision with scaled integer arithmetic', async function () {
    const price3 = toScaled(0.3)  // 30_000_000

    await matchingEngine.submitOrder(makeOrder({ id: 's1', type: 'SELL', price: price3, quantity: toScaled(1), owner: '127.0.0.1:1338' }))
    await matchingEngine.submitOrder(makeOrder({ id: 'b1', type: 'BUY', price: price3, quantity: toScaled(1), owner: '127.0.0.1:1337' }))

    const trades = broadcastedActions.filter(a => a.action === 'trade_executed').map(a => a.trade)
    expect(trades).to.have.length(1)
    expect(trades[0].price).to.equal(price3)
    expect(ob.bids).to.have.length(0)
    expect(ob.asks).to.have.length(0)
  })

  it('should remove an order by ID', function () {
    ob.insertOnly(makeOrder({ id: 'sell1', type: 'SELL', price: toScaled(200), quantity: toScaled(10) }))
    ob.insertOnly(makeOrder({ id: 'buy1', type: 'BUY', price: toScaled(50), quantity: toScaled(10) }))

    expect(ob.asks).to.have.length(1)
    expect(ob.bids).to.have.length(1)

    // Remove the sell
    const removed = ob.removeOrder('sell1')
    expect(removed).to.be.true
    expect(ob.asks).to.have.length(0)

    // Remove the buy
    const removed2 = ob.removeOrder('buy1')
    expect(removed2).to.be.true
    expect(ob.bids).to.have.length(0)

    // Removing a non-existent order returns false
    const removed3 = ob.removeOrder('nonexistent')
    expect(removed3).to.be.false
  })

  it('should snapshot and restore orderbook state', function () {
    ob.insertOnly(makeOrder({ id: 's1', type: 'SELL', price: toScaled(200), quantity: toScaled(5) }))
    ob.insertOnly(makeOrder({ id: 'b1', type: 'BUY', price: toScaled(50), quantity: toScaled(3) }))

    const snapshot = ob.getSnapshot()

    // Create a new orderbook and load the snapshot
    const ob2 = new Orderbook()
    ob2.loadSnapshot(snapshot)

    expect(ob2.bids).to.have.length(1)
    expect(ob2.asks).to.have.length(1)
    expect(ob2.bids[0].id).to.equal('b1')
    expect(ob2.asks[0].id).to.equal('s1')

    // Verify it's a deep copy (modifying one doesn't affect the other)
    ob2.bids[0].quantity = 999
    expect(ob.bids[0].quantity).to.equal(toScaled(3))
  })

  it('should reduce order quantity and remove when depleted', function () {
    ob.insertOnly(makeOrder({ id: 's1', type: 'SELL', price: toScaled(200), quantity: toScaled(10) }))

    // Reduce by 3
    ob.reduceOrder('s1', toScaled(3))
    expect(ob.asks[0].quantity).to.equal(toScaled(7))

    // Reduce to zero — should remove
    ob.reduceOrder('s1', toScaled(7))
    expect(ob.asks).to.have.length(0)
  })

  it('should return correct matching orders without modifying book', function () {
    ob.insertOnly(makeOrder({ id: 's1', type: 'SELL', price: toScaled(95), quantity: toScaled(5) }))
    ob.insertOnly(makeOrder({ id: 's2', type: 'SELL', price: toScaled(100), quantity: toScaled(10) }))
    ob.insertOnly(makeOrder({ id: 's3', type: 'SELL', price: toScaled(105), quantity: toScaled(15) }))

    const buyOrder = makeOrder({ type: 'BUY', price: toScaled(100), quantity: toScaled(20) })
    const matches = ob.getMatchingOrders(buyOrder)

    // Should match s1 and s2 (price <= 100), but not s3 (price > 100)
    expect(matches).to.have.length(2)
    expect(matches[0].id).to.equal('s1')
    expect(matches[1].id).to.equal('s2')

    // Verify orderbook asks are unchanged
    expect(ob.asks).to.have.length(3)
    expect(ob.asks[0].quantity).to.equal(toScaled(5))
  })
})
