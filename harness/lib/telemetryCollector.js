'use strict';

const fs = require('fs');
const path = require('path');
const axios = require('axios');

const http = axios.create({ proxy: false });

/**
 * Known Kubernetes/Pod termination and probe failure reasons valid as categorical telemetry.
 * Synthetic chaos-harness events such as `FaultInjected` (which encode injected ground truth)
 * MUST be excluded before passing data to the RCA engine.
 */
const OBSERVABLE_EVENT_REASONS = new Set([
  'OOMKilled',
  'CrashLoopBackOff',
  'BackOff',
  'Unhealthy',
  'Failed',
  'FailedCreatePodSandBox',
  'FailedScheduling',
  'Killing',
  'Evicted',
  'ProcessKilled',
  'ServiceDown',
  'ProbeFailed',
  'ReadinessFailed'
]);

/**
 * Parse Prometheus text exposition format into windowed-capable counters & resource gauges.
 * Distinguishes absent metric lines (`null`) from observed zero values (`0`).
 */
function parseDetailedPrometheusMetrics(text) {
  if (!text || typeof text !== 'string') {
    return {
      httpRequests: null,
      httpErrors: null,
      httpErrors5xx: null,
      durationSumSec: null,
      durationCount: null,
      memoryBytes: null,
      cpuSeconds: null,
      cpuThrottledRatio: null,
      dbErrors: null
    };
  }

  let hasReq = false;
  let httpRequests = 0;
  let hasErrCounter = false;
  let httpErrors = 0;
  let hasStatusErr = false;
  let httpErrors5xx = 0;
  let hasDurSum = false;
  let durationSumSec = 0;
  let hasDurCnt = false;
  let durationCount = 0;
  let memoryBytes = null;
  let cpuSeconds = null;
  let dbErrors = null;

  let throttledPeriods = null;
  let totalPeriods = null;

  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const parts = line.split(/\s+/);
    const val = parseFloat(parts[parts.length - 1]);
    if (Number.isNaN(val)) continue;

    if (line.startsWith('http_requests_total')) {
      if (/route="\/metrics"|route="\/health"|route="\/ready"/.test(line)) continue;
      hasReq = true;
      httpRequests += val;
      if (/status(?:_code)?="5\d\d"/.test(line)) {
        hasStatusErr = true;
        httpErrors5xx += val;
      }
    } else if (line.startsWith('http_request_errors_total')) {
      if (/route="\/metrics"|route="\/health"|route="\/ready"/.test(line)) continue;
      hasErrCounter = true;
      httpErrors += val;
    } else if (line.startsWith('http_request_duration_seconds_sum')) {
      if (/route="\/metrics"|route="\/health"|route="\/ready"/.test(line)) continue;
      hasDurSum = true;
      durationSumSec += val;
    } else if (line.startsWith('http_request_duration_seconds_count')) {
      if (/route="\/metrics"|route="\/health"|route="\/ready"/.test(line)) continue;
      hasDurCnt = true;
      durationCount += val;
    } else if (/^(?:node_)?process_resident_memory_bytes(?:\{.*?\})?\s/.test(line)) {
      memoryBytes = val;
    } else if (/^(?:node_)?process_cpu_(?:user_)?seconds_total(?:\{.*?\})?\s/.test(line)) {
      cpuSeconds = (cpuSeconds || 0) + val;
    } else if (line.startsWith('container_cpu_cfs_throttled_periods_total')) {
      throttledPeriods = (throttledPeriods || 0) + val;
    } else if (line.startsWith('container_cpu_cfs_periods_total')) {
      totalPeriods = (totalPeriods || 0) + val;
    } else if (line.startsWith('database_query_errors_total')) {
      dbErrors = (dbErrors || 0) + val;
    }
  }

  return {
    httpRequests: hasReq ? httpRequests : null,
    httpErrors: hasErrCounter ? httpErrors : (hasStatusErr ? httpErrors5xx : (hasReq ? 0 : null)),
    httpErrors5xx: hasStatusErr ? httpErrors5xx : (hasReq ? 0 : null),
    durationSumSec: hasDurSum ? durationSumSec : null,
    durationCount: hasDurCnt ? durationCount : null,
    memoryBytes,
    cpuSeconds,
    cpuThrottledRatio: (throttledPeriods !== null && totalPeriods !== null && totalPeriods > 0)
      ? Math.min(1, throttledPeriods / totalPeriods)
      : null,
    dbErrors
  };
}

/**
 * Reusable Telemetry Collection Module (Phase 2).
 *
 * Collects timestamped service observations from Kubernetes, Prometheus, or local HTTP endpoints.
 * Explicitly separates `null` (unavailable/missing metric) from `0` (healthy observation) and removes
 * any ground-truth-bearing harness annotations before exporting telemetry for anomaly detection.
 */
class TelemetryCollector {
  constructor({
    sampleIntervalMs = 1000,
    maxHistoryFrames = 500,
    prometheusUrl = null,
    resultsDir = path.resolve(__dirname, '../results')
  } = {}) {
    this.sampleIntervalMs = sampleIntervalMs;
    this.maxHistoryFrames = maxHistoryFrames;
    this.prometheusUrl = prometheusUrl;
    this.resultsDir = resultsDir;

    this.prevRaw = new Map(); // serviceId -> previous raw counters for windowed delta calculation
    this.podRestartBaselines = new Map(); // podName -> baseline restart count at trial start
    this.eventCutoffMs = 0; // Optional event timestamp cutoff so stale cluster events do not leak between trials
    this.history = []; // Array<{ timestamp, environment, services: { [serviceId]: metrics }, events, logs }>
    this._timer = null;
  }

  resetState() {
    this.prevRaw.clear();
    this.history = [];
  }

  setEventCutoffMs(tsMs = Date.now()) {
    this.eventCutoffMs = Number(tsMs) || 0;
  }

  async snapshotK8sRestartBaselines(k8sDiscovery) {
    if (!k8sDiscovery) return;
    const topo = await k8sDiscovery.discoverTopology();
    this.podRestartBaselines.clear();
    (topo.pods || []).forEach(p => {
      this.podRestartBaselines.set(p.name, p.restartCount || 0);
    });
  }

  /**
   * Filter out synthetic harness events (`FaultInjected`) so RCA remains strictly blind to ground truth.
   */
  static sanitizeEvents(events = []) {
    return (events || []).filter(ev => {
      if (!ev || !ev.reason) return false;
      if (ev.reason === 'FaultInjected') return false;
      if (/chaos.*injected/i.test(ev.message || '')) return false;
      return OBSERVABLE_EVENT_REASONS.has(ev.reason) || /OOM|BackOff|Unhealthy|Killed|Failed|Timeout/i.test(ev.reason);
    });
  }

  /**
   * Query optional Prometheus HTTP API for a single instant scalar per service when running in Kubernetes.
   */
  async _queryPrometheusVector(promQL) {
    if (!this.prometheusUrl) return null;
    try {
      const res = await http.get(`${this.prometheusUrl.replace(/\/$/, '')}/api/v1/query`, {
        params: { query: promQL },
        timeout: 2000
      });
      if (res.data?.status === 'success' && Array.isArray(res.data?.data?.result)) {
        const out = new Map();
        for (const item of res.data.data.result) {
          const svc = item.metric?.service || item.metric?.app || item.metric?.pod?.replace(/-[a-z0-9]+-[a-z0-9]+$/, '');
          const v = parseFloat(item.value?.[1]);
          if (svc && Number.isFinite(v)) {
            out.set(svc, v);
          }
        }
        return out;
      }
    } catch (_) {}
    return null;
  }

  /**
   * Compute windowed rate & latency from consecutive raw Prometheus counter snapshots,
   * safely handling counter resets (`cur < prev`).
   */
  _computeWindowedMetrics(serviceId, raw, timestampMs, availabilityVal, restartsVal, fallbackCpuMillicores = null, fallbackMemoryMb = null, fallbackLatencyMs = null, fallbackErrorRate = null) {
    const prev = this.prevRaw.get(serviceId);
    const dtSec = prev ? Math.max(0.2, (timestampMs - prev.tsMs) / 1000) : null;

    let cpuMillicores = fallbackCpuMillicores;
    if (raw.cpuSeconds !== null && prev && prev.cpuSeconds !== null && dtSec) {
      const dCpu = raw.cpuSeconds >= prev.cpuSeconds ? (raw.cpuSeconds - prev.cpuSeconds) : raw.cpuSeconds;
      cpuMillicores = Math.round((dCpu / dtSec) * 1000);
    }

    const memoryMb = raw.memoryBytes !== null
      ? Math.round(raw.memoryBytes / (1024 * 1024))
      : fallbackMemoryMb;

    let throughputRps = null;
    let errorRate = fallbackErrorRate;
    let latencyMs = fallbackLatencyMs;

    if (raw.httpRequests !== null && prev && prev.httpRequests !== null && dtSec) {
      const dReq = raw.httpRequests >= prev.httpRequests ? (raw.httpRequests - prev.httpRequests) : raw.httpRequests;
      throughputRps = parseFloat((dReq / dtSec).toFixed(3));

      if (raw.httpErrors !== null && prev.httpErrors !== null) {
        const dErr = raw.httpErrors >= prev.httpErrors ? (raw.httpErrors - prev.httpErrors) : raw.httpErrors;
        errorRate = dReq > 0 ? parseFloat(Math.min(1, dErr / dReq).toFixed(4)) : 0;
      } else if (raw.httpErrors !== null && prev.httpErrors === null) {
        errorRate = dReq > 0 ? parseFloat(Math.min(1, raw.httpErrors / dReq).toFixed(4)) : 0;
      } else if (raw.httpErrors === null && prev.httpErrors === null) {
        // Prometheus counter with zero errors does not emit a series until first increment
        errorRate = 0;
      }
    }

    if (raw.durationSumSec !== null && raw.durationCount !== null && prev && prev.durationSumSec !== null && prev.durationCount !== null) {
      const dCount = raw.durationCount >= prev.durationCount ? (raw.durationCount - prev.durationCount) : raw.durationCount;
      const dSum = raw.durationSumSec >= prev.durationSumSec ? (raw.durationSumSec - prev.durationSumSec) : raw.durationSumSec;
      if (dCount > 0) {
        latencyMs = parseFloat(((dSum / dCount) * 1000).toFixed(2));
      } else if (fallbackLatencyMs !== null) {
        latencyMs = fallbackLatencyMs;
      }
    } else if (raw.durationCount !== null && raw.durationCount > 0 && raw.durationSumSec !== null && latencyMs === null) {
      latencyMs = parseFloat(((raw.durationSumSec / raw.durationCount) * 1000).toFixed(2));
    }

    this.prevRaw.set(serviceId, { ...raw, tsMs: timestampMs });

    return {
      cpuMillicores: Number.isFinite(cpuMillicores) ? cpuMillicores : null,
      cpuThrottledRatio: raw.cpuThrottledRatio !== null ? parseFloat(raw.cpuThrottledRatio.toFixed(4)) : null,
      memoryMb: Number.isFinite(memoryMb) ? memoryMb : null,
      restarts: Number.isFinite(restartsVal) ? restartsVal : null,
      latencyMs: Number.isFinite(latencyMs) ? latencyMs : null,
      errorRate: Number.isFinite(errorRate) ? errorRate : null,
      throughputRps: Number.isFinite(throughputRps) ? throughputRps : null,
      availability: Number.isFinite(availabilityVal) ? availabilityVal : null
    };
  }

  /**
   * Collect one timestamped observation frame across either live HTTP endpoints or Kubernetes API.
   */
  async collectFrame({ localCluster = null, k8sDiscovery = null, connector = null, requireK8s = false } = {}) {
    const timestamp = new Date().toISOString();
    const timestampMs = Date.now();

    // 1. Live Kubernetes API mode (when reachable & not overridden by local cluster)
    if (k8sDiscovery && !localCluster?.isRunning()) {
      const availabilityCheck = k8sDiscovery.checkClusterAvailability();
      if (!availabilityCheck.reachable) {
        if (requireK8s) {
          throw new Error(`Kubernetes API unavailable: ${availabilityCheck.error || 'cluster unreachable'}`);
        }
      }
      if (availabilityCheck.reachable) {
        const topology = await k8sDiscovery.discoverTopology();
        const rawK8sEvents = TelemetryCollector.sanitizeEvents(k8sDiscovery.discoverEvents(topology));
        const k8sEvents = this.eventCutoffMs > 0
          ? rawK8sEvents.filter(ev => {
              const t = new Date(ev.lastTimestamp || ev.firstTimestamp || 0).getTime();
              return Number.isFinite(t) && t >= this.eventCutoffMs;
            })
          : rawK8sEvents;

        const promBase = this.prometheusUrl || process.env.PROMETHEUS_URL || null;
        let promCpu = null;
        let promThrottle = null;
        let promMem = null;
        let promReq = null;
        let promErr = null;
        let promDurSum = null;
        let promDurCnt = null;

        if (promBase) {
          this.prometheusUrl = promBase;
          const [c1, c2, t1, m1, m2, r1, e1, e2, ds1, dc1] = await Promise.all([
            this._queryPrometheusVector('sum(node_process_cpu_seconds_total) by (service)'),
            this._queryPrometheusVector('sum(container_cpu_usage_seconds_total) by (service)'),
            this._queryPrometheusVector('sum(rate(container_cpu_cfs_throttled_periods_total[30s])) by (service) / sum(rate(container_cpu_cfs_periods_total[30s])) by (service)'),
            this._queryPrometheusVector('avg(node_process_resident_memory_bytes) by (service)'),
            this._queryPrometheusVector('sum(container_memory_working_set_bytes) by (service)'),
            this._queryPrometheusVector('sum(http_requests_total{route!~"/metrics|/health|/ready|/api/faults"}) by (service)'),
            this._queryPrometheusVector('sum(http_requests_total{route!~"/metrics|/health|/ready|/api/faults",status_code=~"4..|5.."}) by (service)'),
            this._queryPrometheusVector('sum(http_request_errors_total{route!~"/metrics|/health|/ready|/api/faults"}) by (service)'),
            this._queryPrometheusVector('sum(http_request_duration_seconds_sum{route!~"/metrics|/health|/ready|/api/faults"}) by (service)'),
            this._queryPrometheusVector('sum(http_request_duration_seconds_count{route!~"/metrics|/health|/ready|/api/faults"}) by (service)')
          ]);
          promCpu = (c1 && c1.size > 0) ? c1 : c2;
          promThrottle = t1;
          promMem = (m1 && m1.size > 0) ? m1 : m2;
          promReq = r1;
          promErr = (e1 && e1.size > 0) ? e1 : e2;
          promDurSum = ds1;
          promDurCnt = dc1;
        }

        const services = {};
        const podRestartsBySvc = new Map();
        const podReadyBySvc = new Map();
        const terminationReasonsBySvc = new Map();

        (topology.pods || []).forEach(p => {
          const svc = p.logicalService || p.name;
          const baseRestart = this.podRestartBaselines.get(p.name) || 0;
          const deltaPodRestart = Math.max(0, (p.restartCount || 0) - baseRestart);
          podRestartsBySvc.set(svc, (podRestartsBySvc.get(svc) || 0) + deltaPodRestart);
          const list = podReadyBySvc.get(svc) || [];
          list.push(Boolean(p.ready) && p.phase === 'Running');
          podReadyBySvc.set(svc, list);
          if (p.containerStatuses?.length) {
            const activeReasons = p.containerStatuses
              .flatMap(cs => {
                const reasons = [];
                if (cs.waitingReason) reasons.push(cs.waitingReason);
                if (cs.terminatedReason) {
                  const finMs = cs.terminatedFinishedAt ? new Date(cs.terminatedFinishedAt).getTime() : 0;
                  if (!this.eventCutoffMs || !finMs || finMs >= this.eventCutoffMs) {
                    reasons.push(cs.terminatedReason);
                  }
                }
                return reasons;
              })
              .filter(Boolean);
            if (activeReasons.length) {
              terminationReasonsBySvc.set(svc, [
                ...(terminationReasonsBySvc.get(svc) || []),
                ...activeReasons
              ]);
            }
          } else if (p.terminationReasons?.length) {
            terminationReasonsBySvc.set(svc, [
              ...(terminationReasonsBySvc.get(svc) || []),
              ...p.terminationReasons
            ]);
          }
        });

        for (const dep of topology.deployments || []) {
          // Skip monitoring-only infrastructure if workload deployments carry part-of label
          if (/^(prometheus|jaeger)$/i.test(dep.name)) continue;

          const svcId = topology.deploymentToService?.[dep.name] || dep.name;
          const readinessFlags = podReadyBySvc.get(svcId) || [];
          const availability = readinessFlags.length > 0
            ? parseFloat((readinessFlags.filter(Boolean).length / readinessFlags.length).toFixed(3))
            : (dep.healthy ? 1.0 : 0.0);

          const rawK8s = {
            cpuSeconds: promCpu?.get(svcId) ?? null,
            memoryBytes: promMem?.get(svcId) ?? null,
            httpRequests: promReq?.get(svcId) ?? null,
            httpErrors: promErr?.get(svcId) ?? null,
            durationSumSec: promDurSum?.get(svcId) ?? null,
            durationCount: promDurCnt?.get(svcId) ?? null,
            cpuThrottledRatio: promThrottle?.get(svcId) ?? null
          };

          const computed = this._computeWindowedMetrics(
            svcId,
            rawK8s,
            timestampMs,
            availability,
            podRestartsBySvc.get(svcId) ?? 0
          );

          services[svcId] = {
            ...computed,
            terminationReasons: terminationReasonsBySvc.get(svcId) || []
          };
        }

        const frame = {
          timestamp,
          environment: 'kubernetes',
          kubeContext: availabilityCheck.context,
          namespace: k8sDiscovery.namespace,
          services,
          events: k8sEvents
        };
        this._recordFrame(frame);
        return frame;
      }
    }

    // 2. Arbitrary Registered HTTP Connector mode
    if (connector && connector.registeredTargets?.size > 0) {
      const snap = await connector.getMultimodalSnapshot();
      const services = {};
      for (const m of snap.metrics || []) {
        const svcId = m.serviceName || m.podName;
        const avail = m.status === 'UP' ? (m.ready === false ? 0.5 : 1.0) : 0.0;
        const cpu = m.cpuUsage ? parseInt(String(m.cpuUsage).replace(/m$/, ''), 10) : null;
        const mem = m.memoryUsage ? parseInt(String(m.memoryUsage).replace(/Mi$/, ''), 10) : null;
        services[svcId] = {
          cpuMillicores: Number.isFinite(cpu) ? cpu : null,
          cpuThrottledRatio: null,
          memoryMb: Number.isFinite(mem) ? mem : null,
          restarts: Number.isFinite(m.restarts) ? m.restarts : 0,
          latencyMs: Number.isFinite(m.avgLatencyMs) ? m.avgLatencyMs : null,
          errorRate: Number.isFinite(m.errorRate) ? m.errorRate : null,
          throughputRps: snap.liveSummary?.rps ?? null,
          availability: avail,
          terminationReasons: []
        };
      }
      const frame = {
        timestamp,
        environment: snap.mode === 'docker' ? 'docker-containers' : 'unmanaged-http',
        namespace: snap.connectedNamespace,
        services,
        events: TelemetryCollector.sanitizeEvents(snap.events || [])
      };
      this._recordFrame(frame);
      return frame;
    }

    // 3. Built-in Live Local 5-Service HTTP Process Cluster
    if (localCluster && localCluster.isRunning()) {
      const healthList = await localCluster.getServiceHealthList();
      const snap = await localCluster.collectMultimodalSnapshot();
      const snapMetricsMap = new Map((snap.metrics || []).map(m => [m.serviceName || m.podName, m]));

      const services = {};
      for (const svcInfo of healthList) {
        let raw = parseDetailedPrometheusMetrics(null);
        if (svcInfo.up) {
          try {
            const res = await http.get(`http://127.0.0.1:${svcInfo.port}/metrics`, { timeout: 900 });
            raw = parseDetailedPrometheusMetrics(res.data);
          } catch (_) {}
        }

        const availability = svcInfo.up ? (svcInfo.ready ? 1.0 : 0.5) : 0.0;
        const fallback = snapMetricsMap.get(svcInfo.name) || {};
        const baseSnap = localCluster.metricBaselines?.get(svcInfo.name) || { restarts: 0 };
        const deltaRestarts = Math.max(0, (svcInfo.restarts || 0) - (baseSnap.restarts || 0));

        const fallbackCpu = fallback.cpuUsage ? parseInt(String(fallback.cpuUsage).replace(/m$/, ''), 10) : null;
        const fallbackMem = fallback.memoryUsage ? parseInt(String(fallback.memoryUsage).replace(/Mi$/, ''), 10) : null;

        services[svcInfo.name] = {
          ...this._computeWindowedMetrics(
            svcInfo.name,
            raw,
            timestampMs,
            availability,
            deltaRestarts,
            Number.isFinite(fallbackCpu) ? fallbackCpu : null,
            Number.isFinite(fallbackMem) ? fallbackMem : null,
            Number.isFinite(fallback.avgLatencyMs) ? fallback.avgLatencyMs : null,
            Number.isFinite(fallback.errorRate) ? fallback.errorRate : null
          ),
          terminationReasons: !svcInfo.up ? ['ServiceDown'] : (!svcInfo.ready ? ['ReadinessFailed'] : [])
        };
      }

      const frame = {
        timestamp,
        environment: 'local-http-processes',
        namespace: 'local-cluster',
        services,
        events: TelemetryCollector.sanitizeEvents(snap.events || [])
      };
      this._recordFrame(frame);
      return frame;
    }

    const emptyFrame = {
      timestamp,
      environment: 'offline',
      namespace: 'none',
      services: {},
      events: []
    };
    this._recordFrame(emptyFrame);
    return emptyFrame;
  }

  _recordFrame(frame) {
    this.history.push(frame);
    if (this.history.length > this.maxHistoryFrames) {
      this.history.shift();
    }
  }

  getHistory(limit = 100) {
    return this.history.slice(-limit);
  }

  saveHistoryToJson(filePath = path.join(this.resultsDir, 'telemetry_history.json')) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify({
      savedAt: new Date().toISOString(),
      frameCount: this.history.length,
      frames: this.history
    }, null, 2));
    return filePath;
  }
}

module.exports = {
  TelemetryCollector,
  parseDetailedPrometheusMetrics,
  OBSERVABLE_EVENT_REASONS
};
