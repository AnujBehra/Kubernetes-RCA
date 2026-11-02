'use strict';

const { Pool } = require('pg');
const config = require('./config');
const { isDbFailing, getMetrics, createLogger, AppError } = require('../../../shared/src');

const logger = createLogger('inventory-db');

const pool = new Pool(config.db);

pool.on('error', (err) => {
  logger.error({ err: err.message }, 'Unexpected PostgreSQL pool error');
});

/**
 * Execute a query with DB fault injection check, query timing, and Prometheus metrics.
 */
async function query(text, params = [], operation = 'QUERY', table = 'products') {
  if (isDbFailing()) {
    logger.warn({ fault: 'db_failure', operation, table }, 'Injected Fault: Database query rejected');
    try {
      getMetrics().databaseQueryErrorsTotal.inc({ operation, table });
    } catch (_) {}
    throw new AppError(500, 'Database connection failed: simulated fault', 'DB_CONNECTION_ERROR');
  }

  const startNs = process.hrtime.bigint();
  try {
    const result = await pool.query(text, params);
    const durationSec = Number(process.hrtime.bigint() - startNs) / 1e9;

    try {
      const metrics = getMetrics();
      metrics.databaseQueriesTotal.inc({ operation, table });
      metrics.databaseQueryDurationSeconds.observe({ operation, table }, durationSec);
    } catch (_) {}

    return result;
  } catch (err) {
    try {
      getMetrics().databaseQueryErrorsTotal.inc({ operation, table });
    } catch (_) {}
    logger.error({ err: err.message, query: text }, 'Database query execution failed');
    throw err;
  }
}

/**
 * Obtain a dedicated client for running multi-statement transactions.
 */
async function getClient() {
  if (isDbFailing()) {
    throw new AppError(500, 'Database connection failed: simulated fault', 'DB_CONNECTION_ERROR');
  }
  return pool.connect();
}

/**
 * Initialize schema table for products and reservations.
 */
async function initSchema() {
  const ddl = `
    CREATE EXTENSION IF NOT EXISTS "uuid-ossp";

    CREATE TABLE IF NOT EXISTS products (
      id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
      name VARCHAR(255) NOT NULL,
      sku VARCHAR(100) NOT NULL UNIQUE,
      price NUMERIC(10, 2) NOT NULL DEFAULT 0.00,
      stock_quantity INT NOT NULL DEFAULT 0,
      reserved_quantity INT NOT NULL DEFAULT 0,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS reservations (
      id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
      order_id UUID NOT NULL,
      product_id UUID NOT NULL REFERENCES products(id),
      quantity INT NOT NULL,
      status VARCHAR(50) NOT NULL DEFAULT 'RESERVED',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE INDEX IF NOT EXISTS idx_products_sku ON products(sku);
    CREATE INDEX IF NOT EXISTS idx_reservations_order_id ON reservations(order_id);
  `;
  try {
    await pool.query(ddl);
    logger.info('Inventory database schema initialized successfully');

    // Seed default catalog if empty
    const countCheck = await pool.query('SELECT COUNT(*) FROM products');
    if (parseInt(countCheck.rows[0].count, 10) === 0) {
      const seedSql = `
        INSERT INTO products (id, name, sku, price, stock_quantity, reserved_quantity)
        VALUES
          ('a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11', 'Microservices Architecture Book', 'BOOK-MSA-01', 49.99, 100, 0),
          ('b0eebc99-9c0b-4ef8-bb6d-6bb9bd380a22', 'Observability Engineering Handbook', 'BOOK-OBS-02', 59.99, 50, 0),
          ('c0eebc99-9c0b-4ef8-bb6d-6bb9bd380a33', 'Kubernetes RCA Research Toolkit', 'TOOL-K8S-03', 199.99, 20, 0)
        ON CONFLICT (sku) DO NOTHING;
      `;
      await pool.query(seedSql);
      logger.info('Default seed products inserted into inventory');
    }
  } catch (err) {
    logger.error({ err: err.message }, 'Failed to initialize inventory database schema');
  }
}

async function checkHealth() {
  if (isDbFailing()) {
    return false;
  }
  try {
    await pool.query('SELECT 1');
    return true;
  } catch (err) {
    return false;
  }
}

module.exports = {
  pool,
  query,
  getClient,
  initSchema,
  checkHealth
};
