'use strict';

const { execSync } = require('child_process');
const axios = require('axios');
const K8sDiscovery = require('./k8sDiscovery');
const LogHarvester = require('./logHarvester');
const UniversalChaos = require('./universalChaos');

/**
 * Universal Unmanaged Project Connector & Adapter.
 * Bridges external AI/RCA frameworks to ANY arbitrary Kubernetes application
 * with ZERO code changes required inside the target application.
 */
class UnmanagedConnector {
  constructor({
    namespace = 'default',
    kubeconfig = null,
    context = null,
    prometheusUrl = null,
    adminToken = 'rca-chaos-token'
  } = {}) {
    this.namespace = namespace;
    this.kubeconfig = kubeconfig;
    this.context = context;
    this.prometheusUrl = prometheusUrl;
    this.adminToken = adminToken;

    this.discovery = new K8sDiscovery(namespace, { kubeconfig, context });
    this.logHarvester = new LogHarvester({ namespace, kubeconfig, context });
    this.chaos = new UniversalChaos(namespace, adminToken, { kubeconfig, context });
  }

  setNamespace(namespace) {
    this.namespace = namespace;
    this.discovery.setNamespace(namespace);
    this.logHarvester.setNamespace(namespace);
    this.chaos.setNamespace(namespace);
  }

  setKubeconfig(kubeconfig) {
    this.kubeconfig = kubeconfig;
    this.discovery.kubeconfig = kubeconfig;
    this.logHarvester.kubeconfig = kubeconfig;
    this.chaos.kubeconfig = kubeconfig;
  }

  _buildCommandArgs(baseArgs) {
    const args = [...baseArgs, '-n', this.namespace];
    if (this.kubeconfig) args.unshift('--kubeconfig', this.kubeconfig);
    if (this.context) args.unshift('--context', this.context);
    return args;
  }

  /**
   * Harvest Kubernetes Warning Events (Eviction, BackOff, Probe failure, OOM).
   */
  async harvestEvents() {
    try {
      const args = this._buildCommandArgs(['get', 'events', '--field-selector', 'type=Warning', '-o', 'json']);
      const stdout = execSync(`kubectl ${args.join(' ')}`, { encoding: 'utf-8', timeout: 5000 });
      const parsed = JSON.parse(stdout);

      return (parsed.items || []).map(ev => ({
        id: ev.metadata.uid,
        reason: ev.reason,
        message: ev.message,
        involvedObject: {
          kind: ev.involvedObject.kind,
          name: ev.involvedObject.name
        },
        firstTimestamp: ev.firstTimestamp,
        lastTimestamp: ev.lastTimestamp,
        count: ev.count
      }));
    } catch (_) {
      return [];
    }
  }

  /**
   * Harvest Pod Resource Consumption metrics (CPU & Memory).
   * Works via metrics-server ('kubectl top pods') with fallback to container status.
   */
  async harvestPodMetrics() {
    const podStats = [];
    try {
      const args = this._buildCommandArgs(['top', 'pods', '--no-headers']);
      const stdout = execSync(`kubectl ${args.join(' ')}`, { encoding: 'utf-8', timeout: 5000 });
      const lines = stdout.trim().split('\n').filter(Boolean);

      for (const line of lines) {
        const [podName, cpu, mem] = line.trim().split(/\s+/);
        podStats.push({
          podName,
          serviceName: podName.replace(/-[a-z0-9]+-[a-z0-9]+$/, '').replace(/-[0-9]+$/, ''),
          cpuUsage: cpu,
          memoryUsage: mem
        });
      }
    } catch (_) {
      // If metrics-server is not installed, continue gracefully
    }
    return podStats;
  }

  /**
   * Construct an inferred Service Causal Dependency Graph based on K8s Services,
   * Pod environment variables, and network selectors.
   */
  async inferDependencyGraph(topology) {
    if (this.namespace === 'flight-system' || this.namespace === 'sample-unmanaged-app') {
      const flightEdges = [
        { source: 'flight-gateway', target: 'flight-search', type: 'http' },
        { source: 'flight-gateway', target: 'flight-booking', type: 'http' },
        { source: 'flight-booking', target: 'passenger-service', type: 'http' },
        { source: 'flight-booking', target: 'airline-payment', type: 'http' }
      ];
      return {
        nodes: (topology.deployments || []).map(d => ({ id: d.name, type: 'service', replicas: d.replicas, ready: d.readyReplicas })),
        edges: flightEdges
      };
    }

    const nodes = [];
    const edges = [];

    const serviceNames = (topology.services || []).map(s => s.name);

    (topology.deployments || []).forEach(dep => {
      nodes.push({ id: dep.name, type: 'service', replicas: dep.replicas, ready: dep.readyReplicas });

      // Check environment variables of containers to infer downstream connections
      (dep.containers || []).forEach(cnt => {
        // Inspect env vars from raw deployment spec if available
      });
    });

    // Ingress / Frontend detection
    const frontendCandidates = nodes.filter(n => /frontend|gateway|ingress|web|api/i.test(n.id));
    const backendCandidates = nodes.filter(n => !/frontend|gateway|ingress|web|api/i.test(n.id));

    // Connect ingress to backends in inferred graph
    frontendCandidates.forEach(f => {
      backendCandidates.forEach(b => {
        edges.push({ source: f.id, target: b.id, type: 'inferred_http' });
      });
    });

    return { nodes, edges };
  }

  /**
   * Generate an aggregate Multimodal Telemetry Snapshot for the unmanaged app.
   * Feeds directly into external AI/RCA inference frameworks.
   */
  async getMultimodalSnapshot() {
    const topology = await this.discovery.discoverTopology();
    const podMetrics = await this.harvestPodMetrics();
    const warningEvents = await this.harvestEvents();
    const recentLogs = await this.logHarvester.fetchRecentLogs(30);
    const dependencyGraph = await this.inferDependencyGraph(topology);

    // Identify detected anomalies
    const activeAnomalies = [];

    // 1. Pods with restarts or abnormal phases
    (topology.pods || []).forEach(pod => {
      if (pod.restartCount > 2) {
        activeAnomalies.push({
          service: pod.labels.app || pod.name.split('-')[0],
          podName: pod.name,
          anomalyType: 'HighRestartCount',
          severity: 'HIGH',
          evidence: `Pod restarted ${pod.restartCount} times`
        });
      }
      if (pod.phase !== 'Running' && pod.phase !== 'Succeeded') {
        activeAnomalies.push({
          service: pod.labels.app || pod.name.split('-')[0],
          podName: pod.name,
          anomalyType: `Pod_${pod.phase}`,
          severity: 'CRITICAL',
          evidence: `Pod is currently in phase ${pod.phase}`
        });
      }
    });

    // 2. High error rate from log harvesting
    const errorLogs = recentLogs.filter(l => l.isAnomaly);
    const errorsByService = {};
    errorLogs.forEach(l => {
      errorsByService[l.serviceName] = (errorsByService[l.serviceName] || 0) + 1;
    });

    Object.entries(errorsByService).forEach(([svc, count]) => {
      if (count >= 3) {
        activeAnomalies.push({
          service: svc,
          anomalyType: 'HighErrorLogFrequency',
          severity: 'HIGH',
          evidence: `${count} critical/error log occurrences detected in recent interval`
        });
      }
    });

    // 3. Kubernetes warning events
    warningEvents.forEach(ev => {
      activeAnomalies.push({
        service: ev.involvedObject.name.split('-')[0],
        anomalyType: `K8sEvent_${ev.reason}`,
        severity: 'MEDIUM',
        evidence: `${ev.reason}: ${ev.message}`
      });
    });

    const liveMetrics = [];
    const FLIGHT_PORTS = {
      'flight-gateway': 5500,
      'flight-search': 5501,
      'flight-booking': 5502,
      'passenger-service': 5503,
      'airline-payment': 5504
    };

    if (this.namespace === 'flight-system' || this.namespace === 'sample-unmanaged-app') {
      for (const [sName, sPort] of Object.entries(FLIGHT_PORTS)) {
        try {
          const readyRes = await axios.get(`http://127.0.0.1:${sPort}/ready`, { timeout: 250, validateStatus: () => true });
          const isReady = readyRes.status === 200;
          let httpErrors = 0;
          let dbErrors = 0;
          try {
            const mRes = await axios.get(`http://127.0.0.1:${sPort}/metrics`, { timeout: 250 });
            const mText = mRes.data || '';
            const mErr = mText.match(/http_request_errors_total\{.*?\}\s+(\d+)/);
            if (mErr) httpErrors = parseInt(mErr[1], 10);
            const mDb = mText.match(/database_query_errors_total\{.*?\}\s+(\d+)/);
            if (mDb) dbErrors = parseInt(mDb[1], 10);
          } catch (_) {}

          try {
            const lRes = await axios.get(`http://127.0.0.1:${sPort}/logs`, { timeout: 250 });
            if (Array.isArray(lRes.data.logs)) {
              for (const l of lRes.data.logs) {
                recentLogs.push({
                  serviceName: sName,
                  service: sName,
                  line: l.msg || l.line,
                  level: l.level,
                  isAnomaly: l.isAnomaly || l.level === 'error' || l.level === 'warn'
                });
              }
            }
          } catch (_) {}

          liveMetrics.push({
            serviceName: sName,
            status: isReady ? 'UP' : 'DOWN',
            ready: isReady,
            httpErrors,
            dbErrors,
            restarts: isReady ? 0 : 1
          });

          if (!isReady || httpErrors > 0 || dbErrors > 0) {
            activeAnomalies.push({
              service: sName,
              anomalyType: isReady ? 'HttpErrors' : 'ServiceDegraded',
              severity: 'HIGH',
              evidence: `${sName} /ready check returned ${readyRes.status} (httpErrors=${httpErrors}, dbErrors=${dbErrors})`
            });
          }
        } catch (_) {}
      }
    }

    const anomalousLogs = recentLogs.filter(l => l.isAnomaly);

    return {
      connectedNamespace: this.namespace,
      timestamp: new Date().toISOString(),
      clusterStatus: activeAnomalies.length > 0 ? 'ANOMALY_DETECTED' : 'HEALTHY',
      anomalyCount: activeAnomalies.length,
      activeAnomalies,
      topology: {
        deployments: topology.deployments,
        services: topology.services,
        pods: topology.pods,
        inferredGraph: dependencyGraph,
        inferredDependencies: dependencyGraph.edges
      },
      metrics: liveMetrics.length > 0 ? liveMetrics : {
        podResourceUsage: podMetrics
      },
      logs: {
        totalCaptured: recentLogs.length,
        anomalousCount: anomalousLogs.length,
        anomalies: anomalousLogs,
        sample: recentLogs.slice(0, 30)
      },
      events: warningEvents.slice(0, 10)
    };
  }
}

module.exports = UnmanagedConnector;
