#!/bin/bash
set -e

GATEWAY_URL="${GATEWAY_URL:-http://localhost:3000}"

echo "=================================================="
echo "Seeding Initial Data via API Gateway: $GATEWAY_URL"
echo "=================================================="

# Check if Gateway is accessible
if ! curl -s -f "$GATEWAY_URL/health" > /dev/null; then
  echo "Error: API Gateway is not accessible at $GATEWAY_URL"
  exit 1
fi

echo "1. Creating Test Users..."
USER1=$(curl -s -X POST "$GATEWAY_URL/api/users" \
  -H "Content-Type: application/json" \
  -d '{"name": "Alice Researcher", "email": "alice@university.edu"}' || true)
echo "User 1 response: $USER1"

USER2=$(curl -s -X POST "$GATEWAY_URL/api/users" \
  -H "Content-Type: application/json" \
  -d '{"name": "Bob Scientist", "email": "bob@lab.org"}' || true)
echo "User 2 response: $USER2"

echo ""
echo "2. Creating Test Products in Inventory..."
PROD1=$(curl -s -X POST "$GATEWAY_URL/api/inventory/products" \
  -H "Content-Type: application/json" \
  -d '{"name": "High-Throughput Distributed Systems Guide", "sku": "BOOK-DS-01", "price": 45.00, "stockQuantity": 150}' || true)
echo "Product 1 response: $PROD1"

PROD2=$(curl -s -X POST "$GATEWAY_URL/api/inventory/products" \
  -H "Content-Type: application/json" \
  -d '{"name": "Autonomous Anomaly Detection Engine HW", "sku": "HW-RCA-NODE", "price": 1250.00, "stockQuantity": 25}' || true)
echo "Product 2 response: $PROD2"

echo ""
echo "3. Verifying Inventory Products Listing..."
curl -s "$GATEWAY_URL/api/inventory/products" | jq . || curl -s "$GATEWAY_URL/api/inventory/products"

echo ""
echo "=================================================="
echo "Data Seeding Complete!"
echo "=================================================="
