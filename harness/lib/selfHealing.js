'use strict';

const { execSync } = require('child_process');

/**
 * Automated Self-Healing Remediation Engine.
 * 
 * Executes corrective self-healing actions on Kubernetes microservices
 * based on the root-cause diagnosis, verifies service readiness, and tracks MTTR.
 */
class SelfHealingEngine {
  constructor({ namespace = 'rca-microservices', kubeconfig = null, context = null, chaos = null } = {}) {
    this.namespace = namespace;
    this.kubeconfig = kubeconfig;
    this.context = context;
    this.chaos = chaos;
    this.remediationHistory = [];
  }

  setNamespace(namespace) {
    this.namespace = namespace;
    if (this.chaos) this.chaos.setNamespace(namespace);
  }

  _buildCommandArgs(baseArgs) {
    const args = [...baseArgs, '-n', this.namespace];
    if (this.kubeconfig) args.unshift('--kubeconfig', this.kubeconfig);
    if (this.context) args.unshift('--context', this.context);
    return args;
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

      return execSync(finalCmd, { encoding: 'utf-8', timeout: 35000 });
    } catch (err) {
      return err.stderr || err.message;
    }
  }

  /**
   * Execute self-healing action on diagnosed service.
   * @param {Object} options
   * @param {string} options.service - Culprit microservice / deployment name
   * @param {string} options.action - 'rollout_restart' | 'scale_up' | 'recycle_pod' | 'restore_all'
   * @param {Object} [options.params] - Optional parameters (e.g. replicas)
   * @param {string} [options.faultInjectedAt] - ISO timestamp when fault occurred for MTTR calculation
   * @returns {Object} Remediation report with MTTR
   */
  async remediate({ service, action = 'rollout_restart', params = {}, faultInjectedAt = null }) {
    const startedAt = Date.now();
    let commandExecuted = '';
    let statusMessage = '';

    // First, clear any artificial chaos from universal chaos injector
    if (this.chaos) {
      try {
        await this.chaos.restoreHealth();
      } catch (_) {}
    }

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

    // Wait for deployment rollout to stabilize (timeout 30s)
    let rolloutSuccessful = true;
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

    const completedAt = Date.now();
    const remediationDurationMs = completedAt - startedAt;

    // Calculate MTTR from fault injection to full restoration
    let mttrSeconds = null;
    if (faultInjectedAt) {
      const t0 = new Date(faultInjectedAt).getTime();
      mttrSeconds = parseFloat(((completedAt - t0) / 1000).toFixed(2));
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
