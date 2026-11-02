'use strict';

const express = require('express');
const { getMetrics } = require('./metrics');
const { getFaultStatus, updateFaultStatus } = require('./faultMiddleware');
const { createLogger } = require('./logger');

const logger = createLogger('health-router');

/**
 * Creates an Express router hosting standard observability endpoints:
 * - GET /health (Liveness probe)
 * - GET /ready (Readiness probe with dependency verification)
 * - GET /metrics (Prometheus scrape endpoint)
 * - GET/POST /api/faults (Protected dynamic fault control)
 *
 * @param {Object} options
 * @param {string} options.serviceName
 * @param {string} [options.version='1.0.0']
 * @param {Function} [options.checkReadiness] - Optional async callback returning { ready: boolean, details: Object }
 */
function createHealthRouter({ serviceName, version = '1.0.0', checkReadiness }) {
  const router = express.Router();
  const adminToken = process.env.FAULT_ADMIN_TOKEN || 'rca-chaos-token';

  // Liveness Probe: Returns 200 as long as the process is alive
  router.get('/health', (req, res) => {
    res.status(200).json({
      status: 'UP',
      service: serviceName,
      version,
      uptimeSeconds: Math.floor(process.uptime()),
      timestamp: new Date().toISOString()
    });
  });

  // Readiness Probe: Verifies dependencies (e.g. PostgreSQL, upstream services)
  router.get('/ready', async (req, res) => {
    try {
      let isReady = true;
      let details = {};

      if (typeof checkReadiness === 'function') {
        const result = await checkReadiness();
        isReady = !!result.ready;
        details = result.details || {};
      }

      if (isReady) {
        return res.status(200).json({
          status: 'READY',
          service: serviceName,
          timestamp: new Date().toISOString(),
          dependencies: details
        });
      } else {
        logger.warn({ serviceName, details }, 'Service readiness check failed');
        return res.status(503).json({
          status: 'NOT_READY',
          service: serviceName,
          timestamp: new Date().toISOString(),
          dependencies: details
        });
      }
    } catch (err) {
      logger.error({ serviceName, err: err.message }, 'Readiness check exception');
      return res.status(503).json({
        status: 'NOT_READY',
        service: serviceName,
        error: err.message,
        timestamp: new Date().toISOString()
      });
    }
  });

  // Prometheus Metrics Endpoint
  router.get('/metrics', async (req, res) => {
    try {
      const { register } = getMetrics();
      res.set('Content-Type', register.contentType);
      const metricsData = await register.metrics();
      res.end(metricsData);
    } catch (err) {
      logger.error({ err }, 'Error exporting Prometheus metrics');
      res.status(500).json({ error: 'Failed to scrape metrics' });
    }
  });

  // Protected Fault Injection Status
  router.get('/api/faults', (req, res) => {
    const token = req.headers['x-fault-token'] || req.query.token;
    if (token !== adminToken) {
      return res.status(401).json({
        success: false,
        error: 'Unauthorized',
        message: 'Valid x-fault-token header is required to access fault settings'
      });
    }
    return res.status(200).json({
      success: true,
      service: serviceName,
      faults: getFaultStatus()
    });
  });

  // Protected Fault Injection Dynamic Configuration
  router.post('/api/faults', (req, res) => {
    const token = req.headers['x-fault-token'] || req.query.token;
    if (token !== adminToken) {
      return res.status(401).json({
        success: false,
        error: 'Unauthorized',
        message: 'Valid x-fault-token header is required to modify fault settings'
      });
    }

    const updated = updateFaultStatus(req.body || {});
    return res.status(200).json({
      success: true,
      message: 'Fault configuration successfully updated',
      service: serviceName,
      faults: updated
    });
  });

  return router;
}

module.exports = {
  createHealthRouter
};
