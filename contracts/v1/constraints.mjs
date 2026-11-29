import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

export const catalog = JSON.parse(readFileSync(new URL('./catalog.json', import.meta.url), 'utf8'));
const { limits, viewport } = catalog;

export class ContractViolation extends Error {
  constructor(code, field) {
    super(code + ': ' + field);
    this.code = code;
    this.field = field;
  }
}

function check(condition, code, field) {
  if (!condition) throw new ContractViolation(code, field);
}

function inspectTree(value, depth, budget) {
  if (value === null || typeof value !== 'object') return 1;
  check(depth <= budget.depth, 'capacity_exceeded', 'depth');
  if (Array.isArray(value)) {
    return value.reduce((count, entry) => count + inspectTree(entry, depth + 1, budget), 1);
  }
  return Object.values(value).reduce((count, entry) => count + 1 + inspectTree(entry, depth + 1, budget), 1);
}

function canonicalJson(value) {
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  if (value !== null && typeof value === 'object') {
    return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + canonicalJson(value[key])).join(',') + '}';
  }
  return JSON.stringify(value);
}

function snapshotLimits(advertised) {
  return {
    bytes: Math.min(limits.snapshotBytes, advertised.maxSnapshotBytes ?? limits.snapshotBytes),
    pages: Math.min(limits.pages, advertised.maxPages ?? limits.pages),
    totalWidgets: Math.min(limits.widgetsTotal, advertised.maxWidgets ?? limits.widgetsTotal),
    widgetsPerPage: Math.min(limits.widgetsPerPage, advertised.maxWidgetsPerPage ?? limits.widgetsPerPage),
    depth: limits.depth,
    tokens: Math.min(limits.structuralTokens, advertised.maxStructuralTokens ?? limits.structuralTokens),
  };
}

function assertLayout(snapshot, budget, capabilities) {
  const hasPage = new Set(snapshot.pages.map(page => page.id));
  check(hasPage.size === snapshot.pages.length, 'invalid_snapshot', 'pages.id');
  if (snapshot.navigation.homePageId !== undefined) {
    check(hasPage.has(snapshot.navigation.homePageId), 'invalid_snapshot', 'navigation.homePageId');
  }
  check(snapshot.pages.length <= budget.pages, 'capacity_exceeded', 'pages');
  check(inspectTree(snapshot, 1, budget) <= budget.tokens, 'capacity_exceeded', 'structuralTokens');
  let widgetCount = 0;
  for (const page of snapshot.pages) {
    check(page.widgets.length <= budget.widgetsPerPage, 'capacity_exceeded', 'page.widgets');
    const widgetIds = new Set();
    for (const widget of page.widgets) {
      const { x, y, width, height } = widget.rect;
      const contentEnd = viewport.headerHeight + viewport.contentHeight;
      check(x + width <= viewport.width && y >= viewport.headerHeight && y + height <= contentEnd,
        'invalid_snapshot', 'widget.rect');
      check(!widgetIds.has(widget.id), 'invalid_snapshot', 'page.widgets.id');
      widgetIds.add(widget.id);
      if (capabilities.widgets) {
        check(capabilities.widgets.includes(widget.kind), 'catalog_incompatible', 'widget.kind');
      }
      if (widget.kind === 'button' && widget.props.targetPageId !== undefined) {
        check(widget.actionId === undefined && hasPage.has(widget.props.targetPageId),
          'invalid_snapshot', 'button.targetPageId');
      }
      if (widget.kind === 'progress') {
        check((widget.props.min ?? 0) < (widget.props.max ?? 100), 'invalid_snapshot', 'progress.range');
        if (widget.props.variant === 'arc') {
          check(capabilities.progressArc !== false, 'catalog_incompatible', 'progress.variant');
        }
      }
      if (widget.kind === 'core_strip') {
        check(widget.props.offset + widget.props.count <= limits.logicalProcessors, 'invalid_snapshot', 'core_strip.range');
      }
    }
    widgetCount += page.widgets.length;
  }
  check(widgetCount <= budget.totalWidgets, 'capacity_exceeded', 'widgetsTotal');
}

export function snapshotDigest(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

export function encodeSnapshot(snapshot, advertised = {}, capabilities = {}) {
  const budget = snapshotLimits(advertised);
  assertLayout(snapshot, budget, capabilities);
  const bytes = Buffer.from(canonicalJson(snapshot), 'utf8');
  check(bytes.length <= budget.bytes, 'capacity_exceeded', 'snapshotBytes');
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
