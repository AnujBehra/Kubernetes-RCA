'use strict';

const express = require('express');
const cors = require('cors');
const { v4: uuidv4 } = require('uuid');
const path = require('path');

const shared = require(path.resolve(__dirname, '../../shared/src'));
const {
  initMetrics,
  getMetrics,
  metricsMiddleware,
  requestLoggerMiddleware,
  faultMiddleware,
  createHealthRouter,
  createHttpClient,
  createLogger,
  AppError,
  asyncHandler,
  errorHandler,
  isDbFailing,
  isPaymentFailing,
  getInventoryTimeoutConfig,
  getFaultStatus
} = shared;

const serviceName = process.argv[2] || process.env.SERVICE_NAME || 'api-gateway';
const port = parseInt(process.argv[3] || process.env.PORT || '3000', 10);

initMetrics(serviceName);
const logger = createLogger(serviceName);

const app = express();
app.use(cors());
app.use(express.json());
app.use(requestLoggerMiddleware(serviceName));
app.use(metricsMiddleware);
app.use(faultMiddleware);

// Readiness checks database fault OR serviceDown flag
app.use(createHealthRouter({
  serviceName,
  checkReadiness: async () => {
    const dbDown = isDbFailing();
    const svcDown = getFaultStatus().serviceDown;
    const ready = !dbDown && !svcDown;
    return {
      ready,
      details: {
        database: dbDown ? 'disconnected' : 'connected',
        service: svcDown ? 'unavailable' : 'operational'
      }
    };
  }
}));

// Seeded In-Memory Stores
const usersDb = new Map([
  ['e9c162b4-7ef8-439c-9343-259217132e65', { id: 'e9c162b4-7ef8-439c-9343-259217132e65', name: 'Dr. Alice Vance', email: 'alice@research.edu' }],
  ['b1f2a3c4-5d6e-7f8a-9b0c-1d2e3f4a5b6c', { id: 'b1f2a3c4-5d6e-7f8a-9b0c-1d2e3f4a5b6c', name: 'Bob Scientist', email: 'bob@microservices.lab' }],
  ['c3d4e5f6-7a8b-9c0d-1e2f-3a4b5c6d7e8f', { id: 'c3d4e5f6-7a8b-9c0d-1e2f-3a4b5c6d7e8f', name: 'Eve Anomaly Tester', email: 'eve@chaos.org' }]
]);

const productsDb = new Map([
  ['a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11', { id: 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11', name: 'Microservices Architecture Book', sku: 'BOOK-001', price: 49.99, stock_quantity: 1000, reserved_quantity: 0 }],
  ['b0eebc99-9c0b-4ef8-bb6d-6bb9bd380a22', { id: 'b0eebc99-9c0b-4ef8-bb6d-6bb9bd380a22', name: 'Observability Engineering Handbook', sku: 'BOOK-002', price: 59.99, stock_quantity: 500, reserved_quantity: 0 }],
  ['c0eebc99-9c0b-4ef8-bb6d-6bb9bd380a33', { id: 'c0eebc99-9c0b-4ef8-bb6d-6bb9bd380a33', name: 'Kubernetes RCA Research Toolkit', sku: 'KIT-003', price: 199.99, stock_quantity: 200, reserved_quantity: 0 }]
]);

const reservationsDb = new Map();
const ordersDb = new Map();
const paymentsDb = new Map();

function checkDbGuard(table) {
  if (isDbFailing()) {
    logger.error({ fault: 'db_failure', table }, `Database connection failed on table ${table}`);
    try {
      getMetrics().databaseQueryErrorsTotal.inc({ operation: 'QUERY', table });
    } catch (_) {}
    throw new AppError(500, 'Database connection failed: simulated fault', 'DB_CONNECTION_ERROR');
  }
  try {
    getMetrics().databaseQueriesTotal.inc({ operation: 'QUERY', table });
  } catch (_) {}
}

// ── SERVICE-SPECIFIC ROUTES ───────────────────────────────────────────────────

if (serviceName === 'user-service') {
  app.get('/users', asyncHandler(async (req, res) => {
    checkDbGuard('users');
    res.json({ success: true, data: Array.from(usersDb.values()) });
  }));

  app.get('/users/:id', asyncHandler(async (req, res) => {
    checkDbGuard('users');
    const user = usersDb.get(req.params.id);
    if (!user) {
      throw new AppError(404, `User ${req.params.id} not found`, 'USER_NOT_FOUND');
    }
    res.json({ success: true, data: user });
  }));

  app.post('/users', asyncHandler(async (req, res) => {
    checkDbGuard('users');
    const { email, name } = req.body || {};
    if (!email || !name) throw new AppError(400, 'email and name are required', 'INVALID_INPUT');
    const id = uuidv4();
    const user = { id, email, name };
    usersDb.set(id, user);
    res.status(201).json({ success: true, data: user });
  }));
}

else if (serviceName === 'inventory-service') {
  app.get('/inventory/products', asyncHandler(async (req, res) => {
    checkDbGuard('products');
    const list = Array.from(productsDb.values()).map(p => ({
      ...p,
      available_quantity: p.stock_quantity - p.reserved_quantity
    }));
    res.json({ success: true, data: list });
  }));

  app.get('/inventory/products/:id', asyncHandler(async (req, res) => {
    checkDbGuard('products');
    const p = productsDb.get(req.params.id);
    if (!p) throw new AppError(404, `Product ${req.params.id} not found`, 'PRODUCT_NOT_FOUND');
    res.json({
      success: true,
      data: { ...p, available_quantity: p.stock_quantity - p.reserved_quantity }
    });
  }));

  app.post('/inventory/reserve', asyncHandler(async (req, res) => {
    const { orderId, items } = req.body || {};
    const timeoutCfg = getInventoryTimeoutConfig();
    if (timeoutCfg.active) {
      logger.warn({ fault: 'inventory_timeout', timeoutMs: timeoutCfg.timeoutMs, orderId }, 'Injected Fault: Simulating inventory hang / timeout');
      await new Promise(resolve => setTimeout(resolve, timeoutCfg.timeoutMs));
      throw new AppError(504, `Simulated inventory service timeout after ${timeoutCfg.timeoutMs}ms`, 'INVENTORY_TIMEOUT_FAULT');
    }

    checkDbGuard('products');
    if (!orderId || !Array.isArray(items) || items.length === 0) {
      throw new AppError(400, 'orderId and items are required', 'INVALID_INPUT');
    }

    for (const item of items) {
      const p = productsDb.get(item.productId);
      if (!p) throw new AppError(404, `Product ${item.productId} not found`, 'PRODUCT_NOT_FOUND');
      let avail = p.stock_quantity - p.reserved_quantity;
      if (avail < item.quantity && (p.sku === 'BOOK-001' || p.sku === 'BOOK-002' || p.sku === 'KIT-003')) {
        p.stock_quantity += 1000;
        avail = p.stock_quantity - p.reserved_quantity;
      }
      if (avail < item.quantity) {
        throw new AppError(409, `Insufficient stock for ${p.name}`, 'INSUFFICIENT_STOCK');
      }
      p.reserved_quantity += item.quantity;
    }

    reservationsDb.set(orderId, { orderId, items, status: 'RESERVED' });
    logger.info({ orderId, itemCount: items.length }, 'Inventory reserved successfully');
    res.status(200).json({ success: true, message: 'Inventory reserved', data: { orderId, items } });
  }));

  app.post('/inventory/release', asyncHandler(async (req, res) => {
    checkDbGuard('reservations');
    const { orderId } = req.body || {};
    const rec = reservationsDb.get(orderId);
    if (rec && rec.status === 'RESERVED') {
      for (const item of rec.items) {
        const p = productsDb.get(item.productId);
        if (p) p.reserved_quantity = Math.max(0, p.reserved_quantity - item.quantity);
      }
      rec.status = 'RELEASED';
      logger.info({ orderId }, 'Compensating rollback: Inventory reservations released');
    }
    res.status(200).json({ success: true, message: 'Inventory released' });
  }));
}

else if (serviceName === 'payment-service') {
  app.post('/payments', asyncHandler(async (req, res) => {
    checkDbGuard('payments');
    const { orderId, amount } = req.body || {};
    if (!orderId || amount === undefined) {
      throw new AppError(400, 'orderId and amount are required', 'INVALID_INPUT');
    }

    const txRef = 'TX-' + Math.floor(100000 + Math.random() * 900000);
    if (isPaymentFailing()) {
      logger.error({ fault: 'payment_fail', orderId, amount, txRef }, 'Injected Fault: Payment transaction declined');
      paymentsDb.set(orderId, { orderId, amount, status: 'FAILED', transaction_reference: txRef });
      throw new AppError(402, 'Transaction declined: payment gateway simulated failure', 'PAYMENT_FAILED', { transaction_reference: txRef });
    }

    const payment = { id: uuidv4(), orderId, amount, status: 'SUCCESS', transaction_reference: txRef };
    paymentsDb.set(orderId, payment);
    logger.info({ orderId, amount, txRef }, 'Payment processed successfully');
    res.status(201).json({ success: true, data: payment });
  }));

  app.get('/payments/:id', asyncHandler(async (req, res) => {
    checkDbGuard('payments');
    const payment = paymentsDb.get(req.params.id);
    if (!payment) throw new AppError(404, 'Payment not found', 'PAYMENT_NOT_FOUND');
    res.json({ success: true, data: payment });
  }));
}

else if (serviceName === 'order-service') {
  const userClient = createHttpClient({ baseURL: process.env.USER_SERVICE_URL || 'http://127.0.0.1:3001', targetService: 'user-service', timeout: 4000 });
  const inventoryClient = createHttpClient({ baseURL: process.env.INVENTORY_SERVICE_URL || 'http://127.0.0.1:3003', targetService: 'inventory-service', timeout: 3500 });
  const paymentClient = createHttpClient({ baseURL: process.env.PAYMENT_SERVICE_URL || 'http://127.0.0.1:3004', targetService: 'payment-service', timeout: 4000 });

  async function forwardCall(client, method, url, data, requestId, targetName) {
    try {
      const reqCfg = { method, url, requestId, validateStatus: () => true };
      if (data !== null && data !== undefined) {
        reqCfg.data = data;
      }
      const resp = await client.request(reqCfg);
      if (resp.status >= 400) {
        const msg = resp.data?.message || `${targetName} failed with status ${resp.status}`;
        const code = resp.data?.error || 'DOWNSTREAM_ERROR';
        throw new AppError(resp.status, msg, code, { targetService: targetName });
      }
      return resp.data.data;
    } catch (err) {
      if (err instanceof AppError) throw err;
      if (err.code === 'ECONNABORTED' || (err.message && err.message.includes('timeout'))) {
        logger.error({ targetService: targetName, requestId }, `Downstream request to ${targetName} timed out`);
        throw new AppError(504, `${targetName} timed out`, 'GATEWAY_TIMEOUT', { targetService: targetName });
      }
      logger.error({ targetService: targetName, err: err.message, requestId }, `Downstream request to ${targetName} failed`);
      throw new AppError(503, `${targetName} unavailable: ${err.message}`, 'SERVICE_UNAVAILABLE', { targetService: targetName });
    }
  }

  app.get('/orders', asyncHandler(async (req, res) => {
    checkDbGuard('orders');
    res.json({ success: true, data: Array.from(ordersDb.values()) });
  }));

  app.post('/orders', asyncHandler(async (req, res) => {
    checkDbGuard('orders');
    const { userId, items } = req.body || {};
    const requestId = req.requestId;

    if (!userId || !Array.isArray(items) || items.length === 0) {
      throw new AppError(400, 'userId and items are required', 'INVALID_INPUT');
    }

    // 1. Validate User
    const user = await forwardCall(userClient, 'GET', `/users/${userId}`, null, requestId, 'user-service');

    // 2. Fetch Product & Pricing
    let totalAmount = 0;
    const itemsWithPricing = [];
    for (const item of items) {
      const prod = await forwardCall(inventoryClient, 'GET', `/inventory/products/${item.productId}`, null, requestId, 'inventory-service');
      const qty = parseInt(item.quantity, 10) || 1;
      totalAmount += parseFloat(prod.price) * qty;
      itemsWithPricing.push({ productId: item.productId, quantity: qty, unitPrice: prod.price, name: prod.name });
    }
    totalAmount = Math.round(totalAmount * 100) / 100;

    const orderId = uuidv4();
    const order = { id: orderId, userId, userName: user.name, status: 'PENDING', totalAmount, items: itemsWithPricing };
    ordersDb.set(orderId, order);

    // 3. Reserve Inventory
    let reserved = false;
    try {
      await forwardCall(inventoryClient, 'POST', '/inventory/reserve', { orderId, items: itemsWithPricing }, requestId, 'inventory-service');
      reserved = true;
      order.status = 'INVENTORY_RESERVED';
    } catch (err) {
      order.status = 'INVENTORY_FAILED';
      throw err;
    }

    // 4. Process Payment
    let payment;
    try {
      payment = await forwardCall(paymentClient, 'POST', '/payments', { orderId, amount: totalAmount }, requestId, 'payment-service');
    } catch (err) {
      order.status = 'PAYMENT_FAILED';
      if (reserved) {
        logger.info({ orderId, requestId }, 'Executing compensating rollback: Releasing inventory');
        try {
          await forwardCall(inventoryClient, 'POST', '/inventory/release', { orderId }, requestId, 'inventory-service');
        } catch (_) {}
      }
      throw err;
    }

    order.status = 'CONFIRMED';
    order.payment = payment;
    logger.info({ orderId, totalAmount, requestId }, 'Order confirmed successfully');

    res.status(201).json({
      success: true,
      message: 'Order created and confirmed successfully',
      data: {
        orderId,
        userId,
        status: 'CONFIRMED',
        totalAmount,
        payment,
        items: itemsWithPricing
      },
      requestId,
      timestamp: new Date().toISOString()
    });
  }));
}

else if (serviceName === 'api-gateway') {
  const { createProxyRouter } = require(path.resolve(__dirname, '../../services/api-gateway/src/routes/proxy'));
  app.use('/api/users', createProxyRouter('user-service', 'http://127.0.0.1:3001', '/users', 5000));
  app.use('/api/orders', createProxyRouter('order-service', 'http://127.0.0.1:3002', '/orders', 8000));
  app.use('/api/inventory', createProxyRouter('inventory-service', 'http://127.0.0.1:3003', '/inventory', 5000));
  app.use('/api/payments', createProxyRouter('payment-service', 'http://127.0.0.1:3004', '/payments', 5000));
}

// 404 & Central error handler
app.use((req, res, next) => {
  next(new AppError(404, `Route ${req.method} ${req.originalUrl} not found`, 'ROUTE_NOT_FOUND'));
});
app.use(errorHandler);

app.listen(port, '127.0.0.1', () => {
  logger.info({ port, pid: process.pid }, `${serviceName} started on port ${port}`);
});
