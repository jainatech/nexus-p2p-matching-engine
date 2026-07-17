'use strict'

// Production approach: These audit logs would be persisted to a durable store (e.g., PostgreSQL, Elasticsearch)
// or streamed to a cloud-based observability platform (e.g., Datadog, AWS CloudWatch, ELK Stack)
// for centralized monitoring, alerting, and distributed debugging across all peer nodes.
class AuditLogger {
  static init (port) {
    AuditLogger.port = port
  }

  static shutdown () {
    // No-op
  }

  static audit (event, details) {
    const timestamp = new Date().toISOString()
    const prefix = `[${timestamp}] [AUDIT]`
    console.log(`${prefix} ${event}:`, details ? JSON.stringify(details) : '')
  }
}

module.exports = { AuditLogger }
