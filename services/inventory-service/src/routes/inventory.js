'use strict';

const express = require('express');
const { v4: uuidv4 } = require('uuid');
const db = require('../db');
const {
  asyncHandler,
  AppError,
  createLogger,
  getInventoryTimeoutConfig
} = require('../../../../shared/src');

const router = express.Router();
const logger = createLogger('inventory-routes');

// Create a new product
router.post('/products', asyncHandler(async (req, res) => {
  const { name, sku, price, stockQuantity = 0 } = req.body || {};

  if (!name || typeof name !== 'string' || name.trim().length === 0) {
    throw new AppError(400, 'Product name is required', 'INVALID_INPUT');
  }

  if (!sku || typeof sku !== 'string' || sku.trim().length === 0) {
    throw new AppError(400, 'Product SKU is required', 'INVALID_INPUT');
  }

  const numPrice = parseFloat(price);
  if (isNaN(numPrice) || numPrice < 0) {
    throw new AppError(400, 'A valid non-negative price is required', 'INVALID_INPUT');
  }

  const numStock = parseInt(stockQuantity, 10);
  if (isNaN(numStock) || numStock < 0) {
    throw new AppError(400, 'Stock quantity must be a non-negative integer', 'INVALID_INPUT');
  }

  // Check SKU uniqueness
  const existing = await db.query('SELECT id FROM products WHERE sku = $1', [sku.trim().toUpperCase()], 'SELECT', 'products');
  if (existing.rows.length > 0) {
    throw new AppError(409, `Product with SKU ${sku} already exists`, 'SKU_ALREADY_EXISTS');
  }

  const productId = uuidv4();
  const insertSql = `
    INSERT INTO products (id, name, sku, price, stock_quantity, reserved_quantity, created_at, updated_at)
    VALUES ($1, $2, $3, $4, $5, 0, NOW(), NOW())
    RETURNING id, name, sku, price, stock_quantity, reserved_quantity, created_at, updated_at
  `;

  const result = await db.query(insertSql, [productId, name.trim(), sku.trim().toUpperCase(), numPrice, numStock], 'INSERT', 'products');
  const product = result.rows[0];

  logger.info({ productId: product.id, sku: product.sku }, 'Product successfully created in inventory');

  return res.status(201).json({
    success: true,
    data: {
      ...product,
      available_quantity: product.stock_quantity - product.reserved_quantity
    },
    message: 'Product created successfully',
    timestamp: new Date().toISOString()
  });
}));

// List products
router.get('/products', asyncHandler(async (req, res) => {
  const page = Math.max(1, parseInt(req.query.page || '1', 10));
  const limit = Math.min(100, Math.max(1, parseInt(req.query.limit || '20', 10)));
  const offset = (page - 1) * limit;

  const countResult = await db.query('SELECT COUNT(*) FROM products', [], 'SELECT', 'products');
  const total = parseInt(countResult.rows[0].count, 10);

  const query = `
    SELECT id, name, sku, price, stock_quantity, reserved_quantity, created_at, updated_at
    FROM products
    ORDER BY created_at DESC
    LIMIT $1 OFFSET $2
  `;
  const result = await db.query(query, [limit, offset], 'SELECT', 'products');

  const productsWithAvailable = result.rows.map(p => ({
    ...p,
    price: parseFloat(p.price),
    available_quantity: p.stock_quantity - p.reserved_quantity
  }));

  return res.status(200).json({
    success: true,
    data: productsWithAvailable,
    pagination: {
      page,
      limit,
      total,
      totalPages: Math.ceil(total / limit)
    },
    timestamp: new Date().toISOString()
  });
}));

// Retrieve single product
router.get('/products/:id', asyncHandler(async (req, res) => {
  const { id } = req.params;
  const result = await db.query(
    'SELECT id, name, sku, price, stock_quantity, reserved_quantity, created_at, updated_at FROM products WHERE id = $1',
    [id],
    'SELECT',
    'products'
  );

  if (result.rows.length === 0) {
    throw new AppError(404, `Product with id ${id} not found`, 'PRODUCT_NOT_FOUND');
  }

  const product = result.rows[0];
  return res.status(200).json({
    success: true,
    data: {
      ...product,
      price: parseFloat(product.price),
      available_quantity: product.stock_quantity - product.reserved_quantity
    },
    timestamp: new Date().toISOString()
  });
}));

// Update product stock or price
router.patch('/products/:id', asyncHandler(async (req, res) => {
  const { id } = req.params;
  const { price, stockQuantity, name } = req.body || {};

  const existing = await db.query('SELECT id, stock_quantity, reserved_quantity FROM products WHERE id = $1', [id], 'SELECT', 'products');
  if (existing.rows.length === 0) {
    throw new AppError(404, `Product with id ${id} not found`, 'PRODUCT_NOT_FOUND');
  }

  const updates = [];
  const params = [];
  let paramIdx = 1;

  if (price !== undefined) {
    const numPrice = parseFloat(price);
    if (isNaN(numPrice) || numPrice < 0) {
      throw new AppError(400, 'Price must be a valid non-negative number', 'INVALID_INPUT');
    }
    updates.push(`price = $${paramIdx++}`);
    params.push(numPrice);
  }

  if (stockQuantity !== undefined) {
    const numStock = parseInt(stockQuantity, 10);
    if (isNaN(numStock) || numStock < 0) {
      throw new AppError(400, 'Stock quantity must be a non-negative integer', 'INVALID_INPUT');
    }
    updates.push(`stock_quantity = $${paramIdx++}`);
    params.push(numStock);
  }

  if (name && typeof name === 'string' && name.trim().length > 0) {
    updates.push(`name = $${paramIdx++}`);
    params.push(name.trim());
  }

  if (updates.length === 0) {
    throw new AppError(400, 'At least one field (price, stockQuantity, name) must be provided for update', 'INVALID_INPUT');
  }

  updates.push('updated_at = NOW()');
  params.push(id);

  const updateSql = `
    UPDATE products
    SET ${updates.join(', ')}
    WHERE id = $${paramIdx}
    RETURNING id, name, sku, price, stock_quantity, reserved_quantity, created_at, updated_at
  `;

  const result = await db.query(updateSql, params, 'UPDATE', 'products');
  const product = result.rows[0];

  return res.status(200).json({
    success: true,
    data: {
      ...product,
      price: parseFloat(product.price),
      available_quantity: product.stock_quantity - product.reserved_quantity
    },
    message: 'Product updated successfully',
    timestamp: new Date().toISOString()
  });
}));

// Reserve inventory for an order
router.post('/reserve', asyncHandler(async (req, res) => {
  const { orderId, items } = req.body || {};

  if (!orderId) {
    throw new AppError(400, 'orderId is required for inventory reservation', 'INVALID_INPUT');
  }

  if (!items || !Array.isArray(items) || items.length === 0) {
    throw new AppError(400, 'items array with at least one product is required', 'INVALID_INPUT');
  }

  // Fault Injection: Check if Inventory Service Timeout fault is triggered
  const timeoutCfg = getInventoryTimeoutConfig();
  if (timeoutCfg.active) {
    logger.warn({ fault: 'inventory_timeout', timeoutMs: timeoutCfg.timeoutMs, orderId }, 'Injected Fault: Simulating inventory hang / timeout');
    // Hang the response for the configured duration
    await new Promise(resolve => setTimeout(resolve, timeoutCfg.timeoutMs));
    throw new AppError(504, `Simulated inventory service timeout after ${timeoutCfg.timeoutMs}ms`, 'INVENTORY_TIMEOUT_FAULT');
  }

  const client = await db.getClient();
  try {
    await client.query('BEGIN');

    const reservationDetails = [];

    for (const item of items) {
      const { productId, quantity } = item;
      const requestedQty = parseInt(quantity, 10);

      if (!productId || isNaN(requestedQty) || requestedQty <= 0) {
        throw new AppError(400, 'Each item must have a valid productId and positive quantity', 'INVALID_INPUT');
      }

      // Lock row FOR UPDATE to avoid race conditions
      const prodResult = await client.query(
        'SELECT id, name, sku, price, stock_quantity, reserved_quantity FROM products WHERE id = $1 FOR UPDATE',
        [productId]
      );

      if (prodResult.rows.length === 0) {
        throw new AppError(404, `Product ${productId} not found in inventory`, 'PRODUCT_NOT_FOUND', { productId });
      }

      const product = prodResult.rows[0];
      const available = product.stock_quantity - product.reserved_quantity;

      if (available < requestedQty) {
        logger.warn({
          orderId,
          productId,
          available,
          requestedQty
        }, 'Insufficient stock for product reservation');
        throw new AppError(409, `Insufficient stock for product ${product.name} (SKU: ${product.sku}). Available: ${available}, Requested: ${requestedQty}`, 'INSUFFICIENT_STOCK', {
          productId,
          sku: product.sku,
          available,
          requested: requestedQty
        });
      }

      // Increment reserved quantity
      await client.query(
        'UPDATE products SET reserved_quantity = reserved_quantity + $1, updated_at = NOW() WHERE id = $2',
        [requestedQty, productId]
      );

      // Record reservation
      const resId = uuidv4();
      await client.query(
        'INSERT INTO reservations (id, order_id, product_id, quantity, status, created_at) VALUES ($1, $2, $3, $4, $5, NOW())',
        [resId, orderId, productId, requestedQty, 'RESERVED']
      );

      reservationDetails.push({
        reservationId: resId,
        productId,
        quantity: requestedQty,
        unitPrice: parseFloat(product.price)
      });
    }

    await client.query('COMMIT');

    logger.info({ orderId, reservedCount: reservationDetails.length }, 'Inventory reserved successfully');

    return res.status(200).json({
      success: true,
      message: 'Inventory reserved successfully',
      data: {
        orderId,
        reservations: reservationDetails
      },
      timestamp: new Date().toISOString()
    });
  } catch (err) {
    await client.query('ROLLBACK');
    logger.error({ orderId, err: err.message }, 'Failed to reserve inventory');
    throw err;
  } finally {
    client.release();
  }
}));

// Release / rollback inventory reservation (compensation action)
router.post('/release', asyncHandler(async (req, res) => {
  const { orderId } = req.body || {};

  if (!orderId) {
    throw new AppError(400, 'orderId is required to release inventory reservation', 'INVALID_INPUT');
  }

  const client = await db.getClient();
  try {
    await client.query('BEGIN');

    const resResult = await client.query(
      "SELECT id, product_id, quantity FROM reservations WHERE order_id = $1 AND status = 'RESERVED'",
      [orderId]
    );

    if (resResult.rows.length === 0) {
      await client.query('COMMIT');
      return res.status(200).json({
        success: true,
        message: 'No active reservations found to release for this order',
        orderId,
        timestamp: new Date().toISOString()
      });
    }

    for (const row of resResult.rows) {
      await client.query(
        'UPDATE products SET reserved_quantity = GREATEST(0, reserved_quantity - $1), updated_at = NOW() WHERE id = $2',
        [row.quantity, row.product_id]
      );
    }

    await client.query(
      "UPDATE reservations SET status = 'RELEASED' WHERE order_id = $1 AND status = 'RESERVED'",
      [orderId]
    );

    await client.query('COMMIT');

    logger.info({ orderId, releasedCount: resResult.rows.length }, 'Inventory reservations released successfully');

    return res.status(200).json({
      success: true,
      message: 'Inventory reservation successfully rolled back',
      orderId,
      releasedItemsCount: resResult.rows.length,
      timestamp: new Date().toISOString()
    });
  } catch (err) {
    await client.query('ROLLBACK');
    logger.error({ orderId, err: err.message }, 'Failed to release inventory reservation');
    throw err;
  } finally {
    client.release();
  }
}));

module.exports = router;
