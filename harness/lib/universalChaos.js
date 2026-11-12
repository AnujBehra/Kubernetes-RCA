'use strict';

const { execSync } = require('child_process');
const axios = require('axios');

const FLIGHT_PORTS = {
  'flight-gateway': 5500,
  'flight-search': 5501,
  'flight-booking': 5502,
  'passenger-service': 5503,
  'airline-payment': 5504
};

/**
 * Universal Chaos Injector for Kubernetes Applications.
 * Supports:
 * 1. Native Kubernetes Chaos (works on ANY containerized K8s app)
 * 2. HTTP-controlled Chaos (for microservices with internal fault injection middleware)
 */
class UniversalChaos {
  constructor(namespace = 'rca-microservices', adminToken = 'rca-chaos-token', { kubeconfig = null, context = null } = {}) {
    this.namespace = namespace;
    this.adminToken = adminToken;
    this.kubeconfig = kubeconfig;
    this.context = context;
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

  /**
   * Execute a shell command safely with kubeconfig context.
   */
  _exec(cmd) {
    try {
      let finalCmd = cmd;
      const extraFlags = [];
      if (this.kubeconfig) extraFlags.push(`--kubeconfig ${this.kubeconfig}`);
      if (this.context) extraFlags.push(`--context ${this.context}`);

      if (extraFlags.length > 0 && finalCmd.startsWith('kubectl ')) {
        finalCmd = `kubectl ${extraFlags.join(' ')} ${finalCmd.substring(8)}`;
      }

      return execSync(finalCmd, { encoding: 'utf-8', timeout: 15000 });
    } catch (err) {
      return err.stderr || err.message;
    }
  }

  /**
   * Get pod name for a target deployment.
   */
  _getPodForDeployment(deploymentName) {
    const output = this._exec(`kubectl get pods -n ${this.namespace} -l app=${deploymentName} -o jsonpath='{.items[0].metadata.name}'`);
    const podName = output.replace(/'/g, '').trim();
    if (!podName) {
      throw new Error(`No active pod found for deployment '${deploymentName}' in namespace '${this.namespace}'`);
    }
    return podName;
  }

  /**
   * Inject fault into ANY target application.
   * @param {Object} options
   * @param {string} options.targetService - Name of target deployment/service
   * @param {string} options.faultType - 'pod-kill' | 'cpu-burn' | 'memory-spike' | 'service-outage' | 'network-delay' | 'app-http-fault'
   * @param {Object} [options.params] - Additional parameters (e.g. durationMs, delayMs, errorRate)
   */
  async injectFault({ targetService, faultType, params = {} }) {
    const startTime = new Date().toISOString();
    let injectionDetails = {};

    if ((this.namespace === 'flight-system' || this.namespace === 'sample-unmanaged-app') && FLIGHT_PORTS[targetService]) {
      const targetPort = FLIGHT_PORTS[targetService];
      try {
        let mappedFault = faultType;
        if (faultType === 'pod-kill' || faultType === 'service-outage') mappedFault = 'service-down';
        await axios.post(`http://127.0.0.1:${targetPort}/api/fault`, { fault: mappedFault }, { timeout: 1000 });
        injectionDetails = { service: targetService, port: targetPort, fault: mappedFault, action: 'unmanaged_http_fault' };
        this.activeChaos = {
          groundTruthService: targetService,
          faultType,
          injectedAt: startTime,
          namespace: this.namespace,
          details: injectionDetails
        };
        return this.activeChaos;
      } catch (_) {
        // Continue to native kubectl
      }
    }

    switch (faultType) {
      // 1. Pod Kill / Crash (Native K8s - Works on ANY app)
      case 'pod-kill':
      case 'pod-crash': {
        const podName = this._getPodForDeployment(targetService);
        this._exec(`kubectl delete pod ${podName} -n ${this.namespace} --grace-period=0 --force`);
        injectionDetails = { pod: podName, action: 'force_deleted_pod' };
        break;
      }

      // 2. Service Outage / Zero Replicas (Native K8s - Works on ANY app)
      case 'service-outage': {
        this._exec(`kubectl scale deployment ${targetService} -n ${this.namespace} --replicas=0`);
        injectionDetails = { deployment: targetService, action: 'scaled_to_zero_replicas' };
        break;
      }

      // 3. CPU Saturation Burn (Native K8s - Works on ANY Linux container with sh/dd/gzip)
      case 'cpu-burn': {
        const podName = this._getPodForDeployment(targetService);
        const durationSec = Math.round((params.durationMs || 5000) / 1000);
        // Run background CPU stress command inside target pod container
        this._exec(`kubectl exec ${podName} -n ${this.namespace} -- timeout ${durationSec}s sh -c "cat /dev/urandom | gzip -9 > /dev/null" || true`);
        injectionDetails = { pod: podName, durationSec, action: 'cpu_burn_loop' };
        break;
      }

      // 4. Memory Saturation (Native K8s - Allocates memory chunk inside container)
      case 'memory-spike': {
        const podName = this._getPodForDeployment(targetService);
        const mb = params.mb || 128;
        // Allocate temporary buffer in /dev/shm
        this._exec(`kubectl exec ${podName} -n ${this.namespace} -- sh -c "head -c ${mb}M /dev/urandom > /dev/shm/rca_mem_spike" || true`);
        injectionDetails = { pod: podName, mb, action: 'memory_buffer_allocated' };
        break;
      }

      // 5. Network Partition / Selector Mismatch (Sever traffic to target service)
      case 'network-partition': {
        // Save current selector
        const selectorJson = this._exec(`kubectl get svc ${targetService} -n ${this.namespace} -o jsonpath='{.spec.selector}'`);
        // Break selector
        this._exec(`kubectl patch svc ${targetService} -n ${this.namespace} -p '{"spec":{"selector":{"app":"blackhole-partition-sim"}}}'`);
        injectionDetails = { service: targetService, previousSelector: selectorJson, action: 'selector_severed' };
        break;
      }

      // 6. Application-Level HTTP Fault (For microservices with fault injection middleware)
      case 'app-http-fault': {
        const targetUrl = params.targetUrl || `http://localhost:${params.port || 3000}/api/faults`;
        const payload = params.faultPayload || { highCpu: true, latency: true };
        const response = await axios.post(targetUrl, payload, {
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
        throw new Error(`Unsupported fault type: '${faultType}'`);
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
    if (!this.activeChaos) {
      return { restored: true, message: 'No active chaos to restore' };
    }

    const { groundTruthService, faultType, details } = this.activeChaos;

    if (this.namespace === 'flight-system' || this.namespace === 'sample-unmanaged-app') {
      for (const port of Object.values(FLIGHT_PORTS)) {
        try {
          await axios.post(`http://127.0.0.1:${port}/api/restore`, {}, { timeout: 300 });
        } catch (_) {}
      }
    }

    // Cleanup based on fault type
    if (faultType === 'service-outage') {
      this._exec(`kubectl scale deployment ${groundTruthService} -n ${this.namespace} --replicas=2`);
    } else if (faultType === 'network-partition') {
      this._exec(`kubectl patch svc ${groundTruthService} -n ${this.namespace} -p '{"spec":{"selector":{"app":"${groundTruthService}"}}}'`);
    } else if (faultType === 'memory-spike' && details.pod) {
      this._exec(`kubectl exec ${details.pod} -n ${this.namespace} -- rm -f /dev/shm/rca_mem_spike || true`);
    } else if (faultType === 'app-http-fault' && details.targetUrl) {
      try {
        await axios.post(details.targetUrl, {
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
        }, {
          headers: { 'x-fault-token': this.adminToken },
          timeout: 5000
        });
      } catch (_) {}
    }

    const previousChaos = this.activeChaos;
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
