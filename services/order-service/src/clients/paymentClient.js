'use strict';

const config = require('../config');
const { createHttpClient, AppError, createLogger } = require('../../../../shared/src');

const logger = createLogger('payment-client');

const client = createHttpClient({
  baseURL: config.services.payment,
  targetService: 'payment-service',
  timeout: 5000
});

/**
 * Call Payment Service to process transaction.
 */
async function processPayment(paymentData, requestId) {
  try {
    const response = await client.post('/payments', paymentData, { requestId });
    return response.data.data;
  } catch (err) {
    if (err.response) {
      const errData = err.response.data || {};
      logger.warn({ orderId: paymentData.orderId, status: err.response.status, errData }, 'Payment declined or failed');
      throw new AppError(
        err.response.status,
        errData.message || 'Payment processing failed',
        errData.error || 'PAYMENT_FAILED',
        errData.data
      );
    }
    if (err.code === 'ECONNABORTED' || err.message.includes('timeout')) {
      logger.error({ orderId: paymentData.orderId }, 'Payment Service request timed out');
      throw new AppError(504, 'Payment Service request timed out', 'PAYMENT_TIMEOUT');
    }
    logger.error({ orderId: paymentData.orderId, err: err.message }, 'Payment Service communication error');
    throw new AppError(502, `Payment Service error: ${err.message}`, 'DOWNSTREAM_PAYMENT_ERROR');
  }
}

module.exports = {
  processPayment
};
