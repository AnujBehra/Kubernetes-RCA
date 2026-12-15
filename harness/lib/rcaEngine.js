'use strict';

const { AnomalyDetector } = require('./anomalyDetector');
const { ServiceDependencyGraph } = require('./dependencyGraph');
const { TelemetryCollector } = require('./telemetryCollector');

/**
 * Deterministic 32-bit seeded PRNG (Mulberry32) for reproducible Random baseline evaluation.
 */
function mulberry32(seed) {
  let a = (Number(seed) || 42) >>> 0;
  return function next() {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Topology-Aware Root Cause Analysis Engine (Phases 6 & 9).
 *
 * Implements:
 *   R(s) = alpha * A(s) + beta * P(s) + gamma * T(s)
 *   Default heuristic weights: alpha = 0.5, beta = 0.3, gamma = 0.2
 *
 * Also implements comparable baselines on identical inputs:
 *   - Baseline 1: Seeded Random Ranking
 *   - Baseline 2: Anomaly-Only Ranking (R(s) = A(s))
 *   - Ablation variants: (A only), (A + P), (A + T), (A + P + T)
 *
 * Strictly isolated from ground-truth fault labels and target service identifiers.
 * Note: R(s) is an uncalibrated heuristic ranking score in [0, 1], not a probability.
 */
class MultimodalRcaEngine {
  constructor({
    alpha = 0.5,
    beta = 0.3,
    gamma = 0.2,
    zThreshold = 3.0,
    minEvidenceThreshold = 0.35,
    confidenceThreshold = 0.6
  } = {}) {
    this.alpha = alpha;
    this.beta = beta;
    this.gamma = gamma;
    this.minEvidenceThreshold = minEvidenceThreshold;
    this.confidenceThreshold = confidenceThreshold;
    this.detector = new AnomalyDetector({ zThreshold });
  }

  /**
   * Convert legacy/HTTP snapshot objects into normalized timestamped telemetry frames
   * cleanly separated from ground truth metadata.
   */
  _normalizeInputToDetectionArgs(input = {}) {
    if (Array.isArray(input.frames) && input.frames.length > 0) {
      const services = input.services || Object.keys(input.frames[input.frames.length - 1]?.services || {});
      return {
        frames: input.frames,
        currentFrame: input.currentFrame || input.frames[input.frames.length - 1],
        baseline: input.baseline || null,
        logs: input.logs || [],
        events: TelemetryCollector.sanitizeEvents(input.events || input.frames[input.frames.length - 1]?.events || []),
        services,
        topology: input.topology || { deployments: services.map(name => ({ name })) }
      };
    }

    // Legacy snapshot shape ({ topology, metrics, logs, events, baseline })
    const services = (input.topology?.deployments || []).map(d => d.name);
    const metricsArr = Array.isArray(input.metrics)
      ? input.metrics
      : (Array.isArray(input.metrics?.podResourceUsage) ? input.metrics.podResourceUsage : []);

    const obsMap = {};
    services.forEach(s => {
      obsMap[s] = {
        cpuMillicores: null,
        cpuThrottledRatio: null,
        memoryMb: null,
        restarts: null,
        latencyMs: null,
        errorRate: null,
        throughputRps: null,
        availability: null,
        terminationReasons: []
      };
    });

    const syntheticDbEvents = [];
    for (const m of metricsArr) {
      const svc = this._matchService(m.serviceName || m.podName, services);
      if (!svc || !obsMap[svc]) continue;

      if (m.cpuUsage !== undefined) {
        const cpu = parseInt(String(m.cpuUsage).replace(/m$/, ''), 10);
        if (Number.isFinite(cpu)) obsMap[svc].cpuMillicores = cpu;
      } else if (m.cpuMillicores !== undefined) {
        obsMap[svc].cpuMillicores = m.cpuMillicores;
      }

      if (m.memoryUsage !== undefined) {
        const mem = parseInt(String(m.memoryUsage).replace(/Mi$/, ''), 10);
        if (Number.isFinite(mem)) obsMap[svc].memoryMb = mem;
      } else if (m.memoryMb !== undefined) {
        obsMap[svc].memoryMb = m.memoryMb;
      }

      if (m.restarts !== undefined) obsMap[svc].restarts = m.restarts;

      if (m.avgLatencyMs !== undefined) obsMap[svc].latencyMs = m.avgLatencyMs;
      else if (m.latencyMs !== undefined) obsMap[svc].latencyMs = m.latencyMs;

      if (m.errorRate !== undefined) {
        obsMap[svc].errorRate = m.errorRate;
      } else if (m.httpErrors !== undefined) {
        obsMap[svc].errorRate = m.httpErrors > 0 ? Math.min(1.0, m.httpErrors / 10) : 0;
      }

      if (m.status !== undefined || m.ready !== undefined) {
        obsMap[svc].availability = m.status === 'DOWN' ? 0.0 : (m.ready === false ? 0.5 : 1.0);
        if (m.status === 'DOWN') obsMap[svc].terminationReasons.push('ServiceDown');
        else if (m.ready === false) obsMap[svc].terminationReasons.push('ReadinessFailed');
      }

      if (m.dbErrors && m.dbErrors > 0) {
        syntheticDbEvents.push({
          reason: 'DatabaseError',
          message: `Database query error counter=${m.dbErrors}`,
          logicalService: svc,
          involvedObject: { kind: 'Pod', name: svc }
        });
      }
    }

    const rawLogs = Array.isArray(input.logs)
      ? input.logs
      : (Array.isArray(input.logs?.anomalies) ? input.logs.anomalies : []);

    const sanitizedEvents = [
      ...TelemetryCollector.sanitizeEvents(input.events || []),
      ...syntheticDbEvents
    ];

    const frame = {
      timestamp: input.timestamp || new Date().toISOString(),
      services: obsMap,
      events: sanitizedEvents
    };

    return {
      frames: [frame],
      currentFrame: frame,
      baseline: input.baseline || null,
      logs: rawLogs,
      events: sanitizedEvents,
      services,
      topology: input.topology || { deployments: services.map(name => ({ name })) }
    };
  }

  /**
   * Perform Topology-Aware Root Cause Ranking (default: R(s) = 0.5A + 0.3P + 0.2T).
   */
  analyze(input = {}, options = {}) {
    if (options.evidenceAware || options.method === 'evidence_topology_aware') {
      return this.analyzeEvidenceAware(input, options);
    }

    const startNs = process.hrtime.bigint();
    const alpha = options.alpha !== undefined ? options.alpha : this.alpha;
    const beta = options.beta !== undefined ? options.beta : this.beta;
    const gamma = options.gamma !== undefined ? options.gamma : this.gamma;
    const method = options.method || 'topology_aware';

    const args = this._normalizeInputToDetectionArgs(input);
    const graph = ServiceDependencyGraph.fromTopologySnapshot(args.topology);
    const candidateServices = Array.from(new Set([...args.services, ...graph.getNodes()]));

    if (candidateServices.length === 0) {
      return {
        hasAnomaly: false,
        status: 'insufficient_evidence',
        method,
        weights: { alpha, beta, gamma },
        scoreIsProbability: false,
        rootCauseService: null,
        rankingScore: 0,
        confidence: 0,
        rankedCandidates: [],
        candidates: [],
        message: 'No microservices discovered in target topology'
      };
    }

    // 1. Statistical Z-score + categorical event detection (strictly blind to ground truth)
    const detection = this.detector.detect({
      frames: args.frames,
      currentFrame: args.currentFrame,
      baseline: args.baseline,
      logs: args.logs,
      events: args.events,
      services: candidateServices,
      minConsecutiveFrames: options.minConsecutiveFrames || 1
    });

    const anomalousServices = candidateServices.filter(
      s => detection.services[s]?.isAnomalous && detection.services[s].anomalySeverity >= this.minEvidenceThreshold
    );

    if (anomalousServices.length === 0) {
      const durationMs = parseFloat((Number(process.hrtime.bigint() - startNs) / 1e6).toFixed(3));
      return {
        hasAnomaly: false,
        status: 'healthy',
        method,
        weights: { alpha, beta, gamma },
        scoreIsProbability: false,
        rootCauseService: null,
        rankingScore: 0,
        confidence: 0,
        faultType: null,
        rankedCandidates: [],
        candidates: [],
        causalPath: [],
        evidence: { metrics: [], logs: [], events: [] },
        recommendedAction: null,
        scores: {},
        topologySource: graph.topologySource,
        diagnosisLatencyMs: durationMs,
        inferenceDurationMs: Math.round(durationMs),
        analyzedAt: new Date().toISOString()
      };
    }

    // 2. Temporal bounds across anomalous services
    const onsets = anomalousServices
      .map(s => detection.services[s].onsetMs)
      .filter(t => typeof t === 'number' && Number.isFinite(t));
    const tMin = onsets.length > 0 ? Math.min(...onsets) : null;
    const tMax = onsets.length > 0 ? Math.max(...onsets) : null;

    // 3. Score every candidate service using R(s) = alpha*A(s) + beta*P(s) + gamma*T(s)
    const anomalousSet = new Set(anomalousServices);
    const candidateObjects = [];
    const legacyScores = {};

    for (const s of candidateServices) {
      const det = detection.services[s] || {
        anomalySeverity: 0,
        isAnomalous: false,
        onsetMs: null,
        anomalousMetrics: [],
        missingMetrics: [],
        relevantEvents: [],
        logSignals: [],
        evidence: []
      };

      const A = Math.max(0, Math.min(1, det.anomalySeverity || 0));

      // Propagation score P(s): ratio of transitive upstream callers of s that are anomalous.
      // Equal to 0 if s has no upstream callers (e.g. ingress gateway) or if s is not anomalous.
      const transitiveUpstream = graph.getTransitiveUpstream(s);
      const affectedUpstream = transitiveUpstream.filter(u => anomalousSet.has(u));
      const P = (det.isAnomalous && transitiveUpstream.length > 0)
        ? parseFloat((affectedUpstream.length / transitiveUpstream.length).toFixed(4))
        : 0;

      // Temporal earliness score T(s) in [0, 1]
      let T = 0;
      if (det.isAnomalous) {
        if (tMin !== null && tMax !== null && tMax > tMin && det.onsetMs !== null) {
          T = parseFloat(Math.max(0, Math.min(1, (tMax - det.onsetMs) / (tMax - tMin))).toFixed(4));
        } else {
          T = 1.0; // Simultaneous onset across anomalous services
        }
      }

      const R = parseFloat(Math.max(0, Math.min(1, alpha * A + beta * P + gamma * T)).toFixed(4));
      const inferredFaultType = this._inferFaultCategory(det);
      const propagationPath = graph.buildPropagationPath(s, anomalousServices);
      const downstreamCount = graph.getTransitiveDownstream(s).length;

      candidateObjects.push({
        service: s,
        rankingScore: R,
        anomalyScore: A,
        propagationScore: P,
        temporalScore: T,
        anomalousMetrics: det.anomalousMetrics.map(m => ({
          metric: m.metric,
          observed: m.observed,
          zScore: m.zScore,
          severity: m.normalizedSeverity
        })),
        missingMetrics: det.missingMetrics,
        relevantEvents: det.relevantEvents,
        evidence: det.evidence,
        affectedServices: affectedUpstream,
        propagationPath,
        inferredFaultType,
        downstreamCount,
        onsetTimestamp: det.onsetTimestamp
      });

      legacyScores[s] = {
        total: R,
        anomalyScore: A,
        propagationScore: P,
        temporalScore: T,
        metricsScore: det.metricSeverity,
        logsScore: det.logSignals.length,
        eventsScore: det.relevantEvents.length,
        inferredFaultType
      };
    }

    // Deterministic ranking with explicit tie-breakers (leafier service first, then alphabetical)
    candidateObjects.sort((a, b) => {
      if (Math.abs(b.rankingScore - a.rankingScore) > 1e-6) return b.rankingScore - a.rankingScore;
      if (Math.abs(b.anomalyScore - a.anomalyScore) > 1e-6) return b.anomalyScore - a.anomalyScore;
      if (Math.abs(b.propagationScore - a.propagationScore) > 1e-6) return b.propagationScore - a.propagationScore;
      if (a.downstreamCount !== b.downstreamCount) return a.downstreamCount - b.downstreamCount;
      return a.service.localeCompare(b.service);
    });

    candidateObjects.forEach((c, idx) => { c.rank = idx + 1; });

    const top = candidateObjects[0];
    const detTop = detection.services[top.service];
    const durationMs = parseFloat((Number(process.hrtime.bigint() - startNs) / 1e6).toFixed(3));

    return {
      hasAnomaly: true,
      status: 'anomaly_localized',
      method,
      weights: { alpha, beta, gamma },
      scoreIsProbability: false,
      rootCauseService: top.service,
      rankingScore: top.rankingScore,
      confidence: top.rankingScore,
      faultType: top.inferredFaultType,
      rankedCandidates: candidateObjects.slice(0, 5).map(c => c.service),
      candidates: candidateObjects,
      causalPath: top.propagationPath,
      evidence: {
        metrics: detTop.anomalousMetrics.map(m => m.evidence),
        logs: detTop.logSignals,
        events: detTop.relevantEvents
      },
      recommendedAction: this._recommendRemediation(top.service, top.inferredFaultType),
      scores: legacyScores,
      topologySource: graph.topologySource,
      diagnosisLatencyMs: durationMs,
      inferenceDurationMs: Math.round(durationMs),
      analyzedAt: new Date().toISOString()
    };
  }

  /**
   * Baseline 1: Reproducible Seeded Random Ranking across observed candidate services.
   * Respects the same healthy/insufficient-evidence check so false positive comparisons stay fair.
   */
  analyzeRandom(input = {}, { seed = 42 } = {}) {
    const startNs = process.hrtime.bigint();
    const args = this._normalizeInputToDetectionArgs(input);
    const graph = ServiceDependencyGraph.fromTopologySnapshot(args.topology);
    const candidateServices = Array.from(new Set([...args.services, ...graph.getNodes()]));

    const detection = this.detector.detect({
      frames: args.frames,
      currentFrame: args.currentFrame,
      baseline: args.baseline,
      logs: args.logs,
      events: args.events,
      services: candidateServices
    });

    const hasAnyAnomaly = candidateServices.some(
      s => detection.services[s]?.isAnomalous && detection.services[s].anomalySeverity >= this.minEvidenceThreshold
    );

    if (!hasAnyAnomaly || candidateServices.length === 0) {
      const durationMs = parseFloat((Number(process.hrtime.bigint() - startNs) / 1e6).toFixed(3));
      return {
        hasAnomaly: false,
        status: 'healthy',
        method: 'random',
        seed,
        rootCauseService: null,
        rankingScore: 0,
        rankedCandidates: [],
        candidates: [],
        diagnosisLatencyMs: durationMs
      };
    }

    const rng = mulberry32(seed);
    const shuffled = candidateServices.map(s => ({
      service: s,
      rankingScore: parseFloat(rng().toFixed(4))
    }));
    shuffled.sort((a, b) => b.rankingScore - a.rankingScore);
    shuffled.forEach((c, i) => { c.rank = i + 1; });

    const durationMs = parseFloat((Number(process.hrtime.bigint() - startNs) / 1e6).toFixed(3));
    return {
      hasAnomaly: true,
      status: 'anomaly_localized',
      method: 'random',
      seed,
      rootCauseService: shuffled[0].service,
      rankingScore: shuffled[0].rankingScore,
      rankedCandidates: shuffled.slice(0, 5).map(c => c.service),
      candidates: shuffled,
      diagnosisLatencyMs: durationMs
    };
  }

  /**
   * Baseline 2: Anomaly-Only Ranking (R(s) = A(s)).
   */
  analyzeAnomalyOnly(input = {}) {
    return this.analyze(input, { alpha: 1.0, beta: 0.0, gamma: 0.0, method: 'anomaly_only' });
  }

  /**
   * Improved Evidence-Aware Topology Ranking (`evidence_topology_aware`).
   * Preserves generic graph/signal rules with zero hardcoded service names:
   * - Filters single-sample metric jitter via configurable persistence (`minConsecutiveFrames`)
   * - Distinguishes passive downstream throughput starvation (`starvationOnly`) from intrinsic/local faults
   * - Validates upstream propagation consistency (excludes callers already suffering intrinsic/earlier failures)
   * - Applies dependency-explained discount when an upstream node's errors/latency track an active callee failure
   */
  analyzeEvidenceAware(input = {}, options = {}) {
    const startNs = process.hrtime.bigint();
    const alpha = options.alpha !== undefined ? options.alpha : this.alpha;
    const beta = options.beta !== undefined ? options.beta : this.beta;
    const gamma = options.gamma !== undefined ? options.gamma : this.gamma;
    const minConsecutiveFrames = options.minConsecutiveFrames !== undefined ? options.minConsecutiveFrames : 2;
    const method = options.method || 'evidence_topology_aware';

    const args = this._normalizeInputToDetectionArgs(input);
    const graph = ServiceDependencyGraph.fromTopologySnapshot(args.topology);
    const candidateServices = Array.from(new Set([...args.services, ...graph.getNodes()]));

    if (candidateServices.length === 0) {
      return {
        hasAnomaly: false,
        status: 'insufficient_evidence',
        method,
        weights: { alpha, beta, gamma },
        scoreIsProbability: false,
        rootCauseService: null,
        rankingScore: 0,
        confidence: 0,
        rankedCandidates: [],
        candidates: [],
        message: 'No microservices discovered in target topology'
      };
    }

    const detection = this.detector.detect({
      frames: args.frames,
      currentFrame: args.currentFrame,
      baseline: args.baseline,
      logs: args.logs,
      events: args.events,
      services: candidateServices,
      minConsecutiveFrames
    });

    const anomalousServices = candidateServices.filter(
      s => detection.services[s]?.persistentIsAnomalous && detection.services[s].anomalySeverity >= this.minEvidenceThreshold
    );

    if (anomalousServices.length === 0) {
      const durationMs = parseFloat((Number(process.hrtime.bigint() - startNs) / 1e6).toFixed(3));
      return {
        hasAnomaly: false,
        status: 'healthy',
        method,
        weights: { alpha, beta, gamma },
        minConsecutiveFrames,
        scoreIsProbability: false,
        rootCauseService: null,
        rankingScore: 0,
        confidence: 0,
        faultType: null,
        rankedCandidates: [],
        candidates: [],
        causalPath: [],
        evidence: { metrics: [], logs: [], events: [] },
        recommendedAction: null,
        scores: {},
        topologySource: graph.topologySource,
        diagnosisLatencyMs: durationMs,
        inferenceDurationMs: Math.round(durationMs),
        analyzedAt: new Date().toISOString()
      };
    }

    const anomalousSet = new Set(anomalousServices);
    const activeNonStarvation = new Set(
      anomalousServices.filter(s => !detection.services[s]?.starvationOnly)
    );

    // Temporal bounds computed across active non-starvation anomalous services (fallback to all active)
    const temporalBasisServices = activeNonStarvation.size > 0 ? Array.from(activeNonStarvation) : anomalousServices;
    const onsets = temporalBasisServices
      .map(s => detection.services[s].onsetMs)
      .filter(t => typeof t === 'number' && Number.isFinite(t));
    const tMin = onsets.length > 0 ? Math.min(...onsets) : null;
    const tMax = onsets.length > 0 ? Math.max(...onsets) : null;

    const candidateObjects = [];
    const legacyScores = {};

    for (const s of candidateServices) {
      const det = detection.services[s] || {
        anomalySeverity: 0,
        persistentIsAnomalous: false,
        starvationOnly: false,
        evidenceProfile: {},
        onsetMs: null,
        anomalousMetrics: [],
        missingMetrics: [],
        relevantEvents: [],
        logSignals: [],
        evidence: []
      };

      const isSvcActive = anomalousSet.has(s);
      const rawA = Math.max(0, Math.min(1, det.anomalySeverity || 0));
      const prof = det.evidenceProfile || {};
      const transitiveUpstream = graph.getTransitiveUpstream(s);
      const transitiveDownstream = graph.getTransitiveDownstream(s);

      // 1. Evidence-adjusted anomaly severity A_ev(s)
      let A = rawA;
      let evidenceRole = 'healthy';
      if (isSvcActive) {
        if (det.starvationOnly) {
          const hasActiveUpstreamCause = transitiveUpstream.some(u => activeNonStarvation.has(u));
          A = parseFloat((rawA * (hasActiveUpstreamCause ? 0.12 : 0.4)).toFixed(4));
          evidenceRole = hasActiveUpstreamCause ? 'downstream_starvation_victim' : 'throughput_drop_weak';
        } else {
          // Check if s only shows local errors/latency while an active non-starvation callee failed at/before s
          const hasIntrinsic = Boolean(prof.hasIntrinsicResource || prof.hasLifecycleFailure);
          const explainingDownstream = transitiveDownstream.filter(d => {
            if (!activeNonStarvation.has(d)) return false;
            const dDet = detection.services[d];
            const dOnsetOk = det.onsetMs === null || dDet.onsetMs === null || dDet.onsetMs <= det.onsetMs + 1500;
            return dOnsetOk && (dDet.anomalySeverity >= rawA * 0.65 || dDet.evidenceProfile?.hasIntrinsicResource || dDet.evidenceProfile?.hasLifecycleFailure);
          });

          if (!hasIntrinsic && explainingDownstream.length > 0) {
            A = parseFloat((rawA * 0.72).toFixed(4));
            evidenceRole = 'dependency_induced_symptom';
          } else {
            evidenceRole = hasIntrinsic ? 'intrinsic_fault_candidate' : 'local_app_fault_candidate';
          }
        }
      }

      // 2. Evidence-aware propagation consistency P_ev(s) in [0, 1]
      const consistentUpstream = [];
      const starvedDownstream = [];
      let P = 0;

      if (isSvcActive && !det.starvationOnly) {
        for (const u of transitiveUpstream) {
          if (!anomalousSet.has(u)) continue;
          const uDet = detection.services[u];
          const uProf = uDet.evidenceProfile || {};
          // Caller u must display downstream-propagatable symptom (errors/latency/timeout logs)
          if (!uProf.hasPropagatableSymptom) continue;
          // Exclude caller u if u shows intrinsic/lifecycle failure no later than s, or failed strictly earlier
          const uIntrinsic = Boolean(uProf.hasIntrinsicResource || uProf.hasLifecycleFailure);
          const uAtOrBeforeS = uDet.onsetMs === null || det.onsetMs === null || uDet.onsetMs <= det.onsetMs + 500;
          const uStrictlyEarlier = uDet.onsetMs !== null && det.onsetMs !== null && uDet.onsetMs < det.onsetMs - 1000;
          if ((uIntrinsic && uAtOrBeforeS) || uStrictlyEarlier) continue;
          consistentUpstream.push(u);
        }

        for (const d of transitiveDownstream) {
          if (anomalousSet.has(d) && detection.services[d]?.starvationOnly) {
            starvedDownstream.push(d);
          }
        }

        const pUp = transitiveUpstream.length > 0 ? (consistentUpstream.length / transitiveUpstream.length) : 0;
        const pStarv = transitiveDownstream.length > 0 ? (starvedDownstream.length / transitiveDownstream.length) : 0;

        if (transitiveUpstream.length > 0) {
          P = parseFloat(Math.min(1.0, pUp + 0.5 * pStarv).toFixed(4));
        } else {
          // Entry nodes with 0 upstream callers can still corroborate fault via downstream starvation
          P = parseFloat(pStarv.toFixed(4));
        }
      }

      // 3. Temporal earliness score T(s) in [0, 1]
      let T = 0;
      if (isSvcActive && !det.starvationOnly) {
        if (tMin !== null && tMax !== null && tMax > tMin && det.onsetMs !== null) {
          T = parseFloat(Math.max(0, Math.min(1, (tMax - det.onsetMs) / (tMax - tMin))).toFixed(4));
        } else {
          T = 1.0;
        }
      }

      const R = parseFloat(Math.max(0, Math.min(1, alpha * A + beta * P + gamma * T)).toFixed(4));
      const inferredFaultType = this._inferFaultCategory(det);
      const propagationPath = graph.buildPropagationPath(s, anomalousServices);
      const downstreamCount = transitiveDownstream.length;

      candidateObjects.push({
        service: s,
        rankingScore: R,
        anomalyScore: A,
        rawAnomalyScore: rawA,
        propagationScore: P,
        temporalScore: T,
        evidenceRole,
        starvationOnly: Boolean(det.starvationOnly),
        anomalousMetrics: det.anomalousMetrics.map(m => ({
          metric: m.metric,
          observed: m.observed,
          zScore: m.zScore,
          severity: m.normalizedSeverity
        })),
        missingMetrics: det.missingMetrics,
        relevantEvents: det.relevantEvents,
        evidence: det.evidence,
        affectedServices: [...consistentUpstream, ...starvedDownstream],
        propagationPath,
        inferredFaultType,
        downstreamCount,
        onsetTimestamp: det.onsetTimestamp
      });

      legacyScores[s] = {
        total: R,
        anomalyScore: A,
        rawAnomalyScore: rawA,
        propagationScore: P,
        temporalScore: T,
        evidenceRole,
        metricsScore: det.metricSeverity,
        logsScore: det.logSignals.length,
        eventsScore: det.relevantEvents.length,
        inferredFaultType
      };
    }

    candidateObjects.sort((a, b) => {
      if (Math.abs(b.rankingScore - a.rankingScore) > 1e-6) return b.rankingScore - a.rankingScore;
      if (Math.abs(b.anomalyScore - a.anomalyScore) > 1e-6) return b.anomalyScore - a.anomalyScore;
      if (Math.abs(b.propagationScore - a.propagationScore) > 1e-6) return b.propagationScore - a.propagationScore;
      if (a.downstreamCount !== b.downstreamCount) return a.downstreamCount - b.downstreamCount;
      return a.service.localeCompare(b.service);
    });

    candidateObjects.forEach((c, idx) => { c.rank = idx + 1; });

    const top = candidateObjects[0];
    const detTop = detection.services[top.service];
    const durationMs = parseFloat((Number(process.hrtime.bigint() - startNs) / 1e6).toFixed(3));

    return {
      hasAnomaly: true,
      status: 'anomaly_localized',
      method,
      weights: { alpha, beta, gamma },
      minConsecutiveFrames,
      scoreIsProbability: false,
      rootCauseService: top.service,
      rankingScore: top.rankingScore,
      confidence: top.rankingScore,
      faultType: top.inferredFaultType,
      rankedCandidates: candidateObjects.slice(0, 5).map(c => c.service),
      candidates: candidateObjects,
      causalPath: top.propagationPath,
      evidence: {
        metrics: detTop.anomalousMetrics.map(m => m.evidence),
        logs: detTop.logSignals,
        events: detTop.relevantEvents
      },
      recommendedAction: this._recommendRemediation(top.service, top.inferredFaultType),
      scores: legacyScores,
      topologySource: graph.topologySource,
      diagnosisLatencyMs: durationMs,
      inferenceDurationMs: Math.round(durationMs),
      analyzedAt: new Date().toISOString()
    };
  }

  /**
   * Run all comparable baselines and ablation weight configurations on identical observations.
   */
  analyzeAllVariants(input = {}, { seed = 42, minConsecutiveFrames = 2 } = {}) {
    return {
      random: this.analyzeRandom(input, { seed }),
      anomaly_only: this.analyze(input, { alpha: 1.0, beta: 0.0, gamma: 0.0, method: 'anomaly_only' }),
      anomaly_topology: this.analyze(input, { alpha: 0.625, beta: 0.375, gamma: 0.0, method: 'anomaly_topology' }),
      anomaly_temporal: this.analyze(input, { alpha: 0.7143, beta: 0.0, gamma: 0.2857, method: 'anomaly_temporal' }),
      topology_aware: this.analyze(input, { alpha: this.alpha, beta: this.beta, gamma: this.gamma, method: 'topology_aware' }),
      evidence_topology_aware: this.analyzeEvidenceAware(input, {
        alpha: this.alpha,
        beta: this.beta,
        gamma: this.gamma,
        minConsecutiveFrames,
        method: 'evidence_topology_aware'
      })
    };
  }

  _inferFaultCategory(det) {
    const joined = [...(det.relevantEvents || []), ...(det.logSignals || [])].join(' ');
    const metrics = det.anomalousMetrics || [];

    if (/OOMKilled|memory_leak|out\s*of\s*memory|heap.*out/i.test(joined)) return 'memory_leak';
    if (/database|postgres|pool.*timeout|DB_CONNECTION_ERROR|DatabaseError|SQLException/i.test(joined)) return 'database_error';
    if (/payment.*declined|PAYMENT_FAILED|payment_fail/i.test(joined)) return 'payment_failure';
    if (/CrashLoopBackOff|ProcessKilled|ServiceDown|SIGKILL/i.test(joined)) return 'pod_crash';
    if (/Unhealthy|ReadinessFailed|HTTP\s*503|service_outage/i.test(joined)) return 'service_outage';
    if (/timeout|ETIMEDOUT|HTTP\s*504/i.test(joined)) return 'service_timeout';

    if (metrics.some(m => m.metric === 'cpuMillicores' || m.metric === 'cpuThrottledRatio')) return 'cpu_saturation';
    if (metrics.some(m => m.metric === 'memoryMb')) return 'memory_leak';
    if (metrics.some(m => m.metric === 'restarts' || m.metric === 'availability')) return 'pod_crash';
    if (metrics.some(m => m.metric === 'latencyMs')) return 'latency_degradation';
    if (metrics.some(m => m.metric === 'errorRate')) return 'http_error_spike';
    return 'unknown';
  }

  _matchService(name, services) {
    if (!name) return null;
    const str = String(name).trim();
    const direct = services.find(s => s === str);
    if (direct) return direct;

    const lower = str.toLowerCase();
    const ci = services.find(s => s.toLowerCase() === lower);
    if (ci) return ci;

    const prefix = services.find(s => lower.startsWith(s.toLowerCase()) || s.toLowerCase().startsWith(lower));
    if (prefix) return prefix;

    const sortedLongestFirst = [...services].sort((a, b) => b.length - a.length);
    return sortedLongestFirst.find(s => lower.includes(s.toLowerCase())) || null;
  }

  _recommendRemediation(service, faultType) {
    switch (faultType) {
      case 'cpu_saturation':
      case 'memory_leak':
      case 'pod_crash':
        return {
          action: 'rollout_restart',
          service,
          description: `Execute rolling restart on '${service}' to recycle degraded pods/containers.`
        };
      case 'service_outage':
        return {
          action: 'scale_up',
          service,
          replicas: 2,
          description: `Scale '${service}' back up and reset readiness probe.`
        };
      case 'network_partition':
        return {
          action: 'restore_selector',
          service,
          description: `Restore service selector and network connectivity for '${service}'.`
        };
      default:
        return {
          action: 'rollout_restart',
          service,
          description: `Restart or reset fault state on '${service}' to restore baseline health.`
        };
    }
  }
}

module.exports = MultimodalRcaEngine;
module.exports.mulberry32 = mulberry32;
