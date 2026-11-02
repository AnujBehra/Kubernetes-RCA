'use strict';

const test = require('node:test');
const assert = require('node:assert');
const {
  createHealthRouter,
  initMetrics,
  createLogger,
  AppError
} = require('../shared/src');

function createMockReqRes({ method = 'GET', url = '/health', headers = {}, body = null }) {
  const req = {
    method,
    url,
    originalUrl: url,
    path: url.split('?')[0],
    headers: { ...headers },
    query: {},
    body
  };

  let resolveDone;
  const promise = new Promise((resolve) => {
    resolveDone = resolve;
  });

  const res = {
    statusCode: 200,
    headers: {},
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    setHeader(name, val) {
      this.headers[name.toLowerCase()] = val;
      return this;
    },
    set(name, val) {
      this.headers[name.toLowerCase()] = val;
      return this;
    },
    json(data) {
      this.body = data;
      resolveDone({ status: this.statusCode, headers: this.headers, body: this.body });
      return this;
    },
    send(data) {
      this.body = data;
      resolveDone({ status: this.statusCode, headers: this.headers, body: this.body });
      return this;
    },
    end(data) {
      if (data) this.body = data;
      resolveDone({ status: this.statusCode, headers: this.headers, body: this.body });
      return this;
    }
  };

  return { req, res, promise };
}

test('Shared - Metrics Initialization and Scraping', async () => {
  const metrics = initMetrics('test-service');
  assert.ok(metrics, 'Metrics instance should be created');
  assert.ok(metrics.register, 'Prometheus registry should exist');

  metrics.httpRequestsTotal.inc({ method: 'GET', route: '/test', status_code: '200' });
  const metricsText = await metrics.register.metrics();

  assert.ok(metricsText.includes('http_requests_total'), 'Metrics should include http_requests_total');
  assert.ok(metricsText.includes('test-service'), 'Metrics should include service label');
});

test('Shared - Logger Creation with Structured Metadata', () => {
  const logger = createLogger('unit-test');
  assert.ok(logger, 'Logger should be instantiated');
  assert.strictEqual(typeof logger.info, 'function', 'Logger info should be a function');
  assert.strictEqual(typeof logger.error, 'function', 'Logger error should be a function');
});

test('Shared - AppError Class', () => {
  const err = new AppError(404, 'Resource not found', 'NOT_FOUND', { id: '123' });
  assert.strictEqual(err.statusCode, 404);
  assert.strictEqual(err.code, 'NOT_FOUND');
  assert.strictEqual(err.message, 'Resource not found');
  assert.deepStrictEqual(err.details, { id: '123' });
});

test('Shared - Health Router /health and /ready and /metrics', async () => {
  let dbUp = true;
  const router = createHealthRouter({
    serviceName: 'test-health-service',
    checkReadiness: async () => ({
      ready: dbUp,
      details: { db: dbUp ? 'connected' : 'disconnected' }
    })
  });

  // 1. Test /health (Liveness)
  const healthReq = createMockReqRes({ method: 'GET', url: '/health' });
  router.handle(healthReq.req, healthReq.res, () => {});
  const healthResult = await healthReq.promise;
  assert.strictEqual(healthResult.status, 200);
  assert.strictEqual(healthResult.body.status, 'UP');
  assert.strictEqual(healthResult.body.service, 'test-health-service');

  // 2. Test /ready when healthy
  const readyReq = createMockReqRes({ method: 'GET', url: '/ready' });
  router.handle(readyReq.req, readyReq.res, () => {});
  const readyResult = await readyReq.promise;
  assert.strictEqual(readyResult.status, 200);
  assert.strictEqual(readyResult.body.status, 'READY');

  // 3. Test /ready when dependency fails
  dbUp = false;
  const notReadyReq = createMockReqRes({ method: 'GET', url: '/ready' });
  router.handle(notReadyReq.req, notReadyReq.res, () => {});
  const notReadyResult = await notReadyReq.promise;
  assert.strictEqual(notReadyResult.status, 503);
  assert.strictEqual(notReadyResult.body.status, 'NOT_READY');

  // 4. Test /metrics
  const metricsReq = createMockReqRes({ method: 'GET', url: '/metrics' });
  router.handle(metricsReq.req, metricsReq.res, () => {});
  const metricsResult = await metricsReq.promise;
  assert.strictEqual(metricsResult.status, 200);
  assert.ok(typeof metricsResult.body === 'string' && metricsResult.body.includes('# HELP'));
});
