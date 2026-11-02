'use strict';

const config = require('./config');
const { initTracing, shutdownTracing, createLogger } = require('../../../shared/src');

// 1. Initialize OpenTelemetry tracing before server modules load
initTracing(config.serviceName);

const app = require('./app');
const logger = createLogger(config.serviceName);

const server = app.listen(config.port, () => {
  logger.info({
    service: config.serviceName,
    port: config.port,
    routes: {
      users: config.services.user,
      orders: config.services.order,
      inventory: config.services.inventory,
      payments: config.services.payment
    }
  }, `API Gateway running on port ${config.port}`);
});

async function handleShutdown(signal) {
  logger.info({ signal }, 'Graceful shutdown initiated');
  server.close(async () => {
    logger.info('HTTP server closed');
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
