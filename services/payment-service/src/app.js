'use strict';

const express = require('express');
const cors = require('cors');
const config = require('./config');
const db = require('./db');

const {
  initMetrics,
  metricsMiddleware,
  requestLoggerMiddleware,
  faultMiddleware,
  createHealthRouter,
  errorHandler,
  AppError
} = require('../../../shared/src');

const paymentsRouter = require('./routes/payments');

// Initialize Prometheus metrics for payment-service
initMetrics(config.serviceName);

const app = express();

app.use(cors());
app.use(express.json());

// Middlewares
app.use(requestLoggerMiddleware(config.serviceName));
app.use(metricsMiddleware);
app.use(faultMiddleware);

// Observability routes (/health, /ready, /metrics, /api/faults)
app.use(createHealthRouter({
  serviceName: config.serviceName,
  checkReadiness: async () => {
    const isDbUp = await db.checkHealth();
    return {
      ready: isDbUp,
      details: { database: isDbUp ? 'connected' : 'disconnected' }
    };
  }
}));

// Business routes
app.use('/payments', paymentsRouter);

// 404 handler
app.use((req, res, next) => {
  next(new AppError(404, `Route ${req.method} ${req.originalUrl} not found`, 'ROUTE_NOT_FOUND'));
});

// Central error handler
app.use(errorHandler);

module.exports = app;
