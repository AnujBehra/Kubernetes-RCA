'use strict';

const { createLogger } = require('./logger');
const logger = createLogger('fault-injector');

// Memory leak storage container (persists across requests when memory leak fault is active)
const leakedMemory = [];

// In-memory dynamic fault state, initialized from environment variables
const state = {
  highCpu: process.env.FAULT_HIGH_CPU === 'true',
  highCpuDurationMs: parseInt(process.env.FAULT_HIGH_CPU_DURATION_MS || '500', 10),

  highMemory: process.env.FAULT_HIGH_MEMORY === 'true',
  highMemoryMb: parseInt(process.env.FAULT_HIGH_MEMORY_MB || '100', 10),

  memoryLeak: process.env.FAULT_MEMORY_LEAK === 'true',
  memoryLeakChunkMb: parseInt(process.env.FAULT_MEMORY_LEAK_CHUNK_MB || '2', 10),

  latency: process.env.FAULT_LATENCY === 'true',
  latencyMs: parseInt(process.env.FAULT_LATENCY_MS || '1500', 10),
  latencyJitterMs: parseInt(process.env.FAULT_LATENCY_JITTER_MS || '300', 10),

  errorRate: parseFloat(process.env.FAULT_ERROR_RATE || '0.0'),
  dbFailure: process.env.FAULT_DB_FAILURE === 'true',
  serviceDown: process.env.FAULT_SERVICE_DOWN === 'true',

  paymentFail: process.env.FAULT_PAYMENT_FAIL === 'true',
  paymentFailureRate: parseFloat(process.env.FAULT_PAYMENT_FAILURE_RATE || '0.0'),

  inventoryTimeout: process.env.FAULT_INVENTORY_TIMEOUT === 'true',
  inventoryTimeoutMs: parseInt(process.env.FAULT_INVENTORY_TIMEOUT_MS || '15000', 10)
};

/**
 * Burn CPU cycles synchronously for the specified duration.
 * @param {number} ms 
 */
function burnCpu(ms) {
  const targetEnd = Date.now() + ms;
  let count = 0;
  while (Date.now() < targetEnd) {
    count += Math.sqrt(Math.random() * 100000);
  }
  return count;
}

/**
 * Express middleware to inject configured faults into incoming requests.
 */
function faultMiddleware(req, res, next) {
  // Never inject faults into internal health or metrics endpoints
  if (req.path === '/health' || req.path === '/ready' || req.path === '/metrics' || req.path.startsWith('/api/faults')) {
    return next();
  }

  // 1. Service Unavailability Fault (HTTP 503)
  if (state.serviceDown) {
    logger.warn({ fault: 'service_down', path: req.path }, 'Injected Fault: Service is unavailable (503)');
    return res.status(503).json({
      success: false,
      error: 'Service Unavailable',
      message: 'Injected fault: Service has been marked down for testing',
      timestamp: new Date().toISOString()
    });
  }

  // 2. Random HTTP 500 Internal Server Errors
  if (state.errorRate > 0 && Math.random() < state.errorRate) {
    logger.warn({ fault: 'random_error', errorRate: state.errorRate, path: req.path }, 'Injected Fault: Random 500 error triggered');
    return res.status(500).json({
      success: false,
      error: 'Internal Server Error',
      message: 'Injected fault: Random server failure simulated',
      timestamp: new Date().toISOString()
    });
  }

  // 3. High Memory Allocation Fault (Temporary spike)
  if (state.highMemory) {
    try {
      logger.warn({ fault: 'high_memory', mb: state.highMemoryMb }, 'Injected Fault: Allocating spike memory buffer');
      const tempBuf = Buffer.alloc(state.highMemoryMb * 1024 * 1024, 0xaa);
      // Keep in memory for 3.5s so metrics scrapes observe the spike
      setTimeout(() => {
        if (tempBuf) tempBuf.fill(0);
      }, 3500);
    } catch (err) {
      logger.error({ err }, 'Failed to allocate high memory buffer');
    }
  }

  // 4. Memory Leak Simulation (Permanent heap accumulation)
  if (state.memoryLeak) {
    try {
      logger.warn({ fault: 'memory_leak', chunkMb: state.memoryLeakChunkMb, totalChunks: leakedMemory.length + 1 }, 'Injected Fault: Leaking memory buffer');
      const leak = Buffer.alloc(state.memoryLeakChunkMb * 1024 * 1024, 0xbb);
      leakedMemory.push(leak);
    } catch (err) {
      logger.error({ err }, 'Out of memory during memory leak injection');
    }
  }

  // 5. High CPU Consumption Fault
  if (state.highCpu) {
    logger.warn({ fault: 'high_cpu', durationMs: state.highCpuDurationMs }, 'Injected Fault: Burning CPU cycles');
    burnCpu(state.highCpuDurationMs);
  }

  // 6. Artificial Latency Fault
  if (state.latency) {
    const jitter = state.latencyJitterMs > 0 ? (Math.random() * state.latencyJitterMs) : 0;
    const totalDelay = Math.round(state.latencyMs + jitter);
    logger.warn({ fault: 'latency', delayMs: totalDelay }, 'Injected Fault: Injecting artificial latency');
    return setTimeout(() => next(), totalDelay);
  }

  next();
}

/**
 * Check if Database connection failure fault is currently active.
 * Used by DB access layers to simulate connection/query failure.
 */
function isDbFailing() {
  return state.dbFailure;
}

/**
 * Check if Payment failure fault is currently active.
 * Used by Payment service to simulate failed transactions.
 */
function isPaymentFailing() {
  if (state.paymentFail) return true;
  if (state.paymentFailureRate > 0 && Math.random() < state.paymentFailureRate) return true;
  return false;
}

/**
 * Check if Inventory timeout fault is currently active.
 * Used by Inventory service to simulate downstream hang/timeout.
 */
function getInventoryTimeoutConfig() {
  return {
    active: state.inventoryTimeout,
    timeoutMs: state.inventoryTimeoutMs
  };
}

/**
 * Retrieve current fault injection settings.
 */
function getFaultStatus() {
  return {
    ...state,
    leakedMemoryChunks: leakedMemory.length,
    leakedMemoryMb: (leakedMemory.length * state.memoryLeakChunkMb)
  };
}

/**
 * Dynamically update fault injection settings (protected via admin token).
 * @param {Object} updates 
 */
function updateFaultStatus(updates) {
  Object.keys(updates).forEach((key) => {
    if (Object.prototype.hasOwnProperty.call(state, key)) {
      state[key] = updates[key];
    }
  });

  if (updates.clearMemoryLeak === true) {
    leakedMemory.length = 0;
    if (global.gc) {
      global.gc();
    }
  }

  logger.info({ updatedState: state }, 'Fault injection configuration dynamically updated');
  return getFaultStatus();
}

module.exports = {
  faultMiddleware,
  isDbFailing,
  isPaymentFailing,
  getInventoryTimeoutConfig,
  getFaultStatus,
  updateFaultStatus
};
