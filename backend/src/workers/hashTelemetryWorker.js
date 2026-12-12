/**
 * Worker Thread Engine (crypto HMAC frame verification & sliding latency telemetry)
 * Offloads CPU hashing / verification & latency percentiles from the Node Event Loop.
 */
const { parentPort, threadId, workerData } = require('worker_threads');
const crypto = require('crypto');

const SECRET = workerData?.hmacSecret || 'royalauction-ltm-hmac-key';
const MAX_SAMPLES = 200;
const latencySamples = [];

const telemetry = {
  threadId,
  startedAt: new Date().toISOString(),
  signedCount: 0,
  verifiedCount: 0,
  failedVerifyCount: 0,
  avgLatencyMs: 0,
  p95LatencyMs: 0,
  maxLatencyMs: 0,
};

function recordLatency(ms) {
  if (typeof ms !== 'number' || Number.isNaN(ms) || ms < 0) return;
  latencySamples.push(ms);
  if (latencySamples.length > MAX_SAMPLES) {
    latencySamples.shift();
  }
  const sorted = [...latencySamples].sort((a, b) => a - b);
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  telemetry.avgLatencyMs = Number((sum / sorted.length).toFixed(3));
  const p95Idx = Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95));
  telemetry.p95LatencyMs = Number(sorted[p95Idx].toFixed(3));
  telemetry.maxLatencyMs = Number(sorted[sorted.length - 1].toFixed(3));
}

function signPayload(payload) {
  const raw = typeof payload === 'string' ? payload : JSON.stringify(payload || {});
  const hmac = crypto.createHmac('sha256', SECRET).update(raw).digest('hex').slice(0, 16);
  telemetry.signedCount += 1;
  return hmac;
}

if (parentPort) {
  parentPort.on('message', (msg) => {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'SEAL_AUDIT') {
      if (typeof msg.latencyMs === 'number') {
        recordLatency(msg.latencyMs);
      }
      const signature = signPayload(msg.payload);
      parentPort.postMessage({
        type: 'SEAL_DONE',
        requestId: msg.requestId,
        signature,
        threadId,
        telemetry,
      });
    } else if (msg.type === 'VERIFY_HMAC') {
      const expected = crypto.createHmac('sha256', SECRET).update(String(msg.payload || '')).digest('hex').slice(0, 16);
      const valid = expected === msg.signature;
      if (valid) telemetry.verifiedCount += 1;
      else telemetry.failedVerifyCount += 1;
      parentPort.postMessage({
        type: 'VERIFY_DONE',
        requestId: msg.requestId,
        valid,
        threadId,
      });
    } else if (msg.type === 'GET_METRICS') {
      parentPort.postMessage({
        type: 'METRICS_REPLY',
        requestId: msg.requestId,
        telemetry,
      });
    }
  });

  parentPort.postMessage({ type: 'WORKER_READY', telemetry });
}
