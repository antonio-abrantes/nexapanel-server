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
export const panelComputerSource = 'pc-monitor';
export type Subscription = Binding & { offset?: number; count?: number };
export type AgentMetric = Pick<Metric,'key' | 'type' | 'unit' | 'origin' | 'quality'> & { logicalCount?: number; physicalCores?: number };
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

export function isComputerMetric(key: string) {
  return /^(cpu|gpu|memory|disk|system|media|audio)\./.test(key) && Object.hasOwn(catalog.metrics,key);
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
      if (!isComputerMetric(metric.key)) {
        throw new HttpError(400,'invalid_input','Métrica reservada do servidor.');
      }
      if (metric.type === 'logical_load' && metric.key !== 'cpu.logical.load') {
        throw new HttpError(400,'invalid_input','Lotes lógicos exigem a métrica cpu.logical.load.');
      }
      if (metric.observedAt && Date.parse(metric.observedAt) > now + 5000) {
        throw new HttpError(400,'invalid_input','Horário da amostra fora do intervalo aceito.');
      }
    }
    let discovered = false;
    for (const reported of input.values) {
      const metric = { ...reported,receivedAt:new Date(now).toISOString(),ttlMs:reported.ttlMs ?? catalog.limits.metricsTtlMs };
      const id = key(metric);
      const previous = records.get(id);
      if (!previous) discovered = true;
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
    return discovered;
  }
  function inventory(sourceId: string, now: number): AgentMetric[] {
    return Array.from(sources.get(sourceId)?.records.values() ?? [], stored => {
      const {key,type,unit,origin,quality} = delivery(stored.metric,stored.expires,now);
      const batch = type === 'logical_load' ? stored.metric.value as LogicalBatch | null : null;
      return {key,type,unit,origin,quality,logicalCount:batch?.total,physicalCores:batch?.physicalCores};
    }).sort((a,b) => keyForInventory(a).localeCompare(keyForInventory(b)));
  }
  function keyForInventory(metric: AgentMetric) {
    return [metric.key,metric.origin.hardwareId,metric.origin.sensorId].join('/');
  }
  function read(sourceId: string, subscription: Subscription, now: number, permitted = true) {
    const records = permitted ? sources.get(sourceId)?.records : undefined;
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
  function monitor(computerId: string | undefined, now: number, temperatures = false, averageTemperature = false,
    thermalHeadroom = false, showTjMax = false) {
    const sourceId = computerId ?? panelComputerSource;
    const available = computerId ? inventory(computerId,now).filter(metric => metric.quality === 'fresh') : [];
    const adapters = available.filter(metric => metric.key === 'gpu.total.percent' || metric.key === 'gpu.temperature.celsius');
    const withTemperature = adapters.find(metric => metric.key === 'gpu.total.percent' &&
      adapters.some(sensor => sensor.key === 'gpu.temperature.celsius' && sensor.origin.hardwareId === metric.origin.hardwareId));
    const adapter = withTemperature ?? adapters.find(metric => metric.key === 'gpu.total.percent') ?? adapters[0];
    const cpuTemperature = temperatures
      ? available.find(metric => metric.key === 'cpu.package.temperature.celsius')
      : undefined;
    const average = averageTemperature && !cpuTemperature
      ? available.find(metric => metric.key === 'cpu.cores.average.temperature.celsius')
      : undefined;
    const headroom = thermalHeadroom && (cpuTemperature || average)
      ? available.find(metric => metric.key === 'cpu.thermal.headroom.celsius' &&
        metric.origin.hardwareId === (cpuTemperature ?? average)?.origin.hardwareId)
      : undefined;
    const tjMax = showTjMax && cpuTemperature
      ? available.find(metric => metric.key === 'cpu.package.tjmax.celsius' &&
        metric.origin.hardwareId === cpuTemperature.origin.hardwareId)
      : undefined;
    const keys: Subscription[] = [
      {sourceId,metric:'cpu.total.percent'}, {sourceId,metric:'memory.used.percent'},
      {sourceId,metric:'cpu.logical.load',offset:0,count:32},
      {sourceId,metric:'gpu.total.percent',hardwareId:'primary'},
      {sourceId,metric:'gpu.temperature.celsius',hardwareId:'primary',sensorId:'temperature'},
      temperatures
        ? {sourceId,metric:'cpu.package.temperature.celsius',hardwareId:'package',sensorId:'temperature'}
        : {sourceId,metric:'gpu.board.power.watts',hardwareId:'primary',sensorId:'power'},
    ];
    if (averageTemperature) keys.push({sourceId,metric:'cpu.cores.average.temperature.celsius',
      hardwareId:'package',sensorId:'cores-average'});
    if (thermalHeadroom) keys.push({sourceId,metric:'cpu.thermal.headroom.celsius',
      hardwareId:'package',sensorId:'thermal-headroom'});
    if (showTjMax) keys.push({sourceId,metric:'cpu.package.tjmax.celsius',hardwareId:'package',sensorId:'tjmax'});
    return keys.flatMap(binding => {
      const hardwareId = binding.hardwareId && adapter?.origin.hardwareId;
      const actual = binding.metric === 'cpu.package.temperature.celsius' ? cpuTemperature :
        binding.metric === 'cpu.cores.average.temperature.celsius' ? average :
        binding.metric === 'cpu.thermal.headroom.celsius' ? headroom :
        binding.metric === 'cpu.package.tjmax.celsius' ? tjMax :
        available.find(metric => metric.key === binding.metric && metric.origin.hardwareId === hardwareId);
      const [reading] = actual
        ? read(sourceId,{...binding,hardwareId:actual.origin.hardwareId,sensorId:actual.origin.sensorId},now)
        : read(sourceId,binding,now,false);
      return reading ? [{...reading,origin:{...reading.origin,hardwareId:binding.hardwareId,sensorId:binding.sensorId}}] : [];
    });
  }
  return {connect,disconnect,ingest,inventory,read,monitor};
}
