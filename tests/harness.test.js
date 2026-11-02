'use strict';

const test = require('node:test');
const assert = require('node:assert');
const EvaluationMetrics = require('../harness/lib/evaluationMetrics');
const UniversalChaos = require('../harness/lib/universalChaos');

test('Harness - EvaluationMetrics Accuracy & Latencies', () => {
  const metrics = new EvaluationMetrics();

  // 1. Correct Match
  const run1 = metrics.evaluateRun({
    groundTruth: { groundTruthService: 'inventory-service', faultType: 'inventory_timeout', injectedAt: '2026-10-31T00:00:00.000Z', namespace: 'test-ns' },
    prediction: { rootCauseService: 'inventory-service', rankedCandidates: ['inventory-service', 'order-service'], detectedAt: '2026-10-31T00:00:03.500Z', localizedAt: '2026-10-31T00:00:05.000Z' },
    restoredAt: '2026-10-31T00:00:15.000Z'
  });

  assert.strictEqual(run1.hitTop1, true, 'Top-1 should be true for exact match');
  assert.strictEqual(run1.hitTop3, true);
  assert.strictEqual(run1.ttdSeconds, 3.5);
  assert.strictEqual(run1.ttlSeconds, 1.5);
  assert.strictEqual(run1.mttrSeconds, 15);

  // 2. Misclassified Match (True is user-service, predicted is order-service, but user-service is in top 3)
  const run2 = metrics.evaluateRun({
    groundTruth: { groundTruthService: 'user-service', faultType: 'db_drop', injectedAt: '2026-10-31T00:00:00.000Z', namespace: 'test-ns' },
    prediction: { rootCauseService: 'order-service', rankedCandidates: ['order-service', 'user-service', 'api-gateway'], detectedAt: '2026-10-31T00:00:04.000Z', localizedAt: '2026-10-31T00:00:06.000Z' }
  });

  assert.strictEqual(run2.hitTop1, false, 'Top-1 should be false when primary culprit does not match');
  assert.strictEqual(run2.hitTop3, true, 'Top-3 should be true because user-service was in candidate list');

  const stats = metrics.getAggregateStats();
  assert.strictEqual(stats.totalRuns, 2);
  assert.strictEqual(stats.top1AccuracyPct, 50.0);
  assert.strictEqual(stats.top3AccuracyPct, 100.0);
  assert.ok(stats.avgTTDSeconds > 0);

  const mdReport = metrics.generateMarkdownReport();
  assert.ok(mdReport.includes('Top-1 Accuracy'));
  assert.ok(mdReport.includes('inventory-service'));
});

test('Harness - UniversalChaos State Tracking & Restoration', async () => {
  const chaos = new UniversalChaos('universal-test-ns');
  assert.strictEqual(chaos.getActiveChaos(), null, 'Should have no active chaos initially');

  chaos.activeChaos = {
    groundTruthService: 'cart-service',
    faultType: 'pod-kill',
    injectedAt: new Date().toISOString(),
    namespace: 'universal-test-ns',
    details: {}
  };

  assert.ok(chaos.getActiveChaos());
  assert.strictEqual(chaos.getActiveChaos().groundTruthService, 'cart-service');

  const restored = await chaos.restoreHealth();
  assert.strictEqual(restored.restored, true);
  assert.strictEqual(chaos.getActiveChaos(), null);
});
