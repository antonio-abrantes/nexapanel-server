export type SourceFieldType = 'number' | 'text' | 'boolean';

export function valueAtPath(json: unknown, path: string) {
  let value = json;
  for (const segment of path.split('.')) {
    if (!value || typeof value !== 'object' || !Object.hasOwn(value,segment)) return undefined;
    value = (value as Record<string,unknown>)[segment];
  }
  return value;
}

export function convertSourceValue(input: unknown, type: SourceFieldType, scale = 1) {
  let value = input;
  if (type === 'number') {
    if (typeof value === 'string' && /^-?\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(value.trim())) value = Number(value);
    if (typeof value !== 'number') return null;
    const scaled = value * scale;
    return Number.isFinite(scaled) ? scaled : null;
  }
  if (type === 'boolean') return typeof value === 'boolean' ? value : null;
  return typeof value === 'string' && !/[\x00-\x1f\x7f\uD800-\uDFFF]/u.test(value) ? value : null;
}
