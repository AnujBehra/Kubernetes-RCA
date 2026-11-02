'use strict';

const { execSync } = require('child_process');

/**
 * Universal Kubernetes Topology and Workload Discovery Engine.
 * Introspects ANY arbitrary Kubernetes namespace to map services, deployments,
 * pods, endpoints, and containers without requiring application-specific code.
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
    } catch (err) {
      return { items: [] };
    }
  }

  /**
   * Discover complete microservice topology in the target namespace.
   */
  async discoverTopology() {
    const deploymentsData = this._kubectlGetJson('deployments');
    const servicesData = this._kubectlGetJson('services');
    const podsData = this._kubectlGetJson('pods');

    const deployments = (deploymentsData.items || []).map(d => ({
      name: d.metadata.name,
      replicas: d.status.replicas || 0,
      readyReplicas: d.status.readyReplicas || 0,
      labels: d.metadata.labels || {},
      containers: (d.spec.template.spec.containers || []).map(c => ({
        name: c.name,
        image: c.image,
        ports: (c.ports || []).map(p => p.containerPort)
      }))
    }));

    const services = (servicesData.items || []).map(s => ({
      name: s.metadata.name,
      type: s.spec.type,
      clusterIP: s.spec.clusterIP,
      ports: (s.spec.ports || []).map(p => ({
        port: p.port,
        targetPort: p.targetPort,
        nodePort: p.nodePort,
        name: p.name
      })),
      selector: s.spec.selector || {}
    }));

    const pods = (podsData.items || []).map(p => ({
      name: p.metadata.name,
      phase: p.status.phase,
      podIP: p.status.podIP,
      nodeName: p.spec.nodeName,
      labels: p.metadata.labels || {},
      restartCount: (p.status.containerStatuses || []).reduce((acc, c) => acc + (c.restartCount || 0), 0)
    }));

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
    // Exclude database infrastructure, observability (postgres, jaeger, prometheus) if desired
    return topology.deployments.map(d => d.name);
  }
}

module.exports = K8sDiscovery;
