# Multimodal Root Cause Analysis & Self-Healing Framework: Microservices Testbed

[![Node.js](https://img.shields.io/badge/Node.js-20+-green.svg)](https://nodejs.org/)
[![PostgreSQL](https://img.shields.io/badge/PostgreSQL-16-blue.svg)](https://www.postgresql.org/)
[![Docker](https://img.shields.io/badge/Docker-Enabled-blue.svg)](https://www.docker.com/)
[![Kubernetes](https://img.shields.io/badge/Kubernetes-Ready-326CE5.svg)](https://kubernetes.io/)
[![OpenTelemetry](https://img.shields.io/badge/OpenTelemetry-Tracing-orange.svg)](https://opentelemetry.io/)
[![Prometheus](https://img.shields.io/badge/Prometheus-Metrics-red.svg)](https://prometheus.io/)

A distributed, observable, and failure-injectable microservices platform paired with a deterministic, telemetry-driven, topology-aware Root Cause Analysis (RCA) engine and reproducible benchmarking harness:

> **"Topology-Aware Root Cause Analysis for Multi-Service Failures in Kubernetes Using Statistical Anomaly Detection"**

See [IMPLEMENTATION_PLAN.md](IMPLEMENTATION_PLAN.md), [ARCHITECTURE.md](ARCHITECTURE.md), [EXPERIMENTS.md](EXPERIMENTS.md), [RESULTS.md](RESULTS.md), and [RESEARCH_PAPER.md](RESEARCH_PAPER.md) for full technical documentation and experimental results.

---

## Table of Contents

1. [Project Overview](#project-overview)
2. [Architecture](#architecture)
   - [System Architecture Diagram](#system-architecture-diagram)
   - [End-to-End Workflow Diagram](#end-to-end-workflow-diagram)
3. [Microservices Overview](#microservices-overview)
4. [Technology Stack](#technology-stack)
5. [Local Development Setup](#local-development-setup)
6. [Docker & Docker Compose Deployment](#docker--docker-compose-deployment)
7. [Kubernetes (K8s / Minikube) Deployment](#kubernetes-deployment)
8. [API Documentation & Examples](#api-documentation)
9. [Observability Guide](#observability-guide)
   - [Prometheus Metrics](#prometheus-metrics)
   - [Structured JSON Logging](#structured-json-logging)
   - [OpenTelemetry & Jaeger Distributed Tracing](#distributed-tracing)
10. [Fault Injection Engine](#fault-injection-engine)
    - [The 10 Fault Scenarios](#the-10-fault-scenarios)
    - [Configuration via Environment Variables](#configuration-via-environment-variables)
    - [Dynamic Runtime Fault API](#dynamic-runtime-fault-api)
    - [Chaos Mesh & LitmusChaos Integration](#chaos-mesh--litmuschaos-integration)
- [Universal K8s Benchmark & Referee Harness (Any Application)](#universal-k8s-benchmark--referee-harness)
11. [Testing & Workload Generation](#testing--workload-generation)
12. [Troubleshooting Guide](#troubleshooting-guide)

---

## 1. Project Overview

Modern cloud-native applications deployed on Kubernetes present complex failure modes due to cascading dependencies, network partitions, resource saturation, and concurrency bottlenecks.

This repository provides a realistic, 5-service distributed e-commerce workflow designed to generate multimodal telemetry:
- **Metrics**: High-frequency CPU, memory, event loop latency, HTTP request/error counts, active requests, downstream latencies, and database query durations.
- **Logs**: High-cardinality structured JSON logs correlated with `traceId`, `spanId`, and `requestId`.
- **Traces**: W3C-standard distributed tracing propagated across all service hops (`api-gateway -> order-service -> user-service / inventory-service -> payment-service`).
- **Controlled Fault Injection**: 10 reproducible fault modes simulating hardware, network, database, downstream dependency, and application degradation.

---

## 2. Architecture

### System Architecture Diagram

```mermaid
flowchart TD
    Client["Client / Workload Generator"]

    subgraph Ingress
        GW["API Gateway<br/>Port 3000"]
    end

    subgraph Microservices
        US["User Service<br/>Port 3001"]
        OS["Order Service<br/>Port 3002"]
        IS["Inventory Service<br/>Port 3003"]
        PS["Payment Service<br/>Port 3004"]
    end

    subgraph Data Layer
        DB_US[("PostgreSQL: users_db")]
        DB_OS[("PostgreSQL: orders_db")]
        DB_IS[("PostgreSQL: inventory_db")]
        DB_PS[("PostgreSQL: payments_db")]
    end

    subgraph Telemetry & Observability
        PROM["Prometheus<br/>Port 9090"]
        JAEGER["Jaeger All-In-One<br/>Ports 16686 / 4318"]
    end

    Client -->|HTTP REST| GW
    GW -->|/api/users| US
    GW -->|/api/orders| OS
    GW -->|/api/inventory| IS
    GW -->|/api/payments| PS

    OS -->|1. Validate User| US
    OS -->|2. Check & Reserve Stock| IS
    OS -->|3. Process Payment| PS
    OS -.->|Compensate: Rollback Stock| IS

    US --- DB_US
    OS --- DB_OS
    IS --- DB_IS
    PS --- DB_PS

    GW & US & OS & IS & PS -->|OTLP HTTP Traces| JAEGER
    PROM -->|Scrape /metrics| GW & US & OS & IS & PS
```

### End-to-End Workflow Diagram

```mermaid
sequenceDiagram
    autonumber
    actor Client
    participant GW as API Gateway
    participant OS as Order Service
    participant US as User Service
    participant IS as Inventory Service
    participant PS as Payment Service

    Client->>GW: POST /api/orders { userId, items }
    GW->>OS: POST /orders
    
    rect rgb(240, 248, 255)
        Note over OS,US: Step 1: User Validation
        OS->>US: GET /users/:userId
        US-->>OS: 200 OK (User exists)
    end

    rect rgb(255, 250, 240)
        Note over OS,IS: Step 2: Stock Check & Price Computation
        OS->>IS: GET /inventory/products/:id
        IS-->>OS: 200 OK (Product details)
    end

    rect rgb(240, 255, 240)
        Note over OS,IS: Step 3: Stock Reservation (Transactional)
        OS->>IS: POST /inventory/reserve { orderId, items }
        IS-->>OS: 200 OK (Stock reserved)
    end

    rect rgb(255, 245, 245)
        Note over OS,PS: Step 4: Transaction Processing
        OS->>PS: POST /payments { orderId, amount }
        alt Payment Succeeded
            PS-->>OS: 201 Created (Success)
            OS-->>GW: 201 Created (Order Confirmed)
            GW-->>Client: 201 Created
        else Payment Failed (Simulated Fault or Card Declined)
            PS-->>OS: 402 Payment Required
            Note over OS,IS: Compensating Transaction (Self-Healing)
            OS->>IS: POST /inventory/release { orderId }
            IS-->>OS: 200 OK (Stock released)
            OS-->>GW: 402 Payment Failed (Order Cancelled)
            GW-->>Client: 402 Error Details
        end
    end
```

---

## 3. Microservices Overview

| Microservice | Port | Database | Responsibilities |
|---|---|---|---|
| **API Gateway** | `3000` | N/A | Central ingress point, reverse proxy routing, request validation, gateway timeouts, centralized logging, trace context propagation. |
| **User Service** | `3001` | `users_db` | User identity management, user creation, retrieval, updates, and profile lookup for order verification. |
| **Order Service** | `3002` | `orders_db` | Order orchestration engine, order lifecycle (`PENDING` -> `INVENTORY_RESERVED` -> `CONFIRMED` or `PAYMENT_FAILED`), compensation management. |
| **Inventory Service** | `3003` | `inventory_db` | Catalog management, stock quantity tracking, multi-item atomic reservations (`FOR UPDATE` locking), reservation release/rollback. |
| **Payment Service** | `3004` | `payments_db` | Payment simulation, transaction record keeping, card decline & timeout fault injection. |

---

## 4. Technology Stack

- **Runtime & Language**: Node.js (v20+), JavaScript (CommonJS for seamless OTel monkey-patching and zero-build execution)
- **Web Framework**: Express.js (v4.19+)
- **Database Engine**: PostgreSQL 16
- **Tracing**: OpenTelemetry Node SDK (`@opentelemetry/sdk-node`, `@opentelemetry/auto-instrumentations-node`), OTLP HTTP Exporter, Jaeger UI
- **Metrics**: `prom-client` (v15+) exposing Prometheus-format metrics on `/metrics`
- **Logging**: `pino` (v9+) generating structured JSON with automatic trace context correlation
- **HTTP Client**: Axios with custom interceptors for W3C `traceparent` propagation and downstream metrics
- **Containerization**: Docker & Docker Compose
- **Orchestration**: Kubernetes manifests (Deployments, Services, ConfigMaps, Secrets, PVCs, Health Probes)

---

## 5. Local Development Setup

### Prerequisites
- Node.js 20+
- PostgreSQL 16 (running locally on port 5432 with user `postgres` / password `postgres`)
- `npm` 10+

### Step-by-Step

1. **Clone & Install Dependencies**:
   ```bash
   git clone <repo-url> rca-microservices
   cd rca-microservices
   npm install
   ```

2. **Configure Environment Variables**:
   ```bash
   cp .env.example .env
   ```

3. **Initialize PostgreSQL Databases**:
   Ensure PostgreSQL is running locally, then execute:
   ```bash
   chmod +x ./scripts/init-databases.sh
   ./scripts/init-databases.sh
   ```

4. **Run Services Locally**:
   Open separate terminal windows or use a process manager:
   ```bash
   # Terminal 1: User Service
   npm run start:user

   # Terminal 2: Inventory Service
   npm run start:inventory

   # Terminal 3: Payment Service
   npm run start:payment

   # Terminal 4: Order Service
   npm run start:order

   # Terminal 5: API Gateway
   npm run start:gateway
   ```

5. **Verify Process Health**:
   ```bash
   curl http://localhost:3000/health
   curl http://localhost:3000/ready
   ```

---

## 6. Docker & Docker Compose Deployment

The quickest way to launch the entire stack with databases and monitoring:

### 1. Launch Microservices and PostgreSQL
```bash
docker compose up -d --build
```

### 2. Launch with Jaeger & Prometheus (Full Observability)
```bash
docker compose -f docker-compose.yml -f docker-compose.monitoring.yml up -d --build
```

### 3. Verify Container Status
```bash
docker compose ps
```

### 4. Access UIs & Endpoints
- **API Gateway**: `http://localhost:3000`
- **Jaeger UI (Distributed Tracing)**: `http://localhost:16686`
- **Prometheus UI (Metrics)**: `http://localhost:9090`
- **Prometheus Metrics Endpoint**: `http://localhost:3000/metrics`

### 5. Tear Down
```bash
docker compose -f docker-compose.yml -f docker-compose.monitoring.yml down -v
```

---

## 7. Kubernetes Deployment

The `k8s/` directory contains complete, production-grade manifests ready for Minikube, Kind, or a remote K8s cluster.

### 1. Start Local Cluster (Minikube Example)
```bash
minikube start --cpus=4 --memory=8192
eval $(minikube docker-env)
```

### 2. Build Docker Images Inside Minikube
```bash
docker build -t rca-api-gateway:latest -f services/api-gateway/Dockerfile .
docker build -t rca-user-service:latest -f services/user-service/Dockerfile .
docker build -t rca-order-service:latest -f services/order-service/Dockerfile .
docker build -t rca-inventory-service:latest -f services/inventory-service/Dockerfile .
docker build -t rca-payment-service:latest -f services/payment-service/Dockerfile .
```

### 3. Deploy Kubernetes Manifests
```bash
# Apply in order
kubectl apply -f k8s/00-namespace.yaml
kubectl apply -f k8s/01-secrets.yaml
kubectl apply -f k8s/02-configmaps.yaml
kubectl apply -f k8s/03-postgres.yaml
kubectl apply -f k8s/04-user-service.yaml
kubectl apply -f k8s/05-inventory-service.yaml
kubectl apply -f k8s/06-payment-service.yaml
kubectl apply -f k8s/07-order-service.yaml
kubectl apply -f k8s/08-api-gateway.yaml
kubectl apply -f k8s/09-monitoring.yaml
```

### 4. Monitor Rollout
```bash
kubectl get pods -n rca-microservices -w
```

### 5. Access the API Gateway
```bash
# On Minikube:
minikube service api-gateway -n rca-microservices --url

# Port-forwarding alternative:
kubectl port-forward svc/api-gateway -n rca-microservices 3000:3000
kubectl port-forward svc/jaeger -n rca-microservices 16686:16686
kubectl port-forward svc/prometheus -n rca-microservices 9090:9090
```

---

## 8. API Documentation

All client interactions should route through the **API Gateway** (`http://localhost:3000`).

### User Service Routes (`/api/users`)

#### Create User
- **Method**: `POST /api/users`
- **Request Body**:
  ```json
  {
    "name": "Dr. Sarah Connor",
    "email": "sconnor@cyberdyne.org"
  }
  ```
- **Response** (`201 Created`):
  ```json
  {
    "success": true,
    "data": {
      "id": "e9c162b4-7ef8-439c-9343-259217132e65",
      "email": "sconnor@cyberdyne.org",
      "name": "Dr. Sarah Connor",
      "created_at": "2026-10-30T17:45:00.000Z",
      "updated_at": "2026-10-30T17:45:00.000Z"
    },
    "message": "User created successfully",
    "timestamp": "2026-10-30T17:45:00.000Z"
  }
  ```

#### List Users
- **Method**: `GET /api/users?page=1&limit=20`

#### Get User by ID
- **Method**: `GET /api/users/:id`

---

### Inventory Service Routes (`/api/inventory`)

#### Create Product
- **Method**: `POST /api/inventory/products`
- **Request Body**:
  ```json
  {
    "name": "Edge Computing Gateway V2",
    "sku": "EDGE-GW-V2",
    "price": 299.99,
    "stockQuantity": 50
  }
  ```

#### List Products (with Real-Time Available Stock)
- **Method**: `GET /api/inventory/products`
- **Response** (`200 OK`):
  ```json
  {
    "success": true,
    "data": [
      {
        "id": "a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11",
        "name": "Microservices Architecture Book",
        "sku": "BOOK-MSA-01",
        "price": 49.99,
        "stock_quantity": 100,
        "reserved_quantity": 4,
        "available_quantity": 96
      }
    ]
  }
  ```

---

### Order Service Routes (`/api/orders`)

#### Place Order (End-to-End Distributed Transaction)
- **Method**: `POST /api/orders`
- **Request Body**:
  ```json
  {
    "userId": "e9c162b4-7ef8-439c-9343-259217132e65",
    "items": [
      {
        "productId": "a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11",
        "quantity": 2
      }
    ]
  }
  ```
- **Response** (`201 Created`):
  ```json
  {
    "success": true,
    "message": "Order created and confirmed successfully",
    "data": {
      "orderId": "48b61c1f-3559-4f54-88bf-ecc6f601f407",
      "userId": "e9c162b4-7ef8-439c-9343-259217132e65",
      "status": "CONFIRMED",
      "totalAmount": 99.98,
      "items": [
        {
          "productId": "a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11",
          "quantity": 2,
          "unitPrice": 49.99,
          "productName": "Microservices Architecture Book"
        }
      ],
      "payment": {
        "id": "c933608c-067b-4a77-bfb1-e652bb50665a",
        "status": "SUCCESS",
        "transaction_reference": "TX-1730303100-8472"
      }
    }
  }
  ```

---

## 9. Observability Guide

### Prometheus Metrics

Every service automatically records and exposes metrics on `GET /metrics`.

Key metric names:
- `http_requests_total{method, route, status_code}`: Ingestion rate and HTTP status counts.
- `http_request_errors_total{method, route, status_code, error_type}`: 4xx and 5xx error tracking.
- `http_request_duration_seconds{method, route, status_code}`: Request latency histogram.
- `http_active_requests`: Concurrency gauge.
- `downstream_requests_total{target_service, method, status_code}`: Inter-service call rate.
- `downstream_request_duration_seconds{target_service, method, status_code}`: Latency incurred by downstream dependencies.
- `downstream_request_errors_total{target_service, method, error_type}`: Downstream network, timeout, or HTTP errors.
- `database_queries_total{operation, table}`: SQL query counts.
- `database_query_duration_seconds{operation, table}`: Database response times.
- `database_query_errors_total{operation, table}`: Database connectivity/query failures.
- `node_cpu_utilization`, `node_memory_rss_bytes`: Process-level resource utilization.

### Structured JSON Logging

Every log entry output to `stdout` adheres to strict JSON format, correlated with OTel trace context:
```json
{
  "level": "info",
  "time": "2026-10-30T17:45:12.381Z",
  "service": "order-service",
  "env": "production",
  "traceId": "4bf92f3577b34da6a3ce929d0e0e4736",
  "spanId": "00f067aa0ba902b7",
  "requestId": "13da36c7-df18-47da-ba49-de003c684c9a",
  "method": "POST",
  "url": "/orders",
  "statusCode": 201,
  "durationMs": 142.5,
  "msg": "HTTP request completed"
}
```

### Distributed Tracing

The OpenTelemetry SDK automatically traces HTTP incoming and outgoing calls, W3C `traceparent` headers, Express routing, and PostgreSQL queries.

To view traces:
1. Open `http://localhost:16686` in your browser.
2. Under **Service**, select `api-gateway`.
3. Click **Find Traces**.
4. Click on any trace to inspect the complete span timeline:
   `api-gateway` -> `order-service` -> `user-service` -> `inventory-service` -> `payment-service`.

---

## 10. Fault Injection Engine

Designed specifically to provide realistic failure scenarios for your Root Cause Analysis framework.

### The 10 Supported Fault Scenarios

| # | Scenario | Env Variable | Effect | RCA Signature |
|---|---|---|---|---|
| **1** | **High CPU Consumption** | `FAULT_HIGH_CPU=true`<br/>`FAULT_HIGH_CPU_DURATION_MS=1000` | Spins synchronous arithmetic calculations on every request. | Spiking CPU usage, event loop lag, increased response latencies. |
| **2** | **High Memory Spike** | `FAULT_HIGH_MEMORY=true`<br/>`FAULT_HIGH_MEMORY_MB=150` | Allocates temporary memory buffers retained for 2 seconds. | Sudden memory spike, increased GC pressure. |
| **3** | **Memory Leak** | `FAULT_MEMORY_LEAK=true`<br/>`FAULT_MEMORY_LEAK_CHUNK_MB=5` | Appends uncollected buffer chunks on every request. | Monotonically increasing RSS memory, eventual OOM-kill (`ExitCode 137`). |
| **4** | **Artificial Latency** | `FAULT_LATENCY=true`<br/>`FAULT_LATENCY_MS=2000` | Adds non-blocking timer delay with random jitter. | High upstream latency, timeouts, p99 degradation. |
| **5** | **Random HTTP 500 Errors** | `FAULT_ERROR_RATE=0.5` | Randomly triggers 500 Internal Server Error (0.0 to 1.0 probability). | High 5xx error rate, client retries. |
| **6** | **Database Connection Failure** | `FAULT_DB_FAILURE=true` | Simulates database pool rejection or query timeout. | DB query error metrics, degraded `/ready` health probe. |
| **7** | **Payment Service Failures** | `FAULT_PAYMENT_FAIL=true`<br/>`FAULT_PAYMENT_FAILURE_RATE=1.0` | Returns simulated card decline / payment processor failure (HTTP 402). | Downstream payment failure, triggers compensating inventory rollback. |
| **8** | **Inventory Service Timeout** | `FAULT_INVENTORY_TIMEOUT=true`<br/>`FAULT_INVENTORY_TIMEOUT_MS=15000` | Hangs inventory reservation response, triggering upstream Gateway timeout. | Upstream 504 Gateway Timeout, connection pool exhaustion. |
| **9** | **Service Unavailability** | `FAULT_SERVICE_DOWN=true` | Returns immediate HTTP 503 Service Unavailable on all routes. | Sudden 503 spike, upstream failover. |
| **10** | **Excessive Request Traffic** | Configured via `./scripts/generate-traffic.sh` | Floods gateway with concurrent requests. | High throughput, queue build-up, latency degradation across all services. |

### Dynamic Runtime Fault API

In addition to static environment variables, you can inject and remove faults dynamically at runtime **without restarting containers or pods** via protected HTTP endpoints (`x-fault-token: rca-chaos-token`).

Use the included helper script:
```bash
# Check current fault status on order-service
./scripts/inject-fault.sh order-service status

# Inject high CPU (1500ms) on inventory-service
./scripts/inject-fault.sh inventory-service high-cpu 1500

# Inject artificial latency (2000ms) on user-service
./scripts/inject-fault.sh user-service latency 2000

# Inject 50% random errors on payment-service
./scripts/inject-fault.sh payment-service error-rate 0.5

# Simulate database failure on order-service
./scripts/inject-fault.sh order-service db-failure

# Simulate downstream inventory timeout
./scripts/inject-fault.sh inventory-service inventory-timeout 15000

# Clear all faults and reset service to healthy
./scripts/inject-fault.sh order-service clear
```

### Chaos Mesh & LitmusChaos Integration

For infrastructure-level chaos (pod kill, network corruption, packet loss):
```yaml
apiVersion: chaos-mesh.org/v1alpha1
kind: NetworkChaos
metadata:
  name: partition-inventory
  namespace: rca-microservices
spec:
  action: partition
  mode: all
  selector:
    namespaces:
      - rca-microservices
    labelSelectors:
      app: inventory-service
  direction: to
  target:
    mode: all
    selector:
      namespaces:
        - rca-microservices
      labelSelectors:
        app: order-service
```

---

## 11. Universal K8s Benchmark & Referee Harness (Any Application)

This repository includes a standalone **Universal Benchmark & Evaluation Referee Harness** located in [`harness/`](file:///Users/anujbehra/.gemini/antigravity/scratch/rca-microservices/harness/).

It enables researchers to evaluate and score **any external AI/ML Root Cause Analysis engine** in real time against **ANY arbitrary Kubernetes microservices application** (e.g., Google Online Boutique, Sock Shop, TrainTicket, or your own custom production microservices).

### Key Architecture Components

1. **Kubernetes Auto-Discovery Engine** ([`harness/lib/k8sDiscovery.js`](file:///Users/anujbehra/.gemini/antigravity/scratch/rca-microservices/harness/lib/k8sDiscovery.js)):
   Introspects any target namespace using `kubectl` to discover deployments, services, pods, and container topology dynamically.
2. **Universal Chaos Injector** ([`harness/lib/universalChaos.js`](file:///Users/anujbehra/.gemini/antigravity/scratch/rca-microservices/harness/lib/universalChaos.js)):
   Executes native container/Kubernetes chaos (pod crash, CPU saturation, memory buffer, zero-replica scaling, network partition) on any application.
3. **Universal Unmanaged Project Connector** ([`harness/lib/unmanagedConnector.js`](file:///Users/anujbehra/.gemini/antigravity/scratch/rca-microservices/harness/lib/unmanagedConnector.js)):
   Bridges external AI/RCA frameworks to **any arbitrary/unmanaged Kubernetes application with zero code modifications**. Automatically harvests multimodal telemetry directly from the K8s control plane:
   - **Metrics**: Pod CPU/memory via `kubectl top` + container restart and OOM-kill counters.
   - **Logs**: Multi-pod streaming with regex pattern detection (`ERROR`, `FATAL`, `5xx`, `ECONNREFUSED`).
   - **Events**: K8s warning events (`BackOff`, `OOMKilled`, `FailedScheduling`, `Unhealthy`).
   - **Topology**: Service dependency graph inferred from Services, Endpoints, and environment variables.
4. **Universal Log Harvester** ([`harness/lib/logHarvester.js`](file:///Users/anujbehra/.gemini/antigravity/scratch/rca-microservices/harness/lib/logHarvester.js)):
   Continuously scrapes container `stdout`/`stderr` across all pods in target namespace and classifies anomalies.
5. **Real-Time Evaluation Referee Server** ([`harness/evaluatorServer.js`](file:///Users/anujbehra/.gemini/antigravity/scratch/rca-microservices/harness/evaluatorServer.js)):
   Listens on port `8081`. External RCA engines query `/api/unmanaged/snapshot` and POST their live diagnosis to `POST /api/rca-prediction`. The referee scores accuracy against the ground truth and computes academic metrics.
6. **Academic Scoring Engine** ([`harness/lib/evaluationMetrics.js`](file:///Users/anujbehra/.gemini/antigravity/scratch/rca-microservices/harness/lib/evaluationMetrics.js)):
   Computes **Top-1 Accuracy**, **Top-3 Accuracy**, **Top-5 Accuracy**, **Time to Detect (TTD)**, **Time to Localize (TTL)**, and **Mean Time to Recover (MTTR)**. Generates Markdown and JSON benchmark tables.

### Quick Start: Benchmarking an External RCA Model

```bash
# 1. Start the Evaluation Referee Daemon (Targeting any custom namespace)
node harness/cli.js server --port 8081 --namespace <your-target-namespace>

# 2. Discover services running in that namespace
node harness/cli.js discover --namespace <your-target-namespace>

# 3. Inject ground-truth chaos into a discovered service
node harness/cli.js inject --namespace <your-target-namespace> --service cartservice --fault pod-kill

# 4. Have your AI/RCA framework stream metrics/traces and POST its prediction:
curl -X POST http://localhost:8081/api/rca-prediction \
  -H "Content-Type: application/json" \
  -d '{
    "rootCauseService": "cartservice",
    "rankedCandidates": ["cartservice", "frontend", "checkoutservice"],
    "faultType": "pod_crash",
    "confidence": 0.95,
    "detectedAt": "2026-10-31T00:35:04.120Z",
    "localizedAt": "2026-10-31T00:35:06.850Z"
  }'

# 5. Fetch live academic benchmark report:
curl http://localhost:8081/api/benchmark/report?format=markdown

# 6. Restore the cluster to healthy baseline:
node harness/cli.js restore --namespace <your-target-namespace>
```

### Unmanaged Application Telemetry Ingestion (Zero-Code)

If your target application does not have OpenTelemetry or custom logging libraries installed, use the **Unmanaged Adapter** endpoints provided by the referee server:

1. **Connect to Namespace**:
   ```bash
   curl -X POST http://localhost:8081/api/unmanaged/connect \
     -H "Content-Type: application/json" \
     -d '{"namespace": "my-production-app"}'
   ```

2. **Pull Multimodal Snapshot (Metrics + Logs + Events + Inferred Graph)**:
   ```bash
   curl http://localhost:8081/api/unmanaged/snapshot?namespace=my-production-app
   ```

3. **Stream Anomaly Logs Only**:
   ```bash
   curl "http://localhost:8081/api/unmanaged/logs?anomalyOnly=true&limit=50"
   ```

4. **Python RCA Framework Integration Example**:
   ```python
   import requests
   import time

   REFEREE_URL = "http://localhost:8081"
   NAMESPACE = "my-custom-app"

   # 1. Fetch current multimodal telemetry snapshot
   resp = requests.get(f"{REFEREE_URL}/api/unmanaged/snapshot?namespace={NAMESPACE}")
   data = resp.json()["data"]

   print(f"Discovered Services: {len(data['topology']['deployments'])}")
   print(f"Active Warnings: {len(data['events'])}")
   print(f"Log Anomalies: {len(data['logs']['anomalies'])}")

   # 2. Your AI/GNN/LLM Root Cause Model processes the snapshot
   detected_at = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
   time.sleep(1.2) # simulate model inference latency
   localized_at = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())

   # 3. Post your RCA model's prediction to the scoring referee
   prediction = {
       "rootCauseService": "payment-backend",
       "rankedCandidates": ["payment-backend", "api-gateway", "auth-service"],
       "faultType": "pod_crash",
       "confidence": 0.94,
       "detectedAt": detected_at,
       "localizedAt": localized_at
   }

   eval_resp = requests.post(f"{REFEREE_URL}/api/rca-prediction", json=prediction)
   score = eval_resp.json()["evaluation"]
   print(f"Top-1 Correct: {score['top1Match']} | Score: {score['accuracy']}")
   print(f"Time-to-Detect (TTD): {score['timeToDetectMs']}ms | Time-to-Localize (TTL): {score['timeToLocalizeMs']}ms")
   ```

---

## 12. Testing & Workload Generation

### 1. Run Automated Tests
```bash
npm test
```
Runs unit, health probe, error handling, pricing calculation, and fault injection tests.

### 2. Seed Test Catalog & Users
```bash
./scripts/seed-data.sh
```

### 3. Generate Realistic Traffic
```bash
# Generate 50 transactions with 0.5s delay
./scripts/generate-traffic.sh 50
```

---

## 12. Troubleshooting Guide

| Issue | Probable Cause | Resolution |
|---|---|---|
| `503 Service Unavailable` on Gateway | Upstream service pod is starting up or crashed. | Check `docker compose ps` or `kubectl get pods -n rca-microservices`. Check logs with `kubectl logs -l app=order-service -n rca-microservices`. |
| `DB_CONNECTION_ERROR` in logs | PostgreSQL is not ready or `FAULT_DB_FAILURE=true` is set. | Verify database status with `pg_isready`. Clear fault with `./scripts/inject-fault.sh <service> clear`. |
| Traces not appearing in Jaeger | OTLP endpoint is incorrect or Jaeger is not reachable. | Ensure `OTEL_EXPORTER_OTLP_ENDPOINT` is reachable (e.g. `http://jaeger:4318` in Docker/K8s). |
| Readiness probe fails (`/ready` returns 503) | Database connectivity check failed. | Inspect the `dependencies` JSON object in the `/ready` response. |
| Inconsistent order status | Payment failed without releasing inventory. | Check logs for `Executing compensating rollback: Releasing inventory`. Verify `order-service` can reach `inventory-service:3003`. |

---

## 13. Topology-Aware RCA Engine & Reproducible Commands

```bash
# 1. Start local Kind/Minikube Kubernetes cluster & apply manifests (requires running Docker daemon)
./scripts/k8s-setup.sh

# 2. Run automated unit & validation tests (all phases including ground-truth invariance)
npm test

# 3. Start the interactive RCA dashboard & live 5-service HTTP cluster on http://localhost:8081
npm run demo

# 4. Collect healthy baseline telemetry via API (when dashboard daemon is running)
curl -X POST http://localhost:8081/api/baseline/collect -H "Content-Type: application/json" -d '{"durationMs":4500,"intervalMs":500}'

# 5. Inject a fault via API & run statistical/topology-aware RCA
curl -X POST http://localhost:8081/api/chaos/inject -H "Content-Type: application/json" -d '{"targetNamespace":"local-cluster","targetService":"inventory-service","faultType":"db-failure"}'
curl -X POST http://localhost:8081/api/rca/analyze -H "Content-Type: application/json" -d '{"namespace":"local-cluster"}'

# 6. Execute reproducible 36-trial live Kubernetes benchmark suite (JSON/CSV export)
kubectl --context docker-desktop -n rca-microservices port-forward svc/prometheus 19090:9090 &
npm run experiments:k8s

# (Alternative: 36-trial local HTTP process benchmark suite)
npm run experiments:run

# 7. Generate publication PNG & PDF charts from Kubernetes results
python3 generate_experiment_charts.py --input harness/results/k8s_experiment_results.json --out figures/k8s

# 8. Clean up cluster faults / stop Kubernetes cluster
curl -X POST http://localhost:8081/api/chaos/restore
# kind delete cluster --name rca-kind
```

---

## License

This research testbed is open source and available under the [MIT License](LICENSE).
