'use strict';

const express = require('express');
const cors = require('cors');
const axios = require('axios');
const config = require('./config');

const {
  initMetrics,
  metricsMiddleware,
  requestLoggerMiddleware,
  faultMiddleware,
  createHealthRouter,
  errorHandler,
  AppError
} = require('../../../shared/src');

const { createProxyRouter } = require('./routes/proxy');

// Initialize Prometheus metrics for api-gateway
initMetrics(config.serviceName);

const app = express();

app.use(cors());
app.use(express.json({ limit: '2mb' }));

// Observability and Fault Injection Middlewares
app.use(requestLoggerMiddleware(config.serviceName));
app.use(metricsMiddleware);
app.use(faultMiddleware);

// Health check dependencies probe
async function checkGatewayReadiness() {
  const checks = {};
  let allReady = true;

  const servicesToCheck = [
    { name: 'user-service', url: `${config.services.user}/health` },
    { name: 'order-service', url: `${config.services.order}/health` },
    { name: 'inventory-service', url: `${config.services.inventory}/health` },
    { name: 'payment-service', url: `${config.services.payment}/health` }
  ];

  for (const s of servicesToCheck) {
    try {
      const resp = await axios.get(s.url, { timeout: 2000 });
      checks[s.name] = resp.status === 200 ? 'healthy' : 'degraded';
    } catch (err) {
      checks[s.name] = 'unreachable';
      allReady = false;
    }
  }

  return { ready: allReady, details: checks };
}

// Mount /health, /ready, /metrics, /api/faults
app.use(createHealthRouter({
  serviceName: config.serviceName,
  checkReadiness: checkGatewayReadiness
}));

// Proxy routes to microservices
app.use('/api/users', createProxyRouter('user-service', config.services.user, '/users', config.timeoutMs));
app.use('/api/orders', createProxyRouter('order-service', config.services.order, '/orders', config.timeoutMs));
app.use('/api/inventory', createProxyRouter('inventory-service', config.services.inventory, '/inventory', config.timeoutMs));
app.use('/api/payments', createProxyRouter('payment-service', config.services.payment, '/payments', config.timeoutMs));

// Default root info
app.get('/', (req, res) => {
  res.json({
    service: config.serviceName,
    description: 'API Gateway for Multimodal RCA Testbed',
    version: '1.0.0',
    endpoints: [
      '/api/users',
      '/api/orders',
      '/api/inventory',
      '/api/payments',
      '/health',
      '/ready',
      '/metrics'
    ]
  });
});

// 404 handler
app.use((req, res, next) => {
  next(new AppError(404, `Route ${req.method} ${req.originalUrl} not found`, 'ROUTE_NOT_FOUND'));
});

// Centralized error handler
app.use(errorHandler);

module.exports = app;
