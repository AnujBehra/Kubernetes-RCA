#!/usr/bin/env node
'use strict';

const axios = require('axios');
const K8sDiscovery = require('./lib/k8sDiscovery');
const UniversalChaos = require('./lib/universalChaos');
const EvaluationMetrics = require('./lib/evaluationMetrics');
const UnmanagedConnector = require('./lib/unmanagedConnector');
const MultimodalRcaEngine = require('./lib/rcaEngine');
const SelfHealingEngine = require('./lib/selfHealing');
const { createEvaluatorServer } = require('./evaluatorServer');

const cliHttp = axios.create({ proxy: false });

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
const urls = parseArg('--urls', null);
const ports = parseArg('--ports', null);
const deps = parseArg('--deps', null);
const composePath = parseArg('--compose', null);
const projectPath = parseArg('--project', null);
const mode = parseArg('--mode', 'auto');
const refereeUrl = parseArg('--referee', 'http://localhost:8081');
const port = parseInt(parseArg('--port', '8081'), 10);

async function buildConnectedAdapter() {
  const connector = new UnmanagedConnector({ namespace, kubeconfig, context });
  if (urls || ports || composePath || projectPath || mode !== 'auto') {
    await connector.connect({
      mode,
      namespace: namespace === 'rca-microservices' && (urls || ports || composePath || projectPath) ? 'unmanaged-app' : namespace,
      kubeconfig,
      context,
      urls,
      ports,
      dependencies: deps,
      composePath,
      projectPath
    });
  }
  return connector;
}

async function main() {
  switch (command) {
    case 'connect': {
      console.log(`\n🔌 Connecting live RCA Dashboard (${refereeUrl}) to unmanaged project...\n`);
      const payload = {
        mode,
        namespace: namespace === 'rca-microservices' && (urls || ports || composePath || projectPath) ? 'unmanaged-app' : namespace,
        kubeconfig,
        context,
        urls,
        ports,
        dependencies: deps,
        composePath,
        projectPath
      };
      const res = await cliHttp.post(`${refereeUrl}/api/unmanaged/connect`, payload, { timeout: 8000 });
      console.log(JSON.stringify(res.data, null, 2));
      break;
    }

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
      console.log('\nNow stream telemetry into your RCA engine and POST diagnosis to http://localhost:8081/api/rca-prediction');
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

    case 'analyze': {
      console.log(`\n🧠 Running Multimodal Root Cause Analysis...\n`);
      const connector = await buildConnectedAdapter();
      const snapshot = await connector.getMultimodalSnapshot();
      const rca = new MultimodalRcaEngine();
      const diagnosis = rca.analyze(snapshot);

      if (!diagnosis.hasAnomaly) {
        console.log(`✅ Cluster in namespace '${namespace}' is currently HEALTHY. No anomalous root causes detected.`);
      } else {
        console.log(`🚨 ANOMALY DETECTED IN CLUSTER!`);
        console.log(`   Root Cause Service:   ${diagnosis.rootCauseService}`);
        console.log(`   Inferred Fault Type:  ${diagnosis.faultType}`);
        console.log(`   Confidence Score:     ${(diagnosis.confidence * 100).toFixed(1)}%`);
        console.log(`   Causal Path Chain:    ${diagnosis.causalPath.join(' ➔ ')}`);
        console.log(`   Ranked Candidates:    ${diagnosis.rankedCandidates.join(', ')}`);
        console.log(`   Inference Duration:   ${diagnosis.inferenceDurationMs}ms`);
        console.log(`\n📋 Multimodal Evidence:`);
        if (diagnosis.evidence.metrics.length > 0) {
          console.log(`   Metrics: ${diagnosis.evidence.metrics.join(' | ')}`);
        }
        if (diagnosis.evidence.logs.length > 0) {
          console.log(`   Logs:    ${diagnosis.evidence.logs.slice(0, 3).join(' | ')}`);
        }
        if (diagnosis.evidence.events.length > 0) {
          console.log(`   Events:  ${diagnosis.evidence.events.join(' | ')}`);
        }
        if (diagnosis.recommendedAction) {
          console.log(`\n🛠️  Recommended Self-Healing Action:`);
          console.log(`   Action: ${diagnosis.recommendedAction.action}`);
          console.log(`   Target: ${diagnosis.recommendedAction.service}`);
          console.log(`   Advice: ${diagnosis.recommendedAction.description}`);
        }
      }
      break;
    }

    case 'heal': {
      const service = parseArg('--service', null);
      const action = parseArg('--action', 'rollout_restart');
      console.log(`\n🛠️  Executing Automated Self-Healing on '${service || 'all'}' in namespace '${namespace}'...\n`);
      const healer = new SelfHealingEngine({ namespace, kubeconfig, context });
      const res = await healer.remediate({ service, action });
      console.log('Remediation Result:', JSON.stringify(res, null, 2));
      break;
    }

    case 'auto': {
      const intervalSec = parseInt(parseArg('--interval', '3'), 10);
      const autoHeal = parseArg('--heal', 'true') === 'true';
      console.log(`================================================================`);
      console.log(`🤖 Autonomous RCA & Self-Healing Sentinel Loop Active`);
      console.log(`   Namespace:    ${namespace}`);
      console.log(`   Interval:     ${intervalSec}s`);
      console.log(`   Auto-Healing: ${autoHeal ? 'ENABLED' : 'DISABLED'}`);
      console.log(`================================================================\n`);

      const connector = await buildConnectedAdapter();
      const rca = new MultimodalRcaEngine();
      const healer = new SelfHealingEngine({ namespace: connector.namespace, kubeconfig, context, chaos: connector.chaos, connector });

      const checkCycle = async () => {
        try {
          const snapshot = await connector.getMultimodalSnapshot();
          const diagnosis = rca.analyze(snapshot);

          if (diagnosis.hasAnomaly && diagnosis.confidence >= 0.65) {
            console.log(`[${new Date().toLocaleTimeString()}] 🚨 ROOT CAUSE DETECTED: Service '${diagnosis.rootCauseService}' (Fault: ${diagnosis.faultType}, Conf: ${(diagnosis.confidence * 100).toFixed(1)}%)`);
            console.log(`     Causal Chain: ${diagnosis.causalPath.join(' ➔ ')}`);

            if (autoHeal) {
              console.log(`     Executing self-healing: ${diagnosis.recommendedAction?.action} on ${diagnosis.rootCauseService}...`);
              const healRes = await healer.remediate({
                service: diagnosis.rootCauseService,
                action: diagnosis.recommendedAction?.action || 'rollout_restart'
              });
              console.log(`     ✅ Cluster self-healed in ${healRes.remediationDurationMs}ms! MTTR: ${healRes.mttrSeconds}s\n`);
            }
          } else {
            process.stdout.write(`[${new Date().toLocaleTimeString()}] 🟢 All services operational in '${namespace}'.\r`);
          }
        } catch (err) {
          console.error('Auto sentinel error:', err.message);
        }
      };

      await checkCycle();
      setInterval(checkCycle, intervalSec * 1000);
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
  connect          Connect running RCA Dashboard (:8081) to ANY arbitrary HTTP/Compose/Docker/K8s project
                   Usage: node harness/cli.js connect --urls "gw=http://localhost:4000,api=http://localhost:4001" --deps "gw->api"
                          node harness/cli.js connect --ports "5500-5504"
                          node harness/cli.js connect --compose /path/to/docker-compose.yml

  discover         Auto-discover microservices & topology in target namespace
                   Usage: node harness/cli.js discover --namespace <ns>

  inject           Inject ground-truth fault into any service (native K8s or HTTP)
                   Usage: node harness/cli.js inject --namespace <ns> --service <svc> --fault <type>
                   Faults: pod-kill | service-outage | cpu-burn | memory-spike | network-partition | app-http-fault

  restore          Clear active chaos and restore healthy baseline
                   Usage: node harness/cli.js restore --namespace <ns>

  server           Start the real-time scoring referee server
                   Usage: node harness/cli.js server --port 8081 --namespace <ns>

  snapshot         Harvest full multimodal telemetry snapshot for unmanaged workloads
                   Usage: node harness/cli.js snapshot --namespace <ns> [--kubeconfig <path>]

  logs             Harvest and classify unmanaged logs (detect errors, panics, 5xx)
                   Usage: node harness/cli.js logs --namespace <ns> [--anomaly true]

  events           Fetch live Kubernetes warning events (OOM, Eviction, BackOff)
                   Usage: node harness/cli.js events --namespace <ns>

  analyze          Run multimodal RCA analysis on cluster and localize root cause
                   Usage: node harness/cli.js analyze --namespace <ns>

  heal             Execute automated self-healing remediation (restart, scale, recycle)
                   Usage: node harness/cli.js heal --namespace <ns> --service <svc> --action <action>

  auto             Run autonomous sentinel loop with real-time RCA & self-healing
                   Usage: node harness/cli.js auto --namespace <ns> [--interval 3] [--heal true]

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
