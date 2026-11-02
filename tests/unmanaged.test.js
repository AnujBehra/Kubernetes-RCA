'use strict';

const test = require('node:test');
const assert = require('node:assert');
const LogHarvester = require('../harness/lib/logHarvester');
const UnmanagedConnector = require('../harness/lib/unmanagedConnector');

test('Unmanaged Connector - LogHarvester Anomaly Pattern Extraction', () => {
  const harvester = new LogHarvester({ namespace: 'unmanaged-app' });

  // 1. Normal log line
  const entryNormal = harvester.parseLine('2026-11-02T04:00:00Z [INFO] Successfully processed request for item 4829', 'cart-pod-123', 'cart-service');
  assert.ok(entryNormal);
  assert.strictEqual(entryNormal.isAnomaly, false);
  assert.strictEqual(entryNormal.level, 'INFO');
  assert.strictEqual(entryNormal.serviceName, 'cart-service');

  // 2. Critical error line (Java/Python/Go Exception / NullPointer)
  const entryError = harvester.parseLine('java.lang.NullPointerException: Cannot invoke DatabaseConnection.execute() because connection is null', 'checkout-pod-999', 'checkout-service');
  assert.ok(entryError);
  assert.strictEqual(entryError.isAnomaly, true);
  assert.strictEqual(entryError.level, 'ERROR');
  assert.ok(entryError.patternMatch);

  // 3. HTTP 504 Gateway Timeout log
  const entry504 = harvester.parseLine('[ERROR] HTTP 504 Gateway Timeout while calling http://inventory-service:3003', 'gateway-pod-111', 'api-gateway');
  assert.ok(entry504);
  assert.strictEqual(entry504.isAnomaly, true);

  // 4. Query buffer with anomaly filter
  const anomaliesOnly = harvester.getLogs({ anomalyOnly: true });
  assert.strictEqual(anomaliesOnly.length, 2);
});

test('Unmanaged Connector - Snapshot Assembly & Graph Inference', async () => {
  const connector = new UnmanagedConnector({ namespace: 'test-unmanaged-ecommerce' });

  const mockTopology = {
    deployments: [
      { name: 'frontend', replicas: 2, readyReplicas: 2, containers: [] },
      { name: 'cartservice', replicas: 1, readyReplicas: 1, containers: [] },
      { name: 'paymentservice', replicas: 1, readyReplicas: 1, containers: [] }
    ],
    services: [
      { name: 'frontend', spec: { type: 'ClusterIP' } },
      { name: 'cartservice', spec: { type: 'ClusterIP' } },
      { name: 'paymentservice', spec: { type: 'ClusterIP' } }
    ],
    pods: [
      { name: 'frontend-abc', phase: 'Running', restartCount: 0, labels: { app: 'frontend' } },
      { name: 'cartservice-xyz', phase: 'Running', restartCount: 4, labels: { app: 'cartservice' } }
    ]
  };

  const graph = await connector.inferDependencyGraph(mockTopology);
  assert.ok(graph.nodes);
  assert.strictEqual(graph.nodes.length, 3);
  assert.ok(graph.edges.length > 0);
  assert.strictEqual(graph.edges[0].source, 'frontend');
});

test('Unmanaged Connector - Multimodal Anomaly Detection Flags', async () => {
  const connector = new UnmanagedConnector({ namespace: 'mock-ns' });

  // Add sample anomalous logs to harvester
  connector.logHarvester.parseLine('[FATAL] Database connection pool exhausted', 'order-1', 'order-service');
  connector.logHarvester.parseLine('[ERROR] ECONNREFUSED on order-service:5432', 'order-1', 'order-service');
  connector.logHarvester.parseLine('[CRITICAL] Panic: runtime error nil pointer', 'order-1', 'order-service');

  // Verify that active anomalies list flags high error log frequency
  const errorLogs = connector.logHarvester.getLogs({ anomalyOnly: true });
  assert.strictEqual(errorLogs.length, 3);
});
