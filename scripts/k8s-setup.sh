#!/usr/bin/env bash
set -euo pipefail

# Setup local Kubernetes testbed for Topology-Aware RCA using Kind or Minikube.
CLUSTER_NAME="${K8S_CLUSTER_NAME:-rca-kind}"
ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

if ! docker info >/dev/null 2>&1; then
  echo "ERROR: Docker daemon is not running. Start Docker Desktop first, then re-run this script."
  exit 1
fi

if ! kubectl cluster-info >/dev/null 2>&1; then
  if command -v kind >/dev/null 2>&1; then
    echo "Creating Kind cluster '$CLUSTER_NAME'..."
    kind create cluster --name "$CLUSTER_NAME" || true
  elif command -v minikube >/dev/null 2>&1; then
    echo "Starting Minikube cluster..."
    minikube start --driver=docker
  else
    echo "ERROR: Neither kind nor minikube found."
    exit 1
  fi
fi

echo "Applying Kubernetes manifests from $ROOT_DIR/k8s/..."
kubectl apply -f "$ROOT_DIR/k8s/"

echo "Waiting for deployments in namespace 'rca-microservices'..."
kubectl -n rca-microservices rollout status deployment/postgres --timeout=90s || true
kubectl -n rca-microservices rollout status deployment/user-service --timeout=90s || true
kubectl -n rca-microservices rollout status deployment/inventory-service --timeout=90s || true
kubectl -n rca-microservices rollout status deployment/payment-service --timeout=90s || true
kubectl -n rca-microservices rollout status deployment/order-service --timeout=90s || true
kubectl -n rca-microservices rollout status deployment/api-gateway --timeout=90s || true

kubectl -n rca-microservices get deployments,services,pods
