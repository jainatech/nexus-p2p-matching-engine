'use strict'

const { spawn } = require('child_process')
const net = require('net')
const { OrderbookApp } = require('../src/index')

// Grape configuration — use high ports to avoid collisions
const GRAPE_1 = { dp: 20301, aph: 30301 }
const GRAPE_2 = { dp: 20302, aph: 40301 }

const grapeProcesses = []
let grapeError = null

function waitForPort (port, host = '127.0.0.1', timeoutMs = 10000) {
  const start = Date.now()
  return new Promise((resolve, reject) => {
    function attempt () {
      if (grapeError) {
        return reject(grapeError)
      }
      for (const proc of grapeProcesses) {
        if (proc.exitCode !== null) {
          return reject(new Error(`Grape process exited early with code ${proc.exitCode}`))
        }
      }
      if (Date.now() - start > timeoutMs) {
        return reject(new Error(`Port ${port} not ready after ${timeoutMs}ms`))
      }
      const sock = new net.Socket()
      sock.once('connect', () => {
        sock.destroy()
        resolve()
      })
      sock.once('error', () => {
        sock.destroy()
        setTimeout(attempt, 200)
      })
      sock.connect(port, host)
    }
    attempt()
  })
}

async function startGrapes () {
  grapeError = null
  const grape1Logs = []
  const grape2Logs = []

  const grape1 = spawn('grape', [
    '--dp', String(GRAPE_1.dp),
    '--aph', String(GRAPE_1.aph),
    '--bn', `127.0.0.1:${GRAPE_2.dp}`
  ])

  const grape2 = spawn('grape', [
    '--dp', String(GRAPE_2.dp),
    '--aph', String(GRAPE_2.aph),
    '--bn', `127.0.0.1:${GRAPE_1.dp}`
  ])

  grape1.stdout.on('data', (data) => grape1Logs.push(data.toString()))
  grape1.stderr.on('data', (data) => grape1Logs.push(data.toString()))
  grape2.stdout.on('data', (data) => grape2Logs.push(data.toString()))
  grape2.stderr.on('data', (data) => grape2Logs.push(data.toString()))

  grape1.on('error', (err) => { grapeError = err })
  grape2.on('error', (err) => { grapeError = err })

  grapeProcesses.push(grape1, grape2)

  try {
    await Promise.all([
      waitForPort(GRAPE_1.aph),
      waitForPort(GRAPE_2.aph)
    ])
  } catch (err) {
    console.error('\n====== GRAPE STARTUP FAILED ======')
    if (grapeError) console.error(`Spawn Error: ${grapeError.message}`)
    console.error(`Grape 1 Output:\n${grape1Logs.join('')}`)
    console.error(`Grape 2 Output:\n${grape2Logs.join('')}`)
    console.error('==================================\n')
    throw err
  }

  await sleep(1000)
}

function stopGrapes () {
  for (const proc of grapeProcesses) {
    try { proc.kill('SIGKILL') } catch (e) { /* already dead */ }
  }
  grapeProcesses.length = 0
}

function createPeer (port, grapeUrl) {
  grapeUrl = grapeUrl || `http://127.0.0.1:${GRAPE_1.aph}`
  const app = new OrderbookApp(port, grapeUrl, { enableCLI: false })
  app.start()
  return app
}

async function waitForConvergence (peers, timeoutMs = 8000, intervalMs = 300) {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    const hashes = peers.map(p => p.orderbook.getStateHash())
    if (hashes.every(h => h === hashes[0])) {
      return true
    }
    await sleep(intervalMs)
  }
  return false
}

async function waitUntil (predicateFn, timeoutMs = 8000, intervalMs = 200) {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    if (predicateFn()) return true
    await sleep(intervalMs)
  }
  return false
}

function sleep (ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function isGrapeInstalled () {
  try {
    require('child_process').execSync('grape --help', { stdio: 'ignore' })
    return true
  } catch (err) {
    if (err.status === 127 || err.code === 'ENOENT') {
      return false
    }
    return true
  }
}

module.exports = {
  GRAPE_1,
  GRAPE_2,
  startGrapes,
  stopGrapes,
  createPeer,
  waitForConvergence,
  waitUntil,
  sleep,
  isGrapeInstalled
}
