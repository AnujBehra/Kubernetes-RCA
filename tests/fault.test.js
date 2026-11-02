'use strict';

const test = require('node:test');
const assert = require('node:assert');
const {
  faultMiddleware,
  isDbFailing,
  isPaymentFailing,
  getFaultStatus,
  updateFaultStatus,
  createHealthRouter
} = require('../shared/src');

function createMockReqRes({ method = 'GET', url = '/api/faults', headers = {}, body = null }) {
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

test('Fault Injection - Initial State & Defaults', () => {
  const status = getFaultStatus();
  assert.strictEqual(status.serviceDown, false, 'serviceDown should be false by default');
  assert.strictEqual(status.errorRate, 0.0, 'errorRate should be 0.0 by default');
  assert.strictEqual(status.dbFailure, false, 'dbFailure should be false by default');
  assert.strictEqual(status.paymentFail, false, 'paymentFail should be false by default');
  assert.strictEqual(status.inventoryTimeout, false, 'inventoryTimeout should be false by default');
});

test('Fault Injection - Dynamic State Updates', () => {
  updateFaultStatus({
    latency: true,
    latencyMs: 800,
    paymentFail: true,
    dbFailure: true
  });

  assert.strictEqual(isDbFailing(), true, 'isDbFailing() should return true when updated');
  assert.strictEqual(isPaymentFailing(), true, 'isPaymentFailing() should return true when updated');

  const status = getFaultStatus();
  assert.strictEqual(status.latency, true);
  assert.strictEqual(status.latencyMs, 800);

  // Reset state
  updateFaultStatus({
    latency: false,
    paymentFail: false,
    dbFailure: false
  });

  assert.strictEqual(isDbFailing(), false);
  assert.strictEqual(isPaymentFailing(), false);
});

test('Fault Injection - Protected API Endpoint', async () => {
  const router = createHealthRouter({ serviceName: 'fault-test-service' });

  // 1. Unauthorized access without token
  const unauthReq = createMockReqRes({ method: 'GET', url: '/api/faults' });
  router.handle(unauthReq.req, unauthReq.res, () => {});
  const unauthRes = await unauthReq.promise;
  assert.strictEqual(unauthRes.status, 401, 'Should reject request without valid token');

  // 2. Authorized access with valid token header
  const authReq = createMockReqRes({
    method: 'GET',
    url: '/api/faults',
    headers: { 'x-fault-token': 'rca-chaos-token' }
  });
  router.handle(authReq.req, authReq.res, () => {});
  const authRes = await authReq.promise;
  assert.strictEqual(authRes.status, 200, 'Should allow request with token');
  assert.strictEqual(authRes.body.success, true);
  assert.ok(authRes.body.faults);

  // 3. Update fault config via POST /api/faults
  const postReq = createMockReqRes({
    method: 'POST',
    url: '/api/faults',
    headers: {
      'content-type': 'application/json',
      'x-fault-token': 'rca-chaos-token'
    },
    body: { highCpu: true, highCpuDurationMs: 250 }
  });
  router.handle(postReq.req, postReq.res, () => {});
  const postRes = await postReq.promise;
  assert.strictEqual(postRes.status, 200);
  assert.strictEqual(postRes.body.faults.highCpu, true);
  assert.strictEqual(postRes.body.faults.highCpuDurationMs, 250);

  // 4. Reset via clear
  const resetReq = createMockReqRes({
    method: 'POST',
    url: '/api/faults',
    headers: {
      'content-type': 'application/json',
      'x-fault-token': 'rca-chaos-token'
    },
    body: { highCpu: false }
  });
  router.handle(resetReq.req, resetReq.res, () => {});
  await resetReq.promise;
});

test('Fault Injection - Middleware 503 on Service Down', async () => {
  // Before fault: should proceed to next()
  let nextCalled = false;
  const mockReq1 = { path: '/test', method: 'GET' };
  const mockRes1 = { status: () => mockRes1, json: () => {} };
  faultMiddleware(mockReq1, mockRes1, () => { nextCalled = true; });
  assert.strictEqual(nextCalled, true, 'Should call next() when no faults active');

  // Activate Service Down
  updateFaultStatus({ serviceDown: true });
  let statusSent = 0;
  let jsonSent = null;
  const mockReq2 = { path: '/test', method: 'GET' };
  const mockRes2 = {
    status(code) { statusSent = code; return mockRes2; },
    json(data) { jsonSent = data; return mockRes2; }
  };
  faultMiddleware(mockReq2, mockRes2, () => {});
  assert.strictEqual(statusSent, 503, 'Should return 503 when serviceDown is active');
  assert.strictEqual(jsonSent.success, false);

  // Deactivate Service Down
  updateFaultStatus({ serviceDown: false });
});
