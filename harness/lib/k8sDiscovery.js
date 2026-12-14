'use strict';

const { execSync } = require('child_process');

/**
 * Universal Kubernetes Topology and Workload Discovery Engine.
 * Introspects ANY arbitrary Kubernetes namespace via `kubectl` to map services, deployments,
 * pods, container statuses, environment variables, and ConfigMaps with zero hardcoding.
 */
class K8sDiscovery {
  constructor(namespace = 'rca-microservices', { kubeconfig = null, context = null } = {}) {
    this.namespace = namespace;
    this.kubeconfig = kubeconfig;
    this.context = context;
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
   * Run a kubectl command safely and parse JSON output.
   * @param {string} resourceType
   */
  _kubectlGetJson(resourceType) {
    try {
      const extraFlags = [];
      if (this.kubeconfig) extraFlags.push(`--kubeconfig ${this.kubeconfig}`);
      if (this.context) extraFlags.push(`--context ${this.context}`);
      const flagStr = extraFlags.length ? extraFlags.join(' ') + ' ' : '';

      const stdout = execSync(`kubectl ${flagStr}get ${resourceType} -n ${this.namespace} -o json`, {
        encoding: 'utf-8',
        stdio: ['pipe', 'pipe', 'ignore'],
        timeout: 10000
      });
      return JSON.parse(stdout);
    } catch (_) {
      return { items: [] };
    }
  }

  /**
   * Resolve container environment variables (including ConfigMap references).
   */
  _extractContainerEnv(container, configMapMap) {
    const resolved = {};

    (container.envFrom || []).forEach(ef => {
      const cmName = ef.configMapRef?.name;
      if (cmName && configMapMap.has(cmName)) {
        Object.assign(resolved, configMapMap.get(cmName));
      }
    });

    (container.env || []).forEach(e => {
      if (e.value !== undefined) {
        resolved[e.name] = String(e.value);
      } else if (e.valueFrom?.configMapKeyRef) {
        const { name, key } = e.valueFrom.configMapKeyRef;
        const cmData = configMapMap.get(name);
        if (cmData && cmData[key] !== undefined) {
          resolved[e.name] = String(cmData[key]);
        }
      }
    });

    return resolved;
  }

  /**
   * Discover complete microservice topology in the target namespace via live Kubernetes API.
   */
  async discoverTopology() {
    const deploymentsData = this._kubectlGetJson('deployments');
    const servicesData = this._kubectlGetJson('services');
    const podsData = this._kubectlGetJson('pods');
    const configMapsData = this._kubectlGetJson('configmaps');

    const configMapMap = new Map();
    (configMapsData.items || []).forEach(cm => {
      if (cm.metadata?.name && cm.data) {
        configMapMap.set(cm.metadata.name, cm.data);
      }
    });

    const deployments = (deploymentsData.items || []).map(d => ({
      name: d.metadata.name,
      replicas: d.status?.replicas || 0,
      readyReplicas: d.status?.readyReplicas || 0,
      labels: d.metadata?.labels || {},
      containers: (d.spec?.template?.spec?.containers || []).map(c => ({
        name: c.name,
        image: c.image,
        ports: (c.ports || []).map(p => p.containerPort),
        env: this._extractContainerEnv(c, configMapMap)
      }))
    }));

    const services = (servicesData.items || []).map(s => ({
      name: s.metadata.name,
      type: s.spec?.type,
      clusterIP: s.spec?.clusterIP,
      ports: (s.spec?.ports || []).map(p => ({
        port: p.port,
        targetPort: p.targetPort,
        nodePort: p.nodePort,
        name: p.name
      })),
      selector: s.spec?.selector || {}
    }));

    const pods = (podsData.items || []).map(p => {
      const containerStatuses = (p.status?.containerStatuses || []).map(c => ({
        name: c.name,
        ready: Boolean(c.ready),
        restartCount: c.restartCount || 0,
        waitingReason: c.state?.waiting?.reason || null,
        waitingMessage: c.state?.waiting?.message || null,
        terminatedReason: c.lastState?.terminated?.reason || c.state?.terminated?.reason || null
      }));

      const allReady = containerStatuses.length > 0
        ? containerStatuses.every(c => c.ready)
        : p.status?.phase === 'Running';

      return {
        name: p.metadata.name,
        phase: p.status?.phase || 'Unknown',
        ready: allReady,
        podIP: p.status?.podIP,
        nodeName: p.spec?.nodeName,
        labels: p.metadata?.labels || {},
        restartCount: containerStatuses.reduce((acc, c) => acc + c.restartCount, 0),
        containerStatuses
      };
    });

    return {
      namespace: this.namespace,
      discoveredAt: new Date().toISOString(),
      serviceCount: services.length,
      deploymentCount: deployments.length,
      podCount: pods.length,
      deployments,
      services,
      pods
    };
  }

  /**
   * List candidate target microservice names that can receive fault injection.
   */
  async getCandidateTargets() {
    const topology = await this.discoverTopology();
    return topology.deployments.map(d => d.name);
  }
}

module.exports = K8sDiscovery;
