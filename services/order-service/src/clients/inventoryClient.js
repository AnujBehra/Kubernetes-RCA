'use strict';

const config = require('../config');
const { createHttpClient, AppError, createLogger } = require('../../../../shared/src');

const logger = createLogger('inventory-client');

const client = createHttpClient({
  baseURL: config.services.inventory,
  targetService: 'inventory-service',
  timeout: 8000
});

/**
 * Fetch product details from inventory.
 */
async function getProduct(productId, requestId) {
  try {
    const response = await client.get(`/inventory/products/${productId}`, { requestId });
    return response.data.data;
  } catch (err) {
    if (err.response && err.response.status === 404) {
      throw new AppError(404, `Product ${productId} not found in inventory`, 'PRODUCT_NOT_FOUND', { productId });
    }
    logger.error({ productId, err: err.message }, 'Failed to fetch product from Inventory Service');
    throw new AppError(502, `Failed to communicate with Inventory Service: ${err.message}`, 'DOWNSTREAM_INVENTORY_ERROR');
  }
}

/**
 * Reserve inventory for an order.
 */
async function reserveInventory(orderId, items, requestId) {
  try {
    const response = await client.post('/inventory/reserve', { orderId, items }, { requestId });
    return response.data.data;
  } catch (err) {
    if (err.response) {
      const errData = err.response.data || {};
      logger.warn({ orderId, status: err.response.status, errData }, 'Inventory reservation rejected');
      throw new AppError(
        err.response.status,
        errData.message || 'Inventory reservation failed',
        errData.error || 'INSUFFICIENT_STOCK',
        errData.details
      );
    }
    if (err.code === 'ECONNABORTED' || err.message.includes('timeout')) {
      logger.error({ orderId }, 'Inventory reservation request timed out');
      throw new AppError(504, 'Inventory Service request timed out', 'INVENTORY_TIMEOUT');
    }
    logger.error({ orderId, err: err.message }, 'Error calling inventory reservation');
    throw new AppError(502, `Failed to reserve inventory: ${err.message}`, 'DOWNSTREAM_INVENTORY_ERROR');
  }
}

/**
 * Release/rollback reserved inventory when order/payment fails.
 */
async function releaseInventory(orderId, requestId) {
  try {
    const response = await client.post('/inventory/release', { orderId }, { requestId });
    logger.info({ orderId }, 'Inventory reservation successfully rolled back');
    return response.data;
  } catch (err) {
    logger.error({ orderId, err: err.message }, 'Failed to release inventory during compensation rollback');
    // Return null rather than crashing so parent compensation workflow finishes
    return null;
  }
}

module.exports = {
  getProduct,
  reserveInventory,
  releaseInventory
};
