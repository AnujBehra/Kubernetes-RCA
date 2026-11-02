'use strict';

const express = require('express');
let shared;
try {
  shared = require('@rca/shared');
} catch (_) {
  shared = require('../../../../shared/src');
}
const { createHttpClient, AppError, asyncHandler, createLogger } = require('../../../../shared/src');

const logger = createLogger('gateway-proxy');

/**
 * Creates an Express router that proxies requests to an upstream microservice.
 * @param {string} targetService - Name of target service (e.g. 'user-service')
 * @param {string} targetUrl - Base URL of target service (e.g. 'http://localhost:3001')
 * @param {string} upstreamPrefix - Path prefix on the upstream service (e.g. '/users')
 * @param {number} timeoutMs - Request timeout in ms
 */
function createProxyRouter(targetService, targetUrl, upstreamPrefix, timeoutMs = 10000) {
  const router = express.Router();
  const client = createHttpClient({
    baseURL: targetUrl,
    targetService,
    timeout: timeoutMs
  });

  router.all('*', asyncHandler(async (req, res) => {
    // Construct upstream subpath: e.g. req.path = '/123' -> upstreamPrefix + '/123'
    const subPath = req.path === '/' ? '' : req.path;
    const fullUpstreamPath = `${upstreamPrefix}${subPath}`;

    logger.info({
      targetService,
      method: req.method,
      upstreamUrl: `${targetUrl}${fullUpstreamPath}`,
      requestId: req.requestId
    }, 'Forwarding request to upstream service');

    try {
      const response = await client.request({
        method: req.method,
        url: fullUpstreamPath,
        params: req.query,
        data: ['POST', 'PUT', 'PATCH'].includes(req.method) ? req.body : undefined,
        requestId: req.requestId,
        validateStatus: () => true // Allow all status codes to be forwarded
      });

      return res.status(response.status).json(response.data);
    } catch (err) {
      if (err.code === 'ECONNREFUSED' || err.code === 'ENOTFOUND') {
        logger.error({ targetService, err: err.message }, 'Upstream service is unreachable');
        throw new AppError(503, `Service ${targetService} is temporarily unavailable`, 'SERVICE_UNAVAILABLE', {
          targetService,
          targetUrl
        });
      }

      if (err.code === 'ECONNABORTED' || err.message.includes('timeout')) {
        logger.error({ targetService, timeoutMs }, 'Upstream service request timed out');
        throw new AppError(504, `Service ${targetService} timed out after ${timeoutMs}ms`, 'GATEWAY_TIMEOUT', {
          targetService
        });
      }

      throw err;
    }
  }));

  return router;
}

module.exports = {
  createProxyRouter
};
