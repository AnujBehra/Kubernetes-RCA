'use strict';

const fs = require('fs');
const path = require('path');
const { LocalClusterManager, SERVICES, DEPENDENCIES } = require('./lib/localClusterManager');
const { TelemetryCollector } = require('./lib/telemetryCollector');
const { BaselineManager } = require('./lib/baselineManager');
const MultimodalRcaEngine = require('./lib/rcaEngine');
const EvaluationMetrics = require('./lib/evaluationMetrics');
const K8sDiscovery = require('./lib/k8sDiscovery');

const sleep = ms => new Promise(r => setTimeout(r, ms));

/**
 * Reproducible Experimental Evaluation & Ablation Runner (Phases 10, 11, 12).
 *
 * Strictly isolates ground truth from every prediction algorithm, runs all baselines
 * and ablation variants over identical observed telemetry, records failed or incomplete
 * runs faithfully, and exports structured JSON & CSV outputs.
 */
async function runExperimentSuite(configPath = path.resolve(__dirname, 'experiments.config.json')) {
  const config = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
  const resultsDir = path.resolve(__dirname, 'results');
  fs.mkdirSync(resultsDir, { recursive: true });

  const localCluster = new LocalClusterManager();
  const k8sDiscovery = new K8sDiscovery();
  const k8sCheck = k8sDiscovery.checkClusterAvailability();

  const collector = new TelemetryCollector({ sampleIntervalMs: config.sampleIntervalMs });
  const baselineManager = new BaselineManager({ minSamples: config.baselineConfig.minSamples });
  const rcaEngine = new MultimodalRcaEngine({
    alpha: config.weights.alpha,
    beta: config.weights.beta,
    gamma: config.weights.gamma
  });

  const evalByMethod = {
    random: new EvaluationMetrics(),
    anomaly_only: new EvaluationMetrics(),
    anomaly_topology: new EvaluationMetrics(),
    anomaly_temporal: new EvaluationMetrics(),
    topology_aware: new EvaluationMetrics()
  };

  console.log('=================================================================');
  console.log(` Starting Reproducible Experiment Suite: ${config.experimentSuiteName}`);
  console.log(` Kubernetes reachable: ${k8sCheck.reachable ? 'YES' : 'NO (using local-http-processes on :3000-:3004)'}`);
  console.log('=================================================================');

  await localCluster.startAll();
  localCluster.startTraffic(config.trafficIntervalMs);
  await sleep(1200);

  // Build deterministic list of 30 fault experiments + 6 healthy control runs
  const schedule = [];
  let trialCounter = 0;

  for (let rep = 0; rep < config.repetitionsPerFault; rep++) {
    for (let fi = 0; fi < config.faultTypes.length; fi++) {
      const faultType = config.faultTypes[fi];
      // Rotate target services evenly while keeping DB faults on DB-backed / backend services cleanly
      const eligible = config.targetServices;
      const targetService = eligible[(fi + rep) % eligible.length];
      trialCounter++;
      schedule.push({
        experimentId: `EXP-${String(trialCounter).padStart(2, '0')}`,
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
      experimentId: `CTRL-${String(c + 1).padStart(2, '0')}`,
      isHealthyControl: true,
      faultType: 'healthy_control',
      targetService: null,
      seed: config.seed + trialCounter
    });
  }

  console.log(`Phase 3: Collecting healthy baseline (${config.baselineConfig.durationMs}ms @ ${config.baselineConfig.intervalMs}ms)...`);
  const baseline = await baselineManager.collectBaseline({
    collector,
    collectArgs: { localCluster },
    durationMs: config.baselineConfig.durationMs,
    intervalMs: config.baselineConfig.intervalMs,
    minSamples: config.baselineConfig.minSamples
  });
  baselineManager.saveBaseline(path.join(resultsDir, 'baseline_stats.json'));
  console.log(`Healthy baseline captured: ${baseline.frameCount} frames across ${Object.keys(baseline.services).length} services.`);

  const rawTrials = [];

  try {
    for (let i = 0; i < schedule.length; i++) {
      const exp = schedule[i];
      // Ensure clean healthy state prior to trial
      await localCluster.restoreService();
      collector.resetState();
      await sleep(500);
      await collector.collectFrame({ localCluster }); // prime deltas cleanly

      let groundTruth = {
        experimentId: exp.experimentId,
        namespace: 'local-cluster',
        environment: 'local-http-processes',
        isHealthyControl: exp.isHealthyControl,
        groundTruthService: exp.targetService,
        faultType: exp.faultType,
        injectedAt: new Date().toISOString()
      };

      try {
        if (!exp.isHealthyControl) {
          groundTruth = {
            ...groundTruth,
            ...(await localCluster.injectFault({
              targetService: exp.targetService,
              faultType: exp.faultType,
              params: {
                durationMs: 700,
                mb: 200,
                latencyMs: 1600,
                errorRate: 0.75
              }
            }))
          };
        }

        const frames = [];
        for (let f = 0; f < config.observationFramesPerRun; f++) {
          await sleep(config.sampleIntervalMs);
          frames.push(await collector.collectFrame({ localCluster }));
        }

        const snapshot = await localCluster.collectMultimodalSnapshot();

        // STRICT GROUND-TRUTH ISOLATION: Pass ONLY observed telemetry, sanitized events, logs, and topology
        const sanitizedInput = {
          frames,
          currentFrame: frames[frames.length - 1],
          baseline,
          logs: snapshot.logs?.anomalies || [],
          events: TelemetryCollector.sanitizeEvents([
            ...(snapshot.events || []),
            ...(frames[frames.length - 1]?.events || [])
          ]),
          topology: snapshot.topology
        };

        const variants = rcaEngine.analyzeAllVariants(sanitizedInput, { seed: exp.seed });

        for (const [methodKey, prediction] of Object.entries(variants)) {
          evalByMethod[methodKey].evaluateRun({ groundTruth, prediction });
        }

        rawTrials.push({
          experimentId: exp.experimentId,
          isHealthyControl: exp.isHealthyControl,
          environment: 'local-http-processes',
          groundTruthService: groundTruth.groundTruthService,
          faultType: groundTruth.faultType,
          predictions: Object.fromEntries(
            Object.entries(variants).map(([k, v]) => [k, {
              hasAnomaly: v.hasAnomaly,
              rootCauseService: v.rootCauseService,
              rankingScore: v.rankingScore,
              rankedCandidates: v.rankedCandidates,
              diagnosisLatencyMs: v.diagnosisLatencyMs,
              candidates: (v.candidates || []).slice(0, 5)
            }])
          ),
          observedServicesSummary: frames[frames.length - 1]?.services || {}
        });

        const topAware = variants.topology_aware;
        const passMark = exp.isHealthyControl
          ? (!topAware.hasAnomaly ? 'PASS (Clean)' : `FAIL (FP=${topAware.rootCauseService})`)
          : (topAware.rootCauseService === exp.targetService ? 'PASS' : `FAIL (got=${topAware.rootCauseService})`);

        console.log(`[${i + 1}/${schedule.length}] ${exp.experimentId} | ${exp.faultType.padEnd(15)} | truth=${String(exp.targetService || 'healthy').padEnd(17)} | pred=${String(topAware.rootCauseService || 'none').padEnd(17)} | ${passMark}`);
      } catch (err) {
        console.error(`[${i + 1}/${schedule.length}] ${exp.experimentId} FAILED: ${err.message}`);
        rawTrials.push({
          experimentId: exp.experimentId,
          isHealthyControl: exp.isHealthyControl,
          environment: 'local-http-processes',
          groundTruthService: exp.targetService,
          faultType: exp.faultType,
          error: err.message
        });
      } finally {
        await localCluster.restoreService().catch(() => {});
        await sleep(300);
      }
    }
  } finally {
    await localCluster.stopAll();
  }

  const summaries = Object.fromEntries(
    Object.entries(evalByMethod).map(([k, em]) => [k, em.getAggregateStats()])
  );

  const outputPayload = {
    generatedAt: new Date().toISOString(),
    environment: 'local-http-processes',
    k8sClusterAvailable: k8sCheck.reachable,
    note: k8sCheck.reachable
      ? 'Executed on live Kubernetes cluster.'
      : 'Docker/Kubernetes API unavailable at execution time; executed on live 5-process local HTTP microservice cluster (127.0.0.1:3000-3004). Never presented as live Kubernetes measurements.',
    config,
    topology: {
      topologySource: 'static_configured',
      services: SERVICES.map(s => s.name),
      edges: DEPENDENCIES
    },
    baselineSummary: {
      durationMs: baseline.durationMs,
      samplingIntervalMs: baseline.samplingIntervalMs,
      frameCount: baseline.frameCount,
      services: baseline.services
    },
    summaries,
    trials: rawTrials
  };

  const jsonOut = path.join(resultsDir, 'experiment_results.json');
  fs.writeFileSync(jsonOut, JSON.stringify(outputPayload, null, 2));

  // Export clean CSV table for paper & statistical plotting
  const csvRows = [
    'experiment_id,is_control,environment,fault_type,ground_truth,random_pred,anomaly_only_pred,topology_aware_pred,topology_aware_rank,topology_aware_correct,anomaly_only_correct,random_correct,ranking_score,diagnosis_latency_ms'
  ];

  const taRecords = evalByMethod.topology_aware.experiments;
  const aoRecords = evalByMethod.anomaly_only.experiments;
  const rndRecords = evalByMethod.random.experiments;

  for (let idx = 0; idx < taRecords.length; idx++) {
    const t = taRecords[idx];
    const a = aoRecords[idx] || {};
    const r = rndRecords[idx] || {};
    csvRows.push([
      t.runId,
      t.isHealthyControl,
      t.environment,
      t.faultType,
      t.groundTruthService || 'healthy',
      r.predictedService || 'none',
      a.predictedService || 'none',
      t.predictedService || 'none',
      t.rank ?? '',
      t.hitTop1,
      a.hitTop1 ?? false,
      r.hitTop1 ?? false,
      t.rankingScore,
      t.diagnosisLatencyMs
    ].join(','));
  }

  const csvOut = path.join(resultsDir, 'experiment_results.csv');
  fs.writeFileSync(csvOut, csvRows.join('\n') + '\n');

  console.log('\n=== SUMMARY ACROSS METHODS ===');
  for (const [m, st] of Object.entries(summaries)) {
    console.log(`${m.padEnd(18)} -> Top-1=${st.top1AccuracyPct}% | Top-3=${st.top3AccuracyPct}% | MRR=${st.mrr} | FPR=${st.falsePositiveRatePct}% | MeanDiag=${st.meanDiagnosisLatencyMs}ms`);
  }
  console.log(`\nSaved JSON: ${jsonOut}`);
  console.log(`Saved CSV : ${csvOut}`);

  return outputPayload;
}

if (require.main === module) {
  runExperimentSuite()
    .then(() => process.exit(0))
    .catch(err => {
      console.error(err);
      process.exit(1);
    });
}

module.exports = { runExperimentSuite };
