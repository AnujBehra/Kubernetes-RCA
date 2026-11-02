'use strict';

const express = require('express');
const { v4: uuidv4 } = require('uuid');
const db = require('../db');
const userClient = require('../clients/userClient');
const inventoryClient = require('../clients/inventoryClient');
const paymentClient = require('../clients/paymentClient');
const { asyncHandler, AppError, createLogger } = require('../../../../shared/src');

const router = express.Router();
const logger = createLogger('order-routes');

// Create order - complete orchestrated workflow
router.post('/', asyncHandler(async (req, res) => {
  const { userId, items } = req.body || {};
  const requestId = req.requestId;

  if (!userId) {
    throw new AppError(400, 'userId is required to create an order', 'INVALID_INPUT');
  }

  if (!items || !Array.isArray(items) || items.length === 0) {
    throw new AppError(400, 'items array with at least one product is required', 'INVALID_INPUT');
  }

  // STEP 1: Validate user exists
  logger.info({ userId, requestId }, 'Step 1: Validating user with User Service');
  const user = await userClient.getUser(userId, requestId);
  logger.info({ userId, userName: user.name }, 'User verified');

  // STEP 2: Fetch product details and calculate total amount
  logger.info({ itemCount: items.length, requestId }, 'Step 2: Checking products with Inventory Service');
  let totalAmount = 0;
  const itemsWithPricing = [];

  for (const item of items) {
    const qty = parseInt(item.quantity, 10);
    if (!item.productId || isNaN(qty) || qty <= 0) {
      throw new AppError(400, 'Each item must have a valid productId and positive quantity', 'INVALID_INPUT');
    }

    const product = await inventoryClient.getProduct(item.productId, requestId);
    const unitPrice = parseFloat(product.price);
    totalAmount += (unitPrice * qty);

    itemsWithPricing.push({
      productId: item.productId,
      quantity: qty,
      unitPrice,
      productName: product.name
    });
  }

  // Round total amount to 2 decimal places
  totalAmount = Math.round(totalAmount * 100) / 100;

  // STEP 3: Create initial order record (PENDING) in PostgreSQL
  const orderId = uuidv4();
  logger.info({ orderId, userId, totalAmount }, 'Step 3: Creating pending order in database');

  await db.query(
    'INSERT INTO orders (id, user_id, status, total_amount, created_at, updated_at) VALUES ($1, $2, $3, $4, NOW(), NOW())',
    [orderId, userId, 'PENDING', totalAmount],
    'INSERT',
    'orders'
  );

  for (const it of itemsWithPricing) {
    await db.query(
      'INSERT INTO order_items (id, order_id, product_id, quantity, unit_price, created_at) VALUES ($1, $2, $3, $4, $5, NOW())',
      [uuidv4(), orderId, it.productId, it.quantity, it.unitPrice],
      'INSERT',
      'order_items'
    );
  }

  // STEP 4: Reserve inventory
  let inventoryReserved = false;
  try {
    logger.info({ orderId }, 'Step 4: Reserving inventory');
    await inventoryClient.reserveInventory(orderId, itemsWithPricing, requestId);
    inventoryReserved = true;
    await db.query('UPDATE orders SET status = $1, updated_at = NOW() WHERE id = $2', ['INVENTORY_RESERVED', orderId], 'UPDATE', 'orders');
  } catch (err) {
    logger.error({ orderId, err: err.message }, 'Step 4 FAILED: Inventory reservation failed');
    await db.query('UPDATE orders SET status = $1, updated_at = NOW() WHERE id = $2', ['INVENTORY_FAILED', orderId], 'UPDATE', 'orders');
    throw err;
  }

  // STEP 5: Process payment
  let paymentResult = null;
  try {
    logger.info({ orderId, totalAmount }, 'Step 5: Calling Payment Service');
    paymentResult = await paymentClient.processPayment({ orderId, amount: totalAmount }, requestId);
  } catch (err) {
    logger.error({ orderId, err: err.message }, 'Step 5 FAILED: Payment processing failed');

    // Update order status to PAYMENT_FAILED
    await db.query('UPDATE orders SET status = $1, updated_at = NOW() WHERE id = $2', ['PAYMENT_FAILED', orderId], 'UPDATE', 'orders');

    // Compensating transaction: Release reserved inventory
    if (inventoryReserved) {
      logger.info({ orderId }, 'Executing compensating rollback: Releasing inventory');
      await inventoryClient.releaseInventory(orderId, requestId);
    }

    throw err;
  }

  // STEP 6: Confirm order
  await db.query('UPDATE orders SET status = $1, updated_at = NOW() WHERE id = $2', ['CONFIRMED', orderId], 'UPDATE', 'orders');
  logger.info({ orderId, status: 'CONFIRMED' }, 'Step 6: Order successfully confirmed');

  return res.status(201).json({
    success: true,
    message: 'Order created and confirmed successfully',
    data: {
      orderId,
      userId,
      status: 'CONFIRMED',
      totalAmount,
      items: itemsWithPricing,
      payment: paymentResult,
      createdAt: new Date().toISOString()
    },
    timestamp: new Date().toISOString()
  });
}));

// List orders with pagination
router.get('/', asyncHandler(async (req, res) => {
  const page = Math.max(1, parseInt(req.query.page || '1', 10));
  const limit = Math.min(100, Math.max(1, parseInt(req.query.limit || '20', 10)));
  const offset = (page - 1) * limit;
  const userId = req.query.userId;

  let countSql = 'SELECT COUNT(*) FROM orders';
  let selectSql = 'SELECT id, user_id, status, total_amount, created_at, updated_at FROM orders';
  const params = [];

  if (userId) {
    countSql += ' WHERE user_id = $1';
    selectSql += ' WHERE user_id = $1';
    params.push(userId);
  }

  const countResult = await db.query(countSql, params, 'SELECT', 'orders');
  const total = parseInt(countResult.rows[0].count, 10);

  selectSql += ` ORDER BY created_at DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`;
  const result = await db.query(selectSql, [...params, limit, offset], 'SELECT', 'orders');

  const orders = result.rows.map(o => ({
    ...o,
    total_amount: parseFloat(o.total_amount)
  }));

  return res.status(200).json({
    success: true,
    data: orders,
    pagination: {
      page,
      limit,
      total,
      totalPages: Math.ceil(total / limit)
    },
    timestamp: new Date().toISOString()
  });
}));

// Retrieve single order with its items
router.get('/:id', asyncHandler(async (req, res) => {
  const { id } = req.params;

  const orderResult = await db.query('SELECT * FROM orders WHERE id = $1', [id], 'SELECT', 'orders');
  if (orderResult.rows.length === 0) {
    throw new AppError(404, `Order with id ${id} not found`, 'ORDER_NOT_FOUND');
  }

  const order = orderResult.rows[0];
  const itemsResult = await db.query(
    'SELECT id, product_id, quantity, unit_price FROM order_items WHERE order_id = $1',
    [id],
    'SELECT',
    'order_items'
  );

  return res.status(200).json({
    success: true,
    data: {
      ...order,
      total_amount: parseFloat(order.total_amount),
      items: itemsResult.rows.map(i => ({
        ...i,
        unit_price: parseFloat(i.unit_price)
      }))
    },
    timestamp: new Date().toISOString()
  });
}));

// Cancel order
router.patch('/:id/cancel', asyncHandler(async (req, res) => {
  const { id } = req.params;

  const orderResult = await db.query('SELECT * FROM orders WHERE id = $1', [id], 'SELECT', 'orders');
  if (orderResult.rows.length === 0) {
    throw new AppError(404, `Order with id ${id} not found`, 'ORDER_NOT_FOUND');
  }

  const order = orderResult.rows[0];
  if (order.status === 'CANCELLED') {
    return res.status(200).json({ success: true, message: 'Order is already cancelled', data: order });
  }

  await db.query('UPDATE orders SET status = $1, updated_at = NOW() WHERE id = $2', ['CANCELLED', id], 'UPDATE', 'orders');

  // If inventory was reserved, release it
  if (order.status === 'INVENTORY_RESERVED' || order.status === 'CONFIRMED') {
    await inventoryClient.releaseInventory(id, req.requestId);
  }

  return res.status(200).json({
    success: true,
    message: 'Order cancelled successfully',
    data: {
      ...order,
      status: 'CANCELLED'
    },
    timestamp: new Date().toISOString()
  });
}));

module.exports = router;
