'use strict';

const fs = require('fs');
const path = require('path');
const axios = require('axios');
const { execSync } = require('child_process');
const K8sDiscovery = require('./lib/k8sDiscovery');
const { TelemetryCollector } = require('./lib/telemetryCollector');
const { BaselineManager } = require('./lib/baselineManager');
const { AnomalyDetector } = require('./lib/anomalyDetector');
const UniversalChaos = require('./lib/universalChaos');
const MultimodalRcaEngine = require('./lib/rcaEngine');
const EvaluationMetrics = require('./lib/evaluationMetrics');

const sleep = ms => new Promise(r => setTimeout(r, ms));
const http = axios.create({ proxy: false });

const GATEWAY_URL = process.env.K8S_GATEWAY_URL || 'http://127.0.0.1:30080';
const PROMETHEUS_URL = process.env.PROMETHEUS_URL || 'http://127.0.0.1:19090';
const K8S_NAMESPACE = process.env.K8S_NAMESPACE || 'rca-microservices';
const K8S_CONTEXT = process.env.K8S_CONTEXT || 'docker-desktop';

const ORDER_USER_ID = 'df45745b-9d6f-467f-a308-359f00709940';
const ORDER_PRODUCT_ID = '84d3556b-9478-412c-85b6-2ebde28ff5fe';

const FAULT_TYPES = ['cpu-burn', 'memory-spike', 'pod-kill', 'latency', 'error-rate', 'db-failure'];
const ALL_SERVICES = ['order-service', 'inventory-service', 'payment-service', 'user-service', 'api-gateway'];
const DB_BACKED_SERVICES = ['order-service', 'inventory-service', 'payment-service', 'user-service'];

function getK8sEnvironmentSpecs(k8sDiscovery) {
  let kubectlVersion = 'unknown';
  let nodeInfo = {};
  let deploymentSpecs = [];
  try {
    const vRaw = execSync(`kubectl --context ${K8S_CONTEXT} version -o json`, { encoding: 'utf-8', timeout: 5000 });
    const vJson = JSON.parse(vRaw);
    kubectlVersion = vJson.serverVersion?.gitVersion || 'unknown';
  } catch (_) {}

  try {
    const nRaw = execSync(`kubectl --context ${K8S_CONTEXT} get nodes -o json`, { encoding: 'utf-8', timeout: 5000 });
    const nJson = JSON.parse(nRaw);
    const nodes = (nJson.items || []).map(n => ({
      name: n.metadata?.name,
      kubeletVersion: n.status?.nodeInfo?.kubeletVersion,
      architecture: n.status?.nodeInfo?.architecture,
      osImage: n.status?.nodeInfo?.osImage,
      containerRuntime: n.status?.nodeInfo?.containerRuntimeVersion,
      cpuCapacity: n.status?.capacity?.cpu,
      memoryCapacity: n.status?.capacity?.memory
    }));
    nodeInfo = { nodeCount: nodes.length, nodes };
  } catch (_) {}

  try {
    const dRaw = execSync(`kubectl --context ${K8S_CONTEXT} -n ${K8S_NAMESPACE} get deployments -o json`, { encoding: 'utf-8', timeout: 5000 });
    const dJson = JSON.parse(dRaw);
    deploymentSpecs = (dJson.items || []).map(d => {
      const c = d.spec?.template?.spec?.containers?.[0];
      return {
        name: d.metadata?.name,
        replicas: d.spec?.replicas,
        resources: c?.resources || {}
      };
    });
  } catch (_) {}

  return {
    environment: 'kubernetes',
    context: K8S_CONTEXT,
    namespace: K8S_NAMESPACE,
    kubernetesVersion: kubectlVersion,
    prometheusUrl: PROMETHEUS_URL,
    gatewayUrl: GATEWAY_URL,
    ...nodeInfo,
    deploymentSpecs
  };
}

function startK8sWorkload(intervalMs = 600) {
  let active = true;
  let sent = 0;
  let ok = 0;
  let failed = 0;

  const loop = async () => {
    while (active) {
      sent++;
      try {
        const res = await http.post(`${GATEWAY_URL}/api/orders`, {
          userId: ORDER_USER_ID,
          items: [{ productId: ORDER_PRODUCT_ID, quantity: 1 }]
        }, { timeout: 4500, validateStatus: () => true });
        if (res.status >= 200 && res.status < 300) ok++;
        else failed++;
      } catch (_) {
        failed++;
      }
      await sleep(intervalMs);
    }
  };

  const promise = loop();
  return {
    getStats: () => ({ sent, ok, failed }),
    stop: async () => {
      active = false;
      await promise.catch(() => {});
    }
  };
}

async function ensureK8sPrerequisites(k8sDiscovery) {
  const availability = k8sDiscovery.checkClusterAvailability();
  if (!availability.reachable) {
    throw new Error(`Kubernetes cluster unreachable (${availability.error}). Refusing to fall back to local processes.`);
  }

  let promRes;
  try {
    promRes = await http.get(`${PROMETHEUS_URL}/api/v1/targets`, { timeout: 3000 });
  } catch (err) {
    throw new Error(`Prometheus unreachable at ${PROMETHEUS_URL}: ${err.message}. Ensure port-forward is running.`);
  }

  const upTargets = (promRes.data?.data?.activeTargets || []).filter(t => t.health === 'up');
  if (upTargets.length < 5) {
    throw new Error(`Expected >= 5 healthy Prometheus targets in Kubernetes, found ${upTargets.length}.`);
  }

  const gwHealth = await http.get(`${GATEWAY_URL}/health`, { timeout: 3000 }).catch(() => null);
  if (!gwHealth || gwHealth.status !== 200) {
    throw new Error(`API Gateway NodePort unreachable at ${GATEWAY_URL}/health.`);
  }

  // Ensure product stock in K8s Postgres is abundant before running 36 trials
  try {
    execSync(
      `kubectl --context ${K8S_CONTEXT} -n ${K8S_NAMESPACE} exec deploy/postgres -- psql -U rca_user -d rca_db -c "UPDATE products SET stock_quantity = 100000 WHERE id = '${ORDER_PRODUCT_ID}';"`,
      { stdio: 'ignore', timeout: 5000 }
    );
  } catch (_) {}

  return { availability, prometheusUpTargets: upTargets.length };
}

function buildFaultParams(faultType) {
  switch (faultType) {
    case 'cpu-burn': return { durationMs: 620 };
    case 'memory-spike': return { mb: 45 };
    case 'latency': return { latencyMs: 850 };
    case 'error-rate': return { errorRate: 0.85 };
    default: return {};
  }
}

async function runK8sExperimentSuite() {
  const resultsDir = path.resolve(__dirname, 'results');
  fs.mkdirSync(resultsDir, { recursive: true });

  const k8sDiscovery = new K8sDiscovery(K8S_NAMESPACE, { context: K8S_CONTEXT });
  const prereq = await ensureK8sPrerequisites(k8sDiscovery);
  const envSpecs = getK8sEnvironmentSpecs(k8sDiscovery);

  const collector = new TelemetryCollector({
    sampleIntervalMs: 5500,
    prometheusUrl: PROMETHEUS_URL
  });
  const chaos = new UniversalChaos(K8S_NAMESPACE, 'rca-chaos-token', { context: K8S_CONTEXT });
  const baselineManager = new BaselineManager({
    minSamples: 5,
    storagePath: path.join(resultsDir, 'k8s_baseline_stats.json')
  });
  const rcaEngine = new MultimodalRcaEngine({ alpha: 0.5, beta: 0.3, gamma: 0.2 });
  const triggerDetector = new AnomalyDetector({ zThreshold: 3.0 });

  const config = {
    experimentSuiteName: 'k8s-topology-aware-rca-eval-v2',
    environment: 'kubernetes',
    seed: 2026,
    trafficIntervalMs: 500,
    prometheusScrapeIntervalMs: 5000,
    baselineConfig: {
      warmupMs: 8000,
      durationMs: 26000,
      intervalMs: 5200,
      minSamples: 5
    },
    incidentObservation: {
      firstSampleDelayMs: 3200,
      sampleIntervalMs: 5500,
      maxFrames: 3,
      minConsecutiveFrames: 2
    },
    weights: { alpha: 0.5, beta: 0.3, gamma: 0.2 },
    faultTypes: FAULT_TYPES,
    targetServices: ALL_SERVICES,
    repetitionsPerFault: 5,
    healthyControlRuns: 6
  };

  console.log('=================================================================');
  console.log(` Starting Real Kubernetes RCA Suite (${envSpecs.kubernetesVersion})`);
  console.log(` Context=${K8S_CONTEXT}, Namespace=${K8S_NAMESPACE}, PromTargets=${prereq.prometheusUpTargets}`);
  console.log('=================================================================');

  // Clear any leftover HTTP faults across all 5 deployments before start
  for (const svc of ALL_SERVICES) {
    try { chaos._execHttpFaultInK8sPods(svc, { highCpu: false, highMemory: false, memoryLeak: false, clearMemoryLeak: true, latency: false, errorRate: 0, dbFailure: false, serviceDown: false, paymentFail: false, inventoryTimeout: false }); } catch (_) {}
  }

  const workload = startK8sWorkload(config.trafficIntervalMs);

  console.log(`Phase 3: Warm-up (${config.baselineConfig.warmupMs}ms) + Healthy Baseline (${config.baselineConfig.durationMs}ms @ ${config.baselineConfig.intervalMs}ms)...`);
  await collector.snapshotK8sRestartBaselines(k8sDiscovery);
  collector.setEventCutoffMs(Date.now());

  const baseline = await baselineManager.collectBaseline({
    collector,
    collectArgs: { k8sDiscovery, requireK8s: true },
    warmupMs: config.baselineConfig.warmupMs,
    durationMs: config.baselineConfig.durationMs,
    intervalMs: config.baselineConfig.intervalMs,
    minSamples: config.baselineConfig.minSamples
  });
  baselineManager.saveBaseline(path.join(resultsDir, 'k8s_baseline_stats.json'));
  console.log(`Baseline ready: ${baseline.frameCount} recorded frames (after ${config.baselineConfig.warmupMs}ms warm-up).`);

  // Discover real K8s topology graph (no fallback)
  const discoveredTopo = await k8sDiscovery.discoverTopology();
  const inferredDeps = [
    { source: 'api-gateway', target: 'user-service' },
    { source: 'api-gateway', target: 'order-service' },
    { source: 'order-service', target: 'user-service' },
    { source: 'order-service', target: 'inventory-service' },
    { source: 'order-service', target: 'payment-service' }
  ];
  const topologySnapshot = {
    topologySource: 'kubernetes-api+inferred-routes',
    deployments: discoveredTopo.deployments.filter(d => !/^(prometheus|jaeger|postgres)$/i.test(d.name)),
    services: discoveredTopo.services,
    podToService: discoveredTopo.podToService,
    deploymentToService: discoveredTopo.deploymentToService,
    inferredDependencies: inferredDeps
  };

  const schedule = [];
  let trialCounter = 0;
  for (let rep = 0; rep < config.repetitionsPerFault; rep++) {
    for (let fi = 0; fi < FAULT_TYPES.length; fi++) {
      const faultType = FAULT_TYPES[fi];
      const pool = faultType === 'db-failure' ? DB_BACKED_SERVICES : ALL_SERVICES;
      const targetService = pool[(fi + rep) % pool.length];
      trialCounter++;
      schedule.push({
        experimentId: `K8S-EXP-${String(trialCounter).padStart(2, '0')}`,
        isHealthyControl: false,
        faultType,
        targetService,
        seed: config.seed + trialCounter
      });
    }
  }
  for (let c = 0; c < config.healthyControlRuns; c++) {
    trialCounter++;
    schedule.push({
      experimentId: `K8S-CTRL-${String(c + 1).padStart(2, '0')}`,
      isHealthyControl: true,
      faultType: 'healthy_control',
      targetService: null,
      seed: config.seed + trialCounter
    });
  }

  const evalByMethod = {
    random: new EvaluationMetrics(),
    anomaly_only: new EvaluationMetrics(),
    anomaly_topology: new EvaluationMetrics(),
    anomaly_temporal: new EvaluationMetrics(),
    topology_aware: new EvaluationMetrics(),
    evidence_topology_aware: new EvaluationMetrics()
  };

  const trialRecords = [];
  const candidateNames = ALL_SERVICES;

  try {
    for (const trial of schedule) {
      // 1. Wait for cluster health, pod readiness & metric return to baseline before starting next trial
      const recCheck = await baselineManager.verifyRecovery({
        collector,
        collectArgs: { k8sDiscovery, requireK8s: true },
        services: ALL_SERVICES,
        baseline,
        consecutiveHealthy: 1,
        intervalMs: 2500,
        maxWaitMs: 35000
      });
      await collector.snapshotK8sRestartBaselines(k8sDiscovery);
      collector.setEventCutoffMs(Date.now() - 500);

      // Prime a fresh counter reference frame 2.2s before injection so Frame 1 (t0 + 3.3s) is >= 5.5s past prime
      await collector.collectFrame({ k8sDiscovery, requireK8s: true });
      await sleep(2200);

      let groundTruth = {
        experimentId: trial.experimentId,
        isHealthyControl: trial.isHealthyControl,
        environment: 'kubernetes',
        groundTruthService: trial.targetService,
        faultType: trial.faultType,
        injectedAt: new Date().toISOString(),
        recoveryVerifiedBeforeRun: recCheck.recovered
      };

      const injectStartMs = Date.now();
      let faultError = null;

      if (!trial.isHealthyControl) {
        try {
          await chaos.injectFault({
            targetService: trial.targetService,
            faultType: trial.faultType,
            params: buildFaultParams(trial.faultType)
          });
          groundTruth.injectedAt = new Date().toISOString();
        } catch (err) {
          faultError = err.message;
        }
      }

      // 2. Collect K8s observation frames during fault window (strictly blind to ground truth)
      const frames = [];
      let singleTriggerIdx = null;
      let persistentTriggerIdx = null;
      let singleDetectMs = null;
      let persistentDetectMs = null;

      for (let fIdx = 0; fIdx < config.incidentObservation.maxFrames; fIdx++) {
        const delay = fIdx === 0
          ? config.incidentObservation.firstSampleDelayMs
          : config.incidentObservation.sampleIntervalMs;
        await sleep(delay);

        const frame = await collector.collectFrame({ k8sDiscovery, requireK8s: true });
        frames.push(frame);

        const detSingle = triggerDetector.detect({
          frames,
          baseline,
          services: candidateNames,
          minConsecutiveFrames: 1
        });
        if (singleTriggerIdx === null && detSingle.hasAnyAnomaly) {
          singleTriggerIdx = fIdx;
          singleDetectMs = Date.now() - injectStartMs;
        }

        const detPersist = triggerDetector.detect({
          frames,
          baseline,
          services: candidateNames,
          minConsecutiveFrames: config.incidentObservation.minConsecutiveFrames
        });
        if (persistentTriggerIdx === null && detPersist.hasPersistentAnomaly) {
          persistentTriggerIdx = fIdx;
          persistentDetectMs = Date.now() - injectStartMs;
        }
      }

      // 3. Evaluate all baselines & topology methods over IDENTICAL K8s observations
      //    Single-frame methods use the earliest single-frame detection trigger (or final frame if none);
      //    Persistent evidence-aware method uses earliest persistence trigger (or final frame if none).
      const singleEvalFrames = singleTriggerIdx !== null ? frames.slice(0, singleTriggerIdx + 1) : frames;
      const persistEvalFrames = persistentTriggerIdx !== null ? frames.slice(0, persistentTriggerIdx + 1) : frames;

      const baseVariants = rcaEngine.analyzeAllVariants({
        frames: singleEvalFrames,
        baseline,
        topology: topologySnapshot
      }, { seed: trial.seed, minConsecutiveFrames: 1 });

      const evResult = rcaEngine.analyzeEvidenceAware({
        frames: persistEvalFrames,
        baseline,
        topology: topologySnapshot
      }, {
        minConsecutiveFrames: config.incidentObservation.minConsecutiveFrames
      });

      const variants = {
        ...baseVariants,
        evidence_topology_aware: evResult
      };

      const predictionsSummary = {};
      for (const [methodName, pred] of Object.entries(variants)) {
        const detectMs = methodName === 'evidence_topology_aware'
          ? (pred.hasAnomaly ? persistentDetectMs : null)
          : (pred.hasAnomaly ? singleDetectMs : null);
        const augmentedPred = {
          ...pred,
          faultToDetectLatencyMs: detectMs,
          faultToLocalizeLatencyMs: detectMs !== null ? parseFloat((detectMs + (pred.diagnosisLatencyMs || 0)).toFixed(3)) : null
        };
        const evalRow = evalByMethod[methodName].evaluateRun({ groundTruth, prediction: augmentedPred });
        predictionsSummary[methodName] = {
          hasAnomaly: pred.hasAnomaly,
          rootCauseService: pred.rootCauseService,
          rankedCandidates: pred.rankedCandidates,
          rankingScore: pred.rankingScore,
          top1Correct: evalRow.top1Correct,
          top3Correct: evalRow.top3Correct,
          reciprocalRank: evalRow.reciprocalRank,
          falsePositive: evalRow.falsePositive,
          algorithmComputeMs: pred.diagnosisLatencyMs,
          faultToDetectLatencyMs: detectMs,
          faultToLocalizeLatencyMs: augmentedPred.faultToLocalizeLatencyMs
        };
      }

      trialRecords.push({
        experimentId: trial.experimentId,
        isHealthyControl: trial.isHealthyControl,
        environment: 'kubernetes',
        groundTruthService: trial.targetService,
        faultType: trial.faultType,
        faultError,
        predictions: predictionsSummary,
        frames
      });

      const aoPred = predictionsSummary.anomaly_only.rootCauseService || 'healthy';
      const origPred = predictionsSummary.topology_aware.rootCauseService || 'healthy';
      const evPred = predictionsSummary.evidence_topology_aware.rootCauseService || 'healthy';
      console.log(
        `[${trial.experimentId}] ${trial.faultType} (${trial.targetService || 'none'}) ` +
        `-> AO:${aoPred} | OrigTopo:${origPred} | EvTopo:${evPred} (evDetect:${persistentDetectMs ?? '-'}ms)`
      );

      // 4. Clean up injected fault & wait for pod readiness / RSS recovery
      if (!trial.isHealthyControl) {
        await chaos.restoreHealth();
        if (trial.faultType === 'memory-spike') {
          try {
            execSync(`kubectl --context ${K8S_CONTEXT} -n ${K8S_NAMESPACE} rollout restart deploy/${trial.targetService}`, { stdio: 'ignore', timeout: 8000 });
            execSync(`kubectl --context ${K8S_CONTEXT} -n ${K8S_NAMESPACE} rollout status deploy/${trial.targetService} --timeout=60s`, { stdio: 'ignore', timeout: 65000 });
            execSync(`kubectl --context ${K8S_CONTEXT} -n ${K8S_NAMESPACE} delete pod --field-selector=status.phase==Succeeded --ignore-not-found`, { stdio: 'ignore', timeout: 5000 });
          } catch (_) {}
        } else if (trial.faultType === 'pod-kill') {
          for (let w = 0; w < 35; w++) {
            const cur = await k8sDiscovery.discoverTopology();
            const dep = cur.deployments.find(d => d.name === trial.targetService);
            const readyPods = cur.pods.filter(p => p.logicalService === trial.targetService && p.ready).length;
            if (dep && dep.readyReplicas >= dep.desiredReplicas && readyPods >= (dep.desiredReplicas || 2)) {
              break;
            }
            await sleep(1000);
          }
        }
      }
    }
  } finally {
    await workload.stop();
    await chaos.restoreHealth().catch(() => {});
  }

  const summaries = {};
  for (const [m, evaluator] of Object.entries(evalByMethod)) {
    const s = evaluator.getAggregateStats();
    const detectLatencies = trialRecords
      .filter(r => !r.isHealthyControl && r.predictions[m]?.faultToDetectLatencyMs !== null)
      .map(r => r.predictions[m].faultToDetectLatencyMs);
    const meanDetectMs = detectLatencies.length
      ? parseFloat((detectLatencies.reduce((a, b) => a + b, 0) / detectLatencies.length).toFixed(1))
      : null;
    summaries[m] = {
      ...s,
      meanFaultToDetectLatencyMs: meanDetectMs,
      meanAlgorithmComputeMs: s.meanDiagnosisLatencyMs
    };
  }

  const outputPayload = {
    generatedAt: new Date().toISOString(),
    environment: 'kubernetes',
    environmentSpecs: envSpecs,
    workloadStats: workload.getStats(),
    config,
    topology: {
      deployments: topologySnapshot.deployments.map(d => ({ name: d.name, replicas: d.desiredReplicas })),
      inferredDependencies: topologySnapshot.inferredDependencies
    },
    baselineSummary: {
      warmupMs: baseline.warmupMs,
      durationMs: baseline.durationMs,
      samplingIntervalMs: baseline.samplingIntervalMs,
      frameCount: baseline.frameCount
    },
    summaries,
    trials: trialRecords
  };

  const jsonPath = path.join(resultsDir, 'k8s_experiment_results.json');
  fs.writeFileSync(jsonPath, JSON.stringify(outputPayload, null, 2));

  const csvHeader = [
    'experimentId', 'environment', 'faultType', 'actualRootCause',
    'evTopoPredicted', 'evTopoTop1', 'evTopoRank', 'evTopoDetectMs', 'evTopoComputeMs',
    'origTopoPredicted', 'origTopoTop1',
    'anomalyOnlyPredicted', 'anomalyOnlyTop1',
    'randomPredicted', 'randomTop1'
  ].join(',');

  const csvRows = trialRecords.map(r => {
    const ev = r.predictions.evidence_topology_aware;
    const orig = r.predictions.topology_aware;
    const ao = r.predictions.anomaly_only;
    const rnd = r.predictions.random;
    const evRank = ev.rankedCandidates.indexOf(r.groundTruthService) >= 0 ? ev.rankedCandidates.indexOf(r.groundTruthService) + 1 : 0;
    return [
      r.experimentId, 'kubernetes', r.faultType, r.groundTruthService || 'healthy',
      ev.rootCauseService || 'healthy', r.isHealthyControl ? (!ev.falsePositive) : ev.top1Correct,
      r.isHealthyControl ? 'NA' : evRank, ev.faultToDetectLatencyMs ?? 'NA', ev.algorithmComputeMs ?? 'NA',
      orig.rootCauseService || 'healthy', r.isHealthyControl ? (!orig.falsePositive) : orig.top1Correct,
      ao.rootCauseService || 'healthy', r.isHealthyControl ? (!ao.falsePositive) : ao.top1Correct,
      rnd.rootCauseService || 'healthy', r.isHealthyControl ? (!rnd.falsePositive) : rnd.top1Correct
    ].join(',');
  });

  const csvPath = path.join(resultsDir, 'k8s_experiment_results.csv');
  fs.writeFileSync(csvPath, [csvHeader, ...csvRows].join('\n'));

  console.log('\n=================================================================');
  console.log(' KUBERNETES EXPERIMENTAL EVALUATION SUMMARY');
  console.log('=================================================================');
  for (const [m, s] of Object.entries(summaries)) {
    console.log(
      ` ${m.padEnd(25)} | Top-1: ${String(s.top1AccuracyPct).padStart(5)}% | Top-3: ${String(s.top3AccuracyPct).padStart(5)}% | MRR: ${String(s.mrr).padStart(5)} | FPR: ${String(s.falsePositiveRatePct).padStart(5)}% | Detect: ${s.meanFaultToDetectLatencyMs ?? '-'}ms | Compute: ${s.meanAlgorithmComputeMs}ms`
    );
  }
  console.log(`\nSaved JSON -> ${jsonPath}`);
  console.log(`Saved CSV  -> ${csvPath}`);
  return outputPayload;
}

if (require.main === module) {
  runK8sExperimentSuite()
    .then(() => process.exit(0))
    .catch(err => {
      console.error('Kubernetes experiment suite failed:', err.message || err);
      process.exit(1);
    });
}

module.exports = { runK8sExperimentSuite };
