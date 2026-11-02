#!/bin/bash

GATEWAY_URL="${GATEWAY_URL:-http://localhost:3000}"
ITERATIONS="${1:-20}"
CONCURRENCY="${CONCURRENCY:-1}"
DELAY_SECONDS="${DELAY_SECONDS:-0.5}"

echo "============================================================"
echo "Traffic Generator for RCA Microservices"
echo "Target Gateway: $GATEWAY_URL"
echo "Iterations:     $ITERATIONS"
echo "Delay:          ${DELAY_SECONDS}s between requests"
echo "============================================================"

# Ensure jq is installed or warn
if ! command -v jq &> /dev/null; then
    echo "Notice: 'jq' tool is recommended for parsing responses."
fi

# Step A: Fetch an existing user or create one
echo "Fetching or creating a test user..."
USER_RESP=$(curl -s -X POST "$GATEWAY_URL/api/users" \
  -H "Content-Type: application/json" \
  -d "{\"name\": \"Load User $RANDOM\", \"email\": \"loaduser_$RANDOM@test.com\"}")

USER_ID=$(echo "$USER_RESP" | grep -o '"id":"[^"]*' | head -1 | cut -d'"' -f4)

if [ -z "$USER_ID" ]; then
  # Fallback: Query existing users
  USERS_LIST=$(curl -s "$GATEWAY_URL/api/users")
  USER_ID=$(echo "$USERS_LIST" | grep -o '"id":"[^"]*' | head -1 | cut -d'"' -f4)
fi

echo "Using User ID: $USER_ID"

# Step B: Fetch inventory products
echo "Fetching available products..."
PRODUCTS_LIST=$(curl -s "$GATEWAY_URL/api/inventory/products")
PRODUCT_ID=$(echo "$PRODUCTS_LIST" | grep -o '"id":"[^"]*' | head -1 | cut -d'"' -f4)

if [ -z "$PRODUCT_ID" ]; then
  echo "No products found. Creating a test product..."
  PROD_RESP=$(curl -s -X POST "$GATEWAY_URL/api/inventory/products" \
    -H "Content-Type: application/json" \
    -d "{\"name\": \"Auto Test Product\", \"sku\": \"SKU-LOAD-$RANDOM\", \"price\": 29.99, \"stockQuantity\": 5000}")
  PRODUCT_ID=$(echo "$PROD_RESP" | grep -o '"id":"[^"]*' | head -1 | cut -d'"' -f4)
fi

echo "Using Product ID: $PRODUCT_ID"
echo "Starting workload execution..."

SUCCESS_COUNT=0
FAIL_COUNT=0

for ((i=1; i<=ITERATIONS; i++)); do
  REQUEST_ID="load-test-$(uuidgen 2>/dev/null || echo "$RANDOM-$i")"

  # Mixed operations: 40% browse products, 40% create order, 20% query orders
  OP_RAND=$((RANDOM % 10))

  if [ $OP_RAND -lt 3 ]; then
    # Operation: Browse products
    HTTP_CODE=$(curl -s -o /dev/null -w "%{http_code}" -H "x-request-id: $REQUEST_ID" "$GATEWAY_URL/api/inventory/products")
    echo "[$i/$ITERATIONS] GET /api/inventory/products -> Status: $HTTP_CODE"
  elif [ $OP_RAND -lt 5 ]; then
    # Operation: Get user orders
    HTTP_CODE=$(curl -s -o /dev/null -w "%{http_code}" -H "x-request-id: $REQUEST_ID" "$GATEWAY_URL/api/orders?userId=$USER_ID")
    echo "[$i/$ITERATIONS] GET /api/orders?userId=... -> Status: $HTTP_CODE"
  else
    # Operation: Place new order (triggers full distributed workflow)
    PAYLOAD="{\"userId\":\"$USER_ID\",\"items\":[{\"productId\":\"$PRODUCT_ID\",\"quantity\":1}]}"
    RESP=$(curl -s -w "\n%{http_code}" -X POST "$GATEWAY_URL/api/orders" \
      -H "Content-Type: application/json" \
      -H "x-request-id: $REQUEST_ID" \
      -d "$PAYLOAD")

    HTTP_CODE=$(echo "$RESP" | tail -n1)
    BODY=$(echo "$RESP" | sed '$d')

    if [ "$HTTP_CODE" -eq 201 ]; then
      SUCCESS_COUNT=$((SUCCESS_COUNT + 1))
      echo "[$i/$ITERATIONS] POST /api/orders (Success 201)"
    else
      FAIL_COUNT=$((FAIL_COUNT + 1))
      echo "[$i/$ITERATIONS] POST /api/orders -> Status: $HTTP_CODE | Error: $(echo "$BODY" | head -c 100)"
    fi
  fi

  sleep "$DELAY_SECONDS"
done

echo "============================================================"
echo "Traffic Generation Summary:"
echo "Orders placed: $SUCCESS_COUNT success, $FAIL_COUNT failures"
echo "Prometheus metrics: $GATEWAY_URL/metrics"
echo "Jaeger traces:      http://localhost:16686"
echo "============================================================"
