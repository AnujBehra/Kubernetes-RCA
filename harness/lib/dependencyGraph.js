'use strict';

/**
 * Directed Service Dependency Graph (Phase 5).
 *
 * Edge convention: source (caller) -> target (dependency).
 * Supports both dynamically discovered edges (Kubernetes env/ConfigMaps, Prometheus metrics)
 * and a clearly documented statically configured fallback topology for the microservice testbed.
 */
const STATIC_TESTBED_EDGES = [
  { source: 'api-gateway', target: 'order-service', type: 'static_configured' },
  { source: 'api-gateway', target: 'user-service', type: 'static_configured' },
  { source: 'order-service', target: 'user-service', type: 'static_configured' },
  { source: 'order-service', target: 'inventory-service', type: 'static_configured' },
  { source: 'order-service', target: 'payment-service', type: 'static_configured' }
];

class ServiceDependencyGraph {
  constructor({ nodes = [], edges = [], topologySource = 'unknown' } = {}) {
    this.nodes = new Set();
    this.outgoing = new Map(); // caller -> Set<dependency>
    this.incoming = new Map(); // dependency -> Set<caller>
    this.edgeList = [];
    this.topologySource = topologySource;

    nodes.forEach(n => this.addNode(typeof n === 'string' ? n : n.id || n.name));
    edges.forEach(e => this.addEdge(e.source, e.target, e.type));
  }

  /**
   * Build the documented static topology when runtime trace/mesh discovery is unavailable.
   */
  static fromStaticTestbed(services = ['api-gateway', 'user-service', 'order-service', 'inventory-service', 'payment-service']) {
    return new ServiceDependencyGraph({
      nodes: services,
      edges: STATIC_TESTBED_EDGES.filter(e => services.includes(e.source) && services.includes(e.target)),
      topologySource: 'static_configured'
    });
  }

  /**
   * Construct graph from a snapshot topology object, falling back safely if edges are missing.
   */
  static fromTopologySnapshot(topology = {}) {
    const services = (topology.deployments || topology.services || topology.nodes || [])
      .map(item => (typeof item === 'string' ? item : (item.name || item.id)))
      .filter(Boolean);

    const discoveredEdges = topology.inferredDependencies || topology.inferredGraph?.edges || topology.edges || [];
    if (discoveredEdges.length > 0) {
      const hasStatic = discoveredEdges.every(e => e.type === 'static_configured');
      return new ServiceDependencyGraph({
        nodes: services,
        edges: discoveredEdges,
        topologySource: hasStatic ? 'static_configured' : 'discovered'
      });
    }

    // Documented static fallback if topology belongs to the 5-service testbed
    if (services.includes('api-gateway') && services.includes('order-service')) {
      return ServiceDependencyGraph.fromStaticTestbed(services);
    }

    return new ServiceDependencyGraph({ nodes: services, edges: [], topologySource: 'empty' });
  }

  addNode(id) {
    if (!id || typeof id !== 'string') return;
    if (!this.nodes.has(id)) {
      this.nodes.add(id);
      this.outgoing.set(id, new Set());
      this.incoming.set(id, new Set());
    }
  }

  /**
   * Add a directed edge caller -> dependency (ignores invalid/self-loop duplicates).
   */
  addEdge(caller, dependency, type = 'directed') {
    if (!caller || !dependency || caller === dependency) return;
    this.addNode(caller);
    this.addNode(dependency);

    if (!this.outgoing.get(caller).has(dependency)) {
      this.outgoing.get(caller).add(dependency);
      this.incoming.get(dependency).add(caller);
      this.edgeList.push({ source: caller, target: dependency, type });
    }
  }

  getNodes() {
    return Array.from(this.nodes);
  }

  /**
   * Direct callers of `service` (upstream services affected if `service` degrades).
   */
  getUpstream(service) {
    return this.incoming.has(service) ? Array.from(this.incoming.get(service)) : [];
  }

  /**
   * Direct dependencies called by `service` (downstream services).
   */
  getDownstream(service) {
    return this.outgoing.has(service) ? Array.from(this.outgoing.get(service)) : [];
  }

  /**
   * Cycle-safe BFS returning all transitive upstream callers of `service` (excluding `service`).
   */
  getTransitiveUpstream(service) {
    if (!this.nodes.has(service)) return [];
    const visited = new Set([service]);
    const queue = [service];
    const upstream = [];

    while (queue.length > 0) {
      const current = queue.shift();
      for (const caller of this.getUpstream(current)) {
        if (!visited.has(caller)) {
          visited.add(caller);
          upstream.push(caller);
          queue.push(caller);
        }
      }
    }
    return upstream;
  }

  /**
   * Cycle-safe BFS returning all transitive downstream dependencies of `service` (excluding `service`).
   */
  getTransitiveDownstream(service) {
    if (!this.nodes.has(service)) return [];
    const visited = new Set([service]);
    const queue = [service];
    const downstream = [];

    while (queue.length > 0) {
      const current = queue.shift();
      for (const dep of this.getDownstream(current)) {
        if (!visited.has(dep)) {
          visited.add(dep);
          downstream.push(dep);
          queue.push(dep);
        }
      }
    }
    return downstream;
  }

  /**
   * Shortest cycle-safe directed path from `source` to `target`.
   */
  getShortestPath(source, target) {
    if (!this.nodes.has(source) || !this.nodes.has(target)) return [];
    if (source === target) return [source];

    const visited = new Set([source]);
    const queue = [[source]];

    while (queue.length > 0) {
      const path = queue.shift();
      const tail = path[path.length - 1];
      for (const next of this.getDownstream(tail)) {
        if (next === target) return [...path, next];
        if (!visited.has(next)) {
          visited.add(next);
          queue.push([...path, next]);
        }
      }
    }
    return [];
  }

  /**
   * Reconstruct the suspected failure propagation path ending at `rootCause`.
   * Starts from the highest anomalous upstream caller (preferring ingress if affected).
   */
  buildPropagationPath(rootCause, anomalousServices = []) {
    if (!rootCause || !this.nodes.has(rootCause)) return rootCause ? [rootCause] : [];

    const anomalousSet = new Set(anomalousServices);
    const upstream = this.getTransitiveUpstream(rootCause);
    const anomalousUpstream = upstream.filter(u => anomalousSet.has(u));

    // Prefer an anomalous ingress/entry caller first, then any top-most upstream caller
    const entryCandidates = (anomalousUpstream.length > 0 ? anomalousUpstream : upstream)
      .sort((a, b) => {
        const aIn = this.getUpstream(a).length;
        const bIn = this.getUpstream(b).length;
        return aIn - bIn;
      });

    for (const start of entryCandidates) {
      const path = this.getShortestPath(start, rootCause);
      if (path.length >= 2) return path;
    }

    return [rootCause];
  }

  toJSON() {
    return {
      topologySource: this.topologySource,
      nodes: this.getNodes().map(id => ({
        id,
        upstreamCount: this.getUpstream(id).length,
        downstreamCount: this.getDownstream(id).length
      })),
      edges: [...this.edgeList]
    };
  }
}

module.exports = {
  ServiceDependencyGraph,
  STATIC_TESTBED_EDGES
};
