# Minor Project Presentation & Live Demo Runbook

## Project Title
**Multimodal Root Cause Analysis (RCA) & Self-Healing for Distributed Microservices (Local Cluster + Arbitrary Kubernetes)**

---

## 1. System Architecture (Verified Components)

The project has two integrated execution modes backed by the same observability and RCA core:

1. **Built-in Live 5-Service HTTP Cluster (`npm run demo`)**:
   - Launches 5 real Node.js/Express microservice processes via `harness/demo.js` and `harness/lib/localClusterManager.js` (`harness/lib/demoWorker.js`):
     - `api-gateway` (`:3000`): Ingress reverse proxy using `services/api-gateway/src/routes/proxy.js`.
     - `user-service` (`:3001`): User profile lookup (`GET /users/:id`).
     - `order-service` (`:3002`): Saga orchestrator (`POST /orders`) coordinating User check -> Inventory check & reserve -> Payment charge -> compensating stock release on payment decline.
     - `inventory-service` (`:3003`): Product & stock reservation store.
     - `payment-service` (`:3004`): Payment processing (`POST /payments`).
   - All 5 services run the shared telemetry stack (`shared/src/`): Prometheus `/metrics`, `/health`, `/ready`, Pino JSON logs, W3C `traceparent` headers, and protected `/api/faults` chaos middleware.
   - The RCA Evaluator Server (`harness/evaluatorServer.js`) listens on `http://localhost:8081` and serves the plain web control panel at `/`.

2. **Universal Arbitrary Kubernetes Mode (`UnmanagedConnector`)**:
   - Connects to any external Kubernetes namespace via `harness/lib/unmanagedConnector.js` + `harness/lib/k8sDiscovery.js` (`kubectl`) without modifying target app source code.
   - Automatically activates `local-cluster` live HTTP mode whenever `npm run demo` is running (and switches to Kubernetes mode when pointing to an external K8s namespace).

---

## 2. One-Command Live Demo Startup (Examiner Walkthrough)

```bash
npm run demo
```

Then open in a browser:
```text
http://localhost:8081
```

> **Note**: Background order traffic (`api-gateway -> order-service -> user/inventory -> payment`) starts automatically every 1.2s so Prometheus counters, error rates, p95 latency, and live Pino logs update in real time.

---

## 3. 3-Minute Live Demo Script in Front of the Examiner

### Step 1: Show Baseline Healthy System (~30s)
1. Open `http://localhost:8081`. Point out the live header status bar showing `Live Cluster (5/5 UP :3000-:3004)` and increasing `OK` requests at `0.0%` error rate.
2. Open **Services & Health** tab to show all 5 services reporting `/health (200)` and `/ready (200)`.
3. Open **Metrics & Logs** tab to show live JSON logs emitted by the 5 processes.
4. *(Optional)* Open **Order Workflow** tab and click **Execute Order Workflow** to show an end-to-end HTTP `201` Saga trace across all 5 steps.

### Step 2: Inject a Real Failure & Watch Downstream Cascade (~60s)
1. Go to **Universal RCA & Live Demo** tab (or **Fault Injection (10)** tab).
2. Choose:
   - **Target Service**: `inventory-service` (or `payment-service`)
   - **Chaos Fault Type**: `db-failure` (or `inventory-timeout`, `payment-fail`, `pod-kill`)
3. Click **1. Inject Chaos**.
4. Point out in the top strip that live HTTP orders immediately begin failing (e.g., error rate climbs above 0%, `api-gateway` and `order-service` report upstream failures).

### Step 3: Real-Time Multimodal RCA Detection (~45s)
1. Click **2. Run RCA Analysis** (happens automatically ~1.5s after **Inject Chaos**, or trigger manually).
2. Show the Examiner:
   - **Root Cause Identified**: `inventory-service` (even though `api-gateway` and `order-service` also returned 500 errors).
   - **Causal Propagation Path**: `api-gateway (Ingress) -> order-service (Degraded) -> inventory-service [CULPRIT]` computed via topological blame propagation.
   - **Multimodal Evidence**: Combined Prometheus metrics (`dbErrors`, `ready=false`, `httpErrors`, `avgLatencyMs`), harvested log anomalies, and warning events.
   - **Evaluation Trials Table**: Records `PASS` (Top-1 match against injected ground truth) along with Time to Detect (TTD) and Time to Localize (TTL).

### Step 4: Automated Self-Healing & MTTR Measurement (~30s)
1. Click **Execute Self-Healing**.
2. Point out that `LocalClusterManager` clears the fault (or restarts a killed worker process), resets the metric baseline, and displays measured **MTTR** (e.g., `< 1s` locally).
3. Show the top strip returning to `HTTP 201` confirmations and check **Services & Health** returning to `READY (/ready 200)`.

---

## 4. CLI Alternatives (If Demonstrating Headlessly)

Run automated RCA + Self-Healing from a second terminal while `npm run demo` is running:
```bash
npm run rca:analyze
npm run rca:heal
npm run rca:auto
```

Run automated verification suite:
```bash
npm test
```

---

## 5. Anticipated Viva Q&A

- **Q: How do you distinguish the true root cause from downstream symptoms (like `api-gateway` throwing 500s)?**
  - **A**: `MultimodalRcaEngine` scores every service across metrics (`/metrics`, `/ready`, `dbErrors`, `avgLatencyMs`), log anomaly patterns, and events, then performs 2-pass topological blame transfer upstream-to-downstream along service dependency edges (`api-gateway -> order-service -> inventory-service/payment-service/user-service`) so blame flows to the failing downstream leaf dependency.
- **Q: What happens when a payment fails after inventory is already reserved?**
  - **A**: `order-service` executes Saga compensation by calling `POST /inventory/release` to roll back reserved stock before returning `HTTP 402`.
- **Q: Can this connect to an external Kubernetes app without changing its source code?**
  - **A**: Yes. `UnmanagedConnector` (`harness/lib/unmanagedConnector.js`) queries any Kubernetes namespace using `kubectl` (`K8sDiscovery`, `LogHarvester`, events, metrics) and feeds snapshots into the same `MultimodalRcaEngine` and `SelfHealingEngine`.

---

## 6. Testing an Arbitrary / Unmanaged External Project in Front of the Examiner

An independent microservices project is located in:
```text
/Users/anujbehra/.gemini/antigravity/scratch/sample-unmanaged-app
```
It implements a complete **Flight Reservation & Booking System** with 5 microservices:
`flight-gateway:5500`, `flight-search:5501`, `flight-booking:5502`, `passenger-service:5503`, and `airline-payment:5504`.

### Live Demonstration Steps

1. **Start the unmanaged flight application in a separate terminal:**
   ```bash
   cd /Users/anujbehra/.gemini/antigravity/scratch/sample-unmanaged-app
   npm start
   ```
   *(Or for real Minikube: `kubectl apply -f ./k8s/` in namespace `flight-system`)*

2. **Open the RCA Dashboard:**
   Navigate to **http://localhost:8081** and open the **Universal RCA & Live Demo** tab.

3. **Auto-Discover the Unmanaged App:**
   - In **Kubernetes Namespace**, type: `flight-system`
   - Click **Discover**.
   - Notice the **Target Service / Deployment** dropdown immediately populates with:
     `flight-gateway`, `flight-search`, `flight-booking`, `passenger-service`, and `airline-payment`.

4. **Inject Real Chaos into the Unmanaged App:**
   - Target Service: `airline-payment`
   - Chaos Fault Type: `payment-fail` (or `db-failure`, `pod-kill`)
   - Click **1. Inject Chaos**.
   - The unmanaged flight app's automated bookings immediately begin failing (`HTTP 402 PAYMENT_FAILED` with seat hold compensation).

5. **Run Multimodal RCA Localization:**
   - Click **2. Run RCA Analysis**.
   - The engine analyzes live telemetry and pinpoints:
     - **Root Cause**: `airline-payment`
     - **Causal Chain**: `flight-gateway (Ingress) -> flight-booking (Degraded) -> airline-payment [CULPRIT]`
     - **Evaluation Trials**: Evaluates against ground truth with `PASS`, TTD, and TTL!

6. **Execute Automated Self-Healing:**
   - Click **Execute Self-Healing**.
   - The engine clears the fault, resets the anomaly baseline, reports **MTTR**, and background bookings immediately return to `HTTP 201 CONFIRMED`!

