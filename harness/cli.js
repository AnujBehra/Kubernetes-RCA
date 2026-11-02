#!/usr/bin/env node
'use strict';

const K8sDiscovery = require('./lib/k8sDiscovery');
const UniversalChaos = require('./lib/universalChaos');
const EvaluationMetrics = require('./lib/evaluationMetrics');
const UnmanagedConnector = require('./lib/unmanagedConnector');
const { createEvaluatorServer } = require('./evaluatorServer');

const args = process.argv.slice(2);
const command = args[0] || 'help';

function parseArg(flag, defaultVal) {
  const idx = args.indexOf(flag);
  if (idx !== -1 && args[idx + 1]) {
    return args[idx + 1];
  }
  return defaultVal;
}

const namespace = parseArg('--namespace', process.env.TARGET_NAMESPACE || 'rca-microservices');
const kubeconfig = parseArg('--kubeconfig', null);
const context = parseArg('--context', null);
const port = parseInt(parseArg('--port', '8080'), 10);

async function main() {
  switch (command) {
    case 'discover': {
      console.log(`\n🔍 Discovering Kubernetes Topology in namespace '${namespace}'...\n`);
      const discovery = new K8sDiscovery(namespace);
      const topo = await discovery.discoverTopology();
      console.log(`Deployments (${topo.deploymentCount}):`, topo.deployments.map(d => d.name).join(', '));
      console.log(`Services    (${topo.serviceCount}):`, topo.services.map(s => s.name).join(', '));
      console.log(`Pods        (${topo.podCount}):`, topo.pods.map(p => `${p.name} (${p.phase})`).join(', '));
      console.log(`\nCandidate Root Cause Target Deployments:`, (await discovery.getCandidateTargets()).join(', '));
      break;
    }

    case 'inject': {
      const service = parseArg('--service', 'order-service');
      const fault = parseArg('--fault', 'pod-kill');
      console.log(`\n⚡ Injecting fault '${fault}' into service '${service}' in namespace '${namespace}'...\n`);
      const chaos = new UniversalChaos(namespace);
      const res = await chaos.injectFault({ targetService: service, faultType: fault });
      console.log('Ground Truth Registered:', JSON.stringify(res, null, 2));
      console.log('\nNow stream telemetry into your RCA engine and POST diagnosis to http://localhost:8080/api/rca-prediction');
      break;
    }

    case 'restore': {
      console.log(`\n🧹 Restoring cluster health in namespace '${namespace}'...\n`);
      const chaos = new UniversalChaos(namespace);
      const res = await chaos.restoreHealth();
      console.log('Restoration Result:', JSON.stringify(res, null, 2));
      break;
    }

    case 'server': {
      const { app } = createEvaluatorServer({ port, namespace });
      app.listen(port, () => {
        console.log(`================================================================`);
        console.log(`🎯 Real-Time RCA Evaluation Referee Server Active`);
        console.log(`   Port:                    ${port}`);
        console.log(`   Target K8s Namespace:    ${namespace}`);
        console.log(`   Prediction Receiver:     POST http://localhost:${port}/api/rca-prediction`);
        console.log(`   Live Benchmark Reports:  GET  http://localhost:${port}/api/benchmark/report`);
        console.log(`================================================================`);
      });
      break;
    }

    case 'snapshot': {
      console.log(`\n📡 Harvesting Multimodal Telemetry Snapshot for unmanaged project in '${namespace}'...\n`);
      const connector = new UnmanagedConnector({ namespace, kubeconfig, context });
      const snapshot = await connector.getMultimodalSnapshot();
      console.log(`Namespace:        ${snapshot.connectedNamespace}`);
      console.log(`Cluster Status:   ${snapshot.clusterStatus} (${snapshot.anomalyCount} anomalies detected)`);
      console.log(`Deployments:      ${snapshot.topology.deployments.length}`);
      console.log(`Pods Monitored:   ${snapshot.topology.pods.length}`);
      console.log(`Recent Logs:      ${snapshot.logs.totalCaptured} (${snapshot.logs.anomalousCount} error/critical)`);
      console.log(`Warning Events:   ${snapshot.events.length}`);

      if (snapshot.activeAnomalies.length > 0) {
        console.log(`\n🚨 Detected Anomalies in Unmanaged Workloads:`);
        snapshot.activeAnomalies.forEach((a, i) => {
          console.log(`  ${i + 1}. [${a.severity}] Service: ${a.service} | Type: ${a.anomalyType} | Evidence: ${a.evidence}`);
        });
      }
      break;
    }

    case 'logs': {
      const anomalyOnly = parseArg('--anomaly', 'false') === 'true';
      const service = parseArg('--service', null);
      console.log(`\n🪵 Harvesting Logs from '${namespace}' (Anomaly Only: ${anomalyOnly})...\n`);
      const connector = new UnmanagedConnector({ namespace, kubeconfig, context });
      const logs = await connector.logHarvester.fetchRecentLogs(50);
      const filtered = connector.logHarvester.getLogs({ serviceName: service, anomalyOnly, limit: 30 });
      filtered.forEach(l => {
        const flag = l.isAnomaly ? '🔴' : '⚪';
        console.log(`${flag} [${l.timestamp}] [${l.serviceName}] ${l.level}: ${l.message}`);
      });
      break;
    }

    case 'events': {
      console.log(`\n⚠️  Fetching Kubernetes Warning Events from '${namespace}'...\n`);
      const connector = new UnmanagedConnector({ namespace, kubeconfig, context });
      const events = await connector.harvestEvents();
      if (events.length === 0) {
        console.log('No warning events found in namespace. Cluster is healthy.');
      } else {
        events.forEach(e => {
          console.log(`[${e.lastTimestamp}] ${e.involvedObject.kind}/${e.involvedObject.name}: ${e.reason} - ${e.message}`);
        });
      }
      break;
    }

    case 'benchmark-demo': {
      console.log(`\n📊 Running Automated Multi-Trial RCA Evaluation Benchmark Demo...\n`);
      const metrics = new EvaluationMetrics();

      // Simulated trial 1: Correctly localized inventory timeout
      metrics.evaluateRun({
        groundTruth: { groundTruthService: 'inventory-service', faultType: 'inventory_timeout', injectedAt: new Date(Date.now() - 15000).toISOString(), namespace },
        prediction: { rootCauseService: 'inventory-service', rankedCandidates: ['inventory-service', 'order-service', 'api-gateway'], detectedAt: new Date(Date.now() - 11000).toISOString(), localizedAt: new Date(Date.now() - 8500).toISOString(), confidence: 0.95 },
        restoredAt: new Date(Date.now() - 2000).toISOString()
      });

      // Simulated trial 2: Correctly localized payment failure
      metrics.evaluateRun({
        groundTruth: { groundTruthService: 'payment-service', faultType: 'payment_failure_402', injectedAt: new Date(Date.now() - 12000).toISOString(), namespace },
        prediction: { rootCauseService: 'payment-service', rankedCandidates: ['payment-service', 'order-service'], detectedAt: new Date(Date.now() - 9500).toISOString(), localizedAt: new Date(Date.now() - 7200).toISOString(), confidence: 0.98 },
        restoredAt: new Date(Date.now() - 1000).toISOString()
      });

      // Simulated trial 3: Harder case - Database connection pool exhaustion
      metrics.evaluateRun({
        groundTruth: { groundTruthService: 'user-service', faultType: 'db_connection_drop', injectedAt: new Date(Date.now() - 20000).toISOString(), namespace },
        prediction: { rootCauseService: 'order-service', rankedCandidates: ['order-service', 'user-service', 'api-gateway'], detectedAt: new Date(Date.now() - 16000).toISOString(), localizedAt: new Date(Date.now() - 12000).toISOString(), confidence: 0.72 },
        restoredAt: new Date(Date.now() - 3000).toISOString()
      });

      console.log(metrics.generateMarkdownReport());
      break;
    }

    default: {
      console.log(`
RCA Real-Time Evaluation Harness CLI for ANY Kubernetes Application

Commands:
  discover         Auto-discover microservices & topology in target namespace
                   Usage: node harness/cli.js discover --namespace <ns>

  inject           Inject ground-truth fault into any service (native K8s or HTTP)
                   Usage: node harness/cli.js inject --namespace <ns> --service <svc> --fault <type>
                   Faults: pod-kill | service-outage | cpu-burn | memory-spike | network-partition | app-http-fault

  restore          Clear active chaos and restore healthy baseline
                   Usage: node harness/cli.js restore --namespace <ns>

  server           Start the real-time scoring referee server
                   Usage: node harness/cli.js server --port 8080 --namespace <ns>

  snapshot         Harvest full multimodal telemetry snapshot for unmanaged workloads
                   Usage: node harness/cli.js snapshot --namespace <ns> [--kubeconfig <path>]

  logs             Harvest and classify unmanaged logs (detect errors, panics, 5xx)
                   Usage: node harness/cli.js logs --namespace <ns> [--anomaly true]

  events           Fetch live Kubernetes warning events (OOM, Eviction, BackOff)
                   Usage: node harness/cli.js events --namespace <ns>

  benchmark-demo   Run a sample benchmark trial scoring run and output academic report
                   Usage: node harness/cli.js benchmark-demo
      `);
      break;
    }
  }
}

main().catch(err => {
  console.error('Harness Error:', err.message);
  process.exit(1);
});
