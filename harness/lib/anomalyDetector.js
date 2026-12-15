'use strict';

const { METRIC_STD_FLOORS } = require('./baselineManager');

/**
 * Direction-aware metric metadata and insignificant-noise minimum delta guards.
 * - `up`: only positive Z-score deviations indicate stress/degradation.
 * - `down`: only negative Z-score deviations indicate degradation (availability drop).
 * - `both`: both sharp drops and spikes indicate anomalous traffic shifts.
 */
const METRIC_DIRECTIONS = {
  cpuMillicores: { direction: 'up', minDelta: 40 },
  cpuThrottledRatio: { direction: 'up', minDelta: 0.05 },
  memoryMb: { direction: 'up', minDelta: 35 },
  restarts: { direction: 'up', minDelta: 1 },
  latencyMs: { direction: 'up', minDelta: 40 },
  errorRate: { direction: 'up', minDelta: 0.05 },
  throughputRps: { direction: 'both', minDelta: 1.5 },
  availability: { direction: 'down', minDelta: 0.1 }
};

/**
 * Fallback healthy expectations used ONLY when a service has no prior baseline entry.
 */
const DEFAULT_UNBASELINED_REF = {
  cpuMillicores: { mean: 30, std: 50 },
  cpuThrottledRatio: { mean: 0, std: 0.05 },
  memoryMb: { mean: 60, std: 35 },
  restarts: { mean: 0, std: 0.25 },
  latencyMs: { mean: 25, std: 30 },
  errorRate: { mean: 0, std: 0.04 },
  throughputRps: { mean: 1, std: 2.0 },
  availability: { mean: 1.0, std: 0.05 }
};

/**
 * Statistical Z-Score Anomaly Detector (Phase 4).
 *
 * Evaluates metric telemetry strictly against healthy baselines without ever seeing
 * ground-truth fault types or target services. Treats Kubernetes events & container
 * termination reasons separately as discrete categorical evidence.
 */
class AnomalyDetector {
  constructor({ zThreshold = 3.0, minEventSeverity = 0.45, minConsecutiveFrames = 1 } = {}) {
    this.zThreshold = zThreshold;
    this.minEventSeverity = minEventSeverity;
    this.minConsecutiveFrames = minConsecutiveFrames;
  }

  /**
   * Compute directional Z-score for one observation relative to baseline stats.
   */
  computeMetricZScore(metricName, observed, stats) {
    if (observed === null || observed === undefined || typeof observed !== 'number' || Number.isNaN(observed)) {
      return {
        metric: metricName,
        status: 'missing',
        observed: null,
        zScore: null,
        normalizedSeverity: 0,
        isAnomalous: false
      };
    }

    const ref = (stats && stats.mean !== null && stats.std !== null)
      ? stats
      : DEFAULT_UNBASELINED_REF[metricName];

    const floor = METRIC_STD_FLOORS[metricName] ?? 1.0;
    const mean = ref?.mean ?? 0;
    const sigma = Math.max(ref?.std ?? floor, floor);
    const z = (observed - mean) / sigma;

    const rule = METRIC_DIRECTIONS[metricName] || { direction: 'both', minDelta: 0 };
    const delta = observed - mean;

    let directionMatch = false;
    let effectiveZ = 0;
    if (rule.direction === 'up') {
      directionMatch = z >= this.zThreshold && delta >= rule.minDelta;
      effectiveZ = z;
    } else if (rule.direction === 'down') {
      directionMatch = z <= -this.zThreshold && delta <= -rule.minDelta;
      effectiveZ = -z;
    } else {
      directionMatch = Math.abs(z) >= this.zThreshold && Math.abs(delta) >= rule.minDelta;
      effectiveZ = Math.abs(z);
    }

    const normalizedSeverity = directionMatch
      ? parseFloat(Math.min(1.0, 0.35 + 0.65 * ((effectiveZ - this.zThreshold) / (2 * this.zThreshold))).toFixed(4))
      : 0;

    return {
      metric: metricName,
      status: directionMatch ? 'anomalous' : 'healthy',
      direction: rule.direction,
      observed: parseFloat(observed.toFixed(4)),
      baselineMean: parseFloat(mean.toFixed(4)),
      baselineStd: parseFloat(sigma.toFixed(4)),
      zScore: parseFloat(z.toFixed(3)),
      normalizedSeverity,
      isAnomalous: directionMatch,
      evidence: directionMatch
        ? `${metricName}=${observed} (Z=${z.toFixed(2)}, baseline=${mean.toFixed(2)}±${sigma.toFixed(2)})`
        : null
    };
  }

  /**
   * Evaluate categorical Kubernetes events, container termination reasons, and error log anomalies
   * separately from numeric Z-score calculations.
   */
  evaluateCategoricalSignals(serviceId, events = [], terminationReasons = [], logs = []) {
    const matchedEvents = [];
    const matchedLogs = [];
    let eventSeverity = 0;

    for (const ev of events || []) {
      const target = ev.logicalService || ev.involvedObject?.name || '';
      if (!this._serviceMatch(target, serviceId)) continue;
      const reason = String(ev.reason || '');
      const msg = String(ev.message || '');
      matchedEvents.push(`[${reason}] ${msg}`.trim());

      if (/OOMKilled/i.test(reason) || /CrashLoopBackOff|ProcessKilled|ServiceDown/i.test(reason)) {
        eventSeverity = Math.max(eventSeverity, 0.95);
      } else if (/BackOff|Unhealthy|ReadinessFailed|ProbeFailed/i.test(reason)) {
        eventSeverity = Math.max(eventSeverity, 0.78);
      } else {
        eventSeverity = Math.max(eventSeverity, this.minEventSeverity);
      }
    }

    for (const reason of terminationReasons || []) {
      const r = String(reason || '');
      matchedEvents.push(`[ContainerStatus] ${r}`);
      if (/OOMKilled|CrashLoopBackOff|ServiceDown/i.test(r)) {
        eventSeverity = Math.max(eventSeverity, 0.95);
      } else if (/Error|ReadinessFailed/i.test(r)) {
        eventSeverity = Math.max(eventSeverity, 0.78);
      }
    }

    for (const log of logs || []) {
      const lSvc = log.service || log.serviceName || log.podName || '';
      if (!this._serviceMatch(lSvc, serviceId)) continue;
      const txt = String(log.line || log.msg || log.message || '');
      if (!txt) continue;
      if (matchedLogs.length < 5) matchedLogs.push(txt);
      if (/FATAL|OOM|OutOfMemory|SIGKILL|CrashLoop/i.test(txt)) {
        eventSeverity = Math.max(eventSeverity, 0.85);
      } else if (/DB_CONNECTION_ERROR|db_failure|pool.*timeout|ECONNREFUSED|timeout|50[0-4]|PAYMENT_FAILED/i.test(txt)) {
        eventSeverity = Math.max(eventSeverity, 0.72);
      } else {
        eventSeverity = Math.max(eventSeverity, 0.48);
      }
    }

    return {
      categoricalEvents: matchedEvents,
      logSignals: matchedLogs,
      categoricalSeverity: parseFloat(eventSeverity.toFixed(4))
    };
  }

  _serviceMatch(candidate, serviceId) {
    if (!candidate || !serviceId) return false;
    const c = String(candidate).toLowerCase();
    const s = String(serviceId).toLowerCase();
    return c === s || c.startsWith(`${s}-`) || c.includes(s);
  }

  /**
   * Run statistical Z-score & categorical anomaly detection over a telemetry window or single frame.
   * Returns per-service severity A(s) in [0, 1], onset timestamps, anomalous metrics, and missing count.
   */
  detect({
    frames = [],
    currentFrame = null,
    baseline = null,
    logs = [],
    events = [],
    services = [],
    minConsecutiveFrames = this.minConsecutiveFrames
  }) {
    const orderedFrames = [...(frames || [])];
    if (currentFrame && (!orderedFrames.length || orderedFrames[orderedFrames.length - 1] !== currentFrame)) {
      orderedFrames.push(currentFrame);
    }

    const latestFrame = orderedFrames[orderedFrames.length - 1] || {
      timestamp: new Date().toISOString(),
      services: {},
      events: []
    };

    const allServiceIds = new Set([
      ...(services || []),
      ...Object.keys(latestFrame.services || {}),
      ...Object.keys(baseline?.services || {})
    ]);

    const combinedEvents = events?.length ? events : (latestFrame.events || []);
    const perService = {};

    for (const svcId of allServiceIds) {
      const svcBaseline = baseline?.services?.[svcId] || null;
      let onsetMs = null;
      let trailingConsecutive = 0;

      // Scan ordered frames chronologically to identify earliest onset and trailing persistence streak
      for (const f of orderedFrames) {
        const obs = f.services?.[svcId];
        if (!obs) {
          trailingConsecutive = 0;
          continue;
        }
        let frameAnomalous = false;
        for (const mName of Object.keys(METRIC_DIRECTIONS)) {
          const check = this.computeMetricZScore(mName, obs[mName], svcBaseline?.[mName]);
          if (check.isAnomalous) {
            frameAnomalous = true;
            break;
          }
        }
        if (frameAnomalous) {
          if (onsetMs === null) {
            onsetMs = new Date(f.timestamp || Date.now()).getTime();
          }
          trailingConsecutive += 1;
        } else {
          trailingConsecutive = 0;
        }
      }

      const latestObs = latestFrame.services?.[svcId] || {};
      const metricResults = {};
      const anomalousMetrics = [];
      const missingMetrics = [];
      const evidence = [];

      let maxMetricSeverity = 0;
      let sumAnomalousSeverity = 0;

      for (const mName of Object.keys(METRIC_DIRECTIONS)) {
        const res = this.computeMetricZScore(mName, latestObs[mName], svcBaseline?.[mName]);
        metricResults[mName] = res;
        if (res.status === 'missing') {
          missingMetrics.push(mName);
        } else if (res.isAnomalous) {
          anomalousMetrics.push(res);
          evidence.push(res.evidence);
          maxMetricSeverity = Math.max(maxMetricSeverity, res.normalizedSeverity);
          sumAnomalousSeverity += res.normalizedSeverity;
        }
      }

      const categorical = this.evaluateCategoricalSignals(
        svcId,
        combinedEvents,
        latestObs.terminationReasons || [],
        logs
      );

      if (categorical.categoricalEvents.length > 0 && onsetMs === null) {
        onsetMs = new Date(latestFrame.timestamp || Date.now()).getTime();
      }
      if (categorical.logSignals.length > 0 && onsetMs === null) {
        onsetMs = new Date(latestFrame.timestamp || Date.now()).getTime();
      }

      // Combine normalized numeric severity with categorical event severity into [0, 1]
      const multiMetricBonus = anomalousMetrics.length > 1
        ? Math.min(0.15, (anomalousMetrics.length - 1) * 0.06)
        : 0;
      const numericSeverity = Math.min(1.0, maxMetricSeverity + multiMetricBonus);
      const anomalySeverity = parseFloat(Math.max(numericSeverity, categorical.categoricalSeverity).toFixed(4));

      const isAnomalous = anomalySeverity >= 0.35;
      if (isAnomalous && onsetMs === null) {
        onsetMs = new Date(latestFrame.timestamp || Date.now()).getTime();
      }

      const anomalousNames = new Set(anomalousMetrics.map(m => m.metric));
      const throughputRes = metricResults.throughputRps;
      const hasIntrinsicResource =
        anomalousNames.has('cpuMillicores') ||
        anomalousNames.has('cpuThrottledRatio') ||
        anomalousNames.has('memoryMb');
      const hasLifecycleFailure =
        anomalousNames.has('availability') ||
        anomalousNames.has('restarts') ||
        categorical.categoricalEvents.length > 0;
      const hasLocalAppFailure =
        anomalousNames.has('errorRate') ||
        anomalousNames.has('latencyMs') ||
        categorical.logSignals.length > 0;
      const hasThroughputDrop = Boolean(
        throughputRes?.isAnomalous &&
        typeof throughputRes.zScore === 'number' &&
        throughputRes.zScore < 0
      );
      const starvationOnly = Boolean(
        isAnomalous &&
        hasThroughputDrop &&
        !hasIntrinsicResource &&
        !hasLifecycleFailure &&
        !hasLocalAppFailure
      );

      // Persistence check reduces false positives from single-sample metric jitter while
      // still triggering immediately on hard pod lifecycle/availability/categorical failures.
      const effectiveMinFrames = Math.max(1, minConsecutiveFrames || 1);
      const persistentIsAnomalous = Boolean(
        isAnomalous && (
          effectiveMinFrames <= 1 ||
          trailingConsecutive >= effectiveMinFrames ||
          anomalousNames.has('availability') ||
          anomalousNames.has('restarts') ||
          categorical.categoricalSeverity >= 0.7
        )
      );

      perService[svcId] = {
        service: svcId,
        isAnomalous,
        persistentIsAnomalous,
        consecutiveAnomalousFrames: trailingConsecutive,
        anomalySeverity,
        metricSeverity: parseFloat(numericSeverity.toFixed(4)),
        categoricalSeverity: categorical.categoricalSeverity,
        onsetTimestamp: onsetMs ? new Date(onsetMs).toISOString() : null,
        onsetMs,
        evidenceProfile: {
          hasIntrinsicResource,
          hasLifecycleFailure,
          hasLocalAppFailure,
          hasThroughputDrop,
          starvationOnly,
          hasPropagatableSymptom: anomalousNames.has('errorRate') || anomalousNames.has('latencyMs') || categorical.logSignals.length > 0
        },
        starvationOnly,
        anomalousMetrics,
        missingMetrics,
        metricResults,
        relevantEvents: categorical.categoricalEvents,
        logSignals: categorical.logSignals,
        evidence: [
          ...evidence,
          ...categorical.categoricalEvents.slice(0, 3),
          ...categorical.logSignals.slice(0, 2)
        ]
      };
    }

    return {
      detectedAt: latestFrame.timestamp || new Date().toISOString(),
      zThreshold: this.zThreshold,
      minConsecutiveFrames: Math.max(1, minConsecutiveFrames || 1),
      hasAnyAnomaly: Object.values(perService).some(s => s.isAnomalous),
      hasPersistentAnomaly: Object.values(perService).some(s => s.persistentIsAnomalous),
      services: perService
    };
  }
}

module.exports = {
  AnomalyDetector,
  METRIC_DIRECTIONS,
  DEFAULT_UNBASELINED_REF
};
