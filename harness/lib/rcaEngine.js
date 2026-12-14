'use strict';

/**
 * Multimodal Root Cause Analysis (RCA) Engine.
 *
 * Analyzes multimodal telemetry (Metrics, Structured Logs, Warning Events, Inferred Dependency Graph)
 * to automatically localize the culprit microservice and determine root fault cause across any
 * managed or unmanaged application topology.
 */
class MultimodalRcaEngine {
  constructor({ confidenceThreshold = 0.6 } = {}) {
    this.confidenceThreshold = confidenceThreshold;
  }

  /**
   * Perform real-time Root Cause Analysis on a multimodal snapshot.
   * @param {Object} snapshot - Multimodal snapshot from UnmanagedConnector or LocalClusterManager
   * @returns {Object} Full RCA diagnosis and recommended remediation
   */
  analyze(snapshot) {
    const startTime = Date.now();
    const services = (snapshot.topology?.deployments || []).map(d => d.name);
    const dependencies = snapshot.topology?.inferredDependencies || snapshot.topology?.inferredGraph?.edges || [];
    const metrics = Array.isArray(snapshot.metrics)
      ? snapshot.metrics
      : (Array.isArray(snapshot.metrics?.podResourceUsage) ? snapshot.metrics.podResourceUsage : []);
    const logs = snapshot.logs?.anomalies || [];
    const events = snapshot.events || [];

    if (services.length === 0) {
      return {
        hasAnomaly: false,
        rootCauseService: null,
        confidence: 0,
        message: 'No microservices discovered in target application'
      };
    }

    const scores = {};
    const evidence = {};

    services.forEach(svc => {
      scores[svc] = {
        total: 0,
        metricsScore: 0,
        logsScore: 0,
        eventsScore: 0,
        inferredFaultType: 'unknown'
      };
      evidence[svc] = {
        metrics: [],
        logs: [],
        events: []
      };
    });

    // 1. Evaluate Metrics Signals (CPU, Memory, Restarts, Readiness, DB & HTTP errors, Latency)
    metrics.forEach(m => {
      const svc = this._matchService(m.serviceName || m.podName, services);
      if (!svc || !scores[svc]) return;

      let cpuVal = 0;
      if (m.cpuUsage) {
        cpuVal = parseInt(String(m.cpuUsage).replace(/m$/, ''), 10) || 0;
      }
      let memVal = 0;
      if (m.memoryUsage) {
        memVal = parseInt(String(m.memoryUsage).replace(/Mi$/, ''), 10) || 0;
      }

      if (cpuVal > 300) {
        scores[svc].metricsScore += Math.min(cpuVal / 100, 5);
        evidence[svc].metrics.push(`High CPU utilization: ${m.cpuUsage}`);
        scores[svc].inferredFaultType = 'cpu_saturation';
      }

      if (memVal > 250) {
        scores[svc].metricsScore += Math.min(memVal / 50, 5);
        evidence[svc].metrics.push(`High memory utilization: ${m.memoryUsage}`);
        if (scores[svc].inferredFaultType === 'unknown') {
          scores[svc].inferredFaultType = 'memory_leak';
        }
      }

      if (m.restarts && m.restarts > 0) {
        scores[svc].metricsScore += m.restarts * 3;
        evidence[svc].metrics.push(`Container restart count: ${m.restarts}`);
        scores[svc].inferredFaultType = 'pod_crash';
      }

      if (m.ready === false || m.status === 'DOWN') {
        scores[svc].metricsScore += 6.0;
        evidence[svc].metrics.push(`Service status: ${m.status || 'NOT_READY'} (/ready check failed)`);
        if (scores[svc].inferredFaultType === 'unknown') {
          scores[svc].inferredFaultType = m.status === 'DOWN' ? 'pod_crash' : 'service_outage';
        }
      }

      if (m.dbErrors && m.dbErrors > 0) {
        scores[svc].metricsScore += Math.min(m.dbErrors * 2.5, 8);
        evidence[svc].metrics.push(`Database query errors: ${m.dbErrors}`);
        scores[svc].inferredFaultType = 'database_error';
      }

      if (m.httpErrors && m.httpErrors > 0) {
        const errBoost = Math.min(m.httpErrors * 0.8, 6);
        scores[svc].metricsScore += errBoost;
        evidence[svc].metrics.push(`HTTP 4xx/5xx error count: ${m.httpErrors}${m.errorRate ? ` (${Math.round(m.errorRate * 100)}%)` : ''}`);
        if (scores[svc].inferredFaultType === 'unknown') {
          scores[svc].inferredFaultType = 'http_error_spike';
        }
      }

      if (m.avgLatencyMs && m.avgLatencyMs > 800) {
        scores[svc].metricsScore += Math.min(m.avgLatencyMs / 500, 6);
        evidence[svc].metrics.push(`Elevated avg latency: ${Math.round(m.avgLatencyMs)}ms`);
        if (scores[svc].inferredFaultType === 'unknown') {
          scores[svc].inferredFaultType = 'latency_degradation';
        }
      }
    });

    // 2. Evaluate Log Signals (Errors, Exceptions, Panics, 5xx)
    logs.forEach(log => {
      const svc = this._matchService(log.service || log.serviceName || log.podName, services);
      if (!svc || !scores[svc]) return;

      const line = log.line || log.message || log.raw || '';
      let weight = 1.0;

      if (/database|postgres|relation.*does not exist|pool.*timeout|db_failure|DB_CONNECTION_ERROR|SQLException/i.test(line)) {
        weight = 4.5;
        scores[svc].inferredFaultType = 'database_error';
      } else if (/payment.*declined|payment_fail|PAYMENT_FAILED/i.test(line)) {
        weight = 4.5;
        scores[svc].inferredFaultType = 'payment_failure';
      } else if (/downstream.*timeout|service.*timeout|inventory.*timeout|request.*hang|timeout_fault/i.test(line)) {
        weight = 4.5;
        scores[svc].inferredFaultType = 'service_timeout';
      } else if (/FATAL|PANIC|SIGKILL|SIGSEGV|OOM|OutOfMemoryError/i.test(line)) {
        weight = 4.0;
        scores[svc].inferredFaultType = 'pod_crash';
      } else if (/Injected Fault/i.test(line)) {
        weight = 4.0;
        if (scores[svc].inferredFaultType === 'unknown') {
          scores[svc].inferredFaultType = 'injected_fault';
        }
      } else if (/ECONNREFUSED|connection refused|timeout|ETIMEDOUT|EHOSTUNREACH/i.test(line)) {
        weight = 2.0;
        if (scores[svc].inferredFaultType === 'unknown') {
          scores[svc].inferredFaultType = 'network_partition';
        }
      } else if (/HTTP\s*(500|502|503|504)/i.test(line)) {
        weight = 1.5;
        if (scores[svc].inferredFaultType === 'unknown') {
          scores[svc].inferredFaultType = 'service_outage';
        }
      } else {
        weight = 1.2;
      }

      scores[svc].logsScore += weight;
      if (evidence[svc].logs.length < 5) {
        evidence[svc].logs.push(line.trim());
      }
    });

    // 3. Evaluate Warning Events (OOMKilled, BackOff, Unhealthy)
    events.forEach(ev => {
      const objName = ev.involvedObject?.name || '';
      const svc = this._matchService(objName, services);
      if (!svc || !scores[svc]) return;

      const reason = ev.reason || '';
      const msg = ev.message || '';
      let weight = 2.0;

      if (/OOMKilled/i.test(reason) || /OOM/i.test(msg)) {
        weight = 5.0;
        scores[svc].inferredFaultType = 'memory_leak';
      } else if (/CrashLoopBackOff|BackOff/i.test(reason)) {
        weight = 4.5;
        scores[svc].inferredFaultType = 'pod_crash';
      } else if (/Unhealthy/i.test(reason)) {
        weight = 3.0;
        if (scores[svc].inferredFaultType === 'unknown') {
          scores[svc].inferredFaultType = 'service_outage';
        }
      } else if (/Failed/i.test(reason)) {
        weight = 2.5;
      }

      scores[svc].eventsScore += weight * (ev.count || 1);
      evidence[svc].events.push(`[${reason}] ${msg}`);
    });

    // 4. Calculate Aggregate Raw Scores
    services.forEach(svc => {
      scores[svc].total =
        scores[svc].metricsScore * 1.5 +
        scores[svc].logsScore * 2.0 +
        scores[svc].eventsScore * 2.5;
    });

    // 5. Two-Pass Topological Blame Propagation
    for (let pass = 0; pass < 2; pass++) {
      dependencies.forEach(dep => {
        const src = dep.source;
        const target = dep.target;
        if (scores[src] && scores[target]) {
          if (scores[target].total > 0 && scores[src].total > 0) {
            const transfer = scores[src].total * 0.4;
            scores[target].total += transfer;
            scores[src].total = Math.max(0.5, scores[src].total - transfer * 0.5);
          }
        }
      });
    }

    const rankedCandidates = [...services].sort((a, b) => scores[b].total - scores[a].total);
    const topCandidate = rankedCandidates[0];
    const topScore = scores[topCandidate].total;

    const hasAnomaly = topScore >= 2.0;
    const confidence = hasAnomaly
      ? Math.min(0.99, Math.max(0.65, topScore / (topScore + 10)))
      : 0;

    const causalPath = this._buildCausalPath(topCandidate, dependencies, services);
    const recommendedAction = this._recommendRemediation(
      topCandidate,
      scores[topCandidate].inferredFaultType
    );

    const inferenceDurationMs = Date.now() - startTime;

    return {
      hasAnomaly,
      rootCauseService: hasAnomaly ? topCandidate : null,
      confidence: parseFloat(confidence.toFixed(3)),
      faultType: hasAnomaly ? scores[topCandidate].inferredFaultType : null,
      rankedCandidates: hasAnomaly ? rankedCandidates.slice(0, 5) : [],
      causalPath: hasAnomaly ? causalPath : [],
      evidence: hasAnomaly ? evidence[topCandidate] : { metrics: [], logs: [], events: [] },
      recommendedAction: hasAnomaly ? recommendedAction : null,
      scores: hasAnomaly ? scores : {},
      inferenceDurationMs,
      analyzedAt: new Date().toISOString()
    };
  }

  /**
   * Match pod, container, or prefix names cleanly against discovered services.
   */
  _matchService(name, services) {
    if (!name) return null;
    const str = String(name).trim();
    const direct = services.find(s => s === str);
    if (direct) return direct;

    const lower = str.toLowerCase();
    const ci = services.find(s => s.toLowerCase() === lower);
    if (ci) return ci;

    // Prefix match (e.g. "payment-service-7f9b8c-xyz" -> "payment-service")
    const prefix = services.find(s => lower.startsWith(s.toLowerCase()) || s.toLowerCase().startsWith(lower));
    if (prefix) return prefix;

    // Embedded match (e.g. Docker Compose "myproj-payment-service-1" -> "payment-service")
    const sortedLongestFirst = [...services].sort((a, b) => b.length - a.length);
    return sortedLongestFirst.find(s => lower.includes(s.toLowerCase())) || null;
  }

  /**
   * Reconstruct causal dependency propagation path (Ingress -> Intermediate -> Root Cause) using BFS.
   */
  _buildCausalPath(rootCause, dependencies, services) {
    if (!rootCause) return [];

    const ingressNodes = services.filter(s => /gateway|ingress|frontend|proxy|web|bff|edge/i.test(s));

    // Shortest-path BFS from any ingress node to rootCause along directed edges
    for (const startNode of ingressNodes) {
      if (startNode === rootCause) return [rootCause];
      const queue = [[startNode]];
      const visited = new Set([startNode]);

      while (queue.length > 0) {
        const currentPath = queue.shift();
        const tail = currentPath[currentPath.length - 1];
        const outgoing = dependencies.filter(d => d.source === tail).map(d => d.target);

        for (const next of outgoing) {
          if (next === rootCause) {
            return [...currentPath, next];
          }
          if (!visited.has(next)) {
            visited.add(next);
            queue.push([...currentPath, next]);
          }
        }
      }
    }

    // Fallback: backwards parent hop walk from rootCause
    const path = [rootCause];
    let curr = rootCause;
    for (let hop = 0; hop < 4; hop++) {
      const incoming = dependencies.find(d => d.target === curr);
      if (incoming && !path.includes(incoming.source)) {
        path.unshift(incoming.source);
        curr = incoming.source;
      } else {
        break;
      }
    }

    const primaryIngress = ingressNodes[0];
    if (primaryIngress && !path.includes(primaryIngress) && path.length === 1) {
      path.unshift(primaryIngress);
    }

    return path;
  }

  _recommendRemediation(service, faultType) {
    switch (faultType) {
      case 'cpu_saturation':
      case 'memory_leak':
      case 'pod_crash':
        return {
          action: 'rollout_restart',
          service,
          description: `Execute rolling restart on '${service}' to recycle degraded pods/containers.`
        };
      case 'service_outage':
        return {
          action: 'scale_up',
          service,
          replicas: 2,
          description: `Scale '${service}' back up and reset readiness probe.`
        };
      case 'network_partition':
        return {
          action: 'restore_selector',
          service,
          description: `Restore service selector and network connectivity for '${service}'.`
        };
      default:
        return {
          action: 'rollout_restart',
          service,
          description: `Restart or reset fault state on '${service}' to restore baseline health.`
        };
    }
  }
}

module.exports = MultimodalRcaEngine;
