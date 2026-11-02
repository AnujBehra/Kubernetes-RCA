'use strict';

const express = require('express');
const { v4: uuidv4 } = require('uuid');
const db = require('../db');
const { asyncHandler, AppError, createLogger } = require('../../../../shared/src');

const router = express.Router();
const logger = createLogger('user-routes');

// Create a new user
router.post('/', asyncHandler(async (req, res) => {
  const { email, name } = req.body || {};

  if (!email || typeof email !== 'string' || !email.includes('@')) {
    throw new AppError(400, 'A valid email address is required', 'INVALID_INPUT');
  }

  if (!name || typeof name !== 'string' || name.trim().length === 0) {
    throw new AppError(400, 'A non-empty user name is required', 'INVALID_INPUT');
  }

  // Check if email already exists
  const existing = await db.query('SELECT id FROM users WHERE email = $1', [email.trim().toLowerCase()], 'SELECT', 'users');
  if (existing.rows.length > 0) {
    throw new AppError(409, `User with email ${email} already exists`, 'USER_ALREADY_EXISTS');
  }

  const userId = uuidv4();
  const insertQuery = `
    INSERT INTO users (id, email, name, created_at, updated_at)
    VALUES ($1, $2, $3, NOW(), NOW())
    RETURNING id, email, name, created_at, updated_at
  `;
  const result = await db.query(insertQuery, [userId, email.trim().toLowerCase(), name.trim()], 'INSERT', 'users');
  const user = result.rows[0];

  logger.info({ userId: user.id, email: user.email }, 'User successfully created');

  return res.status(201).json({
    success: true,
    data: user,
    message: 'User created successfully',
    timestamp: new Date().toISOString()
  });
}));

// List users with pagination
router.get('/', asyncHandler(async (req, res) => {
  const page = Math.max(1, parseInt(req.query.page || '1', 10));
  const limit = Math.min(100, Math.max(1, parseInt(req.query.limit || '20', 10)));
  const offset = (page - 1) * limit;

  const countResult = await db.query('SELECT COUNT(*) FROM users', [], 'SELECT', 'users');
  const total = parseInt(countResult.rows[0].count, 10);

  const query = `
    SELECT id, email, name, created_at, updated_at
    FROM users
    ORDER BY created_at DESC
    LIMIT $1 OFFSET $2
  `;
  const result = await db.query(query, [limit, offset], 'SELECT', 'users');

  return res.status(200).json({
    success: true,
    data: result.rows,
    pagination: {
      page,
      limit,
      total,
      totalPages: Math.ceil(total / limit)
    },
    timestamp: new Date().toISOString()
  });
}));

// Retrieve user by ID
router.get('/:id', asyncHandler(async (req, res) => {
  const { id } = req.params;

  const result = await db.query('SELECT id, email, name, created_at, updated_at FROM users WHERE id = $1', [id], 'SELECT', 'users');
  if (result.rows.length === 0) {
    throw new AppError(404, `User with id ${id} not found`, 'USER_NOT_FOUND');
  }

  return res.status(200).json({
    success: true,
    data: result.rows[0],
    timestamp: new Date().toISOString()
  });
}));

// Update user details
router.patch('/:id', asyncHandler(async (req, res) => {
  const { id } = req.params;
  const { email, name } = req.body || {};

  const existing = await db.query('SELECT id, email, name FROM users WHERE id = $1', [id], 'SELECT', 'users');
  if (existing.rows.length === 0) {
    throw new AppError(404, `User with id ${id} not found`, 'USER_NOT_FOUND');
  }

  const updates = [];
  const params = [];
  let paramIdx = 1;

  if (email && typeof email === 'string' && email.includes('@')) {
    updates.push(`email = $${paramIdx++}`);
    params.push(email.trim().toLowerCase());
  }

  if (name && typeof name === 'string' && name.trim().length > 0) {
    updates.push(`name = $${paramIdx++}`);
    params.push(name.trim());
  }

  if (updates.length === 0) {
    throw new AppError(400, 'At least one valid field (name or email) must be provided for update', 'INVALID_INPUT');
  }

  updates.push(`updated_at = NOW()`);
  params.push(id);

  const updateSql = `
    UPDATE users
    SET ${updates.join(', ')}
    WHERE id = $${paramIdx}
    RETURNING id, email, name, created_at, updated_at
  `;

  const result = await db.query(updateSql, params, 'UPDATE', 'users');
  return res.status(200).json({
    success: true,
    data: result.rows[0],
    message: 'User updated successfully',
    timestamp: new Date().toISOString()
  });
}));

// Delete user
router.delete('/:id', asyncHandler(async (req, res) => {
  const { id } = req.params;
  const result = await db.query('DELETE FROM users WHERE id = $1 RETURNING id', [id], 'DELETE', 'users');

  if (result.rows.length === 0) {
    throw new AppError(404, `User with id ${id} not found`, 'USER_NOT_FOUND');
  }

  return res.status(200).json({
    success: true,
    message: `User ${id} successfully deleted`,
    timestamp: new Date().toISOString()
  });
}));

module.exports = router;
