#!/bin/bash

# ==============================================================================
# RCA Microservices Fault Injection CLI
#
# Deliberately triggers and reproduces failures across microservices
# for Root Cause Analysis and Self-Healing research evaluation.
# ==============================================================================

SERVICE_NAME="${1:-order-service}"
SCENARIO="${2:-status}"
VALUE="${3}"

TOKEN="${FAULT_ADMIN_TOKEN:-rca-chaos-token}"

# Port mapping for direct container/localhost access
case "$SERVICE_NAME" in
  gateway|api-gateway)
    TARGET_PORT=3000
    ;;
  user|user-service)
    TARGET_PORT=3001
    ;;
  order|order-service)
    TARGET_PORT=3002
    ;;
  inventory|inventory-service)
    TARGET_PORT=3003
    ;;
  payment|payment-service)
    TARGET_PORT=3004
    ;;
  *)
    echo "Usage: $0 <service-name> <scenario> [optional-value]"
    echo ""
    echo "Services:"
    echo "  api-gateway | user-service | order-service | inventory-service | payment-service"
    echo ""
    echo "Scenarios:"
    echo "  status                         - Check active fault state on service"
    echo "  clear                          - Reset all faults to disabled/normal"
    echo "  high-cpu [duration_ms]         - Trigger high CPU spin (e.g. 500ms)"
    echo "  high-memory [mb]               - Trigger temporary memory spike (e.g. 150MB)"
    echo "  memory-leak [chunk_mb]         - Trigger progressive memory accumulation (e.g. 5MB/req)"
    echo "  latency [delay_ms]             - Inject artificial latency (e.g. 2000ms)"
    echo "  error-rate [0.0-1.0]           - Trigger random HTTP 500 errors (e.g. 0.5)"
    echo "  db-failure                     - Simulate database query/connection rejection"
    echo "  service-down                   - Simulate complete service unavailability (HTTP 503)"
    echo "  payment-failure [rate]         - Simulate payment failure (e.g. 1.0 = 100% fail)"
    echo "  inventory-timeout [timeout_ms] - Simulate downstream inventory response hang"
    exit 1
    ;;
esac

TARGET_HOST="${SERVICE_HOST:-localhost}"
URL="http://$TARGET_HOST:$TARGET_PORT/api/faults"

echo "Target Service: $SERVICE_NAME ($URL)"

case "$SCENARIO" in
  status)
    echo "Querying active fault configuration..."
    curl -s -H "x-fault-token: $TOKEN" "$URL" | jq . || curl -s -H "x-fault-token: $TOKEN" "$URL"
    ;;

  clear)
    echo "Clearing all faults..."
    curl -s -X POST "$URL" \
      -H "Content-Type: application/json" \
      -H "x-fault-token: $TOKEN" \
      -d '{
        "highCpu": false,
        "highMemory": false,
        "memoryLeak": false,
        "clearMemoryLeak": true,
        "latency": false,
        "errorRate": 0.0,
        "dbFailure": false,
        "serviceDown": false,
        "paymentFail": false,
        "paymentFailureRate": 0.0,
        "inventoryTimeout": false
      }' | jq . || true
    echo "All faults cleared on $SERVICE_NAME."
    ;;

  high-cpu)
    DURATION="${VALUE:-1000}"
    echo "Injecting High CPU Fault (Duration: ${DURATION}ms)..."
    curl -s -X POST "$URL" \
      -H "Content-Type: application/json" \
      -H "x-fault-token: $TOKEN" \
      -d "{\"highCpu\": true, \"highCpuDurationMs\": $DURATION}" | jq . || true
    ;;

  high-memory)
    MB="${VALUE:-150}"
    echo "Injecting High Memory Fault (${MB}MB)..."
    curl -s -X POST "$URL" \
      -H "Content-Type: application/json" \
      -H "x-fault-token: $TOKEN" \
      -d "{\"highMemory\": true, \"highMemoryMb\": $MB}" | jq . || true
    ;;

  memory-leak)
    CHUNK="${VALUE:-5}"
    echo "Injecting Progressive Memory Leak Fault (${CHUNK}MB per request)..."
    curl -s -X POST "$URL" \
      -H "Content-Type: application/json" \
      -H "x-fault-token: $TOKEN" \
      -d "{\"memoryLeak\": true, \"memoryLeakChunkMb\": $CHUNK}" | jq . || true
    ;;

  latency)
    DELAY="${VALUE:-2000}"
    echo "Injecting Artificial Latency Fault (${DELAY}ms delay)..."
    curl -s -X POST "$URL" \
      -H "Content-Type: application/json" \
      -H "x-fault-token: $TOKEN" \
      -d "{\"latency\": true, \"latencyMs\": $DELAY, \"latencyJitterMs\": 500}" | jq . || true
    ;;

  error-rate)
    RATE="${VALUE:-0.5}"
    echo "Injecting Random 500 Errors (Error Rate: $RATE)..."
    curl -s -X POST "$URL" \
      -H "Content-Type: application/json" \
      -H "x-fault-token: $TOKEN" \
      -d "{\"errorRate\": $RATE}" | jq . || true
    ;;

  db-failure)
    echo "Injecting Database Connection Failure Fault..."
    curl -s -X POST "$URL" \
      -H "Content-Type: application/json" \
      -H "x-fault-token: $TOKEN" \
      -d '{"dbFailure": true}' | jq . || true
    ;;

  service-down)
    echo "Injecting Service Down (HTTP 503) Fault..."
    curl -s -X POST "$URL" \
      -H "Content-Type: application/json" \
      -H "x-fault-token: $TOKEN" \
      -d '{"serviceDown": true}' | jq . || true
    ;;

  payment-failure)
    RATE="${VALUE:-1.0}"
    echo "Injecting Payment Failure Fault (Rate: $RATE)..."
    curl -s -X POST "$URL" \
      -H "Content-Type: application/json" \
      -H "x-fault-token: $TOKEN" \
      -d "{\"paymentFail\": true, \"paymentFailureRate\": $RATE}" | jq . || true
    ;;

  inventory-timeout)
    TIMEOUT="${VALUE:-15000}"
    echo "Injecting Inventory Service Response Timeout (${TIMEOUT}ms)..."
    curl -s -X POST "$URL" \
      -H "Content-Type: application/json" \
      -H "x-fault-token: $TOKEN" \
      -d "{\"inventoryTimeout\": true, \"inventoryTimeoutMs\": $TIMEOUT}" | jq . || true
    ;;

  *)
    echo "Unknown scenario: $SCENARIO. Run with no args for help."
    exit 1
    ;;
esac
