import { createHash, randomUUID } from 'node:crypto';
import { assertMetrics, catalog } from '../contracts/v1/constraints.mjs';
import { HttpError } from './contracts.ts';

export type Type = 'number' | 'boolean' | 'text' | 'logical_load';
export type Unit = '%' | 'B' | '°C' | 'W' | 'bool' | 'text';
type LogicalItem = { id: string; percent: number | null };
export type LogicalBatch = { sampleId: string; offset: number; total: number; physicalCores?: number; items: LogicalItem[] };
export type Scalar = string | number | boolean;
export type Metric = {
  key: string; type: Type; unit: Unit; value: Scalar | LogicalBatch | null;
  quality: 'fresh' | 'stale' | 'unavailable'; observedAt?: string; receivedAt?: string; reason?: string; ttlMs?: number;
  origin: { provider: string; scope: string; hardwareId?: string; sensorId?: string };
};
export type Binding = { sourceId: string; metric: string; hardwareId?: string; sensorId?: string };
export const switchMetric = 'http.action_state';
export const switchSourcePrefix = 'action-';
export type Subscription = Binding & { offset?: number; count?: number };
type Stored = { metric: Metric; expires: number; logical?: Map<number,LogicalItem> };

export function delivery(metric: Metric, expires: number, now: number): Metric {
  if (metric.quality !== 'fresh') return metric;
  const left = expires - now;
  return left <= 0
    ? { ...metric,quality:'stale',reason:'expired',value:null,ttlMs:1000 }
    : { ...metric,ttlMs:Math.max(1000,left) };
}

export function metricSubscriptions(snapshot: { pages: { widgets: { binding?: Binding; kind: string; props: { offset?: number; count?: number } }[] }[] }) {
  const groups = new Map<string,Subscription[]>();
  for (const page of snapshot.pages) for (const widget of page.widgets) {
    const binding = widget.binding;
    if (!binding || binding.sourceId === 'clock') continue;
    const entry = groups.get(binding.sourceId) ?? [];
    const sub = widget.kind === 'core_strip' ? {...binding,offset:widget.props.offset,count:widget.props.count} : binding as Subscription;
    if (!entry.some(value => value.metric === sub.metric && value.hardwareId === sub.hardwareId &&
        value.sensorId === sub.sensorId && value.offset === sub.offset && value.count === sub.count)) entry.push(sub);
    groups.set(binding.sourceId,entry);
  }
  return groups;
}

function key(metric: Metric) {
  return JSON.stringify([metric.key,metric.origin.hardwareId,metric.origin.sensorId]);
}

function sameBinding(binding: Subscription, metric: Metric) {
  return binding.metric === metric.key &&
    (!binding.hardwareId || binding.hardwareId === metric.origin.hardwareId) &&
    (!binding.sensorId || binding.sensorId === metric.origin.sensorId);
}

function projected(stored: Stored, subscription: Subscription, now: number): Metric[] {
  const current = delivery(stored.metric,stored.expires,now);
  if (current.type !== 'logical_load' || current.quality !== 'fresh') return [current];
  if (!stored.logical || subscription.offset === undefined || !subscription.count) return [];
  const batch = current.value as LogicalBatch;
  const offset = subscription.offset;
  const end = Math.min(offset + subscription.count,batch.total);
  const items = [];
  for (let i = offset; i < end; i++) {
    items.push(stored.logical.get(i) ?? {id:'missing-'+i,percent:null});
  }
  if (!items.length) return [{...current,quality:'unavailable',reason:'unavailable',value:null}];
  return [{ ...current,value:{ ...batch,offset,items } }];
}

export function createAgentMetrics() {
  const sources = new Map<string,{ epoch: string; records: Map<string,Stored> }>();
  function connect(sourceId: string) {
    sources.set(sourceId,{epoch:randomUUID(),records:new Map()});
  }
  function disconnect(sourceId: string) { sources.delete(sourceId); }
  function ingest(sourceId: string, input: { values: Metric[] }, limit: number, now: number) {
    const source = sources.get(sourceId);
    if (!source) return;
    const {records,epoch} = source;
    assertMetrics(input,limit);
    for (const metric of input.values) {
      if (metric.key.startsWith('http.') || metric.key.startsWith('clock.') || metric.key.startsWith('weather.')) {
        throw new HttpError(400,'invalid_input','Métrica reservada do servidor.');
      }
      if (metric.type === 'logical_load' && metric.key !== 'cpu.logical.load') {
        throw new HttpError(400,'invalid_input','Lotes lógicos exigem a métrica cpu.logical.load.');
      }
      if (metric.observedAt && Date.parse(metric.observedAt) > now + 5000) {
        throw new HttpError(400,'invalid_input','Horário da amostra fora do intervalo aceito.');
      }
    }
    for (const reported of input.values) {
      const metric = { ...reported,receivedAt:new Date(now).toISOString(),ttlMs:reported.ttlMs ?? catalog.limits.metricsTtlMs };
      const id = key(metric);
      const previous = records.get(id);
      if (metric.observedAt && previous?.metric.observedAt && Date.parse(metric.observedAt) < Date.parse(previous.metric.observedAt)) continue;
      const expires = Math.min(now,metric.observedAt ? Date.parse(metric.observedAt) : now) + metric.ttlMs;
      const entry: Stored = {metric,expires};
      if (metric.type === 'logical_load' && metric.quality === 'fresh') {
        const incoming = metric.value as LogicalBatch;
        const batch = {...incoming,sampleId:createHash('sha256').update(epoch).update(incoming.sampleId).digest('hex')};
        metric.value = batch;
        const old = previous?.metric.value as LogicalBatch | null;
        if (previous?.logical && previous.expires > now && previous.metric.origin.provider === metric.origin.provider &&
            old?.sampleId === batch.sampleId &&
            old.total === batch.total && old.physicalCores === batch.physicalCores) {
          entry.logical = new Map(previous.logical);
          entry.expires = Math.min(previous.expires,expires);
        } else entry.logical = new Map();
        batch.items.forEach((item,index) => entry.logical!.set(batch.offset + index,item));
      }
      records.delete(id);
      records.set(id,entry);
      const logicalKeys = [...records].filter(([,value]) => value.logical).map(([key]) => key);
      if (logicalKeys.length > 8) records.delete(logicalKeys[0]);
      while (records.size > 128) records.delete(records.keys().next().value!);
    }
  }
  function read(sourceId: string, subscription: Subscription, now: number) {
    const records = sources.get(sourceId)?.records;
    const found = records && Array.from(records.values()).filter(value => sameBinding(subscription,value.metric));
    if (found?.length === 1) return projected(found[0],subscription,now);
    if (!Object.hasOwn(catalog.metrics,subscription.metric)) return [];
    const metric = catalog.metrics[subscription.metric];
    if ((metric.hardwareId && !subscription.hardwareId) || (metric.sensorId && !subscription.sensorId)) return [];
    return [{
      key:subscription.metric,type:metric.type,unit:metric.unit,value:null,quality:'unavailable',reason:'unavailable',
      origin:{provider:'agent',scope:metric.scope,hardwareId:subscription.hardwareId,sensorId:subscription.sensorId},
      receivedAt:new Date(Math.floor(now/1000)*1000).toISOString(),ttlMs:1000,
    }] as Metric[];
  }
  return {connect,disconnect,ingest,read};
}
