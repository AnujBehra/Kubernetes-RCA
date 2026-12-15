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

  _labelsMatch(selector = {}, labels = {}) {
    const entries = Object.entries(selector || {});
    if (entries.length === 0) return false;
    return entries.every(([k, v]) => labels && String(labels[k]) === String(v));
  }

  /**
   * Check whether a live Kubernetes cluster API server is currently reachable.
   */
  checkClusterAvailability() {
    try {
      const extraFlags = [];
      if (this.kubeconfig) extraFlags.push(`--kubeconfig ${this.kubeconfig}`);
      if (this.context) extraFlags.push(`--context ${this.context}`);
      const flagStr = extraFlags.length ? extraFlags.join(' ') + ' ' : '';

      const ctx = this.context || execSync(`kubectl ${flagStr}config current-context`, {
        encoding: 'utf-8',
        stdio: ['pipe', 'pipe', 'ignore'],
        timeout: 8000
      }).trim();
      execSync(`kubectl ${flagStr}get --raw=/readyz`, {
        encoding: 'utf-8',
        stdio: ['pipe', 'pipe', 'ignore'],
        timeout: 8000
      });
      return { reachable: true, context: ctx, error: null };
    } catch (err) {
      return { reachable: false, context: this.context || null, error: err.message };
    }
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
   * Collect live Kubernetes events for the target namespace.
   */
  discoverEvents(topology = null) {
    const eventsData = this._kubectlGetJson('events');
    const podToService = topology?.podToService || {};
    const depToService = topology?.deploymentToService || {};

    return (eventsData.items || []).map(ev => {
      const objName = ev.involvedObject?.name || '';
      const objKind = ev.involvedObject?.kind || '';
      const logicalService =
        podToService[objName] ||
        depToService[objName] ||
        objName.replace(/-[a-z0-9]{9,10}-[a-z0-9]{5}$/, '').replace(/-[0-9]+$/, '');

      return {
        id: ev.metadata?.uid || `${objName}-${ev.reason}`,
        type: ev.type || 'Normal',
        reason: ev.reason || 'Unknown',
        message: ev.message || '',
        count: ev.count || 1,
        firstTimestamp: ev.firstTimestamp || ev.eventTime || null,
        lastTimestamp: ev.lastTimestamp || ev.eventTime || ev.metadata?.creationTimestamp || new Date().toISOString(),
        involvedObject: { kind: objKind, name: objName },
        logicalService
      };
    });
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

    const deployments = (deploymentsData.items || []).map(d => {
      const desired = d.spec?.replicas ?? d.status?.replicas ?? 0;
      const ready = d.status?.readyReplicas || 0;
      return {
        name: d.metadata.name,
        replicas: d.status?.replicas || desired,
        desiredReplicas: desired,
        readyReplicas: ready,
        healthy: desired > 0 && ready >= desired,
        labels: d.metadata?.labels || {},
        podLabels: d.spec?.template?.metadata?.labels || d.metadata?.labels || {},
        containers: (d.spec?.template?.spec?.containers || []).map(c => ({
          name: c.name,
          image: c.image,
          ports: (c.ports || []).map(p => p.containerPort),
          env: this._extractContainerEnv(c, configMapMap)
        }))
      };
    });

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

    const deploymentToService = {};
    deployments.forEach(dep => {
      const matchedSvc = services.find(s => this._labelsMatch(s.selector, dep.podLabels) || this._labelsMatch(s.selector, dep.labels));
      deploymentToService[dep.name] = matchedSvc ? matchedSvc.name : dep.name;
    });

    const podToService = {};
    const pods = (podsData.items || []).map(p => {
      const containerStatuses = (p.status?.containerStatuses || []).map(c => ({
        name: c.name,
        ready: Boolean(c.ready),
        restartCount: c.restartCount || 0,
        waitingReason: c.state?.waiting?.reason || null,
        waitingMessage: c.state?.waiting?.message || null,
        terminatedReason: c.lastState?.terminated?.reason || c.state?.terminated?.reason || null,
        terminatedExitCode: c.lastState?.terminated?.exitCode ?? c.state?.terminated?.exitCode ?? null,
        terminatedFinishedAt: c.lastState?.terminated?.finishedAt || c.state?.terminated?.finishedAt || null
      }));

      const terminationReasons = containerStatuses
        .flatMap(c => [c.terminatedReason, c.waitingReason])
        .filter(Boolean);

      const allReady = containerStatuses.length > 0
        ? containerStatuses.every(c => c.ready)
        : p.status?.phase === 'Running';

      const labels = p.metadata?.labels || {};
      const matchedSvc = services.find(s => this._labelsMatch(s.selector, labels));
      const logicalService = matchedSvc
        ? matchedSvc.name
        : (labels.app || p.metadata.name.replace(/-[a-z0-9]{9,10}-[a-z0-9]{5}$/, '').replace(/-[0-9]+$/, ''));
      podToService[p.metadata.name] = logicalService;

      return {
        name: p.metadata.name,
        logicalService,
        phase: p.status?.phase || 'Unknown',
        ready: allReady,
        podIP: p.status?.podIP || null,
        nodeName: p.spec?.nodeName || null,
        labels,
        restartCount: containerStatuses.reduce((acc, c) => acc + c.restartCount, 0),
        terminationReasons,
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
      pods,
      podToService,
      deploymentToService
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
