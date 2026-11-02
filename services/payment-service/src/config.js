'use strict';

require('dotenv').config();

module.exports = {
  serviceName: 'payment-service',
  port: parseInt(process.env.PORT || process.env.PAYMENT_SERVICE_PORT || '3004', 10),
  nodeEnv: process.env.NODE_ENV || 'development',
  logLevel: process.env.LOG_LEVEL || 'info',
  db: {
    host: process.env.PAYMENT_DB_HOST || process.env.DB_HOST || 'localhost',
    port: parseInt(process.env.PAYMENT_DB_PORT || process.env.DB_PORT || '5432', 10),
    database: process.env.PAYMENT_DB_NAME || 'payments_db',
    user: process.env.PAYMENT_DB_USER || process.env.DB_USER || 'postgres',
    password: process.env.PAYMENT_DB_PASSWORD || process.env.DB_PASSWORD || 'postgres',
    max: 10,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 5000
  }
};
