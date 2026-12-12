'use strict';

const fs = require('fs');
const { execSync } = require('child_process');

/**
 * Universal Multi-Source Log Streamer and Real-Time Anomaly Harvester.
 * Works with ANY arbitrary Kubernetes, Docker, HTTP, or local log-file application
 * without requiring OpenTelemetry or Pino instrumentation inside target apps.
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

    // Multi-stack error signatures (Node, Java, Python, Go, Rust, C#, PostgreSQL/Redis)
    this.anomalyPatterns = [
      /\b(FATAL|CRITICAL|ERROR|ERR|PANIC|SEVERE)\b/i,
      /\b(Exception|StackTrace|Traceback|NullPointerException|Segmentation fault|UnhandledPromiseRejection)\b/i,
      /\b(ECONNREFUSED|ETIMEDOUT|ECONNRESET|EHOSTUNREACH|ENOTFOUND)\b/i,
      /\b(timeout|timed\s*out|deadline\s*exceeded)\b/i,
      /\b(out\s*of\s*memory|oom|killed|heap\s*dump|CrashLoopBackOff)\b/i,
      /\b(connection\s*refused|broken\s*pipe|bad\s*gateway|service\s*unavailable|circuit.*open)\b/i,
      /\b(HTTP\s*(?:499|500|502|503|504))\b/i,
      /\b(database\s*(?:error|down|refused|deadlock|timeout)|DB_CONNECTION_ERROR)\b/i,
      /\b(PAYMENT_FAILED|payment.*declined|INVENTORY_FAILED|Injected Fault)\b/i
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
    const cleanLine = String(rawLine || '').trim();
    if (!cleanLine) return null;

    let parsedJson = null;
    try {
      if (cleanLine.startsWith('{') && cleanLine.endsWith('}')) {
        parsedJson = JSON.parse(cleanLine);
      }
    } catch (_) {}

    const textToInspect = parsedJson
      ? `${parsedJson.level || ''} ${parsedJson.msg || parsedJson.message || ''} ${parsedJson.err || ''} ${parsedJson.error || ''} ${cleanLine}`
      : cleanLine;

    let isAnomaly = false;
    let detectedPattern = null;

    for (const pattern of this.anomalyPatterns) {
      if (pattern.test(textToInspect)) {
        isAnomaly = true;
        detectedPattern = pattern.source;
        break;
      }
    }

    if (parsedJson && (
      ['error', 'fatal', 'warn'].includes(String(parsedJson.level || '').toLowerCase()) ||
      Number(parsedJson.statusCode) >= 500
    )) {
      isAnomaly = true;
    }

    const message = (parsedJson && (parsedJson.message || parsedJson.msg)) || cleanLine;

    const entry = {
      id: `log-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`,
      timestamp: (parsedJson && (parsedJson.timestamp || parsedJson.time)) || new Date().toISOString(),
      namespace: this.namespace,
      serviceName: serviceName || (podName ? podName.split('-')[0] : 'unknown'),
      service: serviceName || (podName ? podName.split('-')[0] : 'unknown'),
      podName: podName || serviceName || 'unknown',
      level: isAnomaly ? 'ERROR' : (String(parsedJson?.level || 'INFO').toUpperCase()),
      message,
      line: message,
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
   * Snapshot recent logs for all pods in a Kubernetes namespace.
   */
  async fetchRecentLogs(tailLines = 50) {
    try {
      const args = this._buildCommandArgs(['get', 'pods', '-o', 'jsonpath={.items[*].metadata.name}']);
      const stdout = execSync(`kubectl ${args.join(' ')}`, { encoding: 'utf-8', stdio: ['pipe', 'pipe', 'ignore'], timeout: 5000 });
      const podNames = stdout.trim().split(/\s+/).filter(Boolean);

      const entries = [];
      for (const pod of podNames) {
        try {
          const logArgs = this._buildCommandArgs(['logs', pod, '--tail', String(tailLines), '--all-containers=true']);
          const rawLogs = execSync(`kubectl ${logArgs.join(' ')}`, { encoding: 'utf-8', stdio: ['pipe', 'pipe', 'ignore'], timeout: 5000 });
          const lines = rawLogs.split('\n');
          const serviceName = pod.replace(/-[a-z0-9]+-[a-z0-9]+$/, '').replace(/-[0-9]+$/, '');

          lines.forEach(line => {
            const parsed = this.parseLine(line, pod, serviceName);
            if (parsed) entries.push(parsed);
          });
        } catch (_) {}
      }

      return entries;
    } catch (_) {
      return [];
    }
  }

  /**
   * Harvest recent logs from a Docker container via `docker logs`.
   */
  fetchDockerLogs(containerName, serviceName, tailLines = 50) {
    try {
      const rawLogs = execSync(`docker logs --tail ${tailLines} ${containerName}`, {
        encoding: 'utf-8',
        stdio: ['pipe', 'pipe', 'pipe'],
        timeout: 4000
      });
      const entries = [];
      rawLogs.split('\n').forEach(line => {
        const parsed = this.parseLine(line, containerName, serviceName || containerName);
        if (parsed) entries.push(parsed);
      });
      return entries;
    } catch (_) {
      return [];
    }
  }

  /**
   * Harvest recent lines from a local log file for non-containerized services.
   */
  fetchFileLogs(filePath, serviceName, tailLines = 50) {
    try {
      if (!filePath || !fs.existsSync(filePath)) return [];
      const content = fs.readFileSync(filePath, 'utf-8');
      const lines = content.split('\n').slice(-tailLines);
      const entries = [];
      lines.forEach(line => {
        const parsed = this.parseLine(line, serviceName, serviceName);
        if (parsed) entries.push(parsed);
      });
      return entries;
    } catch (_) {
      return [];
    }
  }

  /**
   * Query the stored log buffer with optional filters.
   */
  getLogs({ serviceName, anomalyOnly = false, limit = 100 } = {}) {
    let result = this.logBuffer;
    if (serviceName) {
      result = result.filter(l => (l.serviceName || '').toLowerCase() === serviceName.toLowerCase());
    }
    if (anomalyOnly) {
      result = result.filter(l => l.isAnomaly);
    }
    return result.slice(0, limit);
  }

  clearBuffer() {
    this.logBuffer.length = 0;
  }
}

module.exports = LogHarvester;
