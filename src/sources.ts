import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { validateHeaderName, validateHeaderValue } from 'node:http';
import { assertContract, HttpError } from './contracts.ts';
import { openSecret, sealSecret } from './database.ts';
import { destinationUrl, SourceReadError, type createDestinationPolicy } from './http-destination.ts';
import { delivery, type Binding, type Metric, type Unit } from './metrics.ts';
import { convertSourceValue, valueAtPath, type SourceFieldType } from './source-field.ts';

type Field = { key: string; label: string; path: string; type: SourceFieldType; unit: Unit; scale?: number };
type SourceConfig = { name: string; enabled: boolean; intervalMs: number; ttlMs: number; timeoutMs: number; fields: Field[] };
type RequestInput = { url?: string; headers?: { name: string; value: string }[] };
type SourceInput = SourceConfig & RequestInput;
type PreviewInput = RequestInput & { sourceId?: string; version?: number; timeoutMs: number };
type Credentials = { url: string; headers: Record<string,string> };
type Row = { id: string; config: string; credentials: Uint8Array; version: number };
type Result = { checkedAt: string; error: string | null; values: Metric[] };
type Source = SourceConfig & {
  id: string; version: number; encrypted: Buffer; endpoint: string; hasHeaders: boolean; due: number; failures: number;
  last?: Result; controller?: AbortController; job?: Promise<Result>;
};
const maxSources = 32;
const maxParallel = 4;
const blockedHeader = /^(?:connection|content-length|host|cookie2|expect|transfer-encoding|te|trailer|upgrade|accept-encoding|forwarded|x-forwarded-.*|proxy-.*|sec-.*)$/i;
const metricKey = (key: string) => 'http.' + key;
const privateKey = /^(?:authorization|cookie|setcookie|password|passwd|secret|clientsecret|token|authtoken|accesstoken|refreshtoken|idtoken|apikey|privatekey)$/i;
const privateQuery = /^(?:key|sig|signature|credential|amzsignature|amzcredential|amzsecuritytoken)$/i;
const normalizedKey = (key: string) => key.replace(/^x[-_]/i,'').replace(/[-_ ]/g,'');
const secureParameter = (key: string) => privateKey.test(normalizedKey(key)) || privateQuery.test(normalizedKey(key));

function secretValues({ url, headers }: Credentials) {
  const secrets = new Set(Object.entries(headers).flatMap(([key,value]) => {
    if (key === 'authorization') return [value,value.replace(/^\S+\s+/, '')];
    if (key === 'cookie') return [value,...value.split(';').map(item => item.trim().split(/=(.*)/s,2)[1] ?? '')];
    return [value];
  }));
  for (const [key,value] of new URL(url).searchParams) {
    if (secureParameter(key)) secrets.add(value);
  }
  secrets.delete('');
  return secrets;
}

function editableUrl(request: Credentials) {
  const url = new URL(request.url);
  if ([...url.searchParams.keys()].some(secureParameter)) return null;
  for (const value of secretValues(request)) {
    if (value.length >= 8 && (url.href.includes(value) || url.href.includes(encodeURIComponent(value)))) return null;
    if (url.pathname.split('/').includes(value) || [...url.searchParams.values()].includes(value)) return null;
  }
  return request.url;
}

export function responsePrivacy(request: Credentials) {
  const headerNames = new Set(Object.keys(request.headers));
  const isPrivate = (key: string) => headerNames.has(key.toLowerCase()) || privateKey.test(normalizedKey(key));
  const secrets = secretValues(request);
  const embedded = [...secrets].filter(value => value.length >= 8);
  const containsSecret = (value: string) => secrets.has(value) || embedded.some(secret => value.includes(secret));
  return {isPrivate,containsSecret};
}

function previewBody(value: unknown, request: Credentials) {
  const {isPrivate,containsSecret} = responsePrivacy(request);

  function mask(value: unknown, depth: number): unknown {
    if (typeof value === 'string' && containsSecret(value)) return '[Oculto]';
    if (!value || typeof value !== 'object') return value;
    if (depth >= 64) return '[Limite de profundidade]';
    if (Array.isArray(value)) return value.map(item => mask(item,depth+1));
    return Object.fromEntries(Object.entries(value).map(([key,entry]) => [
      containsSecret(key) ? '[Oculto]' : key,
      isPrivate(key) ? '[Oculto]' : mask(entry,depth+1),
    ]));
  }
  return mask(value,0);
}

function normalized(input: SourceInput): SourceConfig {
  const {name, enabled, intervalMs, ttlMs, timeoutMs, fields} = input;
  if (!name.trim()) throw new HttpError(400,'invalid_input','Informe o nome da fonte.','name');
  if (new Set(fields.map(field => field.key)).size !== fields.length) {
    throw new HttpError(400,'invalid_input','Os identificadores das métricas precisam ser únicos.','fields');
  }
  for (const field of fields) {
    if (!field.label.trim()) throw new HttpError(400,'invalid_input','Informe um nome para cada métrica.','fields');
    assertContract('Metric',{
      key:metricKey(field.key),type:field.type,unit:field.unit,
      quality:'unavailable',value:null,reason:'unavailable',origin:{provider:'http',scope:'external'},
    });
  }
  return {name:name.trim(),enabled,intervalMs,ttlMs,timeoutMs,fields};
}

export function readHeaders(input: NonNullable<SourceInput['headers']>) {
  const headers: Record<string,string> = Object.create(null);
  for (const { name, value } of input) {
    const key = name.toLowerCase();
    try {
      if (blockedHeader.test(key) || Object.hasOwn(headers,key)) throw new Error();
      validateHeaderName(key);
      validateHeaderValue(key,value);
    } catch {
      throw new HttpError(400,'invalid_input','Existe um cabeçalho inválido, reservado ou repetido.','headers');
    }
    headers[key] = value;
  }
  return headers;
}

function unavailable(field: Field, now: string, reason = 'unavailable'): Metric {
  return {
    key:metricKey(field.key),type:field.type,unit:field.unit,value:null,quality:'unavailable',reason,
    receivedAt:now,ttlMs:1000,origin:{provider:'http',scope:'external'},
  };
}

function extract(json: unknown, source: SourceConfig, stamp: string, request: Credentials) {
  const {isPrivate,containsSecret} = responsePrivacy(request);
  return source.fields.map(field => {
    const missing = unavailable(field,stamp,'invalid_input');
    if (field.path.split('.').some(segment => isPrivate(segment) || containsSecret(segment))) return missing;
    const raw = valueAtPath(json,field.path);
    if (typeof raw === 'string' && containsSecret(raw)) return missing;
    const value = convertSourceValue(raw,field.type,field.scale);
    if (value === null) return missing;
    const result: Metric = {...missing,value,quality:'fresh',reason:undefined,observedAt:stamp,ttlMs:source.ttlMs};
    delete result.reason;
    try { assertContract('Metric',result); }
    catch { return missing; }
    return result;
  });
}

function quality(result: Result, now: number) {
  return {...result,values:result.values.map(metric =>
    delivery(metric,Date.parse(metric.receivedAt!) + (metric.ttlMs ?? 1000),now))};
}

export function createSources(db: DatabaseSync, key: Buffer, policy: Pick<ReturnType<typeof createDestinationPolicy>,'getJson'>) {
  const sources = new Map<string,Source>();
  const inspections = new Set<AbortController>();
  let active = 0;
  let timer: ReturnType<typeof setInterval> | undefined;
  let stopped = false;

  function credentials(id: string, encrypted: Buffer) {
    return JSON.parse(openSecret(key,'source:'+id,encrypted).toString('utf8')) as Credentials;
  }
  function load(row: Row) {
    const encrypted = Buffer.from(row.credentials);
    const secret = credentials(row.id,encrypted);
    const source: Source = {
      ...JSON.parse(row.config),id:row.id,version:row.version,encrypted,
      endpoint:new URL(secret.url).origin,hasHeaders:Object.keys(secret.headers).length > 0,due:0,failures:0,
    };
    sources.get(row.id)?.controller?.abort();
    sources.set(row.id,source);
    return source;
  }
  for (const row of db.prepare('SELECT id,config,credentials,version FROM sources').all() as Row[]) load(row);

  function requireSource(id: string) {
    const source = sources.get(id);
    if (!source) throw new HttpError(404,'not_found','Fonte inexistente.');
    return source;
  }
  function view(source: Source) {
    const {id,version,name,enabled,intervalMs,ttlMs,timeoutMs,fields,endpoint,hasHeaders,last} = source;
    return {id,version,name,enabled,intervalMs,ttlMs,timeoutMs,fields,endpoint,hasHeaders,
      reading:last ? quality(last,Date.now()) : null};
  }
  function list() {
    return [...sources.values()].sort((a,b) => a.name.localeCompare(b.name,'pt-BR')).map(view);
  }
  function details(id: string) {
    const source = requireSource(id);
    return {...view(source),url:editableUrl(credentials(id,source.encrypted))};
  }
  function requestOptions(input: RequestInput, existing: Source | undefined, id: string) {
    if (!input.url && !existing) throw new HttpError(400,'invalid_input','Informe a URL da fonte.','url');
    const previous = existing ? credentials(id,existing.encrypted) : undefined;
    const url = input.url ? destinationUrl(input.url).href : previous!.url;
    const headers = input.headers ? readHeaders(input.headers) : previous?.url === url ? previous.headers : {};
    return { url,headers };
  }
  function save(input: SourceInput, id?: string, version?: number) {
    const existing = id ? requireSource(id) : undefined;
    if (existing && existing.version !== version) throw new HttpError(412,'edit_conflict','A fonte mudou. Atualize os dados antes de salvar.');
    if (!existing && sources.size >= maxSources) throw new HttpError(409,'capacity_exceeded','Limite de 32 fontes atingido.');
    const config = normalized(input);
    const sourceId = existing?.id ?? randomUUID();
    const request = requestOptions(input,existing,sourceId);
    const encrypted = sealSecret(key,'source:'+sourceId,Buffer.from(JSON.stringify(request)));
    const nextVersion = (existing?.version ?? 0) + 1;
    const record = {id:sourceId,config:JSON.stringify(config),credentials:encrypted,version:nextVersion};
    db.prepare('INSERT INTO sources VALUES (?,?,?,?) ON CONFLICT(id) DO UPDATE SET config=excluded.config,credentials=excluded.credentials,version=excluded.version')
      .run(record.id,record.config,record.credentials,record.version);
    return view(load(record));
  }
  function remove(id: string) {
    const source = requireSource(id);
    db.prepare('DELETE FROM sources WHERE id=?').run(id);
    sources.delete(id);
    source.controller?.abort();
  }

  function failureCode(error: unknown, signal: AbortSignal) {
    return signal.aborted ? 'timeout' : error instanceof SourceReadError ? error.code : 'network_error';
  }

  function takeSlot() {
    if (active >= maxParallel || stopped) throw new HttpError(429,'rate_limited','Consultas ocupadas. Tente novamente em instantes.');
    ++active;
  }

  async function inspect(input: PreviewInput) {
    const existing = input.sourceId ? requireSource(input.sourceId) : undefined;
    if (existing && existing.version !== input.version) {
      throw new HttpError(412,'edit_conflict','A fonte mudou. Atualize os dados antes de testar.');
    }
    const request = requestOptions(input,existing,input.sourceId ?? '');
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal,AbortSignal.timeout(input.timeoutMs)]);
    takeSlot();
    inspections.add(controller);
    try {
      const json = await policy.getJson(request.url,request.headers,signal);
      return { error:null, json:previewBody(json,request) };
    } catch (error) {
      return { error:failureCode(error,signal) };
    } finally {
      inspections.delete(controller);
      --active;
    }
  }

  async function sample(source: Source, signal: AbortSignal): Promise<Result> {
    const request = credentials(source.id,source.encrypted);
    try {
      const json = await policy.getJson(request.url,request.headers,signal);
      const checkedAt = new Date().toISOString();
      return {checkedAt,error:null,values:extract(json,source,checkedAt,request)};
    } catch (error) {
      const code = failureCode(error,signal);
      const checkedAt = new Date().toISOString();
      return {checkedAt,error:code,
        values:source.last?.values ?? source.fields.map(field => unavailable(field,checkedAt,code === 'unauthorized' ? code : 'unavailable'))};
    }
  }
  function enqueue(source: Source) {
    if (source.job) return source.job;
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal,AbortSignal.timeout(source.timeoutMs)]);
    takeSlot();
    source.controller = controller;
    const job = sample(source,signal).then(result => {
      if (!stopped && sources.get(source.id) === source) {
        source.last = result;
        source.failures = result.error ? Math.min(source.failures + 1,6) : 0;
        source.due = Date.now() + Math.min(3600000,source.intervalMs * 2 ** source.failures);
      }
      return result;
    }).finally(() => { --active; source.job = undefined; source.controller = undefined; });
    source.job = job;
    return job;
  }
  function tick() {
    const now = Date.now();
    const due = [...sources.values()].filter(source => source.enabled && !source.job && source.due <= now)
      .sort((a,b) => a.due - b.due);
    for (const source of due.slice(0,maxParallel - active)) {
      void enqueue(source).catch(() => { source.due = Date.now() + source.intervalMs; });
    }
  }
  async function preview(id: string) {
    const source = requireSource(id);
    const result = await enqueue(source);
    if (sources.get(id) !== source) throw new HttpError(409,'conflict','A fonte mudou durante a consulta.');
    return quality(result,Date.now());
  }
  function read(id: string, binding: Binding, now: number): Metric[] {
    const source = sources.get(id);
    const field = source?.fields.find(field => metricKey(field.key) === binding.metric);
    if (!source || !field || binding.hardwareId || binding.sensorId) return [];
    const value = source.enabled && source.last?.values.find(metric => metric.key === binding.metric);
    return value ? [delivery(value,Date.parse(value.receivedAt!) + (value.ttlMs ?? 1000),now)] :
      [unavailable(field,new Date(now).toISOString())];
  }
  return {
    list,details,save,remove,preview,inspect,read,
    start: () => {
      if (timer || stopped) return;
      timer = setInterval(tick,500);
      timer.unref();
      tick();
    },
    close: () => {
      stopped = true;
      clearInterval(timer);
      for (const source of sources.values()) source.controller?.abort();
      for (const controller of inspections) controller.abort();
    },
  };
}

export type Sources = ReturnType<typeof createSources>;
