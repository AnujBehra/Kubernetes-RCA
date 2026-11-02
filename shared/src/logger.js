'use strict';

const pino = require('pino');
const { trace } = require('@opentelemetry/api');

/**
 * Creates a structured JSON logger for a microservice.
 * Logs automatically include timestamp, service name, log level, traceId, and spanId.
 * @param {string} serviceName 
 */
function createLogger(serviceName) {
  return pino({
    level: process.env.LOG_LEVEL || 'info',
    base: {
      service: serviceName,
      env: process.env.NODE_ENV || 'development'
    },
    timestamp: pino.stdTimeFunctions.isoTime,
    formatters: {
      level(label) {
        return { level: label };
      }
    },
    mixin() {
      const activeSpan = trace.getActiveSpan();
      if (!activeSpan) {
        return {};
      }
      const spanContext = activeSpan.spanContext();
      if (!spanContext || !spanContext.traceId) {
        return {};
      }
      return {
        traceId: spanContext.traceId,
        spanId: spanContext.spanId
      };
    }
  });
}

module.exports = {
  createLogger
};
