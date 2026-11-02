'use strict';

const { Pool } = require('pg');
const config = require('./config');
const { isDbFailing, getMetrics, createLogger, AppError } = require('../../../shared/src');

const logger = createLogger('user-db');

const pool = new Pool(config.db);

pool.on('error', (err) => {
  logger.error({ err: err.message }, 'Unexpected PostgreSQL pool error');
});

/**
 * Execute a query with DB fault injection check, query timing, and Prometheus metrics.
 * @param {string} text - SQL statement
 * @param {Array} params - Parameters
 * @param {string} operation - e.g. 'SELECT', 'INSERT', 'UPDATE'
 * @param {string} table - e.g. 'users'
 */
async function query(text, params = [], operation = 'QUERY', table = 'users') {
  // Fault Injection: Simulate DB failure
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
 * Initialize schema table for users.
 */
async function initSchema() {
  const ddl = `
    CREATE EXTENSION IF NOT EXISTS "uuid-ossp";
    CREATE TABLE IF NOT EXISTS users (
      id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
      email VARCHAR(255) NOT NULL UNIQUE,
      name VARCHAR(255) NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_users_email ON users(email);
  `;
  try {
    await pool.query(ddl);
    logger.info('User database schema initialized successfully');
  } catch (err) {
    logger.error({ err: err.message }, 'Failed to initialize database schema');
    // Don't crash immediately in dev so app can start before DB is up if needed
  }
}

/**
 * Ping database for readiness probe.
 */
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
  initSchema,
  checkHealth
};
