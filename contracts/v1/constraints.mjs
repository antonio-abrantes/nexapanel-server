import { createHash } from 'node:crypto';
import { catalog, ContractViolation, snapshotBytes } from './layout.mjs';

export { catalog, ContractViolation };
const { limits } = catalog;

function check(condition, code, field) {
  if (!condition) throw new ContractViolation(code, field);
}

export function snapshotDigest(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

export function encodeSnapshot(snapshot, advertised = {}, capabilities = {}) {
  const bytes = Buffer.from(snapshotBytes(snapshot, advertised, capabilities));
  const snapshotHash = snapshotDigest(bytes);
  return { bytes, snapshotHash, etag: '"' + snapshotHash + '"' };
}

export function assertWireLimits(message, byteLength, sessionLimit = limits.wsMessageBytes) {
  let limit = Math.min(limits.wsMessageBytes, sessionLimit);
  if (message.type === 'metrics.update') limit = Math.min(limit, limits.metricsMessageBytes);
  if (message.type === 'command.execute' || message.type === 'command.result') {
    limit = Math.min(limit, limits.commandMessageBytes);
  }
  check(byteLength <= limit, 'capacity_exceeded', 'messageBytes');
  if (message.type === 'welcome') {
    check(message.payload.offlineTimeoutMs >= message.payload.heartbeatIntervalMs * 2,
      'invalid_input', 'offlineTimeoutMs');
  }
}

export function assertMetrics(update, logicalLimit = limits.logicalProcessors, delivery = false) {
  for (const metric of update.values) {
    if (delivery) check(metric.receivedAt !== undefined, 'invalid_input', 'metric.receivedAt');
    if (Object.hasOwn(catalog.metrics, metric.key)) {
      const expected = catalog.metrics[metric.key];
      check(metric.type === expected.type && metric.unit === expected.unit && metric.origin.scope === expected.scope,
        'invalid_input', 'metric.type/unit/scope');
      if (expected.hardwareId) check(Boolean(metric.origin.hardwareId), 'invalid_input', 'metric.hardwareId');
      if (expected.sensorId) check(Boolean(metric.origin.sensorId), 'invalid_input', 'metric.sensorId');
    }
    if (metric.type !== 'logical_load' || metric.value === null) continue;
    const batch = metric.value;
    const max = Math.min(logicalLimit, limits.logicalProcessors);
    check(batch.total <= max && batch.offset + batch.items.length <= batch.total, 'capacity_exceeded', 'logical.range');
    check(batch.physicalCores === undefined || batch.physicalCores <= batch.total, 'invalid_input', 'logical.physicalCores');
    check(new Set(batch.items.map(item => item.id)).size === batch.items.length, 'invalid_input', 'logical.ids');
  }
}
