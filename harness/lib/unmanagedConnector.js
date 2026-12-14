'use strict';

const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');
const axios = require('axios');
const K8sDiscovery = require('./k8sDiscovery');
const LogHarvester = require('./logHarvester');
const UniversalChaos = require('./universalChaos');
const { parsePrometheusMetrics } = require('./localClusterManager');

const http = axios.create({ proxy: false });

const HEALTH_PROBE_PATHS = ['/health', '/healthz', '/actuator/health', '/status', '/'];
const READY_PROBE_PATHS = ['/ready', '/readyz', '/health/ready'];
const METRICS_PROBE_PATHS = ['/metrics', '/actuator/prometheus'];
const LOGS_PROBE_PATHS = ['/logs', '/api/logs'];

/**
 * Universal Unmanaged Project Connector & Adapter.
 * Connects the RCA & Self-Healing Engine to ANY arbitrary project:
 *   1. Arbitrary HTTP/REST microservices (via URLs, ports, or port ranges)
 *   2. Arbitrary Kubernetes namespaces (via kubectl + env/ConfigMap inference)
 *   3. Docker / Docker Compose projects or local directories (docker-compose.yml / k8s/ / rca-target.json)
 *   4. Push-based external telemetry ingestion (/api/unmanaged/ingest)
 */
class UnmanagedConnector {
  constructor({
    namespace = 'default',
    kubeconfig = null,
    context = null,
    prometheusUrl = null,
    adminToken = 'rca-chaos-token'
  } = {}) {
    this.namespace = namespace;
    this.kubeconfig = kubeconfig;
    this.context = context;
    this.prometheusUrl = prometheusUrl;
    this.adminToken = adminToken;
    this.connectionMode = 'auto'; // 'auto' | 'http' | 'kubernetes' | 'compose' | 'docker'

    this.discovery = new K8sDiscovery(namespace, { kubeconfig, context });
    this.logHarvester = new LogHarvester({ namespace, kubeconfig, context });

    // Arbitrary target registry: Map<serviceName, targetDescriptor>
    this.registeredTargets = new Map();
    this.explicitDependencies = [];
    this.metricBaselines = new Map();
    this.prevCpuSamples = new Map();
    this.prevTrafficSample = null;
    this.pushedTelemetry = {
      metrics: new Map(),
      logs: [],
      events: [],
      dependencies: []
    };

    this.chaos = new UniversalChaos(namespace, adminToken, {
      kubeconfig,
      context,
      targetRegistry: this.registeredTargets
    });
  }

  setNamespace(namespace) {
    this.namespace = namespace;
    this.discovery.setNamespace(namespace);
    this.logHarvester.setNamespace(namespace);
    this.chaos.setNamespace(namespace);
  }

  setKubeconfig(kubeconfig) {
    this.kubeconfig = kubeconfig;
    this.discovery.kubeconfig = kubeconfig;
    this.logHarvester.kubeconfig = kubeconfig;
    this.chaos.kubeconfig = kubeconfig;
  }

  setContext(context) {
    this.context = context;
    this.discovery.setContext(context);
    this.logHarvester.context = context;
    this.chaos.setContext(context);
  }

  getRegisteredTargets() {
    return Array.from(this.registeredTargets.values());
  }

  /**
   * Parse flexible target specs from strings, port lists/ranges, or descriptor arrays.
   * Examples:
   *   "gateway=http://localhost:4000, orders=http://localhost:4001"
   *   "http://localhost:4000, http://localhost:4001"
   *   "5500,5501,5502" or "5500-5504"
   */
  parseTargetSpecs(input) {
    if (!input) return [];
    if (Array.isArray(input)) {
      return input
        .map((item, idx) => this._normalizeTargetDescriptor(item, idx))
        .filter(Boolean);
    }

    const tokens = String(input)
      .split(/[\n,;]+/)
      .map(t => t.trim())
      .filter(Boolean);

    const expanded = [];
    for (const token of tokens) {
      const rangeMatch = token.match(/^(\d{2,5})-(\d{2,5})$/);
      if (rangeMatch) {
        const start = parseInt(rangeMatch[1], 10);
        const end = parseInt(rangeMatch[2], 10);
        if (end >= start && end - start <= 25) {
          for (let p = start; p <= end; p++) {
            expanded.push(`http://127.0.0.1:${p}`);
          }
          continue;
        }
      }
      expanded.push(token);
    }

    return expanded
      .map((item, idx) => this._normalizeTargetDescriptor(item, idx))
      .filter(Boolean);
  }

  _normalizeTargetDescriptor(item, idx = 0) {
    if (!item) return null;
    if (typeof item === 'object') {
      const rawUrl = item.url || (item.port ? `http://127.0.0.1:${item.port}` : null);
      if (!rawUrl && !item.name) return null;
      const cleanUrl = rawUrl ? rawUrl.replace(/\/$/, '') : null;
      const parsedPort = cleanUrl ? this._extractPortFromUrl(cleanUrl) : item.port;
      return {
        name: item.name || (parsedPort ? `service-${parsedPort}` : `service-${idx + 1}`),
        url: cleanUrl,
        port: parsedPort || null,
        healthPath: item.healthPath || null,
        readyPath: item.readyPath || null,
        metricsPath: item.metricsPath || null,
        logsPath: item.logsPath || null,
        faultUrl: item.faultUrl || null,
        restoreUrl: item.restoreUrl || null,
        faultToken: item.faultToken || this.adminToken,
        dockerContainer: item.dockerContainer || null,
        logFile: item.logFile || null,
        dependsOn: Array.isArray(item.dependsOn) ? item.dependsOn : []
      };
    }

    const str = String(item).trim();
    if (!str) return null;

    // Bare port number
    if (/^\d{2,5}$/.test(str)) {
      const port = parseInt(str, 10);
      return {
        name: `service-${port}`,
        url: `http://127.0.0.1:${port}`,
        port,
        faultToken: this.adminToken,
        dependsOn: []
      };
    }

    // Named URL: "name=http://host:port" or "name=port"
    const eqIdx = str.indexOf('=');
    if (eqIdx > 0) {
      const name = str.slice(0, eqIdx).trim();
      const targetPart = str.slice(eqIdx + 1).trim();
      const url = /^\d{2,5}$/.test(targetPart)
        ? `http://127.0.0.1:${targetPart}`
        : (targetPart.startsWith('http') ? targetPart : `http://${targetPart}`).replace(/\/$/, '');
      return {
        name,
        url,
        port: this._extractPortFromUrl(url),
        faultToken: this.adminToken,
        dependsOn: []
      };
    }

    // Bare URL or host:port
    const url = (str.startsWith('http://') || str.startsWith('https://') ? str : `http://${str}`).replace(/\/$/, '');
    const port = this._extractPortFromUrl(url);
    let hostName = `service-${port || idx + 1}`;
    try {
      const u = new URL(url);
      if (u.hostname && !['127.0.0.1', 'localhost', '0.0.0.0'].includes(u.hostname)) {
        hostName = u.hostname.split('.')[0];
      }
    } catch (_) {}

    return {
      name: hostName,
      url,
      port,
      faultToken: this.adminToken,
      dependsOn: []
    };
  }

  _extractPortFromUrl(url) {
    try {
      const u = new URL(url);
      if (u.port) return parseInt(u.port, 10);
      return u.protocol === 'https:' ? 443 : 80;
    } catch (_) {
      return null;
    }
  }

  /**
   * Parse explicit dependency edge strings ("gateway->orders, orders->payment") or edge objects.
   */
  parseDependencySpecs(input) {
    if (!input) return [];
    if (Array.isArray(input)) {
      return input
        .filter(e => e && e.source && e.target)
        .map(e => ({ source: String(e.source).trim(), target: String(e.target).trim(), type: e.type || 'explicit' }));
    }

    return String(input)
      .split(/[\n,;]+/)
      .map(s => s.trim())
      .filter(Boolean)
      .map(pair => {
        const parts = pair.split(/\s*(?:->|=>|>)\s*/);
        if (parts.length === 2 && parts[0] && parts[1]) {
          return { source: parts[0].trim(), target: parts[1].trim(), type: 'explicit' };
        }
        return null;
      })
      .filter(Boolean);
  }

  /**
   * Load targets and dependencies from a local directory, docker-compose.yml, k8s manifests, or rca-target.json.
   */
  loadProjectConfig(targetPath) {
    if (!targetPath) return { targets: [], dependencies: [], namespace: null };
    const resolved = path.resolve(targetPath);
    if (!fs.existsSync(resolved)) {
      throw new Error(`Project path or manifest not found: ${resolved}`);
    }

    const stat = fs.statSync(resolved);
    if (stat.isDirectory()) {
      const jsonManifest = path.join(resolved, 'rca-target.json');
      if (fs.existsSync(jsonManifest)) {
        return this._parseJsonManifest(jsonManifest);
      }

      for (const composeName of ['docker-compose.yml', 'docker-compose.yaml', 'compose.yml', 'compose.yaml']) {
        const composeFile = path.join(resolved, composeName);
        if (fs.existsSync(composeFile)) {
          return this._parseDockerCompose(composeFile);
        }
      }

      const k8sDir = path.join(resolved, 'k8s');
      if (fs.existsSync(k8sDir) && fs.statSync(k8sDir).isDirectory()) {
        return this._parseK8sDirectory(k8sDir, path.basename(resolved));
      }

      const pkgFile = path.join(resolved, 'package.json');
      if (fs.existsSync(pkgFile)) {
        const pkg = JSON.parse(fs.readFileSync(pkgFile, 'utf-8'));
        return {
          namespace: pkg.name || path.basename(resolved),
          targets: [],
          dependencies: [],
          projectDir: resolved
        };
      }

      throw new Error(`No rca-target.json, docker-compose.yml, or k8s/ manifests found in ${resolved}`);
    }

    if (resolved.endsWith('.json')) {
      return this._parseJsonManifest(resolved);
    }
    if (/\.ya?ml$/i.test(resolved)) {
      return this._parseDockerCompose(resolved);
    }

    throw new Error(`Unsupported manifest format: ${resolved}`);
  }

  _parseJsonManifest(filePath) {
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
    const targets = this.parseTargetSpecs(raw.services || raw.targets || []);
    const dependencies = this.parseDependencySpecs(raw.dependencies || raw.edges || []);
    return {
      namespace: raw.namespace || path.basename(path.dirname(filePath)),
      targets,
      dependencies
    };
  }

  _parseK8sDirectory(dirPath, defaultNs) {
    const files = fs.readdirSync(dirPath).filter(f => /\.ya?ml$/i.test(f)).sort();
    const servicePorts = new Map();
    const deployments = [];
    let detectedNs = defaultNs;

    for (const file of files) {
      const text = fs.readFileSync(path.join(dirPath, file), 'utf-8');
      const docs = text.split(/^---\s*$/m).filter(d => d.trim());
      for (const doc of docs) {
        const kindMatch = doc.match(/^kind:\s*(\S+)/m);
        const nameMatch = doc.match(/metadata:\s*[\s\S]*?\n\s+name:\s*([^\s#]+)/m);
        const nsMatch = doc.match(/\n\s+namespace:\s*([^\s#]+)/m);
        if (kindMatch?.[1] === 'Namespace' && nameMatch?.[1]) {
          detectedNs = nameMatch[1].replace(/['"]/g, '');
        } else if (nsMatch?.[1]) {
          detectedNs = nsMatch[1].replace(/['"]/g, '');
        }

        if (kindMatch?.[1] === 'Service' && nameMatch?.[1]) {
          const svcName = nameMatch[1].replace(/['"]/g, '');
          const nodePortMatch = doc.match(/nodePort:\s*(\d+)/);
          const portMatch = doc.match(/port:\s*(\d+)/);
          const p = nodePortMatch ? parseInt(nodePortMatch[1], 10) : (portMatch ? parseInt(portMatch[1], 10) : null);
          if (p) servicePorts.set(svcName, p);
        } else if (kindMatch?.[1] === 'Deployment' && nameMatch?.[1]) {
          const depName = nameMatch[1].replace(/['"]/g, '');
          const containerPortMatch = doc.match(/containerPort:\s*(\d+)/);
          deployments.push({
            name: depName,
            port: containerPortMatch ? parseInt(containerPortMatch[1], 10) : null,
            raw: doc
          });
        }
      }
    }

    const targets = deployments.map(d => {
      const port = servicePorts.get(d.name) || d.port;
      return this._normalizeTargetDescriptor({ name: d.name, port });
    }).filter(Boolean);

    const depEdges = [];
    const names = targets.map(t => t.name);
    for (const dep of deployments) {
      for (const other of names) {
        if (other !== dep.name && dep.raw.includes(other)) {
          depEdges.push({ source: dep.name, target: other, type: 'manifest_inferred' });
        }
      }
    }

    return {
      namespace: detectedNs,
      targets,
      dependencies: this._dedupeEdges(depEdges)
    };
  }

  /**
   * Lightweight Docker Compose YAML parser extracting services, host ports, container names, depends_on, and env URLs.
   */
  _parseDockerCompose(filePath) {
    const content = fs.readFileSync(filePath, 'utf-8');
    const lines = content.split(/\r?\n/);

    let inServices = false;
    let currentSvc = null;
    let currentSection = null;
    const servicesMap = new Map();

    const getSvcObj = (name) => {
      if (!servicesMap.has(name)) {
        servicesMap.set(name, { name, ports: [], dependsOn: [], envLines: [], containerName: null });
      }
      return servicesMap.get(name);
    };

    for (const rawLine of lines) {
      const clean = rawLine.replace(/#.*$/, '');
      if (!clean.trim()) continue;

      if (/^services:\s*$/.test(clean)) {
        inServices = true;
        currentSvc = null;
        currentSection = null;
        continue;
      }
      if (/^[a-zA-Z0-9_-]+:\s*/.test(clean) && !/^\s/.test(clean)) {
        inServices = false;
        currentSvc = null;
        continue;
      }
      if (!inServices) continue;

      const svcMatch = clean.match(/^  ([a-zA-Z0-9_.-]+):\s*$/);
      if (svcMatch) {
        currentSvc = getSvcObj(svcMatch[1]);
        currentSection = null;
        continue;
      }
      if (!currentSvc) continue;

      const cnMatch = clean.match(/^    container_name:\s*['"]?([^'"\s]+)['"]?/);
      if (cnMatch) {
        currentSvc.containerName = cnMatch[1];
        continue;
      }

      const secMatch = clean.match(/^    (ports|depends_on|environment):\s*$/);
      if (secMatch) {
        currentSection = secMatch[1];
        continue;
      }

      if (/^    [a-zA-Z0-9_-]+:/.test(clean)) {
        currentSection = null;
        continue;
      }

      if (currentSection === 'ports') {
        const portMatch = clean.match(/['"]?(?:[\d.]+:)?(\d+):(\d+)/);
        if (portMatch) {
          currentSvc.ports.push(parseInt(portMatch[1], 10));
        }
      } else if (currentSection === 'depends_on') {
        const depListMatch = clean.match(/^      -\s*['"]?([a-zA-Z0-9_.-]+)['"]?/);
        const depObjMatch = clean.match(/^      ([a-zA-Z0-9_.-]+):\s*$/);
        if (depListMatch) currentSvc.dependsOn.push(depListMatch[1]);
        else if (depObjMatch) currentSvc.dependsOn.push(depObjMatch[1]);
      } else if (currentSection === 'environment') {
        currentSvc.envLines.push(clean.trim());
      }
    }

    const targets = [];
    const dependencies = [];
    const svcNames = Array.from(servicesMap.keys());

    for (const svc of servicesMap.values()) {
      const hostPort = svc.ports[0] || null;
      targets.push({
        name: svc.name,
        url: hostPort ? `http://127.0.0.1:${hostPort}` : null,
        port: hostPort,
        dockerContainer: svc.containerName || svc.name,
        faultToken: this.adminToken,
        dependsOn: svc.dependsOn
      });

      svc.dependsOn.forEach(dep => {
        if (servicesMap.has(dep)) {
          dependencies.push({ source: svc.name, target: dep, type: 'compose_depends_on' });
        }
      });

      const envBlob = svc.envLines.join('\n');
      for (const otherName of svcNames) {
        if (otherName !== svc.name && envBlob.includes(otherName)) {
          dependencies.push({ source: svc.name, target: otherName, type: 'compose_env' });
        }
      }
    }

    return {
      namespace: path.basename(path.dirname(filePath)),
      targets,
      dependencies: this._dedupeEdges(dependencies)
    };
  }

  /**
   * Auto-discover running Docker containers exposing HTTP ports when mode='docker'.
   */
  discoverDockerContainers() {
    try {
      const stdout = execSync('docker ps --format "{{json .}}"', {
        encoding: 'utf-8',
        stdio: ['pipe', 'pipe', 'ignore'],
        timeout: 4000
      });
      const lines = stdout.trim().split('\n').filter(Boolean);
      const targets = [];

      for (const line of lines) {
        try {
          const c = JSON.parse(line);
          const name = (c.Names || '').split(',')[0].trim();
          const portMatch = (c.Ports || '').match(/(?:0\.0\.0\.0|127\.0\.0\.1):(\d+)->/);
          const port = portMatch ? parseInt(portMatch[1], 10) : null;
          if (name && (port || !/jaeger|prometheus|postgres|redis/i.test(c.Image || ''))) {
            targets.push({
              name,
              url: port ? `http://127.0.0.1:${port}` : null,
              port,
              dockerContainer: name,
              faultToken: this.adminToken,
              dependsOn: []
            });
          }
        } catch (_) {}
      }
      return targets;
    } catch (_) {
      return [];
    }
  }

  /**
   * Probe an HTTP target to detect its true service name and active endpoints (/health, /ready, /metrics, /logs).
   */
  async _probeAndEnrichTarget(target) {
    if (!target.url) return { ...target, reachable: false };

    let discoveredName = target.name;
    let reachable = false;
    let healthPath = target.healthPath || null;
    let readyPath = target.readyPath || null;
    let metricsPath = target.metricsPath || null;
    let logsPath = target.logsPath || null;

    // 1. Discover health endpoint and service name
    const healthCandidates = healthPath ? [healthPath] : HEALTH_PROBE_PATHS;
    for (const p of healthCandidates) {
      try {
        const res = await http.get(`${target.url}${p}`, { timeout: 600, validateStatus: () => true });
        if (res.status < 500) {
          reachable = true;
          healthPath = p;
          const bodyName = res.data?.service || res.data?.name || res.data?.app || res.data?.serviceName;
          if (bodyName && /^service-\d+$/.test(discoveredName)) {
            discoveredName = String(bodyName);
          }
          break;
        }
      } catch (_) {}
    }

    // 2. Discover readiness endpoint
    const readyCandidates = readyPath ? [readyPath] : READY_PROBE_PATHS;
    for (const p of readyCandidates) {
      try {
        const res = await http.get(`${target.url}${p}`, { timeout: 500, validateStatus: () => true });
        if (res.status !== 404) {
          readyPath = p;
          if (res.data?.service && /^service-\d+$/.test(discoveredName)) {
            discoveredName = String(res.data.service);
          }
          break;
        }
      } catch (_) {}
    }

    // 3. Discover metrics endpoint
    const metricsCandidates = metricsPath ? [metricsPath] : METRICS_PROBE_PATHS;
    for (const p of metricsCandidates) {
      try {
        const res = await http.get(`${target.url}${p}`, { timeout: 600, validateStatus: () => true });
        if (res.status === 200 && typeof res.data === 'string') {
          metricsPath = p;
          const svcLabelMatch = res.data.match(/service="([^"]+)"/);
          if (svcLabelMatch && /^service-\d+$/.test(discoveredName)) {
            discoveredName = svcLabelMatch[1];
          }
          break;
        }
      } catch (_) {}
    }

    // 4. Discover optional JSON logs endpoint
    const logsCandidates = logsPath ? [logsPath] : LOGS_PROBE_PATHS;
    for (const p of logsCandidates) {
      try {
        const res = await http.get(`${target.url}${p}`, { timeout: 500, validateStatus: () => true });
        if (res.status === 200 && (Array.isArray(res.data?.logs) || Array.isArray(res.data))) {
          logsPath = p;
          break;
        }
      } catch (_) {}
    }

    return {
      ...target,
      name: discoveredName,
      reachable,
      healthPath: healthPath || '/health',
      readyPath: readyPath || healthPath || '/ready',
      metricsPath: metricsPath || '/metrics',
      logsPath: logsPath || '/logs'
    };
  }

  /**
   * Connect to ANY arbitrary/unmanaged project across HTTP URLs, Ports, Docker Compose, Docker, or Kubernetes.
   */
  async connect({
    mode = 'auto',
    namespace = null,
    kubeconfig = null,
    context = null,
    targets = null,
    urls = null,
    ports = null,
    dependencies = null,
    projectPath = null,
    composePath = null,
    manifestPath = null
  } = {}) {
    if (namespace) this.setNamespace(namespace);
    if (kubeconfig) this.setKubeconfig(kubeconfig);
    if (context) this.setContext(context);

    this.registeredTargets.clear();
    this.explicitDependencies = [];
    this.metricBaselines.clear();
    this.prevCpuSamples.clear();
    this.prevTrafficSample = null;

    let resolvedTargets = [];
    let resolvedDeps = [];
    const fileToLoad = composePath || manifestPath || projectPath;

    if (fileToLoad) {
      const loaded = this.loadProjectConfig(fileToLoad);
      if (loaded.namespace && !namespace) this.setNamespace(loaded.namespace);
      resolvedTargets.push(...loaded.targets);
      resolvedDeps.push(...loaded.dependencies);
    }

    const rawTargets = targets || urls || ports;
    if (rawTargets) {
      resolvedTargets.push(...this.parseTargetSpecs(rawTargets));
    }

    if (dependencies) {
      resolvedDeps.push(...this.parseDependencySpecs(dependencies));
    }

    if (mode === 'docker' && resolvedTargets.length === 0) {
      resolvedTargets.push(...this.discoverDockerContainers());
    }

    if (resolvedTargets.length > 0) {
      this.connectionMode = mode !== 'auto' ? mode : (fileToLoad ? 'compose' : 'http');
      const enriched = await Promise.all(resolvedTargets.map(t => this._probeAndEnrichTarget(t)));
      for (const t of enriched) {
        this.registeredTargets.set(t.name, t);
        if (Array.isArray(t.dependsOn)) {
          t.dependsOn.forEach(dep => {
            resolvedDeps.push({ source: t.name, target: dep, type: 'target_config' });
          });
        }
      }
      this.explicitDependencies = this._dedupeEdges(resolvedDeps);
      await this.resetBaselines();
    } else {
      this.connectionMode = mode === 'auto' ? 'kubernetes' : mode;
      this.explicitDependencies = this._dedupeEdges(resolvedDeps);
    }

    const snapshot = await this.getMultimodalSnapshot();
    return {
      mode: this.connectionMode,
      connectedNamespace: this.namespace,
      discoveredServices: (snapshot.topology?.deployments || []).map(d => d.name),
      topology: snapshot.topology
    };
  }

  /**
   * Store current Prometheus cumulative counters as clean baseline (used after self-healing).
   */
  async resetBaselines(serviceName = null) {
    const targets = serviceName
      ? (this.registeredTargets.has(serviceName) ? [this.registeredTargets.get(serviceName)] : [])
      : this.getRegisteredTargets();

    for (const target of targets) {
      if (!target.url) continue;
      try {
        const res = await http.get(`${target.url}${target.metricsPath || '/metrics'}`, { timeout: 500 });
        if (typeof res.data === 'string') {
          const parsed = parsePrometheusMetrics(res.data);
          this.metricBaselines.set(target.name, {
            httpRequests: parsed.httpRequests,
            httpErrors: parsed.httpErrors,
            dbErrors: parsed.dbErrors
          });
        }
      } catch (_) {}
    }

    if (!serviceName) {
      this.pushedTelemetry.logs = [];
      this.pushedTelemetry.events = [];
      this.pushedTelemetry.metrics.clear();
    } else {
      this.pushedTelemetry.logs = this.pushedTelemetry.logs.filter(l => l.service !== serviceName);
      this.pushedTelemetry.events = this.pushedTelemetry.events.filter(e => e.involvedObject?.name !== serviceName);
      this.pushedTelemetry.metrics.delete(serviceName);
    }
  }

  /**
   * Push-based telemetry ingestion API for any external/non-HTTP or polyglot service.
   */
  ingestTelemetry({ service, metrics = null, logs = [], events = [], dependencies = [] } = {}) {
    if (service && metrics) {
      this.pushedTelemetry.metrics.set(service, {
        serviceName: service,
        podName: service,
        ...metrics
      });
      if (!this.registeredTargets.has(service)) {
        this.registeredTargets.set(service, {
          name: service,
          url: null,
          port: null,
          faultToken: this.adminToken,
          dependsOn: []
        });
      }
    }

    if (Array.isArray(logs)) {
      for (const raw of logs) {
        const line = typeof raw === 'string' ? raw : (raw.line || raw.message || raw.msg || JSON.stringify(raw));
        const parsed = this.logHarvester.parseLine(line, service, service);
        if (parsed) {
          this.pushedTelemetry.logs.unshift(parsed);
          if (this.pushedTelemetry.logs.length > 200) this.pushedTelemetry.logs.pop();
        }
      }
    }

    if (Array.isArray(events)) {
      for (const ev of events) {
        this.pushedTelemetry.events.unshift({
          id: ev.id || `pushed-ev-${Date.now()}`,
          reason: ev.reason || 'Warning',
          message: ev.message || '',
          involvedObject: ev.involvedObject || { kind: 'Service', name: service || 'unknown' },
          count: ev.count || 1,
          lastTimestamp: ev.lastTimestamp || new Date().toISOString()
        });
        if (this.pushedTelemetry.events.length > 100) this.pushedTelemetry.events.pop();
      }
    }

    if (Array.isArray(dependencies)) {
      this.pushedTelemetry.dependencies = this._dedupeEdges([
        ...this.pushedTelemetry.dependencies,
        ...dependencies.filter(d => d && d.source && d.target)
      ]);
    }
  }

  _buildCommandArgs(baseArgs) {
    const args = [...baseArgs, '-n', this.namespace];
    if (this.kubeconfig) args.unshift('--kubeconfig', this.kubeconfig);
    if (this.context) args.unshift('--context', this.context);
    return args;
  }

  /**
   * Harvest Kubernetes Warning Events (Eviction, BackOff, Probe failure, OOM).
   */
  async harvestEvents() {
    if (this.registeredTargets.size > 0 && this.connectionMode === 'http') {
      return [...this.pushedTelemetry.events];
    }

    try {
      const args = this._buildCommandArgs(['get', 'events', '--field-selector', 'type=Warning', '-o', 'json']);
      const stdout = execSync(`kubectl ${args.join(' ')}`, {
        encoding: 'utf-8',
        stdio: ['pipe', 'pipe', 'ignore'],
        timeout: 5000
      });
      const parsed = JSON.parse(stdout);

      return [
        ...this.pushedTelemetry.events,
        ...(parsed.items || []).map(ev => ({
          id: ev.metadata.uid,
          reason: ev.reason,
          message: ev.message,
          involvedObject: {
            kind: ev.involvedObject.kind,
            name: ev.involvedObject.name
          },
          firstTimestamp: ev.firstTimestamp,
          lastTimestamp: ev.lastTimestamp,
          count: ev.count
        }))
      ];
    } catch (_) {
      return [...this.pushedTelemetry.events];
    }
  }

  /**
   * Harvest Pod Resource Consumption metrics (CPU & Memory) via metrics-server.
   */
  async harvestPodMetrics() {
    if (this.registeredTargets.size > 0 && this.connectionMode === 'http') {
      return [];
    }

    const podStats = [];
    try {
      const args = this._buildCommandArgs(['top', 'pods', '--no-headers']);
      const stdout = execSync(`kubectl ${args.join(' ')}`, {
        encoding: 'utf-8',
        stdio: ['pipe', 'pipe', 'ignore'],
        timeout: 5000
      });
      const lines = stdout.trim().split('\n').filter(Boolean);

      for (const line of lines) {
        const [podName, cpu, mem] = line.trim().split(/\s+/);
        podStats.push({
          podName,
          serviceName: podName.replace(/-[a-z0-9]+-[a-z0-9]+$/, '').replace(/-[0-9]+$/, ''),
          cpuUsage: cpu,
          memoryUsage: mem
        });
      }
    } catch (_) {
      // metrics-server optional
    }
    return podStats;
  }

  /**
   * Extract downstream Prometheus metric references (e.g. downstream_requests_total{target_service="..."})
   */
  _extractDownstreamEdgesFromMetrics(sourceService, metricsText, knownServiceNames) {
    const edges = [];
    if (!metricsText) return edges;
    const regex = /downstream_requests_total\{[^}]*target_service="([^"]+)"/g;
    let m;
    while ((m = regex.exec(metricsText)) !== null) {
      const target = m[1];
      if (target && target !== sourceService && knownServiceNames.includes(target)) {
        edges.push({ source: sourceService, target, type: 'prometheus_downstream' });
      }
    }
    return edges;
  }

  /**
   * Construct a Directed Causal Dependency Graph automatically without hardcoding.
   * Priority order:
   *   1. Explicit / Compose / Target dependencies
   *   2. Prometheus downstream metrics (downstream_requests_total)
   *   3. Kubernetes container env variables / ConfigMap URLs
   *   4. Log references (service/port calls)
   *   5. Ingress-to-backend topology heuristic fallback
   */
  async inferDependencyGraph(topology, { metricsEdges = [], logs = [] } = {}) {
    const deployments = topology.deployments || [];
    const nodes = deployments.map(d => ({
      id: d.name,
      type: 'service',
      replicas: d.replicas || 1,
      ready: d.readyReplicas ?? 1
    }));
    const serviceNames = nodes.map(n => n.id);
    const edges = [];

    // 1. Explicit, compose, target-manifest, and pushed dependencies
    edges.push(...this.explicitDependencies);
    edges.push(...this.pushedTelemetry.dependencies);

    // 2. Prometheus downstream request counter inference
    edges.push(...metricsEdges);

    // 3. Kubernetes container environment & ConfigMap URL inference
    deployments.forEach(dep => {
      (dep.containers || []).forEach(cnt => {
        const envValues = Object.values(cnt.env || {});
        const envBlob = envValues.join('\n').toLowerCase();
        serviceNames.forEach(otherSvc => {
          if (otherSvc === dep.name) return;
          const escaped = otherSvc.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          if (new RegExp(`(^|[:/\\s="'-])${escaped}([:/\\s"'._-]|$)`, 'i').test(envBlob)) {
            edges.push({ source: dep.name, target: otherSvc, type: 'k8s_env_inferred' });
          }
        });
      });
    });

    // 4. Cross-service invocation inference from harvested logs
    if (Array.isArray(logs) && logs.length > 0 && serviceNames.length > 1) {
      logs.forEach(l => {
        const src = l.serviceName || l.service;
        const msg = l.line || l.message || '';
        if (!src || !serviceNames.includes(src)) return;
        serviceNames.forEach(candidate => {
          if (candidate !== src && msg.toLowerCase().includes(candidate.toLowerCase())) {
            edges.push({ source: src, target: candidate, type: 'log_inferred' });
          }
        });
      });
    }

    const deduped = this._dedupeEdges(
      edges.filter(e => serviceNames.includes(e.source) && serviceNames.includes(e.target) && e.source !== e.target)
    );

    if (deduped.length > 0) {
      return { nodes, edges: deduped };
    }

    // 5. Fallback Ingress -> Backend heuristic when no runtime/env edges exist yet
    const frontendCandidates = nodes.filter(n => /frontend|gateway|ingress|web|proxy|bff|edge/i.test(n.id));
    const backendCandidates = nodes.filter(n => !/frontend|gateway|ingress|web|proxy|bff|edge/i.test(n.id));
    const fallbackEdges = [];

    if (frontendCandidates.length > 0 && backendCandidates.length > 0) {
      frontendCandidates.forEach(f => {
        backendCandidates.forEach(b => {
          fallbackEdges.push({ source: f.id, target: b.id, type: 'inferred_ingress' });
        });
      });
    }

    return { nodes, edges: fallbackEdges };
  }

  _dedupeEdges(edges) {
    const seen = new Set();
    const out = [];
    for (const e of edges) {
      if (!e || !e.source || !e.target) continue;
      const key = `${e.source}->${e.target}`;
      if (!seen.has(key)) {
        seen.add(key);
        out.push(e);
      }
    }
    return out;
  }

  /**
   * Generate an aggregate Multimodal Telemetry Snapshot for ANY unmanaged application.
   * Always returns normalized array metrics, inferred DAG, logs, and events compatible with MultimodalRcaEngine.
   */
  async getMultimodalSnapshot() {
    let topology;
    const registered = this.getRegisteredTargets();

    if (registered.length > 0) {
      topology = {
        namespace: this.namespace,
        discoveredAt: new Date().toISOString(),
        serviceCount: registered.length,
        deploymentCount: registered.length,
        podCount: registered.length,
        deployments: registered.map(t => ({
          name: t.name,
          port: t.port,
          url: t.url,
          replicas: 1,
          readyReplicas: 1,
          labels: { app: t.name },
          containers: [{ name: t.name, ports: t.port ? [t.port] : [], env: {} }]
        })),
        services: registered.map(t => ({
          name: t.name,
          type: 'HTTP',
          clusterIP: '127.0.0.1',
          ports: t.port ? [{ port: t.port, targetPort: t.port, name: 'http' }] : [],
          selector: { app: t.name }
        })),
        pods: registered.map(t => ({
          name: `${t.name}-live`,
          phase: 'Running',
          ready: true,
          podIP: '127.0.0.1',
          nodeName: 'unmanaged-host',
          labels: { app: t.name },
          restartCount: 0,
          containerStatuses: []
        }))
      };
    } else {
      topology = await this.discovery.discoverTopology();
    }

    const podMetrics = await this.harvestPodMetrics();
    const warningEvents = await this.harvestEvents();
    const recentLogs = registered.length > 0
      ? [...this.pushedTelemetry.logs]
      : await this.logHarvester.fetchRecentLogs(30);

    const activeAnomalies = [];
    const normalizedMetrics = [];
    const metricsEdges = [];
    const knownServiceNames = (topology.deployments || []).map(d => d.name);

    // 1. Probe registered HTTP targets dynamically (zero hardcoding)
    const probedServiceNames = new Set();
    for (const target of registered) {
      probedServiceNames.add(target.name);

      if (!target.url && this.pushedTelemetry.metrics.has(target.name)) {
        const pushed = this.pushedTelemetry.metrics.get(target.name);
        normalizedMetrics.push(pushed);
        continue;
      }

      if (!target.url) {
        normalizedMetrics.push({
          serviceName: target.name,
          podName: `${target.name}-live`,
          status: 'UP',
          ready: true,
          restarts: 0
        });
        continue;
      }

      const probeStart = Date.now();
      let up = false;
      let isReady = false;
      let readyStatus = 503;

      try {
        const hRes = await http.get(`${target.url}${target.healthPath || '/health'}`, {
          timeout: 500,
          validateStatus: () => true
        });
        up = hRes.status < 500;
      } catch (_) {
        up = false;
      }

      if (up) {
        try {
          const rRes = await http.get(`${target.url}${target.readyPath || '/ready'}`, {
            timeout: 500,
            validateStatus: () => true
          });
          readyStatus = rRes.status;
          isReady = rRes.status === 200;
        } catch (_) {
          isReady = false;
        }
      }

      const probeLatencyMs = Date.now() - probeStart;
      let parsed = { httpRequests: 0, httpErrors: 0, dbErrors: 0, memoryMb: 0, cpuSeconds: 0, avgLatencyMs: 0 };

      if (up) {
        try {
          const mRes = await http.get(`${target.url}${target.metricsPath || '/metrics'}`, { timeout: 500 });
          if (typeof mRes.data === 'string') {
            parsed = parsePrometheusMetrics(mRes.data);
            metricsEdges.push(...this._extractDownstreamEdgesFromMetrics(target.name, mRes.data, knownServiceNames));
          }
        } catch (_) {}

        try {
          const lRes = await http.get(`${target.url}${target.logsPath || '/logs'}`, { timeout: 400 });
          const rawLogList = Array.isArray(lRes.data?.logs) ? lRes.data.logs : (Array.isArray(lRes.data) ? lRes.data : []);
          for (const l of rawLogList) {
            const line = l.msg || l.message || l.line || (typeof l === 'string' ? l : JSON.stringify(l));
            const lvl = String(l.level || 'info').toLowerCase();
            const isAnom = Boolean(l.isAnomaly) || ['error', 'fatal', 'warn'].includes(lvl) ||
              this.logHarvester.anomalyPatterns.some(p => p.test(line));
            recentLogs.push({
              serviceName: target.name,
              service: target.name,
              line,
              level: lvl,
              timestamp: l.timestamp || l.time || new Date().toISOString(),
              isAnomaly: isAnom
            });
          }
        } catch (_) {}
      }

      // Also harvest Docker container or local file logs if configured
      if (target.dockerContainer) {
        recentLogs.push(...this.logHarvester.fetchDockerLogs(target.dockerContainer, target.name, 25));
      }
      if (target.logFile) {
        recentLogs.push(...this.logHarvester.fetchFileLogs(target.logFile, target.name, 25));
      }

      const base = this.metricBaselines.get(target.name) || { httpRequests: 0, httpErrors: 0, dbErrors: 0 };
      const deltaReqs = Math.max(0, parsed.httpRequests - base.httpRequests);
      const deltaErrs = Math.max(0, parsed.httpErrors - base.httpErrors);
      const deltaDbErrs = Math.max(0, parsed.dbErrors - base.dbErrors);
      const errorRate = deltaReqs > 0 ? deltaErrs / deltaReqs : 0;
      const effectiveLatency = Math.max(Math.round(parsed.avgLatencyMs || 0), up ? probeLatencyMs : 0);

      // Compute real CPU millicores from Prometheus CPU counter delta
      const nowMs = Date.now();
      const prevCpu = this.prevCpuSamples.get(target.name);
      let realCpuMillicores = 0;
      if (prevCpu && parsed.cpuSeconds >= prevCpu.cpuSeconds) {
        const elapsedSec = Math.max(0.1, (nowMs - prevCpu.tsMs) / 1000);
        realCpuMillicores = Math.round(((parsed.cpuSeconds - prevCpu.cpuSeconds) / elapsedSec) * 1000);
      }
      this.prevCpuSamples.set(target.name, { cpuSeconds: parsed.cpuSeconds || 0, tsMs: nowMs });

      if (!up) {
        warningEvents.push({
          id: `http-down-${target.name}`,
          reason: 'CrashLoopBackOff',
          message: `Unmanaged HTTP target ${target.name} (${target.url}) is unreachable`,
          involvedObject: { kind: 'Service', name: target.name },
          count: 1,
          lastTimestamp: new Date().toISOString()
        });
      } else if (!isReady) {
        warningEvents.push({
          id: `http-unready-${target.name}`,
          reason: 'Unhealthy',
          message: `Readiness probe failed (HTTP ${readyStatus}) on ${target.name} (${target.url})`,
          involvedObject: { kind: 'Service', name: target.name },
          count: 1,
          lastTimestamp: new Date().toISOString()
        });
      }

      const pushedOverrides = this.pushedTelemetry.metrics.get(target.name) || {};
      const metricEntry = {
        serviceName: target.name,
        podName: `${target.name}-live`,
        url: target.url,
        port: target.port,
        status: up ? 'UP' : 'DOWN',
        ready: isReady,
        cpuUsage: pushedOverrides.cpuUsage || `${realCpuMillicores}m`,
        memoryUsage: pushedOverrides.memoryUsage || `${parsed.memoryMb || 0}Mi`,
        restarts: up ? 0 : 1,
        httpRequests: deltaReqs,
        httpErrors: pushedOverrides.httpErrors ?? deltaErrs,
        dbErrors: pushedOverrides.dbErrors ?? deltaDbErrs,
        errorRate: parseFloat(errorRate.toFixed(3)),
        avgLatencyMs: pushedOverrides.avgLatencyMs ?? effectiveLatency
      };

      normalizedMetrics.push(metricEntry);

      // Update live pod status in topology so UI shows true state
      const podObj = topology.pods.find(p => p.labels?.app === target.name);
      if (podObj) {
        podObj.phase = up ? 'Running' : 'Failed';
        podObj.ready = isReady;
        podObj.restartCount = up ? 0 : 1;
      }

      if (!up || !isReady || metricEntry.httpErrors > 0 || metricEntry.dbErrors > 0) {
        activeAnomalies.push({
          service: target.name,
          anomalyType: !up ? 'ServiceUnreachable' : (isReady ? 'HttpErrors' : 'ServiceDegraded'),
          severity: !up ? 'CRITICAL' : 'HIGH',
          evidence: `${target.name} probe HTTP ${readyStatus} (httpErrors=${metricEntry.httpErrors}, dbErrors=${metricEntry.dbErrors})`
        });
      }
    }

    // 2. Include Kubernetes Pods & Top Metrics for any K8s deployments not already handled via HTTP
    for (const pod of (topology.pods || [])) {
      const svc = pod.labels?.app || pod.name.replace(/-[a-z0-9]+-[a-z0-9]+$/, '').replace(/-[0-9]+$/, '');
      if (probedServiceNames.has(svc)) continue;

      const topMatch = podMetrics.find(pm => pm.podName === pod.name || pm.serviceName === svc);
      const isPodUp = pod.phase === 'Running';
      const isPodReady = pod.ready !== undefined ? pod.ready : isPodUp;

      const waitingReasons = (pod.containerStatuses || []).map(c => c.waitingReason).filter(Boolean);
      const terminatedReasons = (pod.containerStatuses || []).map(c => c.terminatedReason).filter(Boolean);

      if (waitingReasons.includes('CrashLoopBackOff')) {
        warningEvents.push({
          id: `k8s-backoff-${pod.name}`,
          reason: 'CrashLoopBackOff',
          message: `Pod ${pod.name} is in CrashLoopBackOff`,
          involvedObject: { kind: 'Pod', name: svc },
          count: 1
        });
      }
      if (terminatedReasons.includes('OOMKilled')) {
        warningEvents.push({
          id: `k8s-oom-${pod.name}`,
          reason: 'OOMKilled',
          message: `Pod ${pod.name} terminated with OOMKilled`,
          involvedObject: { kind: 'Pod', name: svc },
          count: 1
        });
      }

      normalizedMetrics.push({
        serviceName: svc,
        podName: pod.name,
        status: isPodUp ? 'UP' : 'DOWN',
        ready: isPodReady,
        cpuUsage: topMatch?.cpuUsage || '0m',
        memoryUsage: topMatch?.memoryUsage || '0Mi',
        restarts: pod.restartCount || 0
      });

      if (pod.restartCount > 2) {
        activeAnomalies.push({
          service: svc,
          podName: pod.name,
          anomalyType: 'HighRestartCount',
          severity: 'HIGH',
          evidence: `Pod restarted ${pod.restartCount} times`
        });
      }
      if (!isPodUp || !isPodReady) {
        activeAnomalies.push({
          service: svc,
          podName: pod.name,
          anomalyType: `Pod_${pod.phase}`,
          severity: 'CRITICAL',
          evidence: `Pod ${pod.name} phase=${pod.phase}, ready=${isPodReady}`
        });
      }
    }

    // 3. Log anomaly summary
    const errorLogs = recentLogs.filter(l => l.isAnomaly);
    const errorsByService = {};
    errorLogs.forEach(l => {
      const s = l.serviceName || l.service;
      errorsByService[s] = (errorsByService[s] || 0) + 1;
    });
    Object.entries(errorsByService).forEach(([svc, count]) => {
      if (count >= 2) {
        activeAnomalies.push({
          service: svc,
          anomalyType: 'HighErrorLogFrequency',
          severity: 'HIGH',
          evidence: `${count} critical/error log occurrences detected`
        });
      }
    });

    // 4. Warning events summary
    warningEvents.forEach(ev => {
      activeAnomalies.push({
        service: ev.involvedObject?.name?.split('-')[0] || 'unknown',
        anomalyType: `K8sEvent_${ev.reason}`,
        severity: 'MEDIUM',
        evidence: `${ev.reason}: ${ev.message}`
      });
    });

    const dependencyGraph = await this.inferDependencyGraph(topology, {
      metricsEdges,
      logs: recentLogs
    });

    // Aggregate real live summary across all discovered/probed services
    const totalRequests = normalizedMetrics.reduce((acc, m) => acc + (m.httpRequests || 0), 0);
    const totalErrors = normalizedMetrics.reduce((acc, m) => acc + (m.httpErrors || 0) + (m.dbErrors || 0), 0);
    const avgLatencyMs = normalizedMetrics.length > 0
      ? Math.round(normalizedMetrics.reduce((acc, m) => acc + (m.avgLatencyMs || 0), 0) / normalizedMetrics.length)
      : 0;
    const errorPercentage = totalRequests > 0
      ? ((totalErrors / totalRequests) * 100).toFixed(1)
      : (activeAnomalies.length > 0 ? '100.0' : '0.0');

    const nowTs = Date.now();
    let liveRps = 0;
    if (this.prevTrafficSample && totalRequests >= this.prevTrafficSample.totalRequests) {
      const dt = Math.max(0.5, (nowTs - this.prevTrafficSample.ts) / 1000);
      liveRps = parseFloat(((totalRequests - this.prevTrafficSample.totalRequests) / dt).toFixed(2));
    }
    this.prevTrafficSample = { totalRequests, ts: nowTs };

    return {
      mode: this.connectionMode,
      connectedNamespace: this.namespace,
      timestamp: new Date().toISOString(),
      clusterStatus: activeAnomalies.length > 0 ? 'ANOMALY_DETECTED' : 'HEALTHY',
      anomalyCount: activeAnomalies.length,
      activeAnomalies,
      liveSummary: {
        totalRequests,
        totalErrors,
        errorPercentage,
        avgLatencyMs,
        rps: liveRps
      },
      topology: {
        deployments: topology.deployments,
        services: topology.services,
        pods: topology.pods,
        inferredGraph: dependencyGraph,
        inferredDependencies: dependencyGraph.edges
      },
      metrics: normalizedMetrics,
      podResourceUsage: podMetrics,
      logs: {
        totalCaptured: recentLogs.length,
        anomalousCount: errorLogs.length,
        anomalies: errorLogs,
        sample: recentLogs.slice(0, 30)
      },
      events: warningEvents.slice(0, 15)
    };
  }
}

module.exports = UnmanagedConnector;
