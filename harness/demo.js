'use strict';

const { LocalClusterManager, SERVICES } = require('./lib/localClusterManager');
const { createEvaluatorServer } = require('./evaluatorServer');

async function startLiveDemo({
  port = parseInt(process.env.HARNESS_PORT || '8080', 10),
  trafficIntervalMs = parseInt(process.env.DEMO_TRAFFIC_MS || '1200', 10),
  adminToken = process.env.CHAOS_ADMIN_TOKEN || 'rca-chaos-token'
} = {}) {
  const localCluster = new LocalClusterManager({ adminToken });

  console.log('=============================================================');
  console.log(' Starting Live 5-Service Microservice Cluster + RCA Dashboard');
  console.log('=============================================================');

  const started = await localCluster.startAll();
  for (const svc of started.services) {
    const pid = localCluster.processes.get(svc.name)?.pid || 'n/a';
    console.log(`  [UP] ${svc.name.padEnd(18)} -> http://127.0.0.1:${svc.port} (pid ${pid})`);
  }

  if (trafficIntervalMs > 0) {
    localCluster.startTraffic(trafficIntervalMs);
    console.log(`  [TRAFFIC] Automated order requests running every ${trafficIntervalMs}ms through api-gateway:3000`);
  }

  const { app } = createEvaluatorServer({
    port,
    namespace: 'local-cluster',
    adminToken,
    localCluster
  });

  const server = await new Promise((resolve, reject) => {
    const srv = app.listen(port, () => resolve(srv));
    srv.on('error', reject);
  });

  console.log('');
  console.log(`  Dashboard & API Referee : http://localhost:${port}`);
  console.log('  Target Mode             : local-cluster (live 5-service HTTP processes)');
  console.log('  Kubernetes Mode         : automatic fallback when cluster is reachable');
  console.log('');
  console.log('  Examiner Demo Steps:');
  console.log(`   1. Open http://localhost:${port} in browser (watch live traffic & logs).`);
  console.log('   2. Go to Universal RCA Console -> pick a service (e.g., inventory-service or payment-service)');
  console.log('      -> select a fault (e.g., db-failure or pod-kill) -> click "Inject Fault".');
  console.log('   3. Click "Run RCA Analysis" to detect the root cause + causal chain in real time,');
  console.log('      then click "Execute Self-Heal" to restore service health & measure MTTR.');
  console.log('=============================================================');

  let shuttingDown = false;
  async function shutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`\nReceived ${signal}. Stopping traffic and microservice processes...`);
    try {
      await localCluster.stopAll();
    } catch (_) {}
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 2000).unref();
  }

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  return { app, server, localCluster, services: SERVICES, shutdown };
}

if (require.main === module) {
  startLiveDemo().catch(err => {
    console.error('Failed to start live demo:', err);
    process.exit(1);
  });
}

module.exports = { startLiveDemo };
