'use strict';

require('dotenv').config();

module.exports = {
  serviceName: 'api-gateway',
  port: parseInt(process.env.PORT || process.env.GATEWAY_PORT || '3000', 10),
  nodeEnv: process.env.NODE_ENV || 'development',
  logLevel: process.env.LOG_LEVEL || 'info',
  services: {
    user: process.env.USER_SERVICE_URL || 'http://localhost:3001',
    order: process.env.ORDER_SERVICE_URL || 'http://localhost:3002',
    inventory: process.env.INVENTORY_SERVICE_URL || 'http://localhost:3003',
    payment: process.env.PAYMENT_SERVICE_URL || 'http://localhost:3004'
  },
  timeoutMs: parseInt(process.env.GATEWAY_TIMEOUT_MS || '10000', 10)
};
