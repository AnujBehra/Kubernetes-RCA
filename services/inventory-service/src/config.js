'use strict';

require('dotenv').config();

module.exports = {
  serviceName: 'inventory-service',
  port: parseInt(process.env.PORT || process.env.INVENTORY_SERVICE_PORT || '3003', 10),
  nodeEnv: process.env.NODE_ENV || 'development',
  logLevel: process.env.LOG_LEVEL || 'info',
  db: {
    host: process.env.INVENTORY_DB_HOST || process.env.DB_HOST || 'localhost',
    port: parseInt(process.env.INVENTORY_DB_PORT || process.env.DB_PORT || '5432', 10),
    database: process.env.INVENTORY_DB_NAME || 'inventory_db',
    user: process.env.INVENTORY_DB_USER || process.env.DB_USER || 'postgres',
    password: process.env.INVENTORY_DB_PASSWORD || process.env.DB_PASSWORD || 'postgres',
    max: 10,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 5000
  }
};
