'use strict';

require('dotenv').config();

module.exports = {
  serviceName: 'order-service',
  port: parseInt(process.env.PORT || process.env.ORDER_SERVICE_PORT || '3002', 10),
  nodeEnv: process.env.NODE_ENV || 'development',
  logLevel: process.env.LOG_LEVEL || 'info',
  services: {
    user: process.env.USER_SERVICE_URL || 'http://localhost:3001',
    inventory: process.env.INVENTORY_SERVICE_URL || 'http://localhost:3003',
    payment: process.env.PAYMENT_SERVICE_URL || 'http://localhost:3004'
  },
  db: {
    host: process.env.ORDER_DB_HOST || process.env.DB_HOST || 'localhost',
    port: parseInt(process.env.ORDER_DB_PORT || process.env.DB_PORT || '5432', 10),
    database: process.env.ORDER_DB_NAME || 'orders_db',
    user: process.env.ORDER_DB_USER || process.env.DB_USER || 'postgres',
    password: process.env.ORDER_DB_PASSWORD || process.env.DB_PASSWORD || 'postgres',
    max: 10,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 5000
  }
};
