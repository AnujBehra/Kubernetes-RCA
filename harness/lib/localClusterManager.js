'use strict';

const { spawn } = require('child_process');
const path = require('path');
const axios = require('axios');

const http = axios.create({ proxy: false });

const SERVICES = [
  { name: 'api-gateway', port: 3000 },
  { name: 'user-service', port: 3001 },
  { name: 'order-service', port: 3002 },
  { name: 'inventory-service', port: 3003 },
  { name: 'payment-service', port: 3004 }
];

const DEPENDENCIES = [
  { source: 'api-gateway', target: 'order-service' },
  { source: 'api-gateway', target: 'user-service' },
  { source: 'order-service', target: 'user-service' },
  { source: 'order-service', target: 'inventory-service' },
  { source: 'order-service', target: 'payment-service' }
];

const ADMIN_TOKEN = process.env.FAULT_ADMIN_TOKEN || 'rca-chaos-token';

/**
 * Parses Prometheus text output for key counters & gauges.
 */
function parsePrometheusMetrics(text) {
  let httpRequests = 0;
  let httpErrors = 0;
  let httpStatus5xx = 0;
  let dbErrors = 0;
  let memoryBytes = 0;
  let cpuSeconds = 0;
  let durationSum = 0;
  let durationCount = 0;

  const lines = (text || '').split('\n');
  for (const line of lines) {
    if (!line || line.startsWith('#')) continue;
    const parts = line.trim().split(/\s+/);
    const val = parseFloat(parts[parts.length - 1]);
    if (isNaN(val)) continue;

    if (line.startsWith('http_requests_total{') || line.startsWith('http_requests_total ')) {
      if (!line.includes('route="/metrics"') && !line.includes('route="/health"') && !line.includes('route="/ready"')) {
        httpRequests += val;
        if (/status(?:_code)?="5\d\d"/.test(line)) {
          httpStatus5xx += val;
        }
      }
    } else if (line.startsWith('http_request_errors_total{') || line.startsWith('http_request_errors_total ')) {
      httpErrors += val;
    } else if (line.startsWith('database_query_errors_total{') || line.startsWith('database_query_errors_total ')) {
      dbErrors += val;
    } else if (/^(?:node_)?process_resident_memory_bytes(?:\{.*?\})?\s/.test(line)) {
      memoryBytes = val;
    } else if (/^(?:node_)?process_cpu_(?:user_)?seconds_total(?:\{.*?\})?\s/.test(line)) {
      cpuSeconds += val;
    } else if (line.startsWith('http_request_duration_seconds_sum{')) {
      if (!line.includes('route="/metrics"') && !line.includes('route="/health"') && !line.includes('route="/ready"')) {
        durationSum += val;
      }
    } else if (line.startsWith('http_request_duration_seconds_count{')) {
      if (!line.includes('route="/metrics"') && !line.includes('route="/health"') && !line.includes('route="/ready"')) {
        durationCount += val;
      }
    }
  }

  return {
    httpRequests,
    httpErrors: httpErrors > 0 ? httpErrors : httpStatus5xx,
    dbErrors,
    memoryMb: Math.round(memoryBytes / (1024 * 1024)),
    cpuSeconds,
    avgLatencyMs: durationCount > 0 ? (durationSum / durationCount) * 1000 : 0
  };
}

class LocalClusterManager {
  constructor() {
    this.processes = new Map(); // name -> ChildProcess
    this.restarts = new Map();  // name -> count
    this.killedServices = new Set();
    this.logsBuffer = [];
    this.eventsBuffer = [];
    this.running = false;
    this.lastHealedAt = Date.now();
    this.metricBaselines = new Map(); // name -> { httpErrors, dbErrors, httpRequests }
    this.prevCpuSamples = new Map(); // name -> { cpuSeconds, tsMs }

    // Live traffic state
    this.trafficTimer = null;
    this.trafficActive = false;
    this.recentLatencies = [];
    this.requestTimestamps = [];
    this.trafficStats = {
      total: 0,
      succeeded: 0,
      failed: 0,
      lastStatus: null,
      lastOrderId: null,
      lastError: null,
      lastUpdatedAt: null
    };
  }

  isRunning() {
    return this.running;
  }

  _recordLog(serviceName, rawLine) {
    if (!rawLine || !rawLine.trim()) return;
    let parsed = null;
    try {
      parsed = JSON.parse(rawLine);
    } catch (_) {}

    const level = parsed?.level || (/error/i.test(rawLine) ? 'error' : (/warn/i.test(rawLine) ? 'warn' : 'info'));
    const msg = parsed?.msg || rawLine.trim();
    const statusCode = parsed?.statusCode;
    const timestamp = parsed?.time || new Date().toISOString();
    const traceId = parsed?.traceId || null;
    const requestId = parsed?.requestId || null;

    const isAnomaly =
      level === 'error' ||
      level === 'fatal' ||
      level === 'warn' ||
      (statusCode && statusCode >= 400) ||
      /Injected Fault|ECONNREFUSED|timeout|DB_CONNECTION_ERROR|PAYMENT_FAILED|FAILED/i.test(msg);

    const entry = {
      timestamp,
      tsMs: Date.now(),
      service: serviceName,
      level,
      statusCode: statusCode || null,
      traceId,
      requestId,
      line: statusCode ? `${msg} (HTTP ${statusCode})` : msg,
      isAnomaly
    };

    this.logsBuffer.unshift(entry);
    if (this.logsBuffer.length > 300) {
      this.logsBuffer.length = 300;
    }
  }

  _spawnService(svc) {
    const workerPath = path.resolve(__dirname, 'demoWorker.js');
    const cleanEnv = { ...process.env, SERVICE_NAME: svc.name, PORT: String(svc.port), LOG_LEVEL: 'info', NO_PROXY: '*' };
    delete cleanEnv.HTTP_PROXY;
    delete cleanEnv.http_proxy;
    delete cleanEnv.HTTPS_PROXY;
    delete cleanEnv.https_proxy;
    const child = spawn(process.execPath, [workerPath, svc.name, String(svc.port)], {
      env: cleanEnv,
      stdio: ['ignore', 'pipe', 'pipe']
    });

    this.processes.set(svc.name, child);
    this.killedServices.delete(svc.name);

    const handleChunk = (chunk) => {
      const lines = chunk.toString('utf-8').split('\n');
      for (const line of lines) {
        this._recordLog(svc.name, line);
      }
    };

    child.stdout.on('data', handleChunk);
    child.stderr.on('data', handleChunk);
    child.on('exit', (code, signal) => {
      if (this.processes.get(svc.name) === child) {
        this.processes.delete(svc.name);
        if (this.running && !this.killedServices.has(svc.name) && signal !== 'SIGTERM') {
          this._recordLog(svc.name, JSON.stringify({ level: 'error', msg: `Process exited unexpectedly (code=${code}, signal=${signal})` }));
        }
      }
    });

    return child;
  }

  async _waitForHealth(svc, timeoutMs = 6000) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      try {
        const res = await http.get(`http://127.0.0.1:${svc.port}/health`, { timeout: 500 });
        if (res.status === 200) return true;
      } catch (_) {}
      await new Promise(r => setTimeout(r, 150));
    }
    return false;
  }

  async startAll() {
    if (this.running) return this.getClusterSummary();
    this.running = true;
    this.lastHealedAt = Date.now();

    for (const svc of SERVICES) {
      this._spawnService(svc);
    }

    await Promise.all(SERVICES.map(s => this._waitForHealth(s)));
    await this._snapshotBaselines();
    return this.getClusterSummary();
  }

  async stopAll() {
    this.stopTraffic();
    this.running = false;
    for (const [, child] of this.processes.entries()) {
      try { child.kill('SIGTERM'); } catch (_) {}
    }
    this.processes.clear();
  }

  async killService(serviceName) {
    const svc = SERVICES.find(s => s.name === serviceName);
    if (!svc) throw new Error(`Unknown service '${serviceName}'`);

    this.killedServices.add(serviceName);
    const child = this.processes.get(serviceName);
    if (child) {
      try { child.kill('SIGKILL'); } catch (_) {}
      this.processes.delete(serviceName);
    }

    this.eventsBuffer.push({
      id: `ev-${Date.now()}`,
      tsMs: Date.now(),
      reason: 'ProcessKilled',
      message: `Container process for ${serviceName} terminated (SIGKILL)`,
      involvedObject: { kind: 'Pod', name: serviceName },
      lastTimestamp: new Date().toISOString(),
      count: 1
    });

    this._recordLog(serviceName, JSON.stringify({ level: 'fatal', msg: `FATAL: Process killed (SIGKILL) on ${serviceName}` }));
    return { killed: true, service: serviceName };
  }

  async restartService(serviceName) {
    const svc = SERVICES.find(s => s.name === serviceName);
    if (!svc) throw new Error(`Unknown service '${serviceName}'`);

    const existing = this.processes.get(serviceName);
    if (existing) {
      this.killedServices.add(serviceName);
      try { existing.kill('SIGTERM'); } catch (_) {}
      this.processes.delete(serviceName);
      await new Promise(r => setTimeout(r, 150));
    }

    this.restarts.set(serviceName, (this.restarts.get(serviceName) || 0) + 1);
    this._spawnService(svc);
    await this._waitForHealth(svc, 6000);
    return { restarted: true, service: serviceName };
  }

  async injectFault({ targetService, faultType, params = {} }) {
    const svc = SERVICES.find(s => s.name === targetService);
    if (!svc) throw new Error(`Service '${targetService}' not found in local cluster`);

    if (faultType === 'pod-kill' || faultType === 'pod-crash') {
      await this.killService(targetService);
      return {
        groundTruthService: targetService,
        faultType,
        injectedAt: new Date().toISOString(),
        namespace: 'local-cluster',
        details: { action: 'process_killed', port: svc.port }
      };
    }

    const payloadMap = {
      'service-outage': { serviceDown: true },
      'network-partition': { serviceDown: true },
      'cpu-burn': { highCpu: true, highCpuDurationMs: params.durationMs || 600 },
      'memory-spike': { highMemory: true, highMemoryMb: params.mb || 180 },
      'memory-leak': { memoryLeak: true, memoryLeakChunkMb: 4 },
      'db-failure': { dbFailure: true },
      'inventory-timeout': { inventoryTimeout: true, inventoryTimeoutMs: params.timeoutMs || 4500 },
      'payment-fail': { paymentFail: true },
      'latency': { latency: true, latencyMs: params.latencyMs || 1500 },
      'error-rate': { errorRate: params.errorRate || 0.7 }
    };

    const faultPayload = payloadMap[faultType] || params.faultPayload || { serviceDown: true };

    await http.post(`http://127.0.0.1:${svc.port}/api/faults`, faultPayload, {
      headers: { 'Content-Type': 'application/json', 'x-fault-token': ADMIN_TOKEN },
      timeout: 3000
    });

    this.eventsBuffer.push({
      id: `ev-${Date.now()}`,
      tsMs: Date.now(),
      reason: 'FaultInjected',
      message: `Chaos '${faultType}' injected into ${targetService}`,
      involvedObject: { kind: 'Deployment', name: targetService },
      lastTimestamp: new Date().toISOString(),
      count: 1
    });

    return {
      groundTruthService: targetService,
      faultType,
      injectedAt: new Date().toISOString(),
      namespace: 'local-cluster',
      details: { port: svc.port, faultPayload }
    };
  }

  async restoreService(serviceName) {
    const targets = serviceName ? SERVICES.filter(s => s.name === serviceName) : SERVICES;

    for (const svc of targets) {
      if (this.killedServices.has(svc.name) || !this.processes.has(svc.name)) {
        await this.restartService(svc.name);
      } else {
        try {
          await http.post(`http://127.0.0.1:${svc.port}/api/faults`, {
            highCpu: false,
            highMemory: false,
            memoryLeak: false,
            clearMemoryLeak: true,
            latency: false,
            errorRate: 0.0,
            dbFailure: false,
            serviceDown: false,
            paymentFail: false,
            inventoryTimeout: false
          }, {
            headers: { 'x-fault-token': ADMIN_TOKEN },
            timeout: 3000
          });
          // Recycle worker process if transient/leaked buffers elevated OS RSS
          const mRes = await http.get(`http://127.0.0.1:${svc.port}/metrics`, { timeout: 1000 });
          if (parsePrometheusMetrics(mRes.data).memoryMb > 140) {
            await this.restartService(svc.name);
          }
        } catch (_) {
          await this.restartService(svc.name);
        }
      }
    }

    // Reset baseline so healed state reads clean
    this.lastHealedAt = Date.now();
    this.eventsBuffer = [];
    await this._snapshotBaselines();

    return {
      restored: true,
      service: serviceName || 'all',
      restoredAt: new Date().toISOString()
    };
  }

  async _snapshotBaselines() {
    for (const svc of SERVICES) {
      const restarts = this.restarts.get(svc.name) || 0;
      try {
        const res = await http.get(`http://127.0.0.1:${svc.port}/metrics`, { timeout: 1000 });
        const parsed = parsePrometheusMetrics(res.data);
        this.metricBaselines.set(svc.name, {
          httpRequests: parsed.httpRequests,
          httpErrors: parsed.httpErrors,
          dbErrors: parsed.dbErrors,
          restarts
        });
      } catch (_) {
        this.metricBaselines.set(svc.name, { httpRequests: 0, httpErrors: 0, dbErrors: 0, restarts });
      }
    }
  }

  async dispatchSingleOrder({ userId, productId, quantity = 1 } = {}) {
    const uid = userId || 'e9c162b4-7ef8-439c-9343-259217132e65';
    const pid = productId || 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11';
    const start = Date.now();
    let status = 500;
    let body = null;

    try {
      const res = await http.post('http://127.0.0.1:3000/api/orders', {
        userId: uid,
        items: [{ productId: pid, quantity }]
      }, { timeout: 8500, validateStatus: () => true });

      status = res.status;
      body = res.data;
    } catch (err) {
      status = err.code === 'ECONNABORTED' ? 504 : 503;
      body = { success: false, error: err.code || 'GATEWAY_ERROR', message: err.message };
    }

    const nowMs = Date.now();
    const durationMs = nowMs - start;
    this.recentLatencies.push(durationMs);
    if (this.recentLatencies.length > 50) this.recentLatencies.shift();
    this.requestTimestamps.push(nowMs);
    this.requestTimestamps = this.requestTimestamps.filter(t => nowMs - t <= 10000);

    this.trafficStats.total++;
    if (status < 400) {
      this.trafficStats.succeeded++;
      this.trafficStats.lastOrderId = body?.data?.orderId || null;
      this.trafficStats.lastError = null;
    } else {
      this.trafficStats.failed++;
      this.trafficStats.lastError = body?.message || body?.error || `HTTP ${status}`;
    }
    this.trafficStats.lastStatus = status;
    this.trafficStats.lastUpdatedAt = new Date().toISOString();

    return { status, durationMs, body };
  }

  startTraffic(intervalMs = 1200) {
    if (this.trafficActive) return { active: true };
    this.trafficActive = true;
    this.trafficTimer = setInterval(() => {
      if (this.running && this.trafficActive) {
        this.dispatchSingleOrder().catch(() => {});
      }
    }, intervalMs);
    return { active: true, intervalMs };
  }

  stopTraffic() {
    this.trafficActive = false;
    if (this.trafficTimer) {
      clearInterval(this.trafficTimer);
      this.trafficTimer = null;
    }
    return { active: false };
  }

  async getServiceHealthList() {
    const results = [];
    for (const svc of SERVICES) {
      let up = false;
      let ready = false;
      let faultState = null;

      try {
        const h = await http.get(`http://127.0.0.1:${svc.port}/health`, { timeout: 600 });
        up = h.status === 200;
      } catch (_) {}

      if (up) {
        try {
          const r = await http.get(`http://127.0.0.1:${svc.port}/ready`, { timeout: 600, validateStatus: () => true });
          ready = r.status === 200;
        } catch (_) {}

        try {
          const f = await http.get(`http://127.0.0.1:${svc.port}/api/faults`, {
            headers: { 'x-fault-token': ADMIN_TOKEN },
            timeout: 600
          });
          faultState = f.data?.data || null;
        } catch (_) {}
      }

      results.push({
        name: svc.name,
        port: svc.port,
        up,
        ready,
        faultState,
        restarts: this.restarts.get(svc.name) || 0
      });
    }
    return results;
  }

  async collectMultimodalSnapshot() {
    const healthList = await this.getServiceHealthList();
    const metrics = [];
    const liveEvents = [...this.eventsBuffer];

    for (const svcInfo of healthList) {
      const base = this.metricBaselines.get(svcInfo.name) || { httpRequests: 0, httpErrors: 0, dbErrors: 0 };
      let parsed = { httpRequests: 0, httpErrors: 0, dbErrors: 0, memoryMb: 40, cpuSeconds: 0, avgLatencyMs: 0 };

      if (svcInfo.up) {
        try {
          const res = await http.get(`http://127.0.0.1:${svcInfo.port}/metrics`, { timeout: 800 });
          parsed = parsePrometheusMetrics(res.data);
        } catch (_) {}
      }

      const deltaReqs = Math.max(0, parsed.httpRequests - base.httpRequests);
      const deltaErrs = Math.max(0, parsed.httpErrors - base.httpErrors);
      const deltaDbErrs = Math.max(0, parsed.dbErrors - base.dbErrors);
      const deltaRestarts = Math.max(0, svcInfo.restarts - (base.restarts || 0));
      const errorRate = deltaReqs > 0 ? deltaErrs / deltaReqs : 0;

      // Compute real CPU millicores from Prometheus process_cpu_user_seconds_total delta
      const nowMs = Date.now();
      const prevCpu = this.prevCpuSamples.get(svcInfo.name);
      let realCpuMillicores = 0;
      if (prevCpu && parsed.cpuSeconds >= prevCpu.cpuSeconds) {
        const elapsedSec = Math.max(0.1, (nowMs - prevCpu.tsMs) / 1000);
        realCpuMillicores = Math.round(((parsed.cpuSeconds - prevCpu.cpuSeconds) / elapsedSec) * 1000);
      }
      this.prevCpuSamples.set(svcInfo.name, { cpuSeconds: parsed.cpuSeconds, tsMs: nowMs });

      if (!svcInfo.up) {
        liveEvents.push({
          id: `unhealthy-${svcInfo.name}`,
          reason: 'CrashLoopBackOff',
          message: `Service ${svcInfo.name} on :${svcInfo.port} is unreachable`,
          involvedObject: { kind: 'Pod', name: svcInfo.name },
          lastTimestamp: new Date().toISOString(),
          count: 1
        });
      } else if (!svcInfo.ready) {
        liveEvents.push({
          id: `notready-${svcInfo.name}`,
          reason: 'Unhealthy',
          message: `Readiness probe failed (503) on ${svcInfo.name}:${svcInfo.port}`,
          involvedObject: { kind: 'Pod', name: svcInfo.name },
          lastTimestamp: new Date().toISOString(),
          count: 1
        });
      }

      metrics.push({
        podName: svcInfo.name,
        serviceName: svcInfo.name,
        port: svcInfo.port,
        status: svcInfo.up ? 'UP' : 'DOWN',
        ready: svcInfo.ready,
        cpuUsage: `${realCpuMillicores}m`,
        memoryUsage: `${parsed.memoryMb}Mi`,
        restarts: deltaRestarts,
        httpRequests: deltaReqs,
        httpErrors: deltaErrs,
        dbErrors: deltaDbErrs,
        errorRate: parseFloat(errorRate.toFixed(3)),
        avgLatencyMs: Math.round(parsed.avgLatencyMs)
      });
    }

    const recentLogs = this.logsBuffer.filter(l => l.tsMs >= this.lastHealedAt);
    const anomalies = recentLogs.filter(l => l.isAnomaly);

    return {
      mode: 'local-live-cluster',
      connectedNamespace: 'local-cluster',
      timestamp: new Date().toISOString(),
      clusterStatus: anomalies.length > 0 || liveEvents.length > 0 ? 'DEGRADED' : 'HEALTHY',
      anomalyCount: anomalies.length + liveEvents.length,
      topology: {
        namespace: 'local-cluster',
        deploymentCount: SERVICES.length,
        podCount: healthList.filter(h => h.up).length,
        deployments: SERVICES.map(s => ({ name: s.name, port: s.port, replicas: 1 })),
        services: SERVICES.map(s => ({ name: s.name, port: s.port })),
        inferredDependencies: DEPENDENCIES
      },
      metrics,
      logs: {
        totalCaptured: recentLogs.length,
        anomalousCount: anomalies.length,
        anomalies: anomalies.slice(0, 50)
      },
      events: liveEvents
    };
  }

  getRecentLogs(limit = 40) {
    return this.logsBuffer.slice(0, limit);
  }

  getClusterSummary() {
    const nowMs = Date.now();
    this.requestTimestamps = this.requestTimestamps.filter(t => nowMs - t <= 10000);
    const rps = parseFloat((this.requestTimestamps.length / 10).toFixed(2));
    const sorted = [...this.recentLatencies].sort((a, b) => a - b);
    const p95 = sorted.length > 0 ? sorted[Math.floor(sorted.length * 0.95)] || sorted[sorted.length - 1] : 0;
    const errorPct = this.trafficStats.total > 0
      ? ((this.trafficStats.failed / this.trafficStats.total) * 100).toFixed(1)
      : '0.0';

    return {
      running: this.running,
      trafficActive: this.trafficActive,
      services: SERVICES,
      traffic: {
        ...this.trafficStats,
        rps,
        p95LatencyMs: p95,
        errorPercentage: errorPct
      }
    };
  }
}

module.exports = {
  LocalClusterManager,
  SERVICES,
  DEPENDENCIES,
  parsePrometheusMetrics
};
