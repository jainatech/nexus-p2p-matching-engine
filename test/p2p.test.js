'use strict'

const { expect } = require('chai')
const { PriceScaler, IdGenerator } = require('../src/utils')
const {
  startGrapes,
  stopGrapes,
  createPeer,
  waitForConvergence,
  waitUntil,
  sleep,
  isGrapeInstalled
} = require('./p2p-helpers')

const toScaled = PriceScaler.toScaled

function makeOrder (overrides = {}) {
  return {
    id: overrides.id || IdGenerator.generateId(),
    type: overrides.type || 'BUY',
    price: overrides.price != null ? overrides.price : toScaled(100),
    quantity: overrides.quantity != null ? overrides.quantity : toScaled(5),
    owner: overrides.owner, // will be set by the peer's myAddress
    timestamp: Date.now()
  }
}

describe('Real P2P Integration (Grape + Grenache)', function () {
  this.timeout(60000)

  const peers = []

  before(async function () {
    this.timeout(20000)
    if (!isGrapeInstalled()) {
      console.warn('\n======================================================')
      console.warn('  [WARN] Grape is not installed globally.')
      console.warn('  Skipping the Grape/Grenache real P2P test suite.')
      console.warn('  To run this suite, please install it globally:')
      console.warn('    npm install -g grenache-grape')
      console.warn('======================================================\n')
      this.skip()
    }
    await startGrapes()
  })

  after(function () {
    for (const p of peers) {
      try { p.stop() } catch (e) { /* ignore */ }
    }
    peers.length = 0
    stopGrapes()
  })

  // Clean up peers between describe blocks
  function stopAllPeers () {
    for (const p of peers) {
      try { p.stop() } catch (e) { /* ignore */ }
    }
    peers.length = 0
  }

  describe('Order broadcast', function () {
    let peerA, peerB

    before(async function () {
      this.timeout(15000)
      stopAllPeers()

      peerA = createPeer(10337)
      peerB = createPeer(10338)
      peers.push(peerA, peerB)

      // Wait for announce cycles to register both peers in the DHT
      await sleep(4000)
    })

    after(function () {
      stopAllPeers()
    })

    it('should distribute a new order from Peer A to Peer B over real Grenache', async function () {
      const order = makeOrder({
        type: 'BUY',
        price: toScaled(100),
        quantity: toScaled(5),
        owner: peerA.myAddress
      })

      await peerA.matchingEngine.submitOrder(order)

      // Wait for the broadcast to propagate to Peer B
      const found = await waitUntil(() => {
        return peerB.orderbook.getOrder(order.id) !== null
      }, 8000)

      expect(found).to.be.true
      const receivedOrder = peerB.orderbook.getOrder(order.id)
      expect(receivedOrder).to.not.be.null
      expect(receivedOrder.price).to.equal(toScaled(100))
      expect(receivedOrder.quantity).to.equal(toScaled(5))
      expect(receivedOrder.type).to.equal('BUY')
    })
  })

  describe('Cross-peer matching (reserve → trade_executed)', function () {
    let peerA, peerB

    before(async function () {
      this.timeout(15000)
      stopAllPeers()

      peerA = createPeer(10339)
      peerB = createPeer(10340)
      peers.push(peerA, peerB)

      await sleep(4000)
    })

    after(function () {
      stopAllPeers()
    })

    it('should execute a full match across two peers via real Grenache RPC', async function () {
      // Peer A places a SELL order
      const sellOrder = makeOrder({
        type: 'SELL',
        price: toScaled(100),
        quantity: toScaled(5),
        owner: peerA.myAddress
      })
      await peerA.matchingEngine.submitOrder(sellOrder)

      // Wait for Peer B to receive it
      const sellArrived = await waitUntil(() => {
        return peerB.orderbook.getOrder(sellOrder.id) !== null
      }, 8000)
      expect(sellArrived).to.be.true

      // Peer B places a matching BUY order
      const buyOrder = makeOrder({
        type: 'BUY',
        price: toScaled(100),
        quantity: toScaled(5),
        owner: peerB.myAddress
      })
      await peerB.matchingEngine.submitOrder(buyOrder)

      // Both books should converge to empty (fully matched)
      const converged = await waitForConvergence([peerA, peerB], 8000)
      expect(converged).to.be.true

      expect(peerA.orderbook.bids).to.have.lengthOf(0)
      expect(peerA.orderbook.asks).to.have.lengthOf(0)
      expect(peerB.orderbook.bids).to.have.lengthOf(0)
      expect(peerB.orderbook.asks).to.have.lengthOf(0)
    })
  })

  describe('Partial fill across peers', function () {
    let peerA, peerB

    before(async function () {
      this.timeout(15000)
      stopAllPeers()

      peerA = createPeer(10341)
      peerB = createPeer(10342)
      peers.push(peerA, peerB)

      await sleep(4000)
    })

    after(function () {
      stopAllPeers()
    })

    it('should partially fill a resting order and leave the remainder', async function () {
      // Peer A places a SELL 10 @ $50
      const sellOrder = makeOrder({
        type: 'SELL',
        price: toScaled(50),
        quantity: toScaled(10),
        owner: peerA.myAddress
      })
      await peerA.matchingEngine.submitOrder(sellOrder)

      // Wait for Peer B to receive it
      const sellArrived = await waitUntil(() => {
        return peerB.orderbook.getOrder(sellOrder.id) !== null
      }, 8000)
      expect(sellArrived).to.be.true

      // Peer B places a BUY 4 @ $50 (partial match)
      const buyOrder = makeOrder({
        type: 'BUY',
        price: toScaled(50),
        quantity: toScaled(4),
        owner: peerB.myAddress
      })
      await peerB.matchingEngine.submitOrder(buyOrder)

      // Wait for convergence
      const converged = await waitForConvergence([peerA, peerB], 8000)
      expect(converged).to.be.true

      // Both books should have no bids and one ask with quantity 6
      expect(peerA.orderbook.bids).to.have.lengthOf(0)
      expect(peerB.orderbook.bids).to.have.lengthOf(0)
      expect(peerA.orderbook.asks).to.have.lengthOf(1)
      expect(peerA.orderbook.asks[0].quantity).to.equal(toScaled(6))
      expect(peerB.orderbook.asks).to.have.lengthOf(1)
      expect(peerB.orderbook.asks[0].quantity).to.equal(toScaled(6))
    })
  })

  describe('State hash convergence', function () {
    let peerA, peerB

    before(async function () {
      this.timeout(15000)
      stopAllPeers()

      peerA = createPeer(10343)
      peerB = createPeer(10344)
      peers.push(peerA, peerB)

      await sleep(4000)
    })

    after(function () {
      stopAllPeers()
    })

    it('should produce identical state hashes after order distribution', async function () {
      const order = makeOrder({
        type: 'BUY',
        price: toScaled(200),
        quantity: toScaled(3),
        owner: peerA.myAddress
      })
      await peerA.matchingEngine.submitOrder(order)

      // Wait for propagation
      await waitUntil(() => {
        return peerB.orderbook.getOrder(order.id) !== null
      }, 8000)

      const hashA = peerA.orderbook.getStateHash()
      const hashB = peerB.orderbook.getStateHash()

      expect(hashA).to.be.a('string')
      expect(hashA).to.have.lengthOf(64) // SHA-256 hex
      expect(hashA).to.equal(hashB)
    })
  })

  describe('Bootstrap sync for late joiner', function () {
    let peerA, peerB, peerC

    before(async function () {
      this.timeout(20000)
      stopAllPeers()

      // Start two peers and place orders
      peerA = createPeer(10345)
      peerB = createPeer(10346)
      peers.push(peerA, peerB)

      await sleep(4000)

      // Peer A places an order
      const order = makeOrder({
        type: 'SELL',
        price: toScaled(75),
        quantity: toScaled(8),
        owner: peerA.myAddress
      })
      await peerA.matchingEngine.submitOrder(order)

      // Wait for Peer B to receive it
      await waitUntil(() => {
        return peerB.orderbook.asks.length > 0
      }, 8000)
    })

    after(function () {
      stopAllPeers()
    })

    it('should sync the full orderbook to a newly joined peer', async function () {
      this.timeout(15000)

      // Start Peer C late — it should bootstrap sync from an existing peer
      peerC = createPeer(10347)
      peers.push(peerC)

      // Wait for the bootstrap sync (OrderbookApp has a 3-second setTimeout)
      // plus announce propagation time
      await sleep(5000)

      // Peer C should have synced the orderbook from Peer A or B
      const synced = await waitUntil(() => {
        return peerC.orderbook.asks.length > 0
      }, 8000)

      expect(synced).to.be.true
      expect(peerC.orderbook.asks).to.have.lengthOf(1)
      expect(peerC.orderbook.asks[0].quantity).to.equal(toScaled(8))
      expect(peerC.orderbook.asks[0].price).to.equal(toScaled(75))

      // State hashes should converge
      const converged = await waitForConvergence([peerA, peerB, peerC], 5000)
      expect(converged).to.be.true
    })
  })
})
