import catalog from './catalog.json' with { type: 'json' };

const { limits, viewport } = catalog;
const utf8 = new TextEncoder();

export { catalog };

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
  if (value === null || typeof value !== 'object') {
    if (typeof value === 'string') check(!value.includes('\0') && value.isWellFormed(), 'invalid_snapshot', 'text');
    return 1;
  }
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
    logicalProcessors: Math.min(limits.logicalProcessors, advertised.maxLogicalProcessors ?? limits.logicalProcessors),
  };
}

function assertLayout(snapshot, budget, capabilities) {
  const hasPage = new Set(snapshot.pages.map(page => page.id));
  const bindings = new Set();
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
        check(widget.props.offset + widget.props.count <= budget.logicalProcessors, 'invalid_snapshot', 'core_strip.range');
      }
      if (widget.binding && widget.binding.sourceId !== 'clock') {
        const {sourceId,metric,hardwareId,sensorId} = widget.binding;
        bindings.add(JSON.stringify([sourceId,metric,hardwareId,sensorId]));
      }
    }
    widgetCount += page.widgets.length;
  }
  check(widgetCount <= budget.totalWidgets, 'capacity_exceeded', 'widgetsTotal');
  check(bindings.size <= limits.panelMetricBindings, 'capacity_exceeded', 'panelMetricBindings');
}

export function snapshotBytes(snapshot, advertised = {}, capabilities = {}) {
  const budget = snapshotLimits(advertised);
  assertLayout(snapshot, budget, capabilities);
  const bytes = utf8.encode(canonicalJson(snapshot));
  check(bytes.length <= budget.bytes, 'capacity_exceeded', 'snapshotBytes');
  return bytes;
}
