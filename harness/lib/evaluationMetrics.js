'use strict';

/**
 * Academic Benchmark and Metric Scoring Engine for RCA Frameworks.
 * Evaluates real-time predictions against injected Ground Truth.
 */
class EvaluationMetrics {
  constructor() {
    this.experiments = [];
  }

  /**
   * Record an evaluation run.
   * @param {Object} options
   * @param {Object} options.groundTruth - { groundTruthService, faultType, injectedAt }
   * @param {Object} options.prediction - { rootCauseService, rankedCandidates: [], detectedAt, localizedAt, confidence }
   * @param {string} [options.restoredAt] - Timestamp when self-healing restored baseline
   */
  evaluateRun({ groundTruth, prediction, restoredAt }) {
    const tInjected = new Date(groundTruth.injectedAt).getTime();
    const tDetected = prediction.detectedAt ? new Date(prediction.detectedAt).getTime() : Date.now();
    const tLocalized = prediction.localizedAt ? new Date(prediction.localizedAt).getTime() : Date.now();
    const tRestored = restoredAt ? new Date(restoredAt).getTime() : null;

    // Time to Detect (TTD) in seconds
    const ttdSeconds = Math.max(0, (tDetected - tInjected) / 1000);

    // Time to Localize (TTL) in seconds
    const ttlSeconds = Math.max(0, (tLocalized - tDetected) / 1000);

    // Mean Time to Recover (MTTR) in seconds
    const mttrSeconds = tRestored ? Math.max(0, (tRestored - tInjected) / 1000) : null;

    // Top-1 Accuracy (Exact match on primary root cause)
    const expectedService = groundTruth.groundTruthService.toLowerCase();
    const predictedService = (prediction.rootCauseService || '').toLowerCase();
    const hitTop1 = expectedService === predictedService;

    // Top-K Candidate List Check
    const candidates = (prediction.rankedCandidates || [predictedService]).map(c => (typeof c === 'string' ? c : c.service || '').toLowerCase());
    const hitTop3 = candidates.slice(0, 3).includes(expectedService);
    const hitTop5 = candidates.slice(0, 5).includes(expectedService);

    const record = {
      runId: `EXP-${this.experiments.length + 1}`,
      timestamp: new Date().toISOString(),
      namespace: groundTruth.namespace,
      groundTruthService: groundTruth.groundTruthService,
      faultType: groundTruth.faultType,
      predictedService: prediction.rootCauseService,
      confidence: prediction.confidence || 1.0,
      hitTop1,
      hitTop3,
      hitTop5,
      ttdSeconds: Math.round(ttdSeconds * 100) / 100,
      ttlSeconds: Math.round(ttlSeconds * 100) / 100,
      mttrSeconds: mttrSeconds ? Math.round(mttrSeconds * 100) / 100 : null
    };

    this.experiments.push(record);
    return record;
  }

  /**
   * Compute aggregate statistics across all benchmark runs.
   */
  getAggregateStats() {
    const total = this.experiments.length;
    if (total === 0) {
      return { totalRuns: 0, top1Accuracy: 0, top3Accuracy: 0, avgTTD: 0, avgTTL: 0, avgMTTR: 0 };
    }

    const top1Hits = this.experiments.filter(e => e.hitTop1).length;
    const top3Hits = this.experiments.filter(e => e.hitTop3).length;
    const top5Hits = this.experiments.filter(e => e.hitTop5).length;

    const totalTTD = this.experiments.reduce((acc, e) => acc + e.ttdSeconds, 0);
    const totalTTL = this.experiments.reduce((acc, e) => acc + e.ttlSeconds, 0);

    const mttrRuns = this.experiments.filter(e => e.mttrSeconds !== null);
    const totalMTTR = mttrRuns.reduce((acc, e) => acc + e.mttrSeconds, 0);

    return {
      totalRuns: total,
      top1AccuracyPct: Math.round((top1Hits / total) * 1000) / 10,
      top3AccuracyPct: Math.round((top3Hits / total) * 1000) / 10,
      top5AccuracyPct: Math.round((top5Hits / total) * 1000) / 10,
      avgTTDSeconds: Math.round((totalTTD / total) * 100) / 100,
      avgTTLSeconds: Math.round((totalTTL / total) * 100) / 100,
      avgMTTRSeconds: mttrRuns.length > 0 ? Math.round((totalMTTR / mttrRuns.length) * 100) / 100 : null,
      history: this.experiments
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
    md += `| **Total Test Runs** | \`${stats.totalRuns}\` | Number of distinct chaos trials |\n`;
    md += `| **Top-1 Accuracy (A@1)** | \`${stats.top1AccuracyPct}%\` | Exact root-cause service localization rate |\n`;
    md += `| **Top-3 Accuracy (A@3)** | \`${stats.top3AccuracyPct}%\` | True culprit within top 3 predicted candidates |\n`;
    md += `| **Top-5 Accuracy (A@5)** | \`${stats.top5AccuracyPct}%\` | True culprit within top 5 candidates |\n`;
    md += `| **Average Time to Detect (TTD)** | \`${stats.avgTTDSeconds}s\` | Mean latency from fault injection to anomaly alarm |\n`;
    md += `| **Average Time to Localize (TTL)** | \`${stats.avgTTLSeconds}s\` | Mean latency from anomaly alarm to RCA diagnosis |\n`;
    if (stats.avgMTTRSeconds !== null) {
      md += `| **Mean Time to Recover (MTTR)** | \`${stats.avgMTTRSeconds}s\` | End-to-end self-healing turnaround time |\n`;
    }
    md += `\n## Trial-by-Trial Breakdown\n\n`;
    md += `| Run | Namespace | Injected Fault | Ground Truth | RCA Prediction | Top-1 | TTD (s) | TTL (s) |\n`;
    md += `|---|---|---|---|---|---|---|---|\n`;

    this.experiments.forEach(e => {
      const mark = e.hitTop1 ? '✅ PASS' : '❌ FAIL';
      md += `| ${e.runId} | \`${e.namespace}\` | \`${e.faultType}\` | **${e.groundTruthService}** | **${e.predictedService}** | ${mark} | ${e.ttdSeconds}s | ${e.ttlSeconds}s |\n`;
    });

    return md;
  }
}

module.exports = EvaluationMetrics;
