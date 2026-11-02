'use strict';

const express = require('express');
const { v4: uuidv4 } = require('uuid');
const db = require('../db');
const {
  asyncHandler,
  AppError,
  createLogger,
  isPaymentFailing
} = require('../../../../shared/src');

const router = express.Router();
const logger = createLogger('payment-routes');

// Process a simulated payment
router.post('/', asyncHandler(async (req, res) => {
  const { orderId, amount, currency = 'USD' } = req.body || {};

  if (!orderId) {
    throw new AppError(400, 'orderId is required for payment processing', 'INVALID_INPUT');
  }

  const numAmount = parseFloat(amount);
  if (isNaN(numAmount) || numAmount <= 0) {
    throw new AppError(400, 'A valid positive amount is required', 'INVALID_INPUT');
  }

  const paymentId = uuidv4();
  const txRef = `TX-${Date.now()}-${Math.floor(Math.random() * 10000)}`;

  // Fault Injection: Check if payment failure fault is active
  const paymentFaultActive = isPaymentFailing();

  if (paymentFaultActive) {
    const failureReason = 'Transaction declined: payment gateway simulated failure';
    logger.warn({
      orderId,
      amount: numAmount,
      fault: 'payment_failure'
    }, 'Injected Fault: Payment processing failed');

    const failedInsert = `
      INSERT INTO payments (id, order_id, amount, currency, status, failure_reason, transaction_reference, created_at, updated_at)
      VALUES ($1, $2, $3, $4, 'FAILED', $5, $6, NOW(), NOW())
      RETURNING id, order_id, amount, currency, status, failure_reason, transaction_reference, created_at
    `;
    const result = await db.query(failedInsert, [paymentId, orderId, numAmount, currency.toUpperCase(), failureReason, txRef], 'INSERT', 'payments');

    return res.status(402).json({
      success: false,
      error: 'PAYMENT_FAILED',
      message: failureReason,
      data: {
        ...result.rows[0],
        amount: parseFloat(result.rows[0].amount)
      },
      timestamp: new Date().toISOString()
    });
  }

  // Normal successful payment processing
  const successInsert = `
    INSERT INTO payments (id, order_id, amount, currency, status, failure_reason, transaction_reference, created_at, updated_at)
    VALUES ($1, $2, $3, $4, 'SUCCESS', NULL, $5, NOW(), NOW())
    RETURNING id, order_id, amount, currency, status, transaction_reference, created_at
  `;
  const result = await db.query(successInsert, [paymentId, orderId, numAmount, currency.toUpperCase(), txRef], 'INSERT', 'payments');
  const payment = result.rows[0];

  logger.info({
    paymentId: payment.id,
    orderId,
    amount: numAmount,
    txRef
  }, 'Payment processed successfully');

  return res.status(201).json({
    success: true,
    message: 'Payment processed successfully',
    data: {
      ...payment,
      amount: parseFloat(payment.amount)
    },
    timestamp: new Date().toISOString()
  });
}));

// Retrieve payment by ID
router.get('/:id', asyncHandler(async (req, res) => {
  const { id } = req.params;
  const result = await db.query('SELECT * FROM payments WHERE id = $1', [id], 'SELECT', 'payments');

  if (result.rows.length === 0) {
    throw new AppError(404, `Payment with id ${id} not found`, 'PAYMENT_NOT_FOUND');
  }

  const payment = result.rows[0];
  return res.status(200).json({
    success: true,
    data: {
      ...payment,
      amount: parseFloat(payment.amount)
    },
    timestamp: new Date().toISOString()
  });
}));

// Retrieve payment by Order ID
router.get('/order/:orderId', asyncHandler(async (req, res) => {
  const { orderId } = req.params;
  const result = await db.query('SELECT * FROM payments WHERE order_id = $1 ORDER BY created_at DESC', [orderId], 'SELECT', 'payments');

  if (result.rows.length === 0) {
    throw new AppError(404, `No payment found for order ${orderId}`, 'PAYMENT_NOT_FOUND');
  }

  const payments = result.rows.map(p => ({
    ...p,
    amount: parseFloat(p.amount)
  }));

  return res.status(200).json({
    success: true,
    data: payments,
    timestamp: new Date().toISOString()
  });
}));

module.exports = router;
