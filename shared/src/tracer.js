'use strict';

const { NodeSDK } = require('@opentelemetry/sdk-node');
const { getNodeAutoInstrumentations } = require('@opentelemetry/auto-instrumentations-node');
const { OTLPTraceExporter } = require('@opentelemetry/exporter-trace-otlp-http');
const { Resource } = require('@opentelemetry/resources');
const { ATTR_SERVICE_NAME, ATTR_SERVICE_VERSION } = require('@opentelemetry/semantic-conventions');

let sdk = null;

/**
 * Initialize OpenTelemetry tracing for the microservice.
 * Must be executed before requiring Express or HTTP modules.
 * @param {string} serviceName - Logical name of the service
 * @param {string} [version='1.0.0'] - Service version
 */
function initTracing(serviceName, version = '1.0.0') {
  if (process.env.OTEL_TRACING_ENABLED === 'false') {
    return;
  }

  const endpoint = process.env.OTEL_EXPORTER_OTLP_ENDPOINT || 'http://localhost:4318';

  const traceExporter = new OTLPTraceExporter({
    url: `${endpoint.replace(/\/$/, '')}/v1/traces`,
    headers: {}
  });

  sdk = new NodeSDK({
    resource: new Resource({
      [ATTR_SERVICE_NAME]: serviceName,
      [ATTR_SERVICE_VERSION]: version,
      'deployment.environment': process.env.NODE_ENV || 'development'
    }),
    traceExporter,
    instrumentations: [
      getNodeAutoInstrumentations({
        '@opentelemetry/instrumentation-fs': { enabled: false },
        '@opentelemetry/instrumentation-dns': { enabled: false },
        '@opentelemetry/instrumentation-net': { enabled: false },
        '@opentelemetry/instrumentation-http': { enabled: true },
        '@opentelemetry/instrumentation-express': { enabled: true },
        '@opentelemetry/instrumentation-pg': { enabled: true }
      })
    ]
  });

  try {
    sdk.start();
    // Do not throw if exporter fails to connect on startup
  } catch (err) {
    console.error(`[OTel] Failed to start SDK for ${serviceName}:`, err.message);
  }
}

/**
 * Gracefully shut down the tracing SDK.
 */
async function shutdownTracing() {
  if (sdk) {
    try {
      await sdk.shutdown();
    } catch (err) {
      console.error('[OTel] Error shutting down tracing SDK:', err.message);
    }
  }
}

module.exports = {
  initTracing,
  shutdownTracing
};
