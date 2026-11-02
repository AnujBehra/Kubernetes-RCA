'use strict';

const client = require('prom-client');

let metricsInstance = null;

/**
 * Initialize Prometheus metrics registry for a service.
 * @param {string} serviceName 
 */
function initMetrics(serviceName) {
  const register = new client.Registry();
  register.setDefaultLabels({ service: serviceName });

  // Collect default system/process metrics (CPU, memory, handles, event loop)
  client.collectDefaultMetrics({ register, prefix: 'node_' });

  const httpRequestsTotal = new client.Counter({
    name: 'http_requests_total',
    help: 'Total number of HTTP requests processed',
    labelNames: ['method', 'route', 'status_code'],
    registers: [register]
  });

  const httpRequestErrorsTotal = new client.Counter({
    name: 'http_request_errors_total',
    help: 'Total number of HTTP request errors',
    labelNames: ['method', 'route', 'status_code', 'error_type'],
    registers: [register]
  });

  const httpRequestDurationSeconds = new client.Histogram({
    name: 'http_request_duration_seconds',
    help: 'HTTP request duration in seconds',
    labelNames: ['method', 'route', 'status_code'],
    buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
    registers: [register]
  });

  const httpActiveRequests = new client.Gauge({
    name: 'http_active_requests',
    help: 'Number of active HTTP requests currently in flight',
    registers: [register]
  });

  const downstreamRequestsTotal = new client.Counter({
    name: 'downstream_requests_total',
    help: 'Total downstream HTTP requests made to other microservices',
    labelNames: ['target_service', 'method', 'status_code'],
    registers: [register]
  });

  const downstreamRequestDurationSeconds = new client.Histogram({
    name: 'downstream_request_duration_seconds',
    help: 'Latency of downstream HTTP requests in seconds',
    labelNames: ['target_service', 'method', 'status_code'],
    buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5],
    registers: [register]
  });

  const downstreamRequestErrorsTotal = new client.Counter({
    name: 'downstream_request_errors_total',
    help: 'Total number of downstream HTTP request failures',
    labelNames: ['target_service', 'method', 'error_type'],
    registers: [register]
  });

  const databaseQueriesTotal = new client.Counter({
    name: 'database_queries_total',
    help: 'Total database queries executed',
    labelNames: ['operation', 'table'],
    registers: [register]
  });

  const databaseQueryDurationSeconds = new client.Histogram({
    name: 'database_query_duration_seconds',
    help: 'Database query execution time in seconds',
    labelNames: ['operation', 'table'],
    buckets: [0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2],
    registers: [register]
  });

  const databaseQueryErrorsTotal = new client.Counter({
    name: 'database_query_errors_total',
    help: 'Total database query errors',
    labelNames: ['operation', 'table'],
    registers: [register]
  });

  metricsInstance = {
    register,
    httpRequestsTotal,
    httpRequestErrorsTotal,
    httpRequestDurationSeconds,
    httpActiveRequests,
    downstreamRequestsTotal,
    downstreamRequestDurationSeconds,
    downstreamRequestErrorsTotal,
    databaseQueriesTotal,
    databaseQueryDurationSeconds,
    databaseQueryErrorsTotal
  };

  return metricsInstance;
}

/**
 * Retrieve the active metrics registry instance.
 */
function getMetrics() {
  if (!metricsInstance) {
    throw new Error('Metrics not initialized. Call initMetrics(serviceName) first.');
  }
  return metricsInstance;
}

/**
 * Express middleware to collect HTTP metrics on incoming requests.
 */
function metricsMiddleware(req, res, next) {
  if (!metricsInstance) {
    return next();
  }

  // Skip metrics scraping endpoint itself to prevent skewing
  if (req.path === '/metrics') {
    return next();
  }

  const startNs = process.hrtime.bigint();
  metricsInstance.httpActiveRequests.inc();

  res.on('finish', () => {
    const durationSec = Number(process.hrtime.bigint() - startNs) / 1e9;
    metricsInstance.httpActiveRequests.dec();

    const route = (req.route && req.route.path) ? `${req.baseUrl || ''}${req.route.path}` : (req.baseUrl || req.path || 'unknown');
    const statusCode = String(res.statusCode);
    const labels = {
      method: req.method,
      route,
      status_code: statusCode
    };

    metricsInstance.httpRequestsTotal.inc(labels);
    metricsInstance.httpRequestDurationSeconds.observe(labels, durationSec);

    if (res.statusCode >= 400) {
      metricsInstance.httpRequestErrorsTotal.inc({
        method: req.method,
        route,
        status_code: statusCode,
        error_type: res.statusCode >= 500 ? 'server_error' : 'client_error'
      });
    }
  });

  next();
}

module.exports = {
  initMetrics,
  getMetrics,
  metricsMiddleware
};
