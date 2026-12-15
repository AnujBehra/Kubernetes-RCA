'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { TelemetryCollector, parseDetailedPrometheusMetrics } = require('../harness/lib/telemetryCollector');
const { BaselineManager } = require('../harness/lib/baselineManager');
const { AnomalyDetector } = require('../harness/lib/anomalyDetector');
const { ServiceDependencyGraph } = require('../harness/lib/dependencyGraph');
const MultimodalRcaEngine = require('../harness/lib/rcaEngine');
const EvaluationMetrics = require('../harness/lib/evaluationMetrics');
const K8sDiscovery = require('../harness/lib/k8sDiscovery');

test('Phase 3 & 4: BaselineManager and Z-Score AnomalyDetector handle zero-std and missing telemetry cleanly', () => {
  const baselineMgr = new BaselineManager({ minSamples: 3 });
  const frames = [
    {
      timestamp: '2026-12-14T10:00:00Z',
      services: {
        svcA: { cpuMillicores: 20, memoryMb: 60, latencyMs: 12, errorRate: 0, throughputRps: 2, availability: 1.0, restarts: 0 },
        svcB: { cpuMillicores: 20, memoryMb: 60, latencyMs: 12, errorRate: 0, throughputRps: 2, availability: 1.0, restarts: 0 }
      }
    },
    {
      timestamp: '2026-12-14T10:00:01Z',
      services: {
        svcA: { cpuMillicores: 20, memoryMb: 60, latencyMs: 12, errorRate: 0, throughputRps: 2, availability: 1.0, restarts: 0 },
        svcB: { cpuMillicores: 20, memoryMb: 60, latencyMs: 12, errorRate: null, throughputRps: 2, availability: 1.0, restarts: 0 }
      }
    },
    {
      timestamp: '2026-12-14T10:00:02Z',
      services: {
        svcA: { cpuMillicores: 20, memoryMb: 60, latencyMs: 12, errorRate: 0, throughputRps: 2, availability: 1.0, restarts: 0 },
        svcB: { cpuMillicores: 20, memoryMb: 60, latencyMs: 12, errorRate: 0, throughputRps: 2, availability: 1.0, restarts: 0 }
      }
    }
  ];

  const baseline = baselineMgr.buildFromFrames(frames, { durationMs: 2000, samplingIntervalMs: 1000 });
  assert.equal(baseline.services.svcA.latencyMs.mean, 12);
  assert.equal(baseline.services.svcA.latencyMs.zeroStd, true);
  assert.ok(baseline.services.svcA.latencyMs.std >= 10, 'Floor std must prevent div-by-zero');
  assert.equal(baseline.services.svcB.errorRate.missingCount, 1);

  const detector = new AnomalyDetector({ zThreshold: 3.0 });
  // Small normal fluctuation (15ms latency) on constant baseline must NOT fire Z-score alarm
  const minorShift = detector.detect({
    currentFrame: {
      timestamp: '2026-12-14T10:00:05Z',
      services: {
        svcA: { cpuMillicores: 22, memoryMb: 62, latencyMs: 15, errorRate: 0, throughputRps: 2.1, availability: 1.0, restarts: 0 },
        svcB: { cpuMillicores: null, memoryMb: null, latencyMs: null, errorRate: null, throughputRps: null, availability: 1.0, restarts: 0 }
      }
    },
    baseline
  });
  assert.equal(minorShift.hasAnyAnomaly, false);
  assert.ok(minorShift.services.svcB.missingMetrics.includes('latencyMs'));

  // Direction-aware check: latency DROP below mean is healthy; sharp SPIKE triggers alarm
  const spikeCheck = detector.detect({
    currentFrame: {
      timestamp: '2026-12-14T10:00:06Z',
      services: {
        svcA: { cpuMillicores: 20, memoryMb: 60, latencyMs: 1200, errorRate: 0, throughputRps: 2, availability: 1.0, restarts: 0 },
        svcB: { cpuMillicores: 20, memoryMb: 60, latencyMs: 2, errorRate: 0, throughputRps: 2, availability: 1.0, restarts: 0 }
      }
    },
    baseline
  });
  assert.equal(spikeCheck.services.svcA.isAnomalous, true);
  assert.equal(spikeCheck.services.svcB.isAnomalous, false);
});

test('Phase 5: ServiceDependencyGraph cycle-safe upstream, downstream, and transitive traversals', () => {
  const g = new ServiceDependencyGraph({
    nodes: ['frontend', 'orders', 'payments', 'inventory'],
    edges: [
      { source: 'frontend', target: 'orders' },
      { source: 'orders', target: 'payments' },
      { source: 'orders', target: 'inventory' },
      { source: 'payments', target: 'orders' } // deliberate cycle
    ]
  });

  assert.deepEqual(g.getDownstream('orders').sort(), ['inventory', 'payments']);
  assert.deepEqual(g.getUpstream('inventory'), ['orders']);
  const upInventory = g.getTransitiveUpstream('inventory');
  assert.ok(upInventory.includes('orders'));
  assert.ok(upInventory.includes('frontend'));
  assert.ok(upInventory.includes('payments'));
  assert.ok(!upInventory.includes('inventory'));

  const pathFound = g.getShortestPath('frontend', 'payments');
  assert.deepEqual(pathFound, ['frontend', 'orders', 'payments']);
});

test('Phase 6 & 9: Topology-Aware Ranking R(s)=0.5A+0.3P+0.2T outranks gateway cascade and supports baselines', () => {
  const baselineMgr = new BaselineManager({ minSamples: 2 });
  const baseline = baselineMgr.buildFromFrames([
    {
      timestamp: '2026-12-14T10:00:00Z',
      services: {
        gateway: { cpuMillicores: 20, memoryMb: 50, latencyMs: 20, errorRate: 0, throughputRps: 5, availability: 1.0, restarts: 0 },
        orders: { cpuMillicores: 20, memoryMb: 50, latencyMs: 18, errorRate: 0, throughputRps: 5, availability: 1.0, restarts: 0 },
        payments: { cpuMillicores: 20, memoryMb: 50, latencyMs: 15, errorRate: 0, throughputRps: 5, availability: 1.0, restarts: 0 }
      }
    },
    {
      timestamp: '2026-12-14T10:00:01Z',
      services: {
        gateway: { cpuMillicores: 25, memoryMb: 52, latencyMs: 22, errorRate: 0, throughputRps: 5.5, availability: 1.0, restarts: 0 },
        orders: { cpuMillicores: 22, memoryMb: 51, latencyMs: 20, errorRate: 0, throughputRps: 5.2, availability: 1.0, restarts: 0 },
        payments: { cpuMillicores: 21, memoryMb: 50, latencyMs: 16, errorRate: 0, throughputRps: 5.1, availability: 1.0, restarts: 0 }
      }
    }
  ]);

  // payments becomes anomalous at T=10s; orders & gateway show cascading errors at T=12s
  const frames = [
    {
      timestamp: '2026-12-14T10:00:10Z',
      services: {
        gateway: { cpuMillicores: 22, memoryMb: 50, latencyMs: 22, errorRate: 0, throughputRps: 5, availability: 1.0, restarts: 0 },
        orders: { cpuMillicores: 22, memoryMb: 50, latencyMs: 20, errorRate: 0, throughputRps: 5, availability: 1.0, restarts: 0 },
        payments: { cpuMillicores: 20, memoryMb: 50, latencyMs: 15, errorRate: 0.9, throughputRps: 5, availability: 0.0, restarts: 1 }
      }
    },
    {
      timestamp: '2026-12-14T10:00:12Z',
      services: {
        gateway: { cpuMillicores: 25, memoryMb: 52, latencyMs: 1600, errorRate: 0.95, throughputRps: 5, availability: 1.0, restarts: 0 },
        orders: { cpuMillicores: 24, memoryMb: 51, latencyMs: 1500, errorRate: 0.95, throughputRps: 5, availability: 1.0, restarts: 0 },
        payments: { cpuMillicores: 20, memoryMb: 50, latencyMs: 1500, errorRate: 0.95, throughputRps: 5, availability: 0.0, restarts: 1 }
      }
    }
  ];

  const rca = new MultimodalRcaEngine({ alpha: 0.5, beta: 0.3, gamma: 0.2 });
  const diag = rca.analyze({
    frames,
    baseline,
    topology: {
      deployments: [{ name: 'gateway' }, { name: 'orders' }, { name: 'payments' }],
      inferredDependencies: [
        { source: 'gateway', target: 'orders' },
        { source: 'orders', target: 'payments' }
      ]
    }
  });

  assert.equal(diag.hasAnomaly, true);
  assert.equal(diag.rootCauseService, 'payments');
  const payCand = diag.candidates.find(c => c.service === 'payments');
  const gwCand = diag.candidates.find(c => c.service === 'gateway');
  assert.equal(payCand.propagationScore, 1.0);
  assert.equal(payCand.temporalScore, 1.0);
  assert.equal(gwCand.propagationScore, 0.0);
  assert.ok(payCand.rankingScore > gwCand.rankingScore);

  const rnd = rca.analyzeRandom({ frames, baseline, topology: { deployments: [{ name: 'gateway' }, { name: 'orders' }, { name: 'payments' }] } }, { seed: 99 });
  const ao = rca.analyzeAnomalyOnly({ frames, baseline, topology: { deployments: [{ name: 'gateway' }, { name: 'orders' }, { name: 'payments' }] } });
  assert.equal(rnd.method, 'random');
  assert.equal(ao.method, 'anomaly_only');
});

test('Phase 7 & 14: Ground truth invariance — changing injected ground-truth labels cannot alter RCA predictions', () => {
  const rca = new MultimodalRcaEngine();
  const observedA = {
    topology: {
      deployments: [{ name: 'gateway' }, { name: 'orders' }, { name: 'inventory' }],
      inferredDependencies: [
        { source: 'gateway', target: 'orders' },
        { source: 'orders', target: 'inventory' }
      ]
    },
    metrics: [
      { serviceName: 'gateway', status: 'UP', ready: true, httpErrors: 2, avgLatencyMs: 200 },
      { serviceName: 'orders', status: 'UP', ready: true, httpErrors: 2, avgLatencyMs: 220 },
      { serviceName: 'inventory', status: 'UP', ready: false, dbErrors: 5, httpErrors: 4, avgLatencyMs: 35 }
    ],
    logs: { anomalies: [{ service: 'inventory', line: 'DB_CONNECTION_ERROR pool exhausted' }] },
    // Deliberately inject misleading FaultInjected metadata that TelemetryCollector must strip
    events: [
      { reason: 'FaultInjected', message: 'Chaos cpu-burn injected into gateway', involvedObject: { name: 'gateway' } },
      { reason: 'Unhealthy', message: 'inventory /ready check failed', involvedObject: { name: 'inventory' } }
    ],
    groundTruth: { groundTruthService: 'gateway', faultType: 'cpu-burn' }
  };

  const observedB = {
    ...observedA,
    events: [
      { reason: 'FaultInjected', message: 'Chaos latency injected into orders', involvedObject: { name: 'orders' } },
      { reason: 'Unhealthy', message: 'inventory /ready check failed', involvedObject: { name: 'inventory' } }
    ],
    groundTruth: { groundTruthService: 'orders', faultType: 'latency' }
  };

  const resA = rca.analyze(observedA);
  const resB = rca.analyze(observedB);
  assert.equal(resA.rootCauseService, 'inventory');
  assert.equal(resB.rootCauseService, 'inventory');
  assert.equal(resA.rankingScore, resB.rankingScore);
  assert.deepEqual(resA.rankedCandidates, resB.rankedCandidates);
});

test('Phase 1, 2 & 11: K8s label mapping, Prometheus counter reset, and MRR/FPR evaluation metrics', () => {
  const k8s = new K8sDiscovery('test-ns');
  assert.equal(k8s._labelsMatch({ app: 'order-service' }, { app: 'order-service', version: 'v1' }), true);
  assert.equal(k8s._labelsMatch({ app: 'order-service' }, { app: 'payment-service' }), false);

  const prom = parseDetailedPrometheusMetrics(
    'http_requests_total{method="POST",route="/orders",status_code="200"} 10\n' +
    'http_requests_total{method="GET",route="/metrics",status_code="200"} 500\n' +
    'http_request_duration_seconds_sum{method="POST",route="/orders",status_code="200"} 0.25\n' +
    'http_request_duration_seconds_count{method="POST",route="/orders",status_code="200"} 10\n' +
    'process_resident_memory_bytes 104857600\n'
  );
  assert.equal(prom.httpRequests, 10);
  assert.equal(prom.memoryBytes, 104857600);
  assert.equal(prom.cpuThrottledRatio, null); // missing metric cleanly distinguished as null

  const metrics = new EvaluationMetrics();
  metrics.evaluateRun({
    groundTruth: { experimentId: 'F1', groundTruthService: 'inventory-service', faultType: 'db-failure', injectedAt: '2026-12-14T10:00:00Z' },
    prediction: { hasAnomaly: true, rootCauseService: 'inventory-service', rankedCandidates: ['inventory-service', 'order-service'], diagnosisLatencyMs: 2 }
  });
  metrics.evaluateRun({
    groundTruth: { experimentId: 'F2', groundTruthService: 'payment-service', faultType: 'latency', injectedAt: '2026-12-14T10:01:00Z' },
    prediction: { hasAnomaly: true, rootCauseService: 'order-service', rankedCandidates: ['order-service', 'payment-service'], diagnosisLatencyMs: 4 }
  });
  metrics.evaluateRun({
    groundTruth: { experimentId: 'C1', isHealthyControl: true, injectedAt: '2026-12-14T10:02:00Z' },
    prediction: { hasAnomaly: false, rootCauseService: null, rankedCandidates: [], diagnosisLatencyMs: 1 }
  });

  const stats = metrics.getAggregateStats();
  assert.equal(stats.faultRuns, 2);
  assert.equal(stats.controlRuns, 1);
  assert.equal(stats.top1AccuracyPct, 50);
  assert.equal(stats.top3AccuracyPct, 100);
  assert.equal(stats.mrr, 0.75); // (1 + 0.5) / 2
  assert.equal(stats.falsePositiveRatePct, 0);
});

test('Priority 2: Evidence-aware RCA resolves upstream starvation without service-name hardcoding', () => {
  const baselineMgr = new BaselineManager({ minSamples: 3 });
  const healthy = Array.from({ length: 5 }, (_, i) => ({
    timestamp: `2026-12-14T11:00:0${i}Z`,
    services: {
      ingress: { cpuMillicores: 30, memoryMb: 80, latencyMs: 12, errorRate: 0, throughputRps: 5.0, availability: 1.0, restarts: 0 },
      orchestrator: { cpuMillicores: 25, memoryMb: 85, latencyMs: 8, errorRate: 0, throughputRps: 5.0, availability: 1.0, restarts: 0 },
      worker: { cpuMillicores: 20, memoryMb: 75, latencyMs: 5, errorRate: 0, throughputRps: 5.0, availability: 1.0, restarts: 0 }
    }
  }));
  const baseline = baselineMgr.buildFromFrames(healthy);

  // Upstream `ingress` errors/blocks requests; `orchestrator` and `worker` suffer only throughput starvation (Z <= -3)
  const incidentFrames = [
    {
      timestamp: '2026-12-14T11:01:00Z',
      services: {
        ingress: { cpuMillicores: 32, memoryMb: 82, latencyMs: 14, errorRate: 0.85, throughputRps: 5.0, availability: 1.0, restarts: 0 },
        orchestrator: { cpuMillicores: 20, memoryMb: 85, latencyMs: 7, errorRate: 0, throughputRps: 0.4, availability: 1.0, restarts: 0 },
        worker: { cpuMillicores: 18, memoryMb: 75, latencyMs: 4, errorRate: 0, throughputRps: 0.1, availability: 1.0, restarts: 0 }
      }
    },
    {
      timestamp: '2026-12-14T11:01:02Z',
      services: {
        ingress: { cpuMillicores: 33, memoryMb: 83, latencyMs: 15, errorRate: 0.9, throughputRps: 5.1, availability: 1.0, restarts: 0 },
        orchestrator: { cpuMillicores: 19, memoryMb: 85, latencyMs: 6, errorRate: 0, throughputRps: 0.2, availability: 1.0, restarts: 0 },
        worker: { cpuMillicores: 18, memoryMb: 75, latencyMs: 4, errorRate: 0, throughputRps: 0.1, availability: 1.0, restarts: 0 }
      }
    }
  ];

  const rca = new MultimodalRcaEngine({ alpha: 0.5, beta: 0.3, gamma: 0.2 });
  const variants = rca.analyzeAllVariants({
    frames: incidentFrames,
    baseline,
    topology: {
      deployments: [{ name: 'ingress' }, { name: 'orchestrator' }, { name: 'worker' }],
      inferredDependencies: [
        { source: 'ingress', target: 'orchestrator' },
        { source: 'orchestrator', target: 'worker' }
      ]
    }
  }, { minConsecutiveFrames: 2 });

  assert.ok(variants.evidence_topology_aware);
  assert.equal(variants.evidence_topology_aware.rootCauseService, 'ingress');
  const workerCand = variants.evidence_topology_aware.candidates.find(c => c.service === 'worker');
  assert.equal(workerCand.starvationOnly, true);
  assert.equal(workerCand.propagationScore, 0);
});

test('Priority 3 & 1: Persistence filtering eliminates single-sample jitter; strict K8s throws when unreachable', async () => {
  const baselineMgr = new BaselineManager({ minSamples: 2 });
  let frameIdx = 0;
  const mockCollector = {
    async collectFrame() {
      frameIdx += 1;
      return {
        timestamp: new Date(1700000000000 + frameIdx * 100).toISOString(),
        environment: 'kubernetes',
        services: { svcA: { cpuMillicores: 20 + frameIdx * 10, memoryMb: 80, latencyMs: 10, errorRate: 0, throughputRps: 2, availability: 1, restarts: 0 } }
      };
    }
  };
  const warmupBaseline = await baselineMgr.collectBaseline({
    collector: mockCollector,
    warmupMs: 220,
    durationMs: 220,
    intervalMs: 80,
    minSamples: 2
  });
  assert.ok(warmupBaseline.services.svcA.cpuMillicores.count >= 2);
  // Warmup frames (idx 1..3) are excluded so first sample in baseline has cpu >= 50
  assert.ok(warmupBaseline.services.svcA.cpuMillicores.mean >= 40);

  const stableBase = baselineMgr.buildFromFrames([
    { timestamp: '2026-12-14T12:00:00Z', services: { svcA: { cpuMillicores: 20, memoryMb: 80, latencyMs: 10, errorRate: 0, throughputRps: 2, availability: 1, restarts: 0 } } },
    { timestamp: '2026-12-14T12:00:01Z', services: { svcA: { cpuMillicores: 21, memoryMb: 80, latencyMs: 10, errorRate: 0, throughputRps: 2, availability: 1, restarts: 0 } } },
    { timestamp: '2026-12-14T12:00:02Z', services: { svcA: { cpuMillicores: 19, memoryMb: 80, latencyMs: 10, errorRate: 0, throughputRps: 2, availability: 1, restarts: 0 } } }
  ]);
  // One trailing transient CPU spike at the final frame only
  const jitterFrames = [
    { timestamp: '2026-12-14T12:01:00Z', services: { svcA: { cpuMillicores: 20, memoryMb: 80, latencyMs: 10, errorRate: 0, throughputRps: 2, availability: 1, restarts: 0 } } },
    { timestamp: '2026-12-14T12:01:01Z', services: { svcA: { cpuMillicores: 160, memoryMb: 80, latencyMs: 10, errorRate: 0, throughputRps: 2, availability: 1, restarts: 0 } } }
  ];
  const rca = new MultimodalRcaEngine();
  const singleFrameRes = rca.analyze({ frames: jitterFrames, baseline: stableBase });
  const persistentRes = rca.analyzeEvidenceAware({ frames: jitterFrames, baseline: stableBase }, { minConsecutiveFrames: 2 });
  assert.equal(singleFrameRes.hasAnomaly, true);
  assert.equal(persistentRes.hasAnomaly, false);
  assert.equal(persistentRes.status, 'healthy');

  const collector = new TelemetryCollector();
  await assert.rejects(
    () => collector.collectFrame({
      k8sDiscovery: {
        checkClusterAvailability: () => ({ reachable: false, error: 'connection refused' })
      },
      requireK8s: true
    }),
    /Kubernetes API unavailable/
  );
});
