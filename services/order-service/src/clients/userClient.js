'use strict';

const config = require('../config');
const { createHttpClient, AppError, createLogger } = require('../../../../shared/src');

const logger = createLogger('user-client');

const client = createHttpClient({
  baseURL: config.services.user,
  targetService: 'user-service',
  timeout: 5000
});

/**
 * Fetch and validate user details.
 * @param {string} userId 
 * @param {string} requestId 
 */
async function getUser(userId, requestId) {
  try {
    const response = await client.get(`/users/${userId}`, { requestId });
    return response.data.data;
  } catch (err) {
    if (err.response && err.response.status === 404) {
      throw new AppError(404, `User ${userId} not found`, 'USER_NOT_FOUND', { userId });
    }
    logger.error({ userId, err: err.message }, 'Failed to communicate with User Service');
    throw new AppError(502, `Failed to validate user with User Service: ${err.message}`, 'DOWNSTREAM_USER_ERROR');
  }
}

module.exports = {
  getUser
};
