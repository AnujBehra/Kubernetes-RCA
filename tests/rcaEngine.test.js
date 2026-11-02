'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const MultimodalRcaEngine = require('../harness/lib/rcaEngine');
const SelfHealingEngine = require('../harness/lib/selfHealing');

test('RCA Engine - Identifies Healthy Cluster', () => {
  const rca = new MultimodalRcaEngine();
  const healthySnapshot = {
    topology: {
      deployments: [{ name: 'frontend' }, { name: 'backend' }, { name: 'database' }],
      inferredDependencies: [{ source: 'frontend', target: 'backend' }]
    },
    metrics: [
      { serviceName: 'frontend', cpuUsage: '45m', memoryUsage: '80Mi', restarts: 0 },
      { serviceName: 'backend', cpuUsage: '60m', memoryUsage: '120Mi', restarts: 0 }
    ],
    logs: { anomalies: [] },
    events: []
  };

  const diagnosis = rca.analyze(healthySnapshot);
  assert.equal(diagnosis.hasAnomaly, false);
  assert.equal(diagnosis.rootCauseService, null);
  assert.equal(diagnosis.confidence, 0);
});

test('RCA Engine - Localizes Memory Leak and Pod Crash Root Cause', () => {
  const rca = new MultimodalRcaEngine();
  const degradedSnapshot = {
    topology: {
      deployments: [
        { name: 'api-gateway' },
        { name: 'order-service' },
        { name: 'inventory-service' },
        { name: 'payment-service' }
      ],
      inferredDependencies: [
        { source: 'api-gateway', target: 'order-service' },
        { source: 'order-service', target: 'inventory-service' }
      ]
    },
    metrics: [
      { serviceName: 'api-gateway', cpuUsage: '50m', memoryUsage: '70Mi' },
      { serviceName: 'order-service', cpuUsage: '80m', memoryUsage: '90Mi' },
      { serviceName: 'inventory-service', cpuUsage: '450m', memoryUsage: '600Mi', restarts: 3 }
    ],
    logs: {
      anomalies: [
        { service: 'api-gateway', line: 'HTTP 504 Gateway Timeout while calling order-service' },
        { service: 'order-service', line: 'ECONNREFUSED inventory-service:3003' },
        { service: 'inventory-service', line: 'FATAL: JavaScript heap out of memory (OOM)' }
      ]
    },
    events: [
      {
        reason: 'OOMKilled',
        message: 'Container killed due to OOM',
        involvedObject: { name: 'inventory-service-6f8d-x1' },
        count: 2
      }
    ]
  };

  const diagnosis = rca.analyze(degradedSnapshot);
  assert.equal(diagnosis.hasAnomaly, true);
  assert.equal(diagnosis.rootCauseService, 'inventory-service');
  assert.ok(diagnosis.confidence >= 0.85, `Expected confidence >= 0.85, got ${diagnosis.confidence}`);
  assert.equal(diagnosis.faultType, 'memory_leak');
  assert.ok(diagnosis.rankedCandidates.includes('inventory-service'));
  assert.ok(diagnosis.causalPath.length >= 2);
  assert.equal(diagnosis.causalPath[diagnosis.causalPath.length - 1], 'inventory-service');
  assert.equal(diagnosis.recommendedAction.action, 'rollout_restart');
});

test('RCA Engine - Topological Backwards Propagation to Culprit', () => {
  const rca = new MultimodalRcaEngine();
  const cascadingSnapshot = {
    topology: {
      deployments: [
        { name: 'web-ui' },
        { name: 'checkout-service' },
        { name: 'payment-gateway' }
      ],
      inferredDependencies: [
        { source: 'web-ui', target: 'checkout-service' },
        { source: 'checkout-service', target: 'payment-gateway' }
      ]
    },
    metrics: [],
    logs: {
      anomalies: [
        { service: 'web-ui', line: 'HTTP 500 downstream error' },
        { service: 'checkout-service', line: 'Payment failed with 503' },
        { service: 'payment-gateway', line: 'FATAL: database pool timeout' }
      ]
    },
    events: []
  };

  const diagnosis = rca.analyze(cascadingSnapshot);
  assert.equal(diagnosis.hasAnomaly, true);
  assert.equal(diagnosis.rootCauseService, 'payment-gateway');
  assert.equal(diagnosis.faultType, 'database_error');
  assert.deepEqual(diagnosis.causalPath, ['web-ui', 'checkout-service', 'payment-gateway']);
});

test('Self-Healing Engine - Execution Tracking and MTTR calculation', async () => {
  const healer = new SelfHealingEngine({ namespace: 'test-namespace' });
  const faultInjectedAt = new Date(Date.now() - 5000).toISOString();

  // Mock _exec to simulate kubectl command success
  healer._exec = (cmd) => `deployment.apps/order-service restarted (mock: ${cmd})`;

  const result = await healer.remediate({
    service: 'order-service',
    action: 'rollout_restart',
    faultInjectedAt
  });

  assert.equal(result.service, 'order-service');
  assert.equal(result.action, 'rollout_restart');
  assert.ok(result.commandExecuted.includes('kubectl rollout restart deployment order-service'));
  assert.ok(result.mttrSeconds >= 5.0);
  assert.equal(healer.getHistory().length, 1);
});
