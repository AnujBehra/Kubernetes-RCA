'use strict';

const config = require('./config');
const { initTracing, shutdownTracing, createLogger } = require('../../../shared/src');

// 1. Initialize OpenTelemetry tracing before server modules load
initTracing(config.serviceName);

const app = require('./app');
const db = require('./db');
const logger = createLogger(config.serviceName);

async function startServer() {
  // Initialize DB table schema
  await db.initSchema();

  const server = app.listen(config.port, () => {
    logger.info({
      service: config.serviceName,
      port: config.port
    }, `User Service running on port ${config.port}`);
  });

  async function handleShutdown(signal) {
    logger.info({ signal }, 'Graceful shutdown initiated');
    server.close(async () => {
      logger.info('HTTP server closed');
      try {
        await db.pool.end();
        logger.info('Database pool closed');
      } catch (err) {
        logger.error({ err }, 'Error closing database pool');
      }
      await shutdownTracing();
      process.exit(0);
    });

    setTimeout(() => {
      logger.error('Forced shutdown due to timeout');
      process.exit(1);
    }, 10000).unref();
  }

  process.on('SIGTERM', () => handleShutdown('SIGTERM'));
  process.on('SIGINT', () => handleShutdown('SIGINT'));
}

startServer().catch((err) => {
  logger.error({ err }, 'Fatal error starting User Service');
  process.exit(1);
});
