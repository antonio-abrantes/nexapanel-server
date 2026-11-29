import { readFileSync } from 'node:fs';

type JsonSchema = Record<string, any>;
type Issues = string[];

const bundle = JSON.parse(readFileSync(new URL('../contracts/v1/nexapanel.schema.json', import.meta.url), 'utf8'));
const api = JSON.parse(readFileSync(new URL('../contracts/v1/openapi.json', import.meta.url), 'utf8'));
const definitions = { ...bundle.$defs, ...api.components.schemas };

export class HttpError extends Error {
  status: number;
  code: string;
  field?: string;

  constructor(status: number, code: string, message: string, field?: string) {
    super(message);
    this.status = status;
    this.code = code;
    this.field = field;
  }
}

const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);

function isType(value: unknown, category: string): boolean {
  switch (category) {
    case 'object': return object(value);
    case 'array': return Array.isArray(value);
    case 'null': return value === null;
    case 'integer': return Number.isInteger(value);
    case 'number': return typeof value === 'number' && Number.isFinite(value);
    default: return typeof value === category;
  }
}

function inspect(schema: JsonSchema, value: unknown, path: string, errors: Issues): boolean {
  const fail = () => {
    if (errors.length === 0) errors.push(path);
    return false;
  };
  if (schema.$ref) {
    const name = schema.$ref.split('/').at(-1);
    if (!Object.hasOwn(definitions, name)) throw new Error('Referência de contrato desconhecida.');
    if (!inspect(definitions[name], value, path, errors)) return false;
  }
  if (schema.type && ![schema.type].flat().some(type => isType(value, type))) return fail();
  if (Object.hasOwn(schema, 'const') && value !== schema.const) return fail();
  if (schema.enum && !schema.enum.includes(value)) return fail();
  if (schema.oneOf && schema.oneOf.filter((rule: JsonSchema) => inspect(rule, value, path, [])).length !== 1) return fail();
  if (schema.anyOf && !schema.anyOf.some((rule: JsonSchema) => inspect(rule, value, path, []))) return fail();
  if (schema.allOf && !schema.allOf.every((rule: JsonSchema) => inspect(rule, value, path, errors))) return false;
  if (schema.not && inspect(schema.not, value, path, [])) return fail();
  if (schema.if) {
    const outcome = inspect(schema.if, value, path, []) ? schema.then : schema.else;
    if (outcome && !inspect(outcome, value, path, errors)) return false;
  }
  if (schema['x-maxUtf8Bytes'] !== undefined) {
    const serialized = typeof value === 'string' ? value : JSON.stringify(value);
    if (Buffer.byteLength(serialized) > schema['x-maxUtf8Bytes']) return fail();
  }
  if (typeof value === 'string') {
    if (schema.minLength !== undefined && [...value].length < schema.minLength) return fail();
    if (schema.maxLength !== undefined && [...value].length > schema.maxLength) return fail();
    if (schema.pattern && !new RegExp(schema.pattern, 'u').test(value)) return fail();
    if (schema.format === 'date-time' && (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/.test(value) || !Number.isFinite(Date.parse(value)))) return fail();
    if (schema.format === 'uri' && !URL.canParse(value)) return fail();
  }
  if (typeof value === 'number' &&
      ((schema.minimum !== undefined && value < schema.minimum) || (schema.maximum !== undefined && value > schema.maximum))) return fail();
  if (Array.isArray(value)) {
    if ((schema.minItems !== undefined && value.length < schema.minItems) ||
        (schema.maxItems !== undefined && value.length > schema.maxItems)) return fail();
    if (schema.uniqueItems && new Set(value.map(item => JSON.stringify(item))).size !== value.length) return fail();
    if (schema.items && !value.every((item, index) => inspect(schema.items, item, path + '.' + index, errors))) return false;
  }
  if (object(value)) {
    if (schema.required && schema.required.some((key: string) => !Object.hasOwn(value, key))) return fail();
    const properties = schema.properties ?? {};
    for (const [key, entry] of Object.entries(value)) {
      if (Object.hasOwn(properties, key)) {
        if (!inspect(properties[key], entry, path + '.' + key, errors)) return false;
      } else if (schema.additionalProperties === false) return fail();
    }
  }
  return true;
}

export function assertContract(name: string, value: unknown): void {
  if (!Object.hasOwn(definitions, name)) throw new Error('Definição de contrato desconhecida.');
  const errors: Issues = [];
  if (!inspect(definitions[name], value, name, errors)) {
    throw new HttpError(400, 'invalid_input', 'Campo incompatível com o contrato V1.', errors[0]);
  }
}
