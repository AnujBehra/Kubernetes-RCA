'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const MultimodalRcaEngine = require('../harness/lib/rcaEngine');
const {
  LocalClusterManager,
  SERVICES,
  DEPENDENCIES,
  parsePrometheusMetrics
} = require('../harness/lib/localClusterManager');
const { createEvaluatorServer } = require('../harness/evaluatorServer');

test('parsePrometheusMetrics parses HTTP counters, DB errors, memory, and average latency while ignoring /metrics', () => {
  const sample = [
    '# HELP http_requests_total Total HTTP requests',
    'http_requests_total{method="GET",route="/metrics",status_code="200"} 120',
    'http_requests_total{method="GET",route="/health",status_code="200"} 45',
    'http_requests_total{method="POST",route="/orders",status_code="201"} 40',
    'http_requests_total{method="POST",route="/orders",status_code="500"} 10',
    'http_request_errors_total{method="POST",route="/orders",status_code="500"} 10',
    'database_query_errors_total{operation="select"} 7',
    'process_resident_memory_bytes 67108864',
    'process_cpu_user_seconds_total 1.42',
    'http_request_duration_seconds_sum{route="/metrics"} 0.12',
    'http_request_duration_seconds_count{route="/metrics"} 120',
    'http_request_duration_seconds_sum{route="/orders"} 5.0',
    'http_request_duration_seconds_count{route="/orders"} 50'
  ].join('\n');

  const parsed = parsePrometheusMetrics(sample);
  assert.equal(parsed.httpRequests, 50);
  assert.equal(parsed.httpErrors, 10);
  assert.equal(parsed.dbErrors, 7);
  assert.equal(parsed.memoryMb, 64);
  assert.equal(parsed.cpuSeconds, 1.42);
  assert.equal(parsed.avgLatencyMs, 100);
});

test('LocalClusterManager summarizes traffic latency (p95) and error percentage accurately', () => {
  const manager = new LocalClusterManager();
  manager.trafficStats = {
    total: 20,
    succeeded: 15,
    failed: 5,
    lastStatus: 500,
    lastOrderId: null,
    lastError: 'DB_ERROR',
    lastUpdatedAt: new Date().toISOString()
  };
  manager.recentLatencies = [10, 12, 14, 15, 20, 22, 25, 30, 35, 40, 45, 50, 60, 70, 80, 90, 100, 150, 220, 480];

  const summary = manager.getClusterSummary();
  assert.equal(summary.services.length, SERVICES.length);
  assert.equal(summary.traffic.errorPercentage, '25.0');
  assert.equal(summary.traffic.p95LatencyMs, 480);
});

test('MultimodalRcaEngine reports healthy cluster when all 5 local HTTP services are healthy', () => {
  const rca = new MultimodalRcaEngine();
  const snapshot = {
    topology: {
      deployments: SERVICES.map(s => ({ name: s.name })),
      inferredDependencies: DEPENDENCIES
    },
    metrics: SERVICES.map(s => ({
      serviceName: s.name,
      status: 'UP',
      ready: true,
      dbErrors: 0,
      httpErrors: 0,
      errorRate: 0,
      avgLatencyMs: 22,
      restarts: 0
    })),
    logs: { anomalies: [] },
    events: []
  };

  const diag = rca.analyze(snapshot);
  assert.equal(diag.hasAnomaly, false);
  assert.equal(diag.rootCauseService, null);
});

test('MultimodalRcaEngine localizes payment-service payment failure through api-gateway -> order-service -> payment-service', () => {
  const rca = new MultimodalRcaEngine();
  const snapshot = {
    topology: {
      deployments: SERVICES.map(s => ({ name: s.name })),
      inferredDependencies: DEPENDENCIES
    },
    metrics: [
      { serviceName: 'api-gateway', status: 'UP', ready: true, httpErrors: 4, errorRate: 0.4, avgLatencyMs: 65, restarts: 0 },
      { serviceName: 'user-service', status: 'UP', ready: true, httpErrors: 0, errorRate: 0, avgLatencyMs: 12, restarts: 0 },
      { serviceName: 'order-service', status: 'UP', ready: true, httpErrors: 4, errorRate: 0.4, avgLatencyMs: 58, restarts: 0 },
      { serviceName: 'inventory-service', status: 'UP', ready: true, httpErrors: 0, errorRate: 0, avgLatencyMs: 18, restarts: 0 },
      { serviceName: 'payment-service', status: 'UP', ready: true, httpErrors: 8, errorRate: 0.8, avgLatencyMs: 42, restarts: 0 }
    ],
    logs: {
      anomalies: [
        { service: 'api-gateway', line: 'Order request returned upstream payment failure' },
        { service: 'order-service', line: 'Compensating rollback: payment declined (402)' },
        { service: 'payment-service', line: 'payment declined due to injected payment-fail fault' }
      ]
    },
    events: []
  };

  const diag = rca.analyze(snapshot);
  assert.equal(diag.hasAnomaly, true);
  assert.equal(diag.rootCauseService, 'payment-service');
  assert.equal(diag.faultType, 'payment_failure');
  assert.ok(diag.causalPath.includes('order-service'));
  assert.equal(diag.causalPath[diag.causalPath.length - 1], 'payment-service');
});

test('MultimodalRcaEngine localizes inventory-service database failure & readiness probe drop', () => {
  const rca = new MultimodalRcaEngine();
  const snapshot = {
    topology: {
      deployments: SERVICES.map(s => ({ name: s.name })),
      inferredDependencies: DEPENDENCIES
    },
    metrics: [
      { serviceName: 'api-gateway', status: 'UP', ready: true, httpErrors: 5, errorRate: 0.5, avgLatencyMs: 90, restarts: 0 },
      { serviceName: 'user-service', status: 'UP', ready: true, httpErrors: 0, errorRate: 0, avgLatencyMs: 10, restarts: 0 },
      { serviceName: 'order-service', status: 'UP', ready: true, httpErrors: 5, errorRate: 0.5, avgLatencyMs: 85, restarts: 0 },
      { serviceName: 'inventory-service', status: 'UP', ready: false, dbErrors: 5, httpErrors: 5, errorRate: 0.5, avgLatencyMs: 30, restarts: 0 },
      { serviceName: 'payment-service', status: 'UP', ready: true, httpErrors: 0, errorRate: 0, avgLatencyMs: 12, restarts: 0 }
    ],
    logs: {
      anomalies: [
        { service: 'inventory-service', line: 'PostgreSQL connection error during stock reserve' }
      ]
    },
    events: [
      { reason: 'Unhealthy', message: 'inventory-service /ready returned 503', involvedObject: { name: 'inventory-service' } }
    ]
  };

  const diag = rca.analyze(snapshot);
  assert.equal(diag.hasAnomaly, true);
  assert.equal(diag.rootCauseService, 'inventory-service');
  assert.equal(diag.faultType, 'database_error');
  assert.ok(diag.confidence >= 0.7);
});

test('MultimodalRcaEngine localizes crashed user-service process (DOWN + ServiceDown event)', () => {
  const rca = new MultimodalRcaEngine();
  const snapshot = {
    topology: {
      deployments: SERVICES.map(s => ({ name: s.name })),
      inferredDependencies: DEPENDENCIES
    },
    metrics: [
      { serviceName: 'api-gateway', status: 'UP', ready: true, httpErrors: 3, errorRate: 0.3, avgLatencyMs: 40, restarts: 0 },
      { serviceName: 'user-service', status: 'DOWN', ready: false, httpErrors: 0, errorRate: 0, avgLatencyMs: 0, restarts: 0 },
      { serviceName: 'order-service', status: 'UP', ready: true, httpErrors: 3, errorRate: 0.3, avgLatencyMs: 35, restarts: 0 },
      { serviceName: 'inventory-service', status: 'UP', ready: true, httpErrors: 0, errorRate: 0, avgLatencyMs: 15, restarts: 0 },
      { serviceName: 'payment-service', status: 'UP', ready: true, httpErrors: 0, errorRate: 0, avgLatencyMs: 15, restarts: 0 }
    ],
    logs: {
      anomalies: [
        { service: 'order-service', line: 'ECONNREFUSED 127.0.0.1:3001 calling user-service' }
      ]
    },
    events: [
      { reason: 'ServiceDown', message: 'Local service user-service is unreachable or terminated', involvedObject: { name: 'user-service' } }
    ]
  };

  const diag = rca.analyze(snapshot);
  assert.equal(diag.hasAnomaly, true);
  assert.equal(diag.rootCauseService, 'user-service');
  assert.equal(diag.faultType, 'pod_crash');
});

test('EvaluatorServer exposes all /api/demo/* endpoints alongside Universal RCA routes', () => {
  const { app, localCluster } = createEvaluatorServer();
  assert.ok(localCluster instanceof LocalClusterManager);

  const routes = app._router.stack
    .filter(layer => layer.route)
    .map(layer => layer.route.path);

  for (const expected of [
    '/',
    '/health',
    '/api/demo/status',
    '/api/demo/start',
    '/api/demo/stop',
    '/api/demo/traffic',
    '/api/demo/order',
    '/api/demo/logs',
    '/api/demo/fault',
    '/api/rca/analyze',
    '/api/self-heal/execute'
  ]) {
    assert.ok(routes.includes(expected), `Expected route ${expected} to be registered`);
  }
});

test('Dashboard UI inline script parses cleanly with valid JavaScript syntax', () => {
  const html = fs.readFileSync(path.resolve(__dirname, '../harness/public/index.html'), 'utf8');
  const match = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(match, 'Expected <script> block in index.html');
  assert.doesNotThrow(() => {
    new vm.Script(match[1], { filename: 'harness/public/index.html' });
  });
});

test('Unmanaged Project (flight-system) - Discovery and RCA Causal Path Localization', async () => {
  const path = require('path');
  const UnmanagedConnector = require('../harness/lib/unmanagedConnector');

  const unmanagedDir = path.resolve(__dirname, '../../sample-unmanaged-app');
  const connector = new UnmanagedConnector();
  const loaded = connector.loadProjectConfig(unmanagedDir);
  assert.equal(loaded.namespace, 'flight-system');
  assert.equal(loaded.targets.length, 5);
  assert.ok(loaded.targets.some(t => t.name === 'airline-payment'));
  assert.ok(loaded.targets.some(t => t.name === 'flight-booking'));
  assert.ok(loaded.dependencies.some(e => e.source === 'flight-booking' && e.target === 'airline-payment'));

  const topology = {
    deployments: loaded.targets.map(t => ({ name: t.name, replicas: 1 }))
  };
  connector.explicitDependencies = loaded.dependencies;
  const graph = await connector.inferDependencyGraph(topology);
  assert.ok(graph.edges.some(e => e.source === 'flight-booking' && e.target === 'airline-payment'));

  const rca = new MultimodalRcaEngine();
  const snapshot = {
    connectedNamespace: 'flight-system',
    topology: {
      deployments: topology.deployments,
      inferredDependencies: graph.edges
    },
    metrics: [
      { serviceName: 'flight-gateway', status: 'UP', ready: true, httpErrors: 4 },
      { serviceName: 'flight-booking', status: 'UP', ready: true, httpErrors: 4 },
      { serviceName: 'airline-payment', status: 'DOWN', ready: false, httpErrors: 4 }
    ],
    logs: {
      anomalies: [
        { service: 'flight-gateway', line: 'Gateway booking request returned upstream error (status 402)' },
        { service: 'flight-booking', line: 'Payment failed for booking: airline-payment returned 402' },
        { service: 'airline-payment', line: 'Payment declined: Bank simulator rejected transaction' }
      ]
    },
    events: [
      { reason: 'Unhealthy', message: 'airline-payment /ready returned 503', involvedObject: { name: 'airline-payment' } }
    ]
  };

  const diagnosis = rca.analyze(snapshot);
  assert.equal(diagnosis.hasAnomaly, true);
  assert.equal(diagnosis.rootCauseService, 'airline-payment');
  assert.equal(diagnosis.faultType, 'payment_failure');
  assert.ok(diagnosis.causalPath.includes('flight-booking'));
  assert.equal(diagnosis.causalPath[diagnosis.causalPath.length - 1], 'airline-payment');
});
