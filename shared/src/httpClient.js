'use strict';

const axios = require('axios');
const { context, propagation } = require('@opentelemetry/api');
const { getMetrics } = require('./metrics');
const { createLogger } = require('./logger');

/**
 * Creates an instrumented Axios HTTP client for communicating with downstream services.
 * Automatically injects:
 * - W3C TraceContext headers (traceparent)
 * - Request ID header (x-request-id)
 * - Downstream metrics tracking (latency, total requests, failures)
 * - Structured logging for outgoing requests & errors
 *
 * @param {Object} options
 * @param {string} options.baseURL - Target service URL (e.g., http://inventory-service:3003)
 * @param {string} options.targetService - Target service name for metrics and logging
 * @param {number} [options.timeout=5000] - Request timeout in ms
 */
function createHttpClient({ baseURL, targetService, timeout = 5000 }) {
  const logger = createLogger(`http-client->${targetService}`);

  const client = axios.create({
    baseURL,
    timeout,
    proxy: false,
    headers: {
      'Content-Type': 'application/json',
      'Accept': 'application/json'
    }
  });

  // Request Interceptor: inject trace headers & request ID
  client.interceptors.request.use((config) => {
    config.metadata = { startTime: process.hrtime.bigint() };

    // Inject W3C TraceContext (traceparent)
    const traceCarrier = {};
    propagation.inject(context.active(), traceCarrier);
    Object.assign(config.headers, traceCarrier);

    // Correlate with current request-id if available
    if (config.requestId) {
      config.headers['x-request-id'] = config.requestId;
    }

    logger.debug({
      targetService,
      method: (config.method || 'GET').toUpperCase(),
      url: `${config.baseURL || ''}${config.url || ''}`
    }, 'Initiating downstream request');

    return config;
  }, (error) => {
    return Promise.reject(error);
  });

  // Response Interceptor: collect latency metrics and log
  client.interceptors.response.use((response) => {
    const durationSec = Number(process.hrtime.bigint() - response.config.metadata.startTime) / 1e9;
    const method = (response.config.method || 'GET').toUpperCase();
    const statusCode = String(response.status);

    try {
      const metrics = getMetrics();
      metrics.downstreamRequestsTotal.inc({
        target_service: targetService,
        method,
        status_code: statusCode
      });
      metrics.downstreamRequestDurationSeconds.observe({
        target_service: targetService,
        method,
        status_code: statusCode
      }, durationSec);
    } catch (_) {
      // Ignore if metrics registry not available
    }

    return response;
  }, (error) => {
    const config = error.config || {};
    const durationSec = config.metadata ? Number(process.hrtime.bigint() - config.metadata.startTime) / 1e9 : 0;
    const method = (config.method || 'GET').toUpperCase();
    const statusCode = error.response ? String(error.response.status) : '0';
    const errorType = error.code === 'ECONNABORTED' ? 'timeout' : (error.response ? 'http_error' : 'network_error');

    try {
      const metrics = getMetrics();
      metrics.downstreamRequestsTotal.inc({
        target_service: targetService,
        method,
        status_code: statusCode
      });
      metrics.downstreamRequestErrorsTotal.inc({
        target_service: targetService,
        method,
        error_type: errorType
      });
      if (durationSec > 0) {
        metrics.downstreamRequestDurationSeconds.observe({
          target_service: targetService,
          method,
          status_code: statusCode
        }, durationSec);
      }
    } catch (_) {
      // Ignore
    }

    logger.error({
      targetService,
      url: `${config.baseURL || ''}${config.url || ''}`,
      method,
      status: error.response ? error.response.status : null,
      errorCode: error.code,
      message: error.message
    }, 'Downstream request failed');

    return Promise.reject(error);
  });

  return client;
}

module.exports = {
  createHttpClient
};
