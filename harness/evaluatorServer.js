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
const { TelemetryCollector } = require('./lib/telemetryCollector');
const { BaselineManager } = require('./lib/baselineManager');

/**
 * Universal Real-Time RCA Evaluation & Benchmark Daemon.
 * Acts as the official scoring referee and chaos orchestrator for
 * external AI/ML Root Cause Analysis engines testing against ANY Kubernetes app
 * or the built-in live 5-service local HTTP cluster.
 */
function createEvaluatorServer({
  port = 8081,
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
  const selfHealing = new SelfHealingEngine({ namespace, kubeconfig, context, chaos, connector });
  const localCluster = providedLocalCluster || new LocalClusterManager({ adminToken });
  const telemetryCollector = new TelemetryCollector({
    sampleIntervalMs: 1000,
    prometheusUrl: process.env.PROMETHEUS_URL || null
  });
  const baselineManager = new BaselineManager();
  try {
    baselineManager.loadBaseline();
  } catch (_) {}

  let autoPilotInterval = null;
  let autoPilotActive = false;
  let localActiveChaos = null;

  function isLocalMode(targetNs) {
    if (targetNs && (targetNs === 'local-cluster' || targetNs === 'rca-microservices')) {
      return localCluster.isRunning();
    }
    if (connector.registeredTargets.size > 0) {
      return false;
    }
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

  // 2. Discover topology of ANY target project or Kubernetes namespace (or active local cluster)
  app.get('/api/k8s/topology', async (req, res) => {
    const ns = req.query.namespace || discovery.namespace;
    if (isLocalMode(ns)) {
      discovery.setNamespace(ns);
      const snapshot = await localCluster.collectMultimodalSnapshot();
      return res.json({ success: true, mode: 'local-cluster', data: snapshot.topology });
    }
    if (connector.registeredTargets.size > 0 && (!req.query.namespace || req.query.namespace === connector.namespace)) {
      const snapshot = await connector.getMultimodalSnapshot();
      return res.json({ success: true, mode: connector.connectionMode, data: snapshot.topology });
    }
    discovery.setNamespace(ns);
    const snapshot = await connector.getMultimodalSnapshot();
    return res.json({ success: true, mode: connector.connectionMode || 'kubernetes', data: snapshot.topology });
  });

  // ── BUILT-IN LIVE 5-SERVICE HTTP DEMO ENDPOINTS ──────────────────────────────

  app.get('/api/demo/status', async (req, res) => {
    const summary = localCluster.getClusterSummary();
    const serviceHealth = localCluster.isRunning() ? await localCluster.getServiceHealthList() : [];
    const unmanagedConnected = connector.registeredTargets.size > 0 || !isLocalMode();
    let unmanaged = null;

    if (unmanagedConnected && connector.registeredTargets.size > 0) {
      try {
        const snap = await connector.getMultimodalSnapshot();
        unmanaged = {
          mode: snap.mode,
          namespace: snap.connectedNamespace,
          clusterStatus: snap.clusterStatus,
          liveSummary: snap.liveSummary,
          serviceHealth: (snap.metrics || []).map(m => ({
            name: m.serviceName || m.podName,
            port: m.port || null,
            url: m.url || null,
            up: m.status === 'UP',
            ready: m.ready !== false,
            cpuUsage: m.cpuUsage,
            memoryUsage: m.memoryUsage,
            httpErrors: m.httpErrors || 0,
            dbErrors: m.dbErrors || 0,
            avgLatencyMs: m.avgLatencyMs || 0
          })),
          inferredDependencies: snap.topology?.inferredDependencies || []
        };
      } catch (_) {}
    }

    const base = baselineManager.getBaseline();
    res.json({
      success: true,
      data: {
        ...summary,
        serviceHealth,
        activeChaos: localActiveChaos,
        autoPilotActive,
        baselineSummary: base ? {
          hasBaseline: true,
          createdAt: base.createdAt,
          frameCount: base.frameCount,
          environment: base.environment
        } : { hasBaseline: false, frameCount: 0 },
        unmanaged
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

  // Configure connection to ANY unmanaged project (HTTP URLs/ports, Docker/Compose, K8s namespace, or manifest)
  app.post('/api/unmanaged/connect', async (req, res) => {
    try {
      const body = req.body || {};
      const {
        mode = 'auto',
        namespace: targetNs,
        kubeconfig: reqKubeconfig,
        context: reqContext,
        targets,
        urls,
        ports,
        dependencies,
        projectPath,
        composePath,
        manifestPath
      } = body;

      const hasArbitraryTargets = Boolean(targets || urls || ports || projectPath || composePath || manifestPath || mode === 'docker' || mode === 'http' || mode === 'compose');

      if (!hasArbitraryTargets && isLocalMode(targetNs)) {
        connector.registeredTargets.clear();
        connector.setNamespace(targetNs || 'local-cluster');
        const snapshot = await localCluster.collectMultimodalSnapshot();
        broadcastSSE('unmanaged_connected', { namespace: 'local-cluster', topology: snapshot.topology });
        return res.json({
          success: true,
          mode: 'local-cluster',
          message: `Connected to live 5-service local HTTP cluster (${snapshot.topology.deployments.length} services running on :3000-:3004)`,
          connectedNamespace: 'local-cluster',
          discoveredServices: snapshot.topology.deployments.map(d => d.name),
          podCount: snapshot.topology.podCount,
          inferredDependencies: snapshot.topology.inferredDependencies,
          topology: snapshot.topology
        });
      }

      const result = await connector.connect({
        mode,
        namespace: targetNs || (hasArbitraryTargets ? 'unmanaged-app' : connector.namespace),
        kubeconfig: reqKubeconfig,
        context: reqContext,
        targets,
        urls,
        ports,
        dependencies,
        projectPath,
        composePath,
        manifestPath
      });
      selfHealing.setNamespace(connector.namespace);

      broadcastSSE('unmanaged_connected', {
        namespace: result.connectedNamespace,
        mode: result.mode,
        topology: result.topology
      });

      return res.json({
        success: true,
        mode: result.mode,
        message: `Connected to arbitrary project '${result.connectedNamespace}' (${result.discoveredServices.length} services via ${result.mode})`,
        connectedNamespace: result.connectedNamespace,
        discoveredServices: result.discoveredServices,
        podCount: result.topology?.podCount || result.discoveredServices.length,
        inferredDependencies: result.topology?.inferredDependencies || [],
        targets: connector.getRegisteredTargets(),
        topology: result.topology
      });
    } catch (err) {
      return res.status(400).json({ success: false, error: err.message });
    }
  });

  // Disconnect custom arbitrary project and revert to built-in cluster or Kubernetes default
  app.post('/api/unmanaged/disconnect', async (req, res) => {
    connector.registeredTargets.clear();
    connector.explicitDependencies = [];
    connector.connectionMode = 'auto';
    connector.setNamespace('rca-microservices');
    return res.json({ success: true, message: 'Cleared custom unmanaged target registry' });
  });

  // Push-based telemetry ingestion endpoint for arbitrary non-HTTP or polyglot services
  app.post('/api/unmanaged/ingest', (req, res) => {
    try {
      const payload = req.body || {};
      if (!payload.service && !Array.isArray(payload.logs) && !Array.isArray(payload.events) && !Array.isArray(payload.dependencies)) {
        return res.status(400).json({ success: false, error: 'Payload must include service/metrics, logs, events, or dependencies' });
      }
      connector.ingestTelemetry(payload);
      return res.json({
        success: true,
        message: `Ingested external telemetry${payload.service ? ` for '${payload.service}'` : ''}`,
        registeredServices: connector.getRegisteredTargets().map(t => t.name)
      });
    } catch (err) {
      return res.status(400).json({ success: false, error: err.message });
    }
  });

  // Full multimodal snapshot for external AI/RCA ingestion (Metrics, Logs, Events, Topology)
  app.get('/api/unmanaged/snapshot', async (req, res) => {
    const targetNs = req.query.namespace;
    if (isLocalMode(targetNs)) {
      const snapshot = await localCluster.collectMultimodalSnapshot();
      return res.json({ success: true, mode: 'local-cluster', data: snapshot });
    }
    if (targetNs) connector.setNamespace(targetNs);
    const snapshot = await connector.getMultimodalSnapshot();
    return res.json({ success: true, mode: snapshot.mode || connector.connectionMode, data: snapshot });
  });

  // Query harvested unmanaged logs with regex error extraction
  app.get('/api/unmanaged/logs', async (req, res) => {
    const { service, anomalyOnly, limit } = req.query;
    const lim = parseInt(limit || '100', 10);
    if (isLocalMode()) {
      let logs = localCluster.getRecentLogs(lim);
      if (service) logs = logs.filter(l => l.service === service);
      if (anomalyOnly === 'true') {
        logs = logs.filter(l => /error|exception|timeout|fail|unhealthy|down|50[0-4]/i.test(l.raw || l.msg || ''));
      }
      return res.json({ success: true, count: logs.length, data: logs });
    }
    const snapshot = await connector.getMultimodalSnapshot();
    let logs = anomalyOnly === 'true' ? (snapshot.logs?.anomalies || []) : (snapshot.logs?.sample || []);
    if (service) {
      logs = logs.filter(l => (l.serviceName || l.service) === service);
    }
    return res.json({
      success: true,
      mode: snapshot.mode || connector.connectionMode,
      liveSummary: snapshot.liveSummary || null,
      count: logs.slice(0, lim).length,
      data: logs.slice(0, lim)
    });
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

  // ── HEALTHY BASELINE COLLECTION & TELEMETRY HISTORY ─────────────────────────

  app.get('/api/baseline/status', (req, res) => {
    const base = baselineManager.getBaseline();
    res.json({
      success: true,
      hasBaseline: baselineManager.hasValidBaseline(),
      data: base,
      historyFrames: telemetryCollector.getHistory(50).length
    });
  });

  app.post('/api/baseline/collect', async (req, res) => {
    try {
      const { warmupMs = 0, durationMs = 15000, intervalMs = 1000, minSamples = 5 } = req.body || {};
      const baseline = await baselineManager.collectBaseline({
        collector: telemetryCollector,
        collectArgs: { localCluster, k8sDiscovery: discovery, connector },
        warmupMs: Math.min(15000, Math.max(0, Number(warmupMs) || 0)),
        durationMs: Math.min(45000, Math.max(1500, Number(durationMs) || 15000)),
        intervalMs: Math.max(250, Number(intervalMs) || 1000),
        minSamples: Math.max(2, Number(minSamples) || 5)
      });
      baselineManager.saveBaseline();
      broadcastSSE('baseline_updated', {
        createdAt: baseline.createdAt,
        frameCount: baseline.frameCount,
        environment: baseline.environment
      });
      res.json({
        success: true,
        message: `Collected healthy baseline (${baseline.frameCount} samples over ${baseline.durationMs}ms in '${baseline.environment}')`,
        data: baseline
      });
    } catch (err) {
      res.status(500).json({ success: false, error: err.message });
    }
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

      const currentFrame = await telemetryCollector.collectFrame({
        localCluster: useLocal ? localCluster : null,
        k8sDiscovery: !useLocal ? discovery : null,
        connector: !useLocal ? connector : null
      });

      const recentFrames = telemetryCollector.getHistory(12);
      const rcaInput = (recentFrames.length > 0 && Object.keys(currentFrame.services || {}).length > 0)
        ? {
            frames: recentFrames,
            currentFrame,
            baseline: baselineManager.getBaseline(),
            logs: snapshot.logs?.anomalies || [],
            events: TelemetryCollector.sanitizeEvents([
              ...(snapshot.events || []),
              ...(currentFrame.events || [])
            ]),
            topology: snapshot.topology
          }
        : {
            ...snapshot,
            baseline: baselineManager.getBaseline()
          };

      const method = req.body?.method || 'evidence_topology_aware';
      const diagnosis = method === 'topology_aware'
        ? rcaEngine.analyze(rcaInput)
        : rcaEngine.analyzeEvidenceAware(rcaInput, {
            minConsecutiveFrames: recentFrames.length >= 2 ? 2 : 1
          });
      const baselines = {
        random: rcaEngine.analyzeRandom(rcaInput),
        anomaly_only: rcaEngine.analyzeAnomalyOnly(rcaInput),
        topology_aware: rcaEngine.analyze(rcaInput),
        evidence_topology_aware: diagnosis
      };

      let latestEval = null;
      const activeChaos = useLocal ? localActiveChaos : chaos.getActiveChaos();
      if (diagnosis.hasAnomaly && activeChaos) {
        latestEval = metrics.evaluateRun({ groundTruth: activeChaos, prediction: diagnosis });
        broadcastSSE('prediction_evaluated', { score: latestEval, aggregate: metrics.getAggregateStats() });
      }

      broadcastSSE('rca_diagnosis', diagnosis);

      res.json({
        success: true,
        mode: useLocal ? 'local-cluster' : (snapshot.mode || connector.connectionMode || 'kubernetes'),
        environment: currentFrame.environment || (useLocal ? 'local-http-processes' : 'kubernetes'),
        hasBaseline: baselineManager.hasValidBaseline(),
        data: {
          snapshotSummary: {
            serviceCount: snapshot.topology?.deployments?.length || 0,
            logAnomalyCount: snapshot.logs?.anomalies?.length || 0,
            eventCount: rcaInput.events?.length || 0
          },
          diagnosis,
          baselines,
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
        mode: useLocal ? 'local-cluster' : (connector.connectionMode || 'kubernetes'),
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
      let result;
      if (useLocal) {
        result = await localCluster.restoreService();
        localActiveChaos = null;
      } else {
        result = await chaos.restoreHealth();
        await connector.resetBaselines();
      }
      broadcastSSE('cluster_restored', result);
      return res.status(200).json({
        success: true,
        mode: useLocal ? 'local-cluster' : (connector.connectionMode || 'kubernetes'),
        result
      });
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
  const PORT = parseInt(process.env.HARNESS_PORT || '8081', 10);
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
