#!/bin/bash
set -e

# ==============================================================================
# Universal RCA Test Runner for ANY Custom Kubernetes Microservices Application
# ==============================================================================

HARNESS_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_ROOT="$(dirname "$HARNESS_DIR")"

echo "======================================================================"
echo "🎯 Universal RCA Benchmark Harness: Custom Application Setup"
echo "======================================================================"
echo ""

# 1. Prompt for Namespace
read -p "Enter your Kubernetes namespace (e.g. 'my-app', 'default', 'ecommerce') [default: rca-microservices]: " TARGET_NS
TARGET_NS="${TARGET_NS:-rca-microservices}"

# Verify namespace exists in cluster
echo "Checking Kubernetes namespace '$TARGET_NS'..."
if ! kubectl get namespace "$TARGET_NS" >/dev/null 2>&1; then
  echo "⚠️  Warning: Namespace '$TARGET_NS' not found on current cluster context."
  echo "Make sure your kubectl context is pointing to the correct cluster."
fi

# 2. Run Auto-Discovery
echo ""
echo "🔍 Auto-discovering microservices in namespace '$TARGET_NS'..."
node "$HARNESS_DIR/cli.js" discover --namespace "$TARGET_NS"

# 3. Prompt for Ingress URL
read -p "Enter your app's Gateway / Ingress URL (e.g. http://localhost:8080) [optional]: " APP_URL

# 4. Prompt for Port of Evaluation Referee Server
REFEREE_PORT="${REFEREE_PORT:-8081}"

echo ""
echo "======================================================================"
echo "🚀 Configuration Ready for Application in Namespace: '$TARGET_NS'"
echo "======================================================================"
echo ""
echo "Choose an action:"
echo "  1) Start the Real-Time Scoring Referee Server (Port $REFEREE_PORT)"
echo "  2) Inject Ground-Truth Chaos into a discovered microservice"
echo "  3) Restore cluster health (clear all chaos)"
echo "  4) Open Interactive Dashboard in browser"
echo "  5) Exit"
echo ""
read -p "Select option [1-5]: " OPTION

case "$OPTION" in
  1)
    echo "Starting referee server..."
    node "$HARNESS_DIR/cli.js" server --port "$REFEREE_PORT" --namespace "$TARGET_NS"
    ;;
  2)
    read -p "Enter target service/deployment name: " TARGET_SVC
    echo "Choose fault type:"
    echo "  a) pod-kill          (Force crashes a pod)"
    echo "  b) service-outage    (Scales deployment to 0 replicas)"
    echo "  c) cpu-burn          (Spins CPU saturation loop inside container)"
    echo "  d) memory-spike      (Allocates temporary memory buffer in pod)"
    echo "  e) network-partition (Severs incoming traffic to service)"
    read -p "Select fault [a-e]: " FAULT_CHOICE
    case "$FAULT_CHOICE" in
      a) FAULT="pod-kill" ;;
      b) FAULT="service-outage" ;;
      c) FAULT="cpu-burn" ;;
      d) FAULT="memory-spike" ;;
      e) FAULT="network-partition" ;;
      *) FAULT="pod-kill" ;;
    esac
    node "$HARNESS_DIR/cli.js" inject --namespace "$TARGET_NS" --service "$TARGET_SVC" --fault "$FAULT"
    ;;
  3)
    node "$HARNESS_DIR/cli.js" restore --namespace "$TARGET_NS"
    ;;
  4)
    DASHBOARD_PATH="$PROJECT_ROOT/../../brain/cf1d5a35-7efb-439c-9343-259217132e65/rca-dashboard.html"
    echo "Dashboard available at: $DASHBOARD_PATH"
    open "$DASHBOARD_PATH" 2>/dev/null || xdg-open "$DASHBOARD_PATH" 2>/dev/null || echo "Open file://$DASHBOARD_PATH in your browser"
    ;;
  *)
    echo "Done."
    ;;
esac
