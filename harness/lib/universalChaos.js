'use strict';

const { execSync } = require('child_process');
const axios = require('axios');

const http = axios.create({ proxy: false });

const FAULT_CLEAR_PAYLOAD = {
  highCpu: false,
  highMemory: false,
  memoryLeak: false,
  clearMemoryLeak: true,
  latency: false,
  errorRate: 0.0,
  dbFailure: false,
  serviceDown: false,
  paymentFail: false,
  inventoryTimeout: false
};

/**
 * Universal Chaos Injector for Kubernetes, Docker, and Arbitrary HTTP Applications.
 * Supports:
 * 1. Arbitrary HTTP target fault injection (registered targets via /api/faults or /api/fault or custom faultUrl)
 * 2. Docker container chaos (docker kill/pause)
 * 3. Native Kubernetes chaos (works on ANY containerized K8s app)
 */
class UniversalChaos {
  constructor(namespace = 'rca-microservices', adminToken = 'rca-chaos-token', {
    kubeconfig = null,
    context = null,
    targetRegistry = null
  } = {}) {
    this.namespace = namespace;
    this.adminToken = adminToken;
    this.kubeconfig = kubeconfig;
    this.context = context;
    this.targetRegistry = targetRegistry;
    this.activeChaos = null;
  }

  setNamespace(namespace) {
    this.namespace = namespace;
  }

  setKubeconfig(kubeconfig) {
    this.kubeconfig = kubeconfig;
  }

  setContext(context) {
    this.context = context;
  }

  _exec(cmd) {
    try {
      let finalCmd = cmd;
      const extraFlags = [];
      if (this.kubeconfig) extraFlags.push(`--kubeconfig ${this.kubeconfig}`);
      if (this.context) extraFlags.push(`--context ${this.context}`);

      if (extraFlags.length > 0 && finalCmd.startsWith('kubectl ')) {
        finalCmd = `kubectl ${extraFlags.join(' ')} ${finalCmd.substring(8)}`;
      }

      return execSync(finalCmd, { encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'], timeout: 15000 });
    } catch (err) {
      return err.stderr || err.message;
    }
  }

  _getPodForDeployment(deploymentName) {
    const output = this._exec(`kubectl get pods -n ${this.namespace} -l app=${deploymentName} -o jsonpath='{.items[0].metadata.name}'`);
    const podName = output.replace(/'/g, '').trim();
    if (!podName) {
      throw new Error(`No active pod found for deployment '${deploymentName}' in namespace '${this.namespace}'`);
    }
    return podName;
  }

  /**
   * Attempt HTTP chaos injection against any registered arbitrary HTTP target.
   */
  async _injectHttpTargetFault(target, faultType, params = {}) {
    if (!target || !target.url) return null;

    const faultToken = target.faultToken || this.adminToken;
    const mappedSimpleFault = (faultType === 'pod-kill' || faultType === 'service-outage') ? 'service-down' : faultType;
    const flagMap = {
      'service-outage': { serviceDown: true },
      'pod-kill': { serviceDown: true },
      'pod-crash': { serviceDown: true },
      'network-partition': { serviceDown: true },
      'db-failure': { dbFailure: true },
      'payment-fail': { paymentFail: true },
      'inventory-timeout': { inventoryTimeout: true, inventoryTimeoutMs: params.timeoutMs || 5000 },
      'timeout': { inventoryTimeout: true, latency: true, latencyMs: params.latencyMs || 5000 },
      'cpu-burn': { highCpu: true, highCpuDurationMs: params.durationMs || 600 },
      'memory-spike': { highMemory: true, highMemoryMb: params.mb || 120 },
      'memory-leak': { memoryLeak: true },
      'latency': { latency: true, latencyMs: params.latencyMs || 1500 },
      'error-rate': { errorRate: params.errorRate || 0.7 }
    };

    const flagPayload = params.faultPayload || flagMap[faultType] || { serviceDown: true };
    const candidates = target.faultUrl
      ? [{ url: target.faultUrl, body: params.faultPayload || { fault: mappedSimpleFault, ...flagPayload } }]
      : [
          { url: `${target.url}/api/fault`, body: { fault: mappedSimpleFault, ...flagPayload } },
          { url: `${target.url}/api/faults`, body: flagPayload },
          { url: `${target.url}/chaos/inject`, body: { fault: mappedSimpleFault, faultType, ...flagPayload } }
        ];

    for (const candidate of candidates) {
      try {
        const res = await http.post(candidate.url, candidate.body, {
          headers: {
            'Content-Type': 'application/json',
            'x-fault-token': faultToken
          },
          timeout: 1200,
          validateStatus: () => true
        });
        if (res.status < 400) {
          return {
            service: target.name,
            url: candidate.url,
            fault: mappedSimpleFault,
            action: 'unmanaged_http_fault',
            response: res.data
          };
        }
      } catch (_) {}
    }
    return null;
  }

  /**
   * Inject fault into ANY target application.
   */
  async injectFault({ targetService, faultType, params = {} }) {
    const startTime = new Date().toISOString();
    let injectionDetails = {};

    const registeredTarget = this.targetRegistry?.get(targetService);
    if (registeredTarget) {
      const httpInjected = await this._injectHttpTargetFault(registeredTarget, faultType, params);
      if (httpInjected) {
        this.activeChaos = {
          groundTruthService: targetService,
          faultType,
          injectedAt: startTime,
          namespace: this.namespace,
          details: httpInjected
        };
        return this.activeChaos;
      }

      // Fallback to Docker container pause/kill if HTTP fault endpoint is not exposed by target
      if (registeredTarget.dockerContainer) {
        if (faultType === 'network-partition' || faultType === 'service-outage') {
          this._exec(`docker pause ${registeredTarget.dockerContainer}`);
          injectionDetails = { container: registeredTarget.dockerContainer, action: 'docker_paused' };
        } else {
          this._exec(`docker kill -s SIGKILL ${registeredTarget.dockerContainer}`);
          injectionDetails = { container: registeredTarget.dockerContainer, action: 'docker_killed' };
        }
        this.activeChaos = {
          groundTruthService: targetService,
          faultType,
          injectedAt: startTime,
          namespace: this.namespace,
          details: injectionDetails
        };
        return this.activeChaos;
      }
    }

    switch (faultType) {
      case 'pod-kill':
      case 'pod-crash': {
        const podName = this._getPodForDeployment(targetService);
        this._exec(`kubectl delete pod ${podName} -n ${this.namespace} --grace-period=0 --force`);
        injectionDetails = { pod: podName, action: 'force_deleted_pod' };
        break;
      }

      case 'service-outage': {
        this._exec(`kubectl scale deployment ${targetService} -n ${this.namespace} --replicas=0`);
        injectionDetails = { deployment: targetService, action: 'scaled_to_zero_replicas' };
        break;
      }

      case 'cpu-burn': {
        const podName = this._getPodForDeployment(targetService);
        const durationSec = Math.round((params.durationMs || 5000) / 1000);
        this._exec(`kubectl exec ${podName} -n ${this.namespace} -- timeout ${durationSec}s sh -c "cat /dev/urandom | gzip -9 > /dev/null" || true`);
        injectionDetails = { pod: podName, durationSec, action: 'cpu_burn_loop' };
        break;
      }

      case 'memory-spike': {
        const podName = this._getPodForDeployment(targetService);
        const mb = params.mb || 128;
        this._exec(`kubectl exec ${podName} -n ${this.namespace} -- sh -c "head -c ${mb}M /dev/urandom > /dev/shm/rca_mem_spike" || true`);
        injectionDetails = { pod: podName, mb, action: 'memory_buffer_allocated' };
        break;
      }

      case 'network-partition': {
        const selectorJson = this._exec(`kubectl get svc ${targetService} -n ${this.namespace} -o jsonpath='{.spec.selector}'`);
        this._exec(`kubectl patch svc ${targetService} -n ${this.namespace} -p '{"spec":{"selector":{"app":"blackhole-partition-sim"}}}'`);
        injectionDetails = { service: targetService, previousSelector: selectorJson, action: 'selector_severed' };
        break;
      }

      case 'app-http-fault': {
        const targetUrl = params.targetUrl || `http://127.0.0.1:${params.port || 3000}/api/faults`;
        const payload = params.faultPayload || { highCpu: true, latency: true };
        const response = await http.post(targetUrl, payload, {
          headers: {
            'Content-Type': 'application/json',
            'x-fault-token': this.adminToken
          },
          timeout: 5000
        });
        injectionDetails = { targetUrl, response: response.data, action: 'http_fault_injected' };
        break;
      }

      default:
        throw new Error(`Unsupported fault type '${faultType}' for '${targetService}' (no HTTP chaos endpoint or K8s deployment found)`);
    }

    this.activeChaos = {
      groundTruthService: targetService,
      faultType,
      injectedAt: startTime,
      namespace: this.namespace,
      details: injectionDetails
    };

    return this.activeChaos;
  }

  /**
   * Restore target application to healthy state.
   */
  async restoreHealth() {
    if (!this.activeChaos && (!this.targetRegistry || this.targetRegistry.size === 0)) {
      return { restored: true, message: 'No active chaos to restore' };
    }

    const previousChaos = this.activeChaos;
    const { groundTruthService, faultType, details } = this.activeChaos || {};

    // Restore all registered HTTP / Docker unmanaged targets cleanly
    if (this.targetRegistry && this.targetRegistry.size > 0) {
      for (const target of this.targetRegistry.values()) {
        if (target.url) {
          const endpoints = target.restoreUrl
            ? [{ url: target.restoreUrl, body: {} }]
            : [
                { url: `${target.url}/api/restore`, body: {} },
                { url: `${target.url}/api/faults`, body: FAULT_CLEAR_PAYLOAD },
                { url: `${target.url}/chaos/restore`, body: {} }
              ];

          for (const ep of endpoints) {
            try {
              const res = await http.post(ep.url, ep.body, {
                headers: { 'x-fault-token': target.faultToken || this.adminToken },
                timeout: 600,
                validateStatus: () => true
              });
              if (res.status < 400) break;
            } catch (_) {}
          }
        }

        if (target.dockerContainer) {
          if (details?.action === 'docker_paused') {
            this._exec(`docker unpause ${target.dockerContainer}`);
          } else if (details?.action === 'docker_killed') {
            this._exec(`docker start ${target.dockerContainer}`);
          }
        }
      }
    }

    if (faultType === 'service-outage' && groundTruthService) {
      this._exec(`kubectl scale deployment ${groundTruthService} -n ${this.namespace} --replicas=2`);
    } else if (faultType === 'network-partition' && groundTruthService) {
      this._exec(`kubectl patch svc ${groundTruthService} -n ${this.namespace} -p '{"spec":{"selector":{"app":"${groundTruthService}"}}}'`);
    } else if (faultType === 'memory-spike' && details?.pod) {
      this._exec(`kubectl exec ${details.pod} -n ${this.namespace} -- rm -f /dev/shm/rca_mem_spike || true`);
    } else if (faultType === 'app-http-fault' && details?.targetUrl) {
      try {
        await http.post(details.targetUrl, FAULT_CLEAR_PAYLOAD, {
          headers: { 'x-fault-token': this.adminToken },
          timeout: 5000
        });
      } catch (_) {}
    }

    this.activeChaos = null;

    return {
      restored: true,
      restoredAt: new Date().toISOString(),
      previousChaos
    };
  }

  getActiveChaos() {
    return this.activeChaos;
  }
}

module.exports = UniversalChaos;
