'use strict';

const fs = require('fs');
const path = require('path');

/**
 * Minimum standard-deviation floor per metric so zero-variance / near-constant
 * healthy baselines never produce divide-by-zero Z-score explosions on trivial noise.
 */
const METRIC_STD_FLOORS = {
  cpuMillicores: 15.0,
  cpuThrottledRatio: 0.05,
  memoryMb: 10.0,
  restarts: 0.25,
  latencyMs: 10.0,
  errorRate: 0.02,
  throughputRps: 0.5,
  availability: 0.05
};

const MONITORED_METRICS = Object.keys(METRIC_STD_FLOORS);

/**
 * Healthy Baseline Collection & Statistical Store (Phase 3).
 *
 * Collects telemetry observations under fault-free representative workload
 * and calculates per-service, per-metric sample mean and standard deviation.
 */
class BaselineManager {
  constructor({
    minSamples = 5,
    stdFloors = METRIC_STD_FLOORS,
    storagePath = path.resolve(__dirname, '../results/baseline.json')
  } = {}) {
    this.minSamples = minSamples;
    this.stdFloors = { ...METRIC_STD_FLOORS, ...stdFloors };
    this.storagePath = storagePath;
    this.baseline = null;
  }

  getBaseline() {
    return this.baseline;
  }

  hasValidBaseline() {
    return Boolean(this.baseline && this.baseline.services && Object.keys(this.baseline.services).length > 0);
  }

  /**
   * Collect live healthy baseline telemetry over `durationMs` before fault injection,
   * preceded by an optional `warmupMs` stabilization window that is excluded from statistics.
   */
  async collectBaseline({
    collector,
    collectArgs = {},
    warmupMs = 0,
    durationMs = 20000,
    intervalMs = 1000,
    minSamples = this.minSamples
  }) {
    if (!collector) throw new Error('BaselineManager requires a TelemetryCollector instance');

    // Warm up initial sample to prime Prometheus counter deltas
    await collector.collectFrame(collectArgs);

    // Optional warm-up phase excluded from baseline statistics (stabilizes JIT, GC, & Prometheus scrapes)
    if (warmupMs > 0) {
      const warmupDeadline = Date.now() + warmupMs;
      while (Date.now() < warmupDeadline) {
        await new Promise(r => setTimeout(r, intervalMs));
        await collector.collectFrame(collectArgs);
      }
    }

    const startedAt = new Date().toISOString();
    const samples = [];
    const deadline = Date.now() + durationMs;

    while (Date.now() < deadline || samples.length < minSamples) {
      await new Promise(r => setTimeout(r, intervalMs));
      const frame = await collector.collectFrame(collectArgs);
      samples.push(frame);
      if (samples.length >= Math.max(minSamples, 40) && Date.now() >= deadline) break;
      if (Date.now() - deadline > Math.max(15000, durationMs)) break;
    }

    const completedAt = new Date().toISOString();
    return this.buildFromFrames(samples, {
      startedAt,
      completedAt,
      warmupMs,
      durationMs,
      samplingIntervalMs: intervalMs,
      environment: samples[samples.length - 1]?.environment || 'unknown'
    });
  }

  /**
   * Verify that all monitored services have recovered to healthy steady state across
   * `consecutiveHealthy` consecutive observation frames before launching the next trial.
   */
  async verifyRecovery({
    collector,
    collectArgs = {},
    services = [],
    baseline = null,
    consecutiveHealthy = 2,
    intervalMs = 1500,
    maxWaitMs = 45000
  }) {
    if (!collector) throw new Error('BaselineManager.verifyRecovery requires a TelemetryCollector');
    const deadline = Date.now() + maxWaitMs;
    let streak = 0;
    let lastFrame = null;

    while (Date.now() < deadline) {
      lastFrame = await collector.collectFrame(collectArgs);
      const svcMap = lastFrame?.services || {};
      const checkIds = services.length > 0 ? services : Object.keys(svcMap);
      const allHealthy = checkIds.length > 0 && checkIds.every(id => {
        const m = svcMap[id];
        if (!m) return false;
        const availOk = m.availability === null || m.availability >= 0.99;
        const errOk = m.errorRate === null || m.errorRate <= 0.05;
        const memMean = baseline?.services?.[id]?.memoryMb?.mean;
        const memOk = memMean == null || m.memoryMb === null || m.memoryMb <= memMean + 32;
        const cpuMean = baseline?.services?.[id]?.cpuMillicores?.mean;
        const cpuOk = cpuMean == null || m.cpuMillicores === null || m.cpuMillicores <= cpuMean + 65;
        return availOk && errOk && memOk && cpuOk;
      });

      streak = allHealthy ? streak + 1 : 0;
      if (streak >= consecutiveHealthy) {
        return { recovered: true, framesChecked: streak, frame: lastFrame };
      }
      await new Promise(r => setTimeout(r, intervalMs));
    }

    return { recovered: false, framesChecked: streak, frame: lastFrame };
  }

  /**
   * Build baseline mean/std statistics cleanly from timestamped telemetry frames.
   * Properly skips `null`/missing values and flags near-zero standard deviation.
   */
  buildFromFrames(frames = [], metadata = {}) {
    const serviceBuckets = new Map(); // serviceId -> { [metricName]: number[] }
    const missingCounts = new Map();  // serviceId -> { [metricName]: number }

    for (const frame of frames) {
      const svcs = frame?.services || {};
      for (const [svcId, obs] of Object.entries(svcs)) {
        if (!serviceBuckets.has(svcId)) {
          serviceBuckets.set(svcId, {});
          missingCounts.set(svcId, {});
          MONITORED_METRICS.forEach(m => {
            serviceBuckets.get(svcId)[m] = [];
            missingCounts.get(svcId)[m] = 0;
          });
        }

        for (const metricName of MONITORED_METRICS) {
          const val = obs?.[metricName];
          if (val === null || val === undefined || typeof val !== 'number' || Number.isNaN(val)) {
            missingCounts.get(svcId)[metricName]++;
          } else {
            serviceBuckets.get(svcId)[metricName].push(val);
          }
        }
      }
    }

    const services = {};
    for (const [svcId, metricMap] of serviceBuckets.entries()) {
      services[svcId] = {};
      for (const metricName of MONITORED_METRICS) {
        const vals = metricMap[metricName];
        const missingCount = missingCounts.get(svcId)[metricName];

        if (vals.length === 0) {
          services[svcId][metricName] = {
            mean: null,
            std: null,
            rawStd: null,
            min: null,
            max: null,
            count: 0,
            missingCount,
            zeroStd: false,
            sufficientSamples: false
          };
          continue;
        }

        const n = vals.length;
        const mean = vals.reduce((acc, v) => acc + v, 0) / n;
        const variance = n > 1
          ? vals.reduce((acc, v) => acc + Math.pow(v - mean, 2), 0) / (n - 1)
          : 0;
        const rawStd = Math.sqrt(variance);
        const floor = this.stdFloors[metricName] ?? 1.0;

        services[svcId][metricName] = {
          mean: parseFloat(mean.toFixed(6)),
          std: parseFloat(Math.max(rawStd, floor).toFixed(6)),
          rawStd: parseFloat(rawStd.toFixed(6)),
          min: Math.min(...vals),
          max: Math.max(...vals),
          count: n,
          missingCount,
          zeroStd: rawStd < 1e-6,
          sufficientSamples: n >= this.minSamples
        };
      }
    }

    this.baseline = {
      createdAt: new Date().toISOString(),
      environment: metadata.environment || frames[0]?.environment || 'unknown',
      warmupMs: metadata.warmupMs ?? 0,
      durationMs: metadata.durationMs ?? null,
      samplingIntervalMs: metadata.samplingIntervalMs ?? null,
      frameCount: frames.length,
      minSamplesRequired: this.minSamples,
      services
    };

    return this.baseline;
  }

  saveBaseline(filePath = this.storagePath) {
    if (!this.baseline) return null;
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify(this.baseline, null, 2));
    return filePath;
  }

  loadBaseline(filePath = this.storagePath) {
    if (!fs.existsSync(filePath)) return null;
    this.baseline = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
    return this.baseline;
  }
}

module.exports = {
  BaselineManager,
  METRIC_STD_FLOORS,
  MONITORED_METRICS
};
