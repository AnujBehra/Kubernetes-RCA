'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { AppError, errorHandler } = require('../shared/src');

test('Order Workflow - Request Validation Logic', () => {
  function validateOrder(body) {
    if (!body || !body.userId) {
      throw new AppError(400, 'userId is required', 'INVALID_INPUT');
    }
    if (!body.items || !Array.isArray(body.items) || body.items.length === 0) {
      throw new AppError(400, 'items array with at least one product is required', 'INVALID_INPUT');
    }
    return true;
  }

  assert.throws(() => validateOrder({}), /userId is required/);
  assert.throws(() => validateOrder({ userId: 'u1', items: [] }), /items array/);
  assert.ok(validateOrder({ userId: 'u1', items: [{ productId: 'p1', quantity: 2 }] }));
});

test('Order Workflow - Pricing and Total Amount Calculation', () => {
  const items = [
    { productId: 'p1', quantity: 2, unitPrice: 45.00 },
    { productId: 'p2', quantity: 1, unitPrice: 1250.50 }
  ];

  const total = items.reduce((sum, item) => sum + (item.quantity * item.unitPrice), 0);
  const rounded = Math.round(total * 100) / 100;

  assert.strictEqual(rounded, 1340.50);
});

test('Order Workflow - Inventory Reservation Availability Check', () => {
  const product = {
    id: 'prod-123',
    name: 'Research HW Kit',
    stock_quantity: 10,
    reserved_quantity: 8
  };

  const available = product.stock_quantity - product.reserved_quantity;
  assert.strictEqual(available, 2);

  const requestedQty = 3;
  const isAvailable = available >= requestedQty;
  assert.strictEqual(isAvailable, false, 'Stock should be insufficient when requested exceeds available');
});

test('Order Workflow - Error Handling Middleware Serialization', () => {
  const err = new AppError(402, 'Payment card was declined', 'PAYMENT_FAILED', { orderId: 'ord-999' });
  const req = { requestId: 'req-123', headers: {} };
  let statusSent = 0;
  let jsonSent = null;

  const res = {
    status(code) { statusSent = code; return res; },
    json(data) { jsonSent = data; return res; }
  };

  errorHandler(err, req, res, () => {});

  assert.strictEqual(statusSent, 402);
  assert.strictEqual(jsonSent.success, false);
  assert.strictEqual(jsonSent.error, 'PAYMENT_FAILED');
  assert.strictEqual(jsonSent.message, 'Payment card was declined');
  assert.deepStrictEqual(jsonSent.details, { orderId: 'ord-999' });
  assert.strictEqual(jsonSent.requestId, 'req-123');
  assert.ok(jsonSent.timestamp);
});
