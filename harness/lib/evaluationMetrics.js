'use strict';

/**
 * Academic Benchmark and Metric Scoring Engine for Topology-Aware RCA (Phase 11).
 *
 * Metrics calculated strictly from experimental trials against isolated Ground Truth:
 *   - Top-1 Accuracy (%)
 *   - Top-3 Accuracy (%)
 *   - Mean Reciprocal Rank (MRR = (1/N) * sum(1 / rank_i); 0 if absent)
 *   - False Positive Rate (FPR on healthy control runs)
 *   - Mean, Median, and P95 Diagnosis Latency (ms / s)
 *   - Mean TTD, TTL, and MTTR
 *   - Per-fault-type and per-target-service accuracy breakdowns
 */
class EvaluationMetrics {
  constructor() {
    this.experiments = [];
  }

  /**
   * Compute percentile value from sorted numeric array.
   */
  _percentile(sortedArr, p) {
    if (!sortedArr || sortedArr.length === 0) return 0;
    if (sortedArr.length === 1) return sortedArr[0];
    const idx = Math.min(sortedArr.length - 1, Math.max(0, Math.ceil((p / 100) * sortedArr.length) - 1));
    return sortedArr[idx];
  }

  /**
   * Record an evaluation run (fault experiment or healthy control run).
   * @param {Object} options
   * @param {Object} options.groundTruth - { groundTruthService, faultType, injectedAt, isHealthyControl }
   * @param {Object} options.prediction - { hasAnomaly, rootCauseService, rankedCandidates, candidates, diagnosisLatencyMs, detectedAt, localizedAt, rankingScore, confidence }
   * @param {string} [options.restoredAt]
   */
  evaluateRun({ groundTruth, prediction, restoredAt }) {
    const isHealthyControl = Boolean(groundTruth?.isHealthyControl || !groundTruth?.groundTruthService);
    const tInjected = groundTruth?.injectedAt ? new Date(groundTruth.injectedAt).getTime() : Date.now();
    const tDetected = prediction.detectedAt ? new Date(prediction.detectedAt).getTime() : Date.now();
    const tLocalized = prediction.localizedAt ? new Date(prediction.localizedAt).getTime() : Date.now();
    const tRestored = restoredAt ? new Date(restoredAt).getTime() : null;

    const ttdSeconds = isHealthyControl ? 0 : Math.max(0, (tDetected - tInjected) / 1000);
    const ttlSeconds = isHealthyControl ? 0 : Math.max(0, (tLocalized - tDetected) / 1000);
    const diagnosisLatencyMs = Number.isFinite(prediction.diagnosisLatencyMs)
      ? prediction.diagnosisLatencyMs
      : (prediction.inferenceDurationMs ?? Math.round(ttlSeconds * 1000));
    const mttrSeconds = tRestored ? Math.max(0, (tRestored - tInjected) / 1000) : null;

    const candidates = (prediction.rankedCandidates || (prediction.rootCauseService ? [prediction.rootCauseService] : []))
      .map(c => (typeof c === 'string' ? c : c.service || '').toLowerCase())
      .filter(Boolean);

    let hitTop1 = false;
    let hitTop3 = false;
    let hitTop5 = false;
    let rank = null;
    let reciprocalRank = 0;
    let falsePositive = false;

    if (isHealthyControl) {
      falsePositive = Boolean(prediction.hasAnomaly);
      hitTop1 = !falsePositive;
      hitTop3 = hitTop1;
      hitTop5 = hitTop1;
      reciprocalRank = hitTop1 ? 1.0 : 0.0;
    } else {
      const expectedService = String(groundTruth.groundTruthService || '').toLowerCase();
      const predictedService = String(prediction.rootCauseService || '').toLowerCase();
      const zeroIndexed = candidates.indexOf(expectedService);

      rank = zeroIndexed >= 0 ? zeroIndexed + 1 : null;
      hitTop1 = prediction.hasAnomaly !== false && expectedService === predictedService;
      hitTop3 = prediction.hasAnomaly !== false && zeroIndexed >= 0 && zeroIndexed < 3;
      hitTop5 = prediction.hasAnomaly !== false && zeroIndexed >= 0 && zeroIndexed < 5;
      reciprocalRank = (prediction.hasAnomaly !== false && rank !== null) ? parseFloat((1 / rank).toFixed(4)) : 0;
    }

    const record = {
      runId: groundTruth?.experimentId || `EXP-${this.experiments.length + 1}`,
      timestamp: new Date().toISOString(),
      namespace: groundTruth?.namespace || 'unknown',
      environment: groundTruth?.environment || 'unknown',
      isHealthyControl,
      groundTruthService: groundTruth?.groundTruthService || null,
      faultType: groundTruth?.faultType || (isHealthyControl ? 'healthy_control' : 'unknown'),
      predictedService: prediction.rootCauseService || null,
      hasAnomalyPredicted: Boolean(prediction.hasAnomaly),
      rankingScore: prediction.rankingScore ?? prediction.confidence ?? 0,
      confidence: prediction.confidence ?? prediction.rankingScore ?? 0,
      rank,
      reciprocalRank,
      hitTop1,
      hitTop3,
      hitTop5,
      falsePositive,
      diagnosisLatencyMs: Math.round(diagnosisLatencyMs * 1000) / 1000,
      ttdSeconds: Math.round(ttdSeconds * 100) / 100,
      ttlSeconds: Math.round(ttlSeconds * 100) / 100,
      mttrSeconds: mttrSeconds !== null ? Math.round(mttrSeconds * 100) / 100 : null,
      method: prediction.method || 'topology_aware'
    };

    this.experiments.push(record);
    return record;
  }

  /**
   * Compute aggregate statistics across recorded runs.
   */
  getAggregateStats(records = this.experiments) {
    const total = records.length;
    if (total === 0) {
      return {
        totalRuns: 0,
        faultRuns: 0,
        controlRuns: 0,
        top1AccuracyPct: 0,
        top3AccuracyPct: 0,
        top5AccuracyPct: 0,
        mrr: 0,
        falsePositiveRatePct: 0,
        anomalyDetectionRatePct: 0,
        meanDiagnosisLatencyMs: 0,
        medianDiagnosisLatencyMs: 0,
        p95DiagnosisLatencyMs: 0,
        avgTTDSeconds: 0,
        avgTTLSeconds: 0,
        avgMTTRSeconds: null,
        byFaultType: {},
        byTargetService: {},
        history: []
      };
    }

    const faultRuns = records.filter(e => !e.isHealthyControl);
    const controlRuns = records.filter(e => e.isHealthyControl);
    const nFault = faultRuns.length;

    const top1Hits = faultRuns.filter(e => e.hitTop1).length;
    const top3Hits = faultRuns.filter(e => e.hitTop3).length;
    const top5Hits = faultRuns.filter(e => e.hitTop5).length;
    const detectedCount = faultRuns.filter(e => e.hasAnomalyPredicted).length;
    const mrrSum = faultRuns.reduce((acc, e) => acc + (e.reciprocalRank || 0), 0);

    const fpCount = controlRuns.filter(e => e.falsePositive).length;

    const diagLatencies = records.map(e => e.diagnosisLatencyMs || 0).sort((a, b) => a - b);
    const meanDiagMs = diagLatencies.reduce((acc, v) => acc + v, 0) / total;

    const totalTTD = faultRuns.reduce((acc, e) => acc + e.ttdSeconds, 0);
    const totalTTL = faultRuns.reduce((acc, e) => acc + e.ttlSeconds, 0);
    const mttrRuns = faultRuns.filter(e => e.mttrSeconds !== null);
    const totalMTTR = mttrRuns.reduce((acc, e) => acc + e.mttrSeconds, 0);

    const byFaultType = {};
    for (const r of faultRuns) {
      const k = r.faultType || 'unknown';
      if (!byFaultType[k]) byFaultType[k] = { count: 0, top1Hits: 0, top3Hits: 0, mrrSum: 0 };
      byFaultType[k].count++;
      if (r.hitTop1) byFaultType[k].top1Hits++;
      if (r.hitTop3) byFaultType[k].top3Hits++;
      byFaultType[k].mrrSum += r.reciprocalRank || 0;
    }
    Object.values(byFaultType).forEach(v => {
      v.top1AccuracyPct = Math.round((v.top1Hits / v.count) * 1000) / 10;
      v.top3AccuracyPct = Math.round((v.top3Hits / v.count) * 1000) / 10;
      v.mrr = parseFloat((v.mrrSum / v.count).toFixed(4));
      delete v.mrrSum;
    });

    const byTargetService = {};
    for (const r of faultRuns) {
      const k = r.groundTruthService || 'unknown';
      if (!byTargetService[k]) byTargetService[k] = { count: 0, top1Hits: 0, top3Hits: 0, mrrSum: 0 };
      byTargetService[k].count++;
      if (r.hitTop1) byTargetService[k].top1Hits++;
      if (r.hitTop3) byTargetService[k].top3Hits++;
      byTargetService[k].mrrSum += r.reciprocalRank || 0;
    }
    Object.values(byTargetService).forEach(v => {
      v.top1AccuracyPct = Math.round((v.top1Hits / v.count) * 1000) / 10;
      v.top3AccuracyPct = Math.round((v.top3Hits / v.count) * 1000) / 10;
      v.mrr = parseFloat((v.mrrSum / v.count).toFixed(4));
      delete v.mrrSum;
    });

    return {
      totalRuns: total,
      faultRuns: nFault,
      controlRuns: controlRuns.length,
      top1AccuracyPct: nFault > 0 ? Math.round((top1Hits / nFault) * 1000) / 10 : 0,
      top3AccuracyPct: nFault > 0 ? Math.round((top3Hits / nFault) * 1000) / 10 : 0,
      top5AccuracyPct: nFault > 0 ? Math.round((top5Hits / nFault) * 1000) / 10 : 0,
      mrr: nFault > 0 ? parseFloat((mrrSum / nFault).toFixed(4)) : 0,
      falsePositiveRatePct: controlRuns.length > 0 ? Math.round((fpCount / controlRuns.length) * 1000) / 10 : 0,
      anomalyDetectionRatePct: nFault > 0 ? Math.round((detectedCount / nFault) * 1000) / 10 : 0,
      meanDiagnosisLatencyMs: Math.round(meanDiagMs * 1000) / 1000,
      medianDiagnosisLatencyMs: Math.round(this._percentile(diagLatencies, 50) * 1000) / 1000,
      p95DiagnosisLatencyMs: Math.round(this._percentile(diagLatencies, 95) * 1000) / 1000,
      avgTTDSeconds: nFault > 0 ? Math.round((totalTTD / nFault) * 100) / 100 : 0,
      avgTTLSeconds: nFault > 0 ? Math.round((totalTTL / nFault) * 100) / 100 : 0,
      avgMTTRSeconds: mttrRuns.length > 0 ? Math.round((totalMTTR / mttrRuns.length) * 100) / 100 : null,
      byFaultType,
      byTargetService,
      history: records
    };
  }

  /**
   * Export Markdown Benchmark Report ready for academic paper insertion.
   */
  generateMarkdownReport() {
    const stats = this.getAggregateStats();
    let md = `# Root Cause Analysis (RCA) Benchmark Evaluation Report\n\n`;
    md += `Generated: ${new Date().toISOString()}\n\n`;
    md += `## Aggregate Performance Summary\n\n`;
    md += `| Metric | Evaluated Value | Description |\n`;
    md += `|---|---|---|\n`;
    md += `| **Total Experiments** | \`${stats.totalRuns}\` (${stats.faultRuns} fault, ${stats.controlRuns} healthy controls) | Number of distinct recorded trials |\n`;
    md += `| **Top-1 Accuracy (A@1)** | \`${stats.top1AccuracyPct}%\` | Exact root-cause service localization rate (over ${stats.faultRuns} fault runs) |\n`;
    md += `| **Top-3 Accuracy (A@3)** | \`${stats.top3AccuracyPct}%\` | True culprit within top 3 candidates |\n`;
    md += `| **Mean Reciprocal Rank (MRR)** | \`${stats.mrr}\` | Mean of 1/rank_i across fault experiments |\n`;
    md += `| **False Positive Rate (FPR)** | \`${stats.falsePositiveRatePct}%\` | Alarm rate across ${stats.controlRuns} healthy control trials |\n`;
    md += `| **Anomaly Detection Rate** | \`${stats.anomalyDetectionRatePct}%\` | Fault runs where an anomaly exceeded threshold |\n`;
    md += `| **Diagnosis Latency (Mean / Median / P95)** | \`${stats.meanDiagnosisLatencyMs}ms / ${stats.medianDiagnosisLatencyMs}ms / ${stats.p95DiagnosisLatencyMs}ms\` | Detection-to-ranking execution latency |\n`;
    md += `| **Average TTD / TTL** | \`${stats.avgTTDSeconds}s / ${stats.avgTTLSeconds}s\` | Fault-to-detect and detect-to-localize intervals |\n`;
    if (stats.avgMTTRSeconds !== null) {
      md += `| **Mean Time to Recover (MTTR)** | \`${stats.avgMTTRSeconds}s\` | End-to-end remediation turnaround time |\n`;
    }
    md += `\n## Trial-by-Trial Breakdown\n\n`;
    md += `| Run | Fault | Ground Truth | Prediction | Rank | Result | Diag (ms) |\n`;
    md += `|---|---|---|---|---|---|---|\n`;

    this.experiments.forEach(e => {
      const mark = e.hitTop1 ? 'PASS' : 'FAIL';
      md += `| ${e.runId} | \`${e.faultType}\` | ${e.groundTruthService || 'healthy'} | ${e.predictedService || 'none'} | ${e.rank ?? '-'} | ${mark} | ${e.diagnosisLatencyMs}ms |\n`;
    });

    return md;
  }
}

module.exports = EvaluationMetrics;
