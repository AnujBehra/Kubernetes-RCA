'use strict';

const { execSync, spawn } = require('child_process');

/**
 * Universal Multi-Pod Log Streamer and Real-Time Anomaly Harvester.
 * Works with ANY arbitrary Kubernetes application without requiring OTel or Pino.
 * Intercepts stdout/stderr across all pods in a namespace and extracts semantic signals.
 */
class LogHarvester {
  constructor({ namespace = 'default', kubeconfig = null, context = null, bufferLimit = 500 } = {}) {
    this.namespace = namespace;
    this.kubeconfig = kubeconfig;
    this.context = context;
    this.bufferLimit = bufferLimit;
    this.logBuffer = [];
    this.streamingProcesses = new Map();
    this.isStreaming = false;

    // Common error signatures across tech stacks (Java, Python, Go, Node, Rust, C#, DBs)
    this.anomalyPatterns = [
      /\b(FATAL|CRITICAL|ERROR|ERR|PANIC)\b/i,
      /\b(Exception|StackTrace|Traceback|NullPointerException|Segmentation fault)\b/i,
      /\b(ECONNREFUSED|ETIMEDOUT|ECONNRESET|EHOSTUNREACH)\b/i,
      /\b(timeout|timed\s*out|deadline\s*exceeded)\b/i,
      /\b(out\s*of\s*memory|oom|killed|heap\s*dump)\b/i,
      /\b(connection\s*refused|broken\s*pipe|bad\s*gateway|service\s*unavailable)\b/i,
      /\b(HTTP\s*(?:499|500|502|503|504))\b/i,
      /\b(database\s*(?:error|down|refused|deadlock))\b/i
    ];
  }

  setNamespace(namespace) {
    this.namespace = namespace;
  }

  _buildCommandArgs(baseArgs) {
    const args = [...baseArgs, '-n', this.namespace];
    if (this.kubeconfig) args.unshift('--kubeconfig', this.kubeconfig);
    if (this.context) args.unshift('--context', this.context);
    return args;
  }

  /**
   * Parse a single raw log line into a structured entry with anomaly detection.
   */
  parseLine(rawLine, podName, serviceName) {
    const cleanLine = rawLine.trim();
    if (!cleanLine) return null;

    let isAnomaly = false;
    let detectedPattern = null;

    for (const pattern of this.anomalyPatterns) {
      if (pattern.test(cleanLine)) {
        isAnomaly = true;
        detectedPattern = pattern.source;
        break;
      }
    }

    // Attempt JSON parsing if the unmanaged app emits JSON
    let parsedJson = null;
    try {
      if (cleanLine.startsWith('{') && cleanLine.endsWith('}')) {
        parsedJson = JSON.parse(cleanLine);
      }
    } catch (_) {}

    const entry = {
      id: `log-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`,
      timestamp: (parsedJson && parsedJson.timestamp) || (parsedJson && parsedJson.time) || new Date().toISOString(),
      namespace: this.namespace,
      serviceName: serviceName || podName.split('-')[0] || 'unknown',
      podName,
      level: isAnomaly ? 'ERROR' : ((parsedJson && parsedJson.level) || 'INFO'),
      message: (parsedJson && (parsedJson.message || parsedJson.msg)) || cleanLine,
      isAnomaly,
      patternMatch: detectedPattern,
      raw: cleanLine
    };

    this.logBuffer.unshift(entry);
    if (this.logBuffer.length > this.bufferLimit) {
      this.logBuffer.pop();
    }

    return entry;
  }

  /**
   * Snapshot recent logs for all pods in the namespace.
   * Useful when streaming is not active or for instant inspection.
   * @param {number} tailLines - Number of lines per container
   */
  async fetchRecentLogs(tailLines = 50) {
    try {
      // Get all pods in namespace
      const args = this._buildCommandArgs(['get', 'pods', '-o', 'jsonpath={.items[*].metadata.name}']);
      const stdout = execSync(`kubectl ${args.join(' ')}`, { encoding: 'utf-8', timeout: 5000 });
      const podNames = stdout.trim().split(/\s+/).filter(Boolean);

      const entries = [];
      for (const pod of podNames) {
        try {
          const logArgs = this._buildCommandArgs(['logs', pod, '--tail', String(tailLines), '--all-containers=true']);
          const rawLogs = execSync(`kubectl ${logArgs.join(' ')}`, { encoding: 'utf-8', timeout: 5000 });
          const lines = rawLogs.split('\n');
          const serviceName = pod.replace(/-[a-z0-9]+-[a-z0-9]+$/, '').replace(/-[0-9]+$/, '');

          lines.forEach(line => {
            const parsed = this.parseLine(line, pod, serviceName);
            if (parsed) entries.push(parsed);
          });
        } catch (_) {}
      }

      return entries;
    } catch (err) {
      return [];
    }
  }

  /**
   * Query the stored log buffer with optional filters.
   */
  getLogs({ serviceName, anomalyOnly = false, limit = 100 } = {}) {
    let result = this.logBuffer;
    if (serviceName) {
      result = result.filter(l => l.serviceName.toLowerCase() === serviceName.toLowerCase());
    }
    if (anomalyOnly) {
      result = result.filter(l => l.isAnomaly);
    }
    return result.slice(0, limit);
  }

  /**
   * Clear in-memory log buffer.
   */
  clearBuffer() {
    this.logBuffer.length = 0;
  }
}

module.exports = LogHarvester;
