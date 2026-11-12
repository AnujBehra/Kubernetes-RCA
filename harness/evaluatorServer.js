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
const { LocalClusterManager } = require('./lib/localClusterManager');

/**
 * Universal Real-Time RCA Evaluation & Benchmark Daemon.
 * Acts as the official scoring referee and chaos orchestrator for
 * external AI/ML Root Cause Analysis engines testing against ANY Kubernetes app
 * or the built-in live 5-service local HTTP cluster.
 */
function createEvaluatorServer({
  port = 8080,
  namespace = 'rca-microservices',
  kubeconfig = null,
  context = null,
  adminToken = 'rca-chaos-token',
  localCluster: providedLocalCluster = null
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
  const localCluster = providedLocalCluster || new LocalClusterManager({ adminToken });

  let autoPilotInterval = null;
  let autoPilotActive = false;
  let localActiveChaos = null;

  function isLocalMode(targetNs) {
    const ns = targetNs || connector.namespace || discovery.namespace;
    return localCluster.isRunning() && (!ns || ns === 'local-cluster' || ns === 'rca-microservices');
  }

  async function remediateLocal({ service, action = 'rollout_restart', faultInjectedAt = null }) {
    const startedAt = Date.now();
    const target = service || localActiveChaos?.groundTruthService || 'all';
    const restoreRes = await localCluster.restoreService(target === 'all' ? undefined : target);
    const completedAt = Date.now();
    const remediationDurationMs = completedAt - startedAt;
    const t0 = faultInjectedAt ? new Date(faultInjectedAt).getTime() : startedAt;
    const mttrSeconds = parseFloat((Math.max(0, completedAt - t0) / 1000).toFixed(2));

    const record = {
      service: target,
      action,
      commandExecuted: target === 'all'
        ? 'local-cluster restore-all (clear faults + restart killed processes)'
        : `local-cluster remediate '${target}' (${action})`,
      statusMessage: restoreRes.restored
        ? `Restored live local service '${target}' and reset anomaly baseline`
        : `Completed remediation check for '${target}'`,
      rolloutSuccessful: true,
      remediationDurationMs,
      mttrSeconds,
      timestamp: new Date().toISOString()
    };

    selfHealing.remediationHistory.push(record);
    localActiveChaos = null;
    return record;
  }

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

  // 2. Discover Kubernetes topology of ANY target namespace (or active local cluster)
  app.get('/api/k8s/topology', async (req, res) => {
    const ns = req.query.namespace || discovery.namespace;
    discovery.setNamespace(ns);
    if (isLocalMode(ns)) {
      const snapshot = await localCluster.collectMultimodalSnapshot();
      return res.json({ success: true, mode: 'local-cluster', data: snapshot.topology });
    }
    const topology = await discovery.discoverTopology();
    return res.json({ success: true, mode: 'kubernetes', data: topology });
  });

  // ── BUILT-IN LIVE 5-SERVICE HTTP DEMO ENDPOINTS ──────────────────────────────

  app.get('/api/demo/status', async (req, res) => {
    const summary = localCluster.getClusterSummary();
    const serviceHealth = localCluster.isRunning() ? await localCluster.getServiceHealthList() : [];
    res.json({
      success: true,
      data: {
        ...summary,
        serviceHealth,
        activeChaos: localActiveChaos
      }
    });
  });

  app.post('/api/demo/start', async (req, res) => {
    try {
      const { traffic = true, intervalMs = 1200 } = req.body || {};
      const result = await localCluster.startAll();
      if (traffic) localCluster.startTraffic(intervalMs);
      const summary = localCluster.getClusterSummary();
      broadcastSSE('demo_started', summary);
      res.json({ success: true, data: { ...result, ...summary } });
    } catch (err) {
      res.status(500).json({ success: false, error: err.message });
    }
  });

  app.post('/api/demo/stop', async (req, res) => {
    try {
      await localCluster.stopAll();
      localActiveChaos = null;
      broadcastSSE('demo_stopped', {});
      res.json({ success: true, message: 'Local 5-service cluster stopped' });
    } catch (err) {
      res.status(500).json({ success: false, error: err.message });
    }
  });

  app.post('/api/demo/traffic', (req, res) => {
    const { enabled, intervalMs = 1200 } = req.body || {};
    if (!localCluster.isRunning()) {
      return res.status(400).json({ success: false, error: 'Local cluster is not running' });
    }
    if (enabled) {
      localCluster.startTraffic(intervalMs);
    } else {
      localCluster.stopTraffic();
    }
    return res.json({ success: true, data: localCluster.getClusterSummary() });
  });

  app.post('/api/demo/order', async (req, res) => {
    if (!localCluster.isRunning()) {
      return res.status(400).json({ success: false, error: 'Local cluster is not running' });
    }
    try {
      const result = await localCluster.dispatchSingleOrder(req.body || {});
      return res.status(result.status >= 400 ? result.status : 201).json({
        success: result.status < 400,
        status: result.status,
        durationMs: result.durationMs,
        data: result.body,
        traffic: localCluster.getClusterSummary().traffic
      });
    } catch (err) {
      return res.status(500).json({ success: false, error: err.message });
    }
  });

  app.get('/api/demo/logs', (req, res) => {
    const limit = parseInt(req.query.limit || '50', 10);
    res.json({ success: true, data: localCluster.getRecentLogs(limit) });
  });

  app.post('/api/demo/fault', async (req, res) => {
    try {
      if (!localCluster.isRunning()) {
        return res.status(400).json({ success: false, error: 'Local cluster is not running' });
      }
      const { targetService, faultType, params } = req.body || {};
      if (!targetService || !faultType) {
        return res.status(400).json({ success: false, error: 'targetService and faultType are required' });
      }
      localActiveChaos = await localCluster.injectFault({ targetService, faultType, params });
      broadcastSSE('chaos_injected', localActiveChaos);
      return res.json({
        success: true,
        message: `Live fault '${faultType}' injected on '${targetService}'`,
        groundTruth: localActiveChaos
      });
    } catch (err) {
      return res.status(500).json({ success: false, error: err.message });
    }
  });

  // ── UNMANAGED PROJECT ADAPTER ENDPOINTS ──────────────────────────────────────

  // Configure connection to an unmanaged project (namespace, kubeconfig, cluster context)
  app.post('/api/unmanaged/connect', async (req, res) => {
    const { namespace: targetNs, kubeconfig, context } = req.body || {};
    if (targetNs) connector.setNamespace(targetNs);
    if (kubeconfig) connector.setKubeconfig(kubeconfig);
    if (context) connector.context = context;

    if (isLocalMode(targetNs)) {
      const snapshot = await localCluster.collectMultimodalSnapshot();
      broadcastSSE('unmanaged_connected', { namespace: 'local-cluster', topology: snapshot.topology });
      return res.json({
        success: true,
        mode: 'local-cluster',
        message: `Connected to live 5-service local HTTP cluster (${snapshot.topology.deployments.length} services running on :3000-:3004)`,
        connectedNamespace: 'local-cluster',
        discoveredServices: snapshot.topology.deployments.map(d => d.name),
        podCount: snapshot.topology.podCount
      });
    }

    const topology = await connector.discovery.discoverTopology();
    broadcastSSE('unmanaged_connected', { namespace: connector.namespace, topology });

    return res.json({
      success: true,
      mode: 'kubernetes',
      message: `Connected to unmanaged project in namespace '${connector.namespace}'`,
      connectedNamespace: connector.namespace,
      discoveredServices: topology.deployments.map(d => d.name),
      podCount: topology.podCount
    });
  });

  // Full multimodal snapshot for external AI/RCA ingestion (Metrics, Logs, Events, Topology)
  app.get('/api/unmanaged/snapshot', async (req, res) => {
    const targetNs = req.query.namespace;
    if (targetNs) connector.setNamespace(targetNs);
    if (isLocalMode(targetNs)) {
      const snapshot = await localCluster.collectMultimodalSnapshot();
      return res.json({ success: true, mode: 'local-cluster', data: snapshot });
    }
    const snapshot = await connector.getMultimodalSnapshot();
    return res.json({ success: true, mode: 'kubernetes', data: snapshot });
  });

  // Query harvested unmanaged logs with regex error extraction
  app.get('/api/unmanaged/logs', (req, res) => {
    const { service, anomalyOnly, limit } = req.query;
    if (isLocalMode()) {
      let logs = localCluster.getRecentLogs(parseInt(limit || '100', 10));
      if (service) logs = logs.filter(l => l.service === service);
      if (anomalyOnly === 'true') {
        logs = logs.filter(l => /error|exception|timeout|fail|unhealthy|down|50[0-4]/i.test(l.raw || l.msg || ''));
      }
      return res.json({ success: true, count: logs.length, data: logs });
    }
    const logs = connector.logHarvester.getLogs({
      serviceName: service,
      anomalyOnly: anomalyOnly === 'true',
      limit: parseInt(limit || '100', 10)
    });
    return res.json({ success: true, count: logs.length, data: logs });
  });

  // Query live Kubernetes warning events
  app.get('/api/unmanaged/events', async (req, res) => {
    if (isLocalMode()) {
      const snapshot = await localCluster.collectMultimodalSnapshot();
      return res.json({ success: true, count: snapshot.events.length, data: snapshot.events });
    }
    const events = await connector.harvestEvents();
    return res.json({ success: true, count: events.length, data: events });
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

      const useLocal = isLocalMode(targetNs);
      const snapshot = useLocal
        ? await localCluster.collectMultimodalSnapshot()
        : await connector.getMultimodalSnapshot();
      const diagnosis = rcaEngine.analyze(snapshot);

      let latestEval = null;
      const activeChaos = useLocal ? localActiveChaos : chaos.getActiveChaos();
      if (diagnosis.hasAnomaly && activeChaos) {
        latestEval = metrics.evaluateRun({ groundTruth: activeChaos, prediction: diagnosis });
        broadcastSSE('prediction_evaluated', { score: latestEval, aggregate: metrics.getAggregateStats() });
      }

      broadcastSSE('rca_diagnosis', diagnosis);

      res.json({
        success: true,
        mode: useLocal ? 'local-cluster' : 'kubernetes',
        data: {
          snapshotSummary: {
            serviceCount: snapshot.topology?.deployments?.length || 0,
            logAnomalyCount: snapshot.logs?.anomalies?.length || 0,
            eventCount: snapshot.events?.length || 0
          },
          diagnosis,
          evaluation: latestEval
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

      const useLocal = isLocalMode(targetNs);
      const activeChaos = useLocal ? localActiveChaos : chaos.getActiveChaos();
      const faultInjectedAt = activeChaos ? activeChaos.injectedAt : null;

      const result = useLocal
        ? await remediateLocal({
            service,
            action: action || 'rollout_restart',
            faultInjectedAt
          })
        : await selfHealing.remediate({
            service,
            action: action || 'rollout_restart',
            params: params || {},
            faultInjectedAt
          });

      broadcastSSE('cluster_healed', result);

      res.json({
        success: true,
        mode: useLocal ? 'local-cluster' : 'kubernetes',
        message: `Self-healing action '${result.action}' executed successfully on '${result.service || 'all'}'`,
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
          const useLocal = isLocalMode();
          const snapshot = useLocal
            ? await localCluster.collectMultimodalSnapshot()
            : await connector.getMultimodalSnapshot();
          const diagnosis = rcaEngine.analyze(snapshot);

          if (diagnosis.hasAnomaly && diagnosis.confidence >= 0.7) {
            broadcastSSE('rca_anomaly_detected', diagnosis);

            const activeChaos = useLocal ? localActiveChaos : chaos.getActiveChaos();
            if (activeChaos) {
              const evalScore = metrics.evaluateRun({
                groundTruth: activeChaos,
                prediction: diagnosis
              });
              broadcastSSE('prediction_evaluated', { score: evalScore, aggregate: metrics.getAggregateStats() });
            }

            if (autoHeal && diagnosis.rootCauseService) {
              const healResult = useLocal
                ? await remediateLocal({
                    service: diagnosis.rootCauseService,
                    action: diagnosis.recommendedAction?.action || 'rollout_restart',
                    faultInjectedAt: activeChaos?.injectedAt || null
                  })
                : await selfHealing.remediate({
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

      const useLocal = isLocalMode(targetNamespace);
      const activeChaos = useLocal
        ? await localCluster.injectFault({ targetService, faultType, params })
        : await chaos.injectFault({ targetService, faultType, params });
      if (useLocal) localActiveChaos = activeChaos;

      broadcastSSE('chaos_injected', activeChaos);

      return res.status(200).json({
        success: true,
        mode: useLocal ? 'local-cluster' : 'kubernetes',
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
      const useLocal = isLocalMode(req.body?.targetNamespace);
      const result = useLocal
        ? await localCluster.restoreService()
        : await chaos.restoreHealth();
      if (useLocal) localActiveChaos = null;
      broadcastSSE('cluster_restored', result);
      return res.status(200).json({ success: true, mode: useLocal ? 'local-cluster' : 'kubernetes', result });
    } catch (err) {
      return res.status(500).json({ success: false, error: err.message });
    }
  });

  // 5. RECEIVE REAL-TIME PREDICTIONS FROM EXTERNAL RCA FRAMEWORK
  app.post('/api/rca-prediction', (req, res) => {
    const prediction = req.body || {};
    const activeChaos = isLocalMode() ? (localActiveChaos || chaos.getActiveChaos()) : chaos.getActiveChaos();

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
    res.write(`event: connected\ndata: ${JSON.stringify({ activeChaos: localActiveChaos || chaos.getActiveChaos(), stats: metrics.getAggregateStats(), localClusterRunning: localCluster.isRunning() })}\n\n`);

    req.on('close', () => {
      const idx = sseClients.indexOf(res);
      if (idx !== -1) sseClients.splice(idx, 1);
    });
  });

  return { app, discovery, chaos, metrics, connector, rcaEngine, selfHealing, localCluster };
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
