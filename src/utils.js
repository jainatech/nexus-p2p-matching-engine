'use strict'

const crypto = require('crypto')
const Decimal = require('decimal.js')

class PriceScaler {
  static get SCALE () {
    return 100_000_000
  }

  static toScaled (value) {
    return new Decimal(value).mul(PriceScaler.SCALE).round().toNumber()
  }

  static fromScaled (scaled) {
    return new Decimal(scaled).div(PriceScaler.SCALE).toFixed(8)
  }

  static displayPrice (scaled) {
    return new Decimal(scaled).div(PriceScaler.SCALE).toString()
  }
}

class IdGenerator {
  static generateId () {
    return crypto.randomUUID()
  }
}

class Logger {
  static _log (level, message, data) {
    const timestamp = new Date().toISOString()
    const prefix = `[${timestamp}] [${level.toUpperCase()}]`
    if (data) {
      console.log(`${prefix} ${message}`, data)
    } else {
      console.log(`${prefix} ${message}`)
    }
  }

  static info (msg, data) {
    Logger._log('info', msg, data)
  }

  static warn (msg, data) {
    Logger._log('warn', msg, data)
  }

  static error (msg, data) {
    Logger._log('error', msg, data)
  }

  static trade (msg, data) {
    Logger._log('trade', msg, data)
  }
}

module.exports = {
  PriceScaler,
  IdGenerator,
  Logger
}
