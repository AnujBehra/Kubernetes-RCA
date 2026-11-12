'use strict';

const path = require('path');
const express = require('express');
const cors = require('cors');
const K8sDiscovery = require('./lib/k8sDiscovery');
const UniversalChaos = require('./lib/universalChaos');
const EvaluationMetrics = require('./lib/evaluationMetrics');
const UnmanagedConnector = require('./lib/unmanagedConnector');
const MultimodalRcaEngine = require('./lib/rcaEngine');
const SelfHealingEngine = require('./lib/selfHealing');

/**
 * Universal Real-Time RCA Evaluation & Benchmark Daemon.
 * Acts as the official scoring referee and chaos orchestrator for
 * external AI/ML Root Cause Analysis engines testing against ANY Kubernetes app.
 */
function createEvaluatorServer({
  port = 8080,
  namespace = 'rca-microservices',
  kubeconfig = null,
  context = null,
  adminToken = 'rca-chaos-token'
} = {}) {
  const app = express();
  app.use(cors());
  app.use(express.json());

  const connector = new UnmanagedConnector({ namespace, kubeconfig, context, adminToken });
  const discovery = connector.discovery;
  const chaos = connector.chaos;
  const metrics = new EvaluationMetrics();
  const rcaEngine = new MultimodalRcaEngine();
  const selfHealing = new SelfHealingEngine({ namespace, kubeconfig, context, chaos });

  let autoPilotInterval = null;
  let autoPilotActive = false;

  // SSE client connections for real-time live evaluation streaming
  const sseClients = [];

  function broadcastSSE(eventType, data) {
    sseClients.forEach(client => {
      client.write(`event: ${eventType}\ndata: ${JSON.stringify(data)}\n\n`);
    });
  }

  // Serve plain control panel UI
  app.get('/', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'index.html'));
  });

  // 1. Health check of evaluation daemon
  app.get('/health', (req, res) => {
    res.json({ status: 'UP', service: 'rca-benchmark-referee', targetNamespace: discovery.namespace, timestamp: new Date().toISOString() });
  });

  // 2. Discover Kubernetes topology of ANY target namespace
  app.get('/api/k8s/topology', async (req, res) => {
    const ns = req.query.namespace || discovery.namespace;
    discovery.setNamespace(ns);
    const topology = await discovery.discoverTopology();
    res.json({ success: true, data: topology });
  });

  // ── UNMANAGED PROJECT ADAPTER ENDPOINTS ──────────────────────────────────────

  // Configure connection to an unmanaged project (namespace, kubeconfig, cluster context)
  app.post('/api/unmanaged/connect', async (req, res) => {
    const { namespace: targetNs, kubeconfig, context } = req.body || {};
    if (targetNs) connector.setNamespace(targetNs);
    if (kubeconfig) connector.setKubeconfig(kubeconfig);
    if (context) connector.context = context;

    const topology = await connector.discovery.discoverTopology();
    broadcastSSE('unmanaged_connected', { namespace: connector.namespace, topology });

    res.json({
      success: true,
      message: `Connected to unmanaged project in namespace '${connector.namespace}'`,
      connectedNamespace: connector.namespace,
      discoveredServices: topology.deployments.map(d => d.name),
      podCount: topology.podCount
    });
  });

  // Full multimodal snapshot for external AI/RCA ingestion (Metrics, Logs, Events, Topology)
  app.get('/api/unmanaged/snapshot', async (req, res) => {
    if (req.query.namespace) connector.setNamespace(req.query.namespace);
    const snapshot = await connector.getMultimodalSnapshot();
    res.json({ success: true, data: snapshot });
  });

  // Query harvested unmanaged logs with regex error extraction
  app.get('/api/unmanaged/logs', (req, res) => {
    const { service, anomalyOnly, limit } = req.query;
    const logs = connector.logHarvester.getLogs({
      serviceName: service,
      anomalyOnly: anomalyOnly === 'true',
      limit: parseInt(limit || '100', 10)
    });
    res.json({ success: true, count: logs.length, data: logs });
  });

  // Query live Kubernetes warning events
  app.get('/api/unmanaged/events', async (req, res) => {
    const events = await connector.harvestEvents();
    res.json({ success: true, count: events.length, data: events });
  });

  // ── AUTONOMOUS MULTIMODAL RCA ENGINE & SELF-HEALING ──────────────────────────

  // Perform live Multimodal Root Cause Analysis on current cluster state
  app.post('/api/rca/analyze', async (req, res) => {
    try {
      const { namespace: targetNs } = req.body || {};
      if (targetNs) {
        connector.setNamespace(targetNs);
        selfHealing.setNamespace(targetNs);
      }

      const snapshot = await connector.getMultimodalSnapshot();
      const diagnosis = rcaEngine.analyze(snapshot);

      broadcastSSE('rca_diagnosis', diagnosis);

      res.json({
        success: true,
        data: {
          snapshotSummary: {
            serviceCount: snapshot.topology?.deployments?.length || 0,
            logAnomalyCount: snapshot.logs?.anomalies?.length || 0,
            eventCount: snapshot.events?.length || 0
          },
          diagnosis
        }
      });
    } catch (err) {
      res.status(500).json({ success: false, error: err.message });
    }
  });

  // Execute Automated Self-Healing Remediation
  app.post('/api/self-heal/execute', async (req, res) => {
    try {
      const { service, action, params, namespace: targetNs } = req.body || {};
      if (targetNs) {
        selfHealing.setNamespace(targetNs);
      }

      const activeChaos = chaos.getActiveChaos();
      const faultInjectedAt = activeChaos ? activeChaos.injectedAt : null;

      const result = await selfHealing.remediate({
        service,
        action: action || 'rollout_restart',
        params: params || {},
        faultInjectedAt
      });

      broadcastSSE('cluster_healed', result);

      res.json({
        success: true,
        message: `Self-healing action '${result.action}' executed successfully on '${service || 'all'}'`,
        result
      });
    } catch (err) {
      res.status(500).json({ success: false, error: err.message });
    }
  });

  // Toggle Autonomous RCA & Self-Healing Monitor (Auto-Pilot)
  app.post('/api/rca/auto-pilot', (req, res) => {
    const { enabled, intervalMs = 3000, autoHeal = true } = req.body || {};

    if (enabled && !autoPilotActive) {
      autoPilotActive = true;
      autoPilotInterval = setInterval(async () => {
        try {
          const snapshot = await connector.getMultimodalSnapshot();
          const diagnosis = rcaEngine.analyze(snapshot);

          if (diagnosis.hasAnomaly && diagnosis.confidence >= 0.7) {
            broadcastSSE('rca_anomaly_detected', diagnosis);

            const activeChaos = chaos.getActiveChaos();
            if (activeChaos) {
              const evalScore = metrics.evaluateRun({
                groundTruth: activeChaos,
                prediction: diagnosis
              });
              broadcastSSE('prediction_evaluated', { score: evalScore, aggregate: metrics.getAggregateStats() });
            }

            if (autoHeal && diagnosis.rootCauseService) {
              const healResult = await selfHealing.remediate({
                service: diagnosis.rootCauseService,
                action: diagnosis.recommendedAction?.action || 'rollout_restart',
                faultInjectedAt: activeChaos?.injectedAt || null
              });
              broadcastSSE('cluster_healed', healResult);
            }
          }
        } catch (_) {}
      }, intervalMs);

      broadcastSSE('auto_pilot_started', { intervalMs, autoHeal });
      return res.json({ success: true, message: 'Autonomous RCA monitor enabled', active: true });
    } else if (!enabled && autoPilotActive) {
      clearInterval(autoPilotInterval);
      autoPilotActive = false;
      autoPilotInterval = null;
      broadcastSSE('auto_pilot_stopped', {});
      return res.json({ success: true, message: 'Autonomous RCA monitor disabled', active: false });
    }

    return res.json({ success: true, active: autoPilotActive });
  });

  app.get('/api/rca/auto-pilot/status', (req, res) => {
    res.json({ success: true, active: autoPilotActive, history: selfHealing.getHistory() });
  });

  // ─────────────────────────────────────────────────────────────────────────────

  // 3. Trigger Chaos Injection (Records Ground Truth T0)
  app.post('/api/chaos/inject', async (req, res) => {
    try {
      const { targetNamespace, targetService, faultType, params } = req.body || {};
      if (targetNamespace) {
        discovery.setNamespace(targetNamespace);
        chaos.setNamespace(targetNamespace);
      }

      if (!targetService || !faultType) {
        return res.status(400).json({ success: false, error: 'targetService and faultType are required' });
      }

      const activeChaos = await chaos.injectFault({ targetService, faultType, params });
      broadcastSSE('chaos_injected', activeChaos);

      return res.status(200).json({
        success: true,
        message: `Fault '${faultType}' successfully injected on service '${targetService}'`,
        groundTruth: activeChaos
      });
    } catch (err) {
      return res.status(500).json({ success: false, error: err.message });
    }
  });

  // 4. Restore Cluster Health (Clears Faults)
  app.post('/api/chaos/restore', async (req, res) => {
    try {
      const result = await chaos.restoreHealth();
      broadcastSSE('cluster_restored', result);
      return res.status(200).json({ success: true, result });
    } catch (err) {
      return res.status(500).json({ success: false, error: err.message });
    }
  });

  // 5. RECEIVE REAL-TIME PREDICTIONS FROM EXTERNAL RCA FRAMEWORK
  app.post('/api/rca-prediction', (req, res) => {
    const prediction = req.body || {};
    const activeChaos = chaos.getActiveChaos();

    if (!activeChaos) {
      return res.status(400).json({
        success: false,
        error: 'NO_ACTIVE_CHAOS_RUN',
        message: 'No ground-truth fault is currently active to evaluate this prediction against. Inject chaos first.'
      });
    }

    if (!prediction.rootCauseService) {
      return res.status(400).json({ success: false, error: 'Prediction body must include rootCauseService' });
    }

    // Evaluate accuracy and latencies against Ground Truth
    const score = metrics.evaluateRun({
      groundTruth: activeChaos,
      prediction,
      restoredAt: prediction.restoredAt || null
    });

    broadcastSSE('prediction_evaluated', { score, aggregate: metrics.getAggregateStats() });

    return res.status(200).json({
      success: true,
      message: 'RCA prediction evaluated against active Ground Truth',
      evaluation: score,
      aggregateSoFar: metrics.getAggregateStats()
    });
  });

  // 6. Query Aggregate Benchmark Report
  app.get('/api/benchmark/report', (req, res) => {
    const format = req.query.format || 'json';
    if (format === 'markdown' || format === 'md') {
      res.set('Content-Type', 'text/markdown');
      return res.send(metrics.generateMarkdownReport());
    }
    return res.json({
      success: true,
      stats: metrics.getAggregateStats(),
      markdown: metrics.generateMarkdownReport()
    });
  });

  // 7. Live SSE Stream
  app.get('/api/benchmark/stream', (req, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders();

    sseClients.push(res);
    res.write(`event: connected\ndata: ${JSON.stringify({ activeChaos: chaos.getActiveChaos(), stats: metrics.getAggregateStats() })}\n\n`);

    req.on('close', () => {
      const idx = sseClients.indexOf(res);
      if (idx !== -1) sseClients.splice(idx, 1);
    });
  });

  return { app, discovery, chaos, metrics, connector, rcaEngine, selfHealing };
}

// Direct execution entrypoint
if (require.main === module) {
  const PORT = parseInt(process.env.HARNESS_PORT || '8080', 10);
  const NAMESPACE = process.env.TARGET_NAMESPACE || 'rca-microservices';
  const { app } = createEvaluatorServer({ port: PORT, namespace: NAMESPACE });

  app.listen(PORT, () => {
    console.log(`[RCA Evaluator Referee] Listening on port ${PORT}`);
    console.log(`Target Kubernetes Namespace: '${NAMESPACE}'`);
    console.log(`Endpoint for External RCA Predictions: POST http://localhost:${PORT}/api/rca-prediction`);
  });
}

module.exports = {
  createEvaluatorServer
};
