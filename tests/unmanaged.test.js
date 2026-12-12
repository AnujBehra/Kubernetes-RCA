'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const test = require('node:test');
const assert = require('node:assert');
const express = require('express');
const LogHarvester = require('../harness/lib/logHarvester');
const UnmanagedConnector = require('../harness/lib/unmanagedConnector');
const MultimodalRcaEngine = require('../harness/lib/rcaEngine');
const SelfHealingEngine = require('../harness/lib/selfHealing');
const { createEvaluatorServer } = require('../harness/evaluatorServer');

test('Unmanaged Connector - LogHarvester Anomaly Pattern Extraction', () => {
  const harvester = new LogHarvester({ namespace: 'unmanaged-app' });

  const entryNormal = harvester.parseLine('2026-11-02T04:00:00Z [INFO] Successfully processed request for item 4829', 'cart-pod-123', 'cart-service');
  assert.ok(entryNormal);
  assert.strictEqual(entryNormal.isAnomaly, false);
  assert.strictEqual(entryNormal.level, 'INFO');
  assert.strictEqual(entryNormal.serviceName, 'cart-service');

  const entryError = harvester.parseLine('java.lang.NullPointerException: Cannot invoke DatabaseConnection.execute() because connection is null', 'checkout-pod-999', 'checkout-service');
  assert.ok(entryError);
  assert.strictEqual(entryError.isAnomaly, true);
  assert.strictEqual(entryError.level, 'ERROR');
  assert.ok(entryError.patternMatch);

  const entry504 = harvester.parseLine('[ERROR] HTTP 504 Gateway Timeout while calling http://inventory-service:3003', 'gateway-pod-111', 'api-gateway');
  assert.ok(entry504);
  assert.strictEqual(entry504.isAnomaly, true);

  const anomaliesOnly = harvester.getLogs({ anomalyOnly: true });
  assert.strictEqual(anomaliesOnly.length, 2);
});

test('Unmanaged Connector - Snapshot Assembly & Graph Inference (Env & Ingress Fallback)', async () => {
  const connector = new UnmanagedConnector({ namespace: 'test-unmanaged-ecommerce' });

  // Case A: Ingress heuristic fallback when no env vars exist
  const mockTopology = {
    deployments: [
      { name: 'frontend', replicas: 2, readyReplicas: 2, containers: [] },
      { name: 'cartservice', replicas: 1, readyReplicas: 1, containers: [] },
      { name: 'paymentservice', replicas: 1, readyReplicas: 1, containers: [] }
    ],
    services: [],
    pods: []
  };

  const fallbackGraph = await connector.inferDependencyGraph(mockTopology);
  assert.strictEqual(fallbackGraph.nodes.length, 3);
  assert.ok(fallbackGraph.edges.some(e => e.source === 'frontend' && e.target === 'cartservice'));

  // Case B: Kubernetes container env variable multi-hop inference
  const envTopology = {
    deployments: [
      { name: 'shop-edge', replicas: 1, containers: [{ name: 'edge', env: { CART_URL: 'http://cart-api:4001' } }] },
      { name: 'cart-api', replicas: 1, containers: [{ name: 'cart', env: { LEDGER_HOST: 'billing-ledger' } }] },
      { name: 'billing-ledger', replicas: 1, containers: [{ name: 'ledger', env: {} }] }
    ],
    services: [],
    pods: []
  };

  const envGraph = await connector.inferDependencyGraph(envTopology);
  assert.ok(envGraph.edges.some(e => e.source === 'shop-edge' && e.target === 'cart-api' && e.type === 'k8s_env_inferred'));
  assert.ok(envGraph.edges.some(e => e.source === 'cart-api' && e.target === 'billing-ledger' && e.type === 'k8s_env_inferred'));
  assert.strictEqual(envGraph.edges.some(e => e.source === 'shop-edge' && e.target === 'billing-ledger'), false);
});

test('Unmanaged Connector - Multimodal Anomaly Detection Flags', async () => {
  const connector = new UnmanagedConnector({ namespace: 'mock-ns' });

  connector.logHarvester.parseLine('[FATAL] Database connection pool exhausted', 'order-1', 'order-service');
  connector.logHarvester.parseLine('[ERROR] ECONNREFUSED on order-service:5432', 'order-1', 'order-service');
  connector.logHarvester.parseLine('[CRITICAL] Panic: runtime error nil pointer', 'order-1', 'order-service');

  const errorLogs = connector.logHarvester.getLogs({ anomalyOnly: true });
  assert.strictEqual(errorLogs.length, 3);
});

test('Unmanaged Connector - Connects to Arbitrary HTTP Project, Runs RCA & Self-Heals', async () => {
  function startEphemeralService(name, { initialErrors = 0, downstreamTarget = null } = {}) {
    const app = express();
    app.use(express.json());
    const state = { faulty: false, dbErrors: initialErrors, httpErrors: 0, logs: [] };

    app.get('/health', (req, res) => res.json({ status: 'UP', service: name }));
    app.get('/ready', (req, res) => {
      if (state.faulty) return res.status(503).json({ status: 'NOT_READY' });
      return res.json({ status: 'READY' });
    });
    app.get('/metrics', (req, res) => {
      let body = `http_requests_total{service="${name}"} 10\n`;
      body += `http_request_errors_total{service="${name}"} ${state.httpErrors}\n`;
      body += `database_query_errors_total{service="${name}"} ${state.dbErrors}\n`;
      if (downstreamTarget) {
        body += `downstream_requests_total{target_service="${downstreamTarget}",method="POST",status_code="200"} 10\n`;
      }
      res.type('text/plain').send(body);
    });
    app.get('/logs', (req, res) => res.json({ logs: state.logs }));
    app.post('/api/fault', (req, res) => {
      state.faulty = true;
      state.dbErrors += 4;
      state.httpErrors += 4;
      state.logs.push({ level: 'error', msg: `DB_CONNECTION_ERROR: pool timeout on ${name}` });
      res.json({ injected: true });
    });
    app.post('/api/restore', (req, res) => {
      state.faulty = false;
      state.logs = [];
      res.json({ restored: true });
    });

    return new Promise(resolve => {
      const server = http.createServer(app);
      server.listen(0, '127.0.0.1', () => {
        const port = server.address().port;
        resolve({ name, port, server, state });
      });
    });
  }

  // Launch 3 totally arbitrary HTTP services (edge -> auth -> ledger) with dynamic OS ports
  const ledger = await startEphemeralService('billing-ledger');
  const auth = await startEphemeralService('auth-worker', { downstreamTarget: 'billing-ledger' });
  const edge = await startEphemeralService('shop-edge', { downstreamTarget: 'auth-worker' });

  try {
    const connector = new UnmanagedConnector();
    const rcaEngine = new MultimodalRcaEngine();
    const healer = new SelfHealingEngine({ chaos: connector.chaos, connector });

    // Connect purely by bare ports (auto-discovers names + downstream edges from Prometheus!)
    const connRes = await connector.connect({
      ports: `${edge.port},${auth.port},${ledger.port}`,
      namespace: 'arbitrary-shop'
    });

    assert.strictEqual(connRes.mode, 'http');
    assert.deepStrictEqual(connRes.discoveredServices.sort(), ['auth-worker', 'billing-ledger', 'shop-edge']);
    assert.ok(connRes.topology.inferredDependencies.some(e => e.source === 'shop-edge' && e.target === 'auth-worker'));
    assert.ok(connRes.topology.inferredDependencies.some(e => e.source === 'auth-worker' && e.target === 'billing-ledger'));

    // Healthy check
    const healthySnap = await connector.getMultimodalSnapshot();
    const healthyDiag = rcaEngine.analyze(healthySnap);
    assert.strictEqual(healthyDiag.hasAnomaly, false);

    // Inject chaos on leaf 'billing-ledger' and also add secondary symptom errors on upstream 'shop-edge'
    await connector.chaos.injectFault({ targetService: 'billing-ledger', faultType: 'db-failure' });
    edge.state.httpErrors += 6;
    edge.state.logs.push({ level: 'error', msg: 'HTTP 502 Bad Gateway downstream failed' });

    const degradedSnap = await connector.getMultimodalSnapshot();
    const diagnosis = rcaEngine.analyze(degradedSnap);

    assert.strictEqual(diagnosis.hasAnomaly, true);
    assert.strictEqual(diagnosis.rootCauseService, 'billing-ledger');
    assert.deepStrictEqual(diagnosis.causalPath, ['shop-edge', 'auth-worker', 'billing-ledger']);

    // Self-heal & verify baseline reset clears anomaly cleanly
    const healRes = await healer.remediate({
      service: 'billing-ledger',
      faultInjectedAt: connector.chaos.getActiveChaos().injectedAt
    });
    assert.strictEqual(healRes.rolloutSuccessful, true);

    const afterSnap = await connector.getMultimodalSnapshot();
    const afterDiag = rcaEngine.analyze(afterSnap);
    assert.strictEqual(afterDiag.hasAnomaly, false);
  } finally {
    edge.server.close();
    auth.server.close();
    ledger.server.close();
  }
});

test('Unmanaged Connector - Docker Compose Parser & Evaluator Push Ingestion API', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rca-compose-test-'));
  const composeFile = path.join(tmpDir, 'docker-compose.yml');
  fs.writeFileSync(composeFile, `
services:
  web-proxy:
    image: nginx:alpine
    ports:
      - "9000:80"
    depends_on:
      - catalog-api
  catalog-api:
    container_name: custom-catalog
    ports:
      - "9001:9001"
    environment:
      - DB_PROXY_URL=http://inventory-db:9002
  inventory-db:
    ports:
      - "9002:9002"
`.trim());

  try {
    const connector = new UnmanagedConnector();
    const loaded = connector.loadProjectConfig(tmpDir);
    assert.strictEqual(loaded.targets.length, 3);
    assert.ok(loaded.dependencies.some(e => e.source === 'web-proxy' && e.target === 'catalog-api'));
    assert.ok(loaded.dependencies.some(e => e.source === 'catalog-api' && e.target === 'inventory-db'));

    // Also verify EvaluatorServer push telemetry ingestion + RCA localization without needing HTTP targets
    const { app } = createEvaluatorServer({ namespace: 'arbitrary-push-test' });
    const srv = await new Promise(resolve => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const baseUrl = `http://127.0.0.1:${srv.address().port}`;
    const axios = require('axios').create({ proxy: false });

    try {
      await axios.post(`${baseUrl}/api/unmanaged/ingest`, {
        service: 'worker-a',
        metrics: { status: 'UP', ready: true, httpErrors: 3 },
        dependencies: [{ source: 'worker-a', target: 'worker-b' }]
      });
      await axios.post(`${baseUrl}/api/unmanaged/ingest`, {
        service: 'worker-b',
        metrics: { status: 'DOWN', ready: false, dbErrors: 5 },
        logs: ['FATAL: PostgreSQL connection pool deadlock on worker-b']
      });

      const rcaRes = await axios.post(`${baseUrl}/api/rca/analyze`, {});
      assert.strictEqual(rcaRes.data.success, true);
      assert.strictEqual(rcaRes.data.data.diagnosis.hasAnomaly, true);
      assert.strictEqual(rcaRes.data.data.diagnosis.rootCauseService, 'worker-b');
    } finally {
      srv.close();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
