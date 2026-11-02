'use strict';

const { v4: uuidv4 } = require('uuid');
const { createLogger } = require('./logger');

const logger = createLogger('error-handler');

/**
 * Custom application error with HTTP status code and machine-readable error code.
 */
class AppError extends Error {
  constructor(statusCode, message, code = 'INTERNAL_ERROR', details = null) {
    super(message);
    this.name = 'AppError';
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

/**
 * Middleware to generate / propagate X-Request-ID and log request entry and exit.
 * @param {string} serviceName 
 */
function requestLoggerMiddleware(serviceName) {
  const reqLogger = createLogger(serviceName);

  return (req, res, next) => {
    const requestId = req.headers['x-request-id'] || uuidv4();
    req.requestId = requestId;
    res.setHeader('X-Request-ID', requestId);

    const startNs = process.hrtime.bigint();

    // Log request start (exclude high-frequency /metrics and health)
    if (req.path !== '/metrics' && req.path !== '/health' && req.path !== '/ready') {
      reqLogger.info({
        requestId,
        method: req.method,
        url: req.originalUrl || req.url,
        ip: req.ip
      }, 'Incoming HTTP request');
    }

    res.on('finish', () => {
      const durationMs = Number(process.hrtime.bigint() - startNs) / 1e6;

      if (req.path !== '/metrics' && req.path !== '/health' && req.path !== '/ready') {
        const logFn = res.statusCode >= 500 ? reqLogger.error.bind(reqLogger) : (res.statusCode >= 400 ? reqLogger.warn.bind(reqLogger) : reqLogger.info.bind(reqLogger));
        logFn({
          requestId,
          method: req.method,
          url: req.originalUrl || req.url,
          statusCode: res.statusCode,
          durationMs: Math.round(durationMs * 100) / 100
        }, 'HTTP request completed');
      }
    });

    next();
  };
}

/**
 * Wraps async Express handlers to forward rejections to the central error handler.
 */
function asyncHandler(fn) {
  return (req, res, next) => {
    Promise.resolve(fn(req, res, next)).catch(next);
  };
}

/**
 * Central Express error handler.
 */
function errorHandler(err, req, res, next) {
  const requestId = req.requestId || req.headers['x-request-id'] || null;

  if (err instanceof AppError) {
    if (err.statusCode >= 500) {
      logger.error({ requestId, err: err.message, stack: err.stack, code: err.code }, 'Application server error');
    } else {
      logger.warn({ requestId, err: err.message, code: err.code, statusCode: err.statusCode }, 'Application client error');
    }

    return res.status(err.statusCode).json({
      success: false,
      error: err.code,
      message: err.message,
      details: err.details,
      requestId,
      timestamp: new Date().toISOString()
    });
  }

  // Handle generic / unexpected errors
  logger.error({ requestId, err: err.message, stack: err.stack }, 'Unhandled internal server error');

  return res.status(500).json({
    success: false,
    error: 'INTERNAL_SERVER_ERROR',
    message: err.message || 'An unexpected error occurred',
    requestId,
    timestamp: new Date().toISOString()
  });
}

module.exports = {
  AppError,
  requestLoggerMiddleware,
  asyncHandler,
  errorHandler
};
