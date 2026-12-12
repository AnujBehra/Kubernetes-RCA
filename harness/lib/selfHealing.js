'use strict';

const { execSync } = require('child_process');
const axios = require('axios');

const http = axios.create({ proxy: false });

/**
 * Automated Self-Healing Remediation Engine.
 *
 * Executes corrective self-healing actions across Kubernetes deployments,
 * Docker containers, or arbitrary registered HTTP targets based on root-cause diagnosis,
 * verifies service readiness recovery, and computes accurate empirical MTTR.
 */
class SelfHealingEngine {
  constructor({ namespace = 'rca-microservices', kubeconfig = null, context = null, chaos = null, connector = null } = {}) {
    this.namespace = namespace;
    this.kubeconfig = kubeconfig;
    this.context = context;
    this.chaos = chaos;
    this.connector = connector;
    this.remediationHistory = [];
  }

  setNamespace(namespace) {
    this.namespace = namespace;
    if (this.chaos) this.chaos.setNamespace(namespace);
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

      return execSync(finalCmd, { encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'], timeout: 35000 });
    } catch (err) {
      return err.stderr || err.message;
    }
  }

  async _waitForHttpReady(target, timeoutMs = 5000) {
    if (!target?.url) return true;
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try {
        const res = await http.get(`${target.url}${target.readyPath || target.healthPath || '/health'}`, {
          timeout: 600,
          validateStatus: () => true
        });
        if (res.status === 200) return true;
      } catch (_) {}
      await new Promise(r => setTimeout(r, 150));
    }
    return false;
  }

  /**
   * Execute self-healing action on diagnosed service.
   */
  async remediate({ service, action = 'rollout_restart', params = {}, faultInjectedAt = null }) {
    const startedAt = Date.now();
    let commandExecuted = '';
    let statusMessage = '';
    let rolloutSuccessful = true;

    // 1. Clear active fault hooks via chaos injector first
    if (this.chaos) {
      try {
        await this.chaos.restoreHealth();
      } catch (_) {}
    }

    const registeredTarget = this.connector?.registeredTargets?.get(service);
    const hasRegisteredHttp = this.connector?.registeredTargets && this.connector.registeredTargets.size > 0;

    if (registeredTarget || (hasRegisteredHttp && (!service || action === 'restore_all'))) {
      // Arbitrary HTTP / Docker target remediation
      if (registeredTarget?.dockerContainer && !registeredTarget?.url) {
        commandExecuted = `docker restart ${registeredTarget.dockerContainer}`;
        this._exec(commandExecuted);
        statusMessage = `Restarted unmanaged container '${registeredTarget.dockerContainer}'`;
      } else if (registeredTarget?.url) {
        commandExecuted = `HTTP restore & baseline reset on ${registeredTarget.url}`;
        let ready = await this._waitForHttpReady(registeredTarget, 2500);
        if (!ready && registeredTarget.dockerContainer) {
          commandExecuted = `docker restart ${registeredTarget.dockerContainer}`;
          this._exec(commandExecuted);
          ready = await this._waitForHttpReady(registeredTarget, 5000);
        }
        rolloutSuccessful = ready;
        statusMessage = ready
          ? `Restored unmanaged HTTP service '${service}' and verified readiness`
          : `Triggered recovery on '${service}', awaiting readiness stabilization`;
      } else {
        commandExecuted = `http/unmanaged restore-all (${this.connector.registeredTargets.size} targets)`;
        statusMessage = `Cleared faults and reset anomaly baseline across registered targets`;
      }

      if (this.connector) {
        await this.connector.resetBaselines();
      }
    } else {
      // Native Kubernetes remediation
      switch (action) {
        case 'rollout_restart': {
          commandExecuted = `kubectl rollout restart deployment ${service} -n ${this.namespace}`;
          this._exec(commandExecuted);
          statusMessage = `Triggered rolling restart on deployment '${service}'`;
          break;
        }

        case 'scale_up': {
          const replicas = params.replicas || 2;
          commandExecuted = `kubectl scale deployment ${service} -n ${this.namespace} --replicas=${replicas}`;
          this._exec(commandExecuted);
          statusMessage = `Scaled deployment '${service}' to ${replicas} replicas`;
          break;
        }

        case 'recycle_pod': {
          commandExecuted = `kubectl delete pod -l app=${service} -n ${this.namespace} --grace-period=0 --force`;
          this._exec(commandExecuted);
          statusMessage = `Recycled pods for deployment '${service}'`;
          break;
        }

        case 'restore_all':
        default: {
          commandExecuted = `kubectl rollout restart deployment -n ${this.namespace} --all`;
          this._exec(commandExecuted);
          statusMessage = `Restored baseline across all deployments in namespace '${this.namespace}'`;
          break;
        }
      }

      try {
        if (service && action !== 'restore_all') {
          const verifyCmd = `kubectl rollout status deployment/${service} -n ${this.namespace} --timeout=25s`;
          const rolloutOutput = this._exec(verifyCmd);
          if (rolloutOutput && /error|failed|timeout/i.test(rolloutOutput)) {
            rolloutSuccessful = false;
          }
        }
      } catch (_) {
        rolloutSuccessful = false;
      }
    }

    const completedAt = Date.now();
    const remediationDurationMs = completedAt - startedAt;

    let mttrSeconds = null;
    if (faultInjectedAt) {
      const t0 = new Date(faultInjectedAt).getTime();
      mttrSeconds = parseFloat((Math.max(0, completedAt - t0) / 1000).toFixed(2));
    } else {
      mttrSeconds = parseFloat((remediationDurationMs / 1000).toFixed(2));
    }

    const record = {
      service,
      action,
      commandExecuted,
      statusMessage,
      rolloutSuccessful,
      remediationDurationMs,
      mttrSeconds,
      timestamp: new Date().toISOString()
    };

    this.remediationHistory.push(record);
    return record;
  }

  getHistory() {
    return this.remediationHistory;
  }
}

module.exports = SelfHealingEngine;
