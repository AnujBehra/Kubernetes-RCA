'use strict';

const { initTracing, shutdownTracing } = require('./tracer');
const { createLogger } = require('./logger');
const { initMetrics, getMetrics, metricsMiddleware } = require('./metrics');
const { createHttpClient } = require('./httpClient');
const {
  faultMiddleware,
  isDbFailing,
  isPaymentFailing,
  getInventoryTimeoutConfig,
  getFaultStatus,
  updateFaultStatus
} = require('./faultMiddleware');
const { createHealthRouter } = require('./healthRouter');
const { AppError, requestLoggerMiddleware, asyncHandler, errorHandler } = require('./errorHandler');

module.exports = {
  // Tracing
  initTracing,
  shutdownTracing,

  // Logging
  createLogger,

  // Metrics
  initMetrics,
  getMetrics,
  metricsMiddleware,

  // HTTP Client
  createHttpClient,

  // Fault Injection
  faultMiddleware,
  isDbFailing,
  isPaymentFailing,
  getInventoryTimeoutConfig,
  getFaultStatus,
  updateFaultStatus,

  // Health and Observability
  createHealthRouter,

  // Error and Request Handling
  AppError,
  requestLoggerMiddleware,
  asyncHandler,
  errorHandler
};
