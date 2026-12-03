import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import { assertWireLimits, catalog } from '../contracts/v1/constraints.mjs';
import type { Actions } from './actions.ts';
import { authenticate, bearer, type Session } from './auth.ts';
import type { Clock, ClockMetrics } from './clock.ts';
import { assertContract, HttpError } from './contracts.ts';
import { agentMetricsEnabled, panelComputer, requireDevice, snapshotRef, type Kind } from './devices.ts';
import { factoryAutomationProfile, factoryAutomationSnapshot, factorySwitchSourcePrefix } from './factory-automations.ts';
import { confirmApplied, isPanelLayout, readRevision, recordRejection, type SnapshotRef } from './profiles.ts';
import { createAgentMetrics, metricSubscriptions, panelComputerSource, switchMetric, switchSourcePrefix, type LogicalBatch, type Metric, type Subscription } from './metrics.ts';
import { advertisedThemes, panelAppearance, rememberThemes, reportPanelAppearance } from './panel-appearance.ts';
import { allowedPcCommands, createPcCommands, mediaMetrics, type PcRequest } from './pc-commands.ts';
import type { Sources } from './sources.ts';
import { createTransport, handshakeKey } from './ws-transport.ts';

type Envelope = {
  protocolVersion: number; type: string; messageId: string; sessionId?: string;
  sequence: number; payload: any;
};
type Connection = {
  id: string; deviceId: string; kind: Kind; sessionId: string; welcomed: boolean;
  received: number; sent: number; lastSeen: number; updated: number; heartbeat: number;
  maxBytes: number; snapshots: boolean; layoutModes: boolean; transport: ReturnType<typeof createTransport>;
  logicalLimit: number; computerMonitor?: boolean; computerTemperatures?: boolean; computerAverageTemperature?: boolean;
  computerThermalHeadroom?: boolean; computerTjMax?: boolean;
  computerControls?: boolean; commands: Set<string>; mediaSources: Map<string,Set<string>>;
  sentCommandAccess: Map<string,{computerId: string | null; signature: string}>;
  reference?: SnapshotRef;
  factoryAutomations: boolean;
  themes: string[];
  automations?: {reference: SnapshotRef; bindings: Map<string,Subscription[]>};
  subscriptions: Map<string,Subscription[]>;
  sentMetrics: Map<string,{signature: string; metric: Metric}>;
};

const { heartBeatIntervalMs, offlineTimeoutMs, wsMessageBytes } = catalog.limits;
const maxSockets = 64;
const maxEventStreams = 16;

export function rejectUpgrade(socket: Duplex, status: number) {
  const names: Record<number,string> = {400:'Bad Request',401:'Unauthorized',403:'Forbidden',404:'Not Found',429:'Too Many Requests',503:'Service Unavailable'};
  socket.on('error',() => socket.destroy());
  socket.end('HTTP/1.1 '+status+' '+(names[status] ?? 'Service Unavailable')+'\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
}

export function createLive(db: DatabaseSync, clock: Clock, sources: Sources, actions: Actions) {
  const connected = new Map<string, Connection>();
  const sockets = new Set<Connection>();
  const streams = new Map<ServerResponse, { request: IncomingMessage; session: Session }>();
  const agentMetrics = createAgentMetrics();
  const pcCommands = createPcCommands();

  function closeEventStream(response: ServerResponse) {
    streams.delete(response);
    response.end();
  }

  function ensureStream(response: ServerResponse, state: { request: IncomingMessage; session: Session }) {
    try { authenticate(db,state.request.headers.cookie); }
    catch { closeEventStream(response); return false; }
    if (response.writableLength > 16384) {
      closeEventStream(response);
      return false;
    }
    return true;
  }

  function notify(event: string, data: Record<string,unknown>) {
    const message = 'event: '+event+'\ndata: '+JSON.stringify(data)+'\n\n';
    for (const [response,state] of streams) {
      if (ensureStream(response,state)) response.write(message);
    }
  }

  function send(connection: Connection, type: string, payload: object) {
    const envelope = {
      protocolVersion:1,type,messageId:randomUUID(),sessionId:connection.sessionId,
      sequence:++connection.sent,payload,
    };
    const text = JSON.stringify(envelope);
    if (Buffer.byteLength(text) > connection.maxBytes) {
      connection.transport.finish(1009);
      return false;
    }
    return connection.transport.sendText(text);
  }

  function announce(id: string, reference?: SnapshotRef) {
    const connection = connected.get(id);
    if (!connection?.snapshots) return;
    const target = reference ?? snapshotRef(db,id,'desired');
    if (target && (connection.layoutModes || !isPanelLayout(target.profileId))) send(connection,'snapshot.available',target);
  }

  function announceAutomations(connection: Connection) {
    if (!connection.snapshots || !connection.factoryAutomations) return;
    const {reference,layout} = factoryAutomationSnapshot(db,connection.id);
    if (connection.automations?.reference.snapshotHash === reference.snapshotHash) return;
    const bindings = new Map<string,Subscription[]>();
    for (const widget of layout.pages[0].widgets) {
      if (widget.binding) bindings.set(widget.binding.sourceId,[widget.binding]);
    }
    connection.automations = {reference,bindings};
    connection.sentMetrics.clear();
    send(connection,'snapshot.available',reference);
  }

  function refreshAutomations() {
    for (const connection of connected.values()) announceAutomations(connection);
  }

  function sendClock(connection: Connection, metrics: ClockMetrics) {
    if (!connection.snapshots) return;
    if (connection.maxBytes >= 4096) send(connection,'metrics.update',metrics);
    else for (let start = 0; start < metrics.values.length; start += 3) {
      send(connection,'metrics.update',{ sourceId:metrics.sourceId,values:metrics.values.slice(start,start+3) });
    }
  }

  function publishClock() {
    const metrics = clock.metrics();
    if (!metrics) return;
    for (const connection of connected.values()) sendClock(connection,metrics);
  }

  function subscribe(connection: Connection, reference = snapshotRef(db,connection.id,'applied')) {
    connection.reference = reference ? {profileId:String(reference.profileId),revision:Number(reference.revision),snapshotHash:String(reference.snapshotHash)} : undefined;
    const snapshot = reference && readRevision(db,String(reference.profileId),Number(reference.revision));
    connection.subscriptions = snapshot ? metricSubscriptions(snapshot) : new Map();
    connection.mediaSources.clear();
    if (connection.computerControls && snapshot) {
      for (const page of snapshot.pages) for (const widget of page.widgets) {
        if (widget.kind !== 'media' || widget.binding?.metric !== 'media.title') continue;
        const controls = connection.mediaSources.get(widget.binding.sourceId) ?? new Set<string>();
        if (widget.rect.width >= 180 && widget.rect.height >= 110)
          for (const name of widget.props.controls ?? []) controls.add(name);
        connection.mediaSources.set(widget.binding.sourceId,controls);
      }
    }
    if (connection.computerControls && connection.computerMonitor)
      connection.mediaSources.set(panelComputerSource,new Set(catalog.commands));
    connection.sentMetrics.clear();
  }

  function commandTarget(panel: Connection, sourceId: string, now: number) {
    if (!panel.mediaSources.has(sourceId)) return undefined;
    const id = sourceId === panelComputerSource ? panelComputer(db,panel.id) : sourceId;
    const agent = id ? connected.get(id) : undefined;
    return agent?.kind === 'agent' && now-agent.lastSeen < offlineTimeoutMs ? agent : undefined;
  }

  function publishCommandAccess(panel: Connection, now: number) {
    for (const sourceId of new Set([...panel.mediaSources.keys(),...panel.sentCommandAccess.keys()])) {
      const agent = commandTarget(panel,sourceId,now);
      const commands = agent ? commandsForSource(panel,sourceId,agent) : [];
      sendCommandAccess(panel,sourceId,commands.length && agent ? agent.id : null,commands);
    }
  }

  function sendCommandAccess(panel: Connection, sourceId: string, computerId: string | null, commands: string[]) {
    const payload = {sourceId,computerId,commands};
    const signature = JSON.stringify(payload);
    if (signature !== panel.sentCommandAccess.get(sourceId)?.signature && !send(panel,'command.access',payload)) return;
    if (panel.mediaSources.has(sourceId)) panel.sentCommandAccess.set(sourceId,{computerId,signature});
    else panel.sentCommandAccess.delete(sourceId);
  }

  function commandsForSource(panel: Connection, sourceId: string, agent: Connection) {
    const controls = panel.mediaSources.get(sourceId);
    return allowedPcCommands(db,panel.id,agent.id,agent.commands).filter(name => controls?.has(name));
  }

  function fitMetric(sourceId: string, metric: Metric, limit: number): Metric[] {
    const fits = (value: Metric) => Buffer.byteLength(JSON.stringify({sourceId,values:[value]})) <= limit;
    if (fits(metric)) return [metric];
    if (metric.type !== 'logical_load' || !metric.value) return [];
    const batch = metric.value as LogicalBatch;
    const middle = Math.floor(batch.items.length / 2);
    if (!middle) return [];
    return [
      ...fitMetric(sourceId,{...metric,value:{...batch,items:batch.items.slice(0,middle)}},limit),
      ...fitMetric(sourceId,{...metric,value:{...batch,offset:batch.offset+middle,items:batch.items.slice(middle)}},limit),
    ];
  }

  function publishMetrics(connection: Connection, now: number) {
    const limit = Math.min(catalog.limits.metricsMessageBytes,connection.maxBytes) - 256;
    const permitted = new Set(db.prepare(
      'SELECT p.computer_id FROM agent_panel_permissions p JOIN agent_permissions a USING(computer_id) WHERE p.panel_id=? AND a.metrics_enabled=1',
    ).all(connection.id).map(row => row.computer_id));
    const computerId = connection.computerMonitor ? panelComputer(db,connection.id) : null;
    const monitor = connection.computerMonitor
      ? new Map(agentMetrics.monitor(
        computerId && permitted.has(computerId) ? computerId : undefined,now,
        connection.computerTemperatures,connection.computerAverageTemperature,connection.computerThermalHeadroom,connection.computerTjMax)
        .map(value => [value.key,value]))
      : undefined;
    const subscriptions = new Map(connection.subscriptions);
    for (const [id,bindings] of connection.automations?.bindings ?? []) subscriptions.set(id,bindings);
    subscriptions.delete(panelComputerSource);
    if (monitor) subscriptions.set(panelComputerSource,[...monitor.keys()].map(metric => ({sourceId:panelComputerSource,metric})));
    for (const sourceId of connection.mediaSources.keys()) {
      const bindings = subscriptions.get(sourceId) ?? [];
      subscriptions.set(sourceId,[...bindings,...mediaMetrics.filter(metric =>
        !bindings.some(binding => binding.metric === metric && !binding.hardwareId && !binding.sensorId))
        .map(metric => ({sourceId,metric}))]);
    }
    for (const [sourceId,bindings] of subscriptions) {
      let values: Metric[] = [];
      let pending: [string,{signature: string; metric: Metric}][] = [];
      function flush() {
        if (values.length === 0) return;
        if (send(connection,'metrics.update',{sourceId,values})) {
          for (const [key,value] of pending) connection.sentMetrics.set(key,value);
        }
        values = [];
        pending = [];
      }
      for (const binding of bindings) {
        const id = JSON.stringify([sourceId,binding.metric,binding.hardwareId,binding.sensorId,binding.offset,binding.count]);
        const previous = connection.sentMetrics.get(id)?.metric;
        const [reading] = sourceId === panelComputerSource
          ? mediaMetrics.some(metric => metric === binding.metric)
            ? agentMetrics.read(computerId ?? sourceId,binding,now,!!computerId && permitted.has(computerId))
            : [monitor?.get(binding.metric)]
          : sourceId.startsWith(factorySwitchSourcePrefix) && binding.metric === switchMetric
          ? actions.readState(connection.id,connection.automations?.reference,sourceId,now)
          : sourceId.startsWith(switchSourcePrefix) && binding.metric === switchMetric
          ? actions.readState(connection.id,connection.reference,sourceId,now)
          : binding.metric.startsWith('http.') ? sources.read(sourceId,binding,now)
          : agentMetrics.read(sourceId,binding,now,permitted.has(sourceId));
        const metric = reading ?? (previous && {
          ...previous,value:null,quality:'unavailable' as const,reason:'unavailable',ttlMs:1000,
          receivedAt:new Date(now).toISOString(),
        });
        if (!metric) continue;
        // Clear the origin previously sent for this binding before advertising a different origin.
        const replaced = previous && (previous.origin.hardwareId !== metric.origin.hardwareId ||
          previous.origin.sensorId !== metric.origin.sensorId);
        if (replaced) {
          const obsolete = {...previous,value:null,quality:'unavailable' as const,reason:'unavailable',ttlMs:1000};
          send(connection,'metrics.update',{sourceId,values:[obsolete]});
        }
        const signature = JSON.stringify({...metric,ttlMs:undefined,
          receivedAt:metric.quality === 'fresh' ? metric.receivedAt : undefined});
        if (signature === connection.sentMetrics.get(id)?.signature) continue;
        const parts = fitMetric(sourceId,metric,limit);
        for (const part of parts) {
          if (values.length >= catalog.limits.metricValues ||
              Buffer.byteLength(JSON.stringify({sourceId,values:[...values,part]})) > limit) flush();
          values.push(part);
        }
        if (parts.length) pending.push([id,{signature,metric}]);
      }
      flush();
    }
    if (connection.computerControls) publishCommandAccess(connection,now);
  }

  function remove(connection: Connection) {
    sockets.delete(connection);
    if (connection.kind === 'agent' && connection.welcomed) {
      for (const panel of connected.values()) {
        for (const [sourceId,access] of panel.sentCommandAccess) {
          if (access.computerId === connection.id) sendCommandAccess(panel,sourceId,null,[]);
        }
      }
    }
    pcCommands.disconnect(connection.sessionId);
    if (connected.get(connection.id) === connection) {
      connected.delete(connection.id);
      if (connection.kind === 'agent') agentMetrics.disconnect(connection.id);
      notify('device.changed',{ id:connection.id,state:'offline' });
    }
  }

  function revoke(id: string) {
    for (const connection of sockets) {
      if (connection.id !== id) continue;
      if (connection.welcomed) send(connection,'error',{ code:'revoked' });
      connection.transport.finish(1008);
    }
  }

  function announceAppearance(id: string) {
    const connection = connected.get(id);
    if (!connection?.themes.length) return;
    const {themeId,revision} = panelAppearance(db,id);
    send(connection,'appearance.set',{themeId,revision});
  }

  function processMessage(connection: Connection, text: string, bytes: number) {
    let message: Envelope;
    try { message = JSON.parse(text); }
    catch { connection.transport.finish(1007); return; }
    if (message && typeof message === 'object' && message.protocolVersion !== 1) {
      send(connection,'error',{ code:'protocol_incompatible' });
      connection.transport.finish(1008);
      return;
    }
    try {
      const appearanceReport = message?.type === 'appearance.report' && connection.themes.length && connection.welcomed;
      assertContract(appearanceReport ? 'AppearanceReportMessage' : 'Envelope',message);
      assertWireLimits(message,bytes,connection.maxBytes);
    } catch {
      connection.transport.finish(1008);
      return;
    }

    const now = Date.now();
    if (!connection.welcomed) {
      if (message.type !== 'hello' || message.payload.deviceId !== connection.deviceId) {
        connection.transport.finish(1008);
        return;
      }
      const { payload } = message;
      const previous = connected.get(connection.id);
      connection.maxBytes = Math.min(wsMessageBytes,payload.limits.maxMessageBytes);
      connection.logicalLimit = payload.limits.maxLogicalProcessors ?? catalog.limits.logicalProcessors;
      connection.snapshots = connection.kind === 'panel' && payload.capabilities.snapshots === true;
      connection.computerMonitor = connection.snapshots && payload.capabilities.computerMonitor === true;
      connection.computerTemperatures = payload.capabilities.computerTemperatures === true;
      connection.computerAverageTemperature = connection.computerTemperatures && payload.capabilities.computerAverageTemperature === true;
      connection.computerThermalHeadroom = connection.computerTemperatures && payload.capabilities.computerThermalHeadroom === true;
      connection.computerTjMax = connection.computerTemperatures && payload.capabilities.computerTjMax === true;
      connection.computerControls = connection.snapshots && payload.capabilities.computerControls === true;
      if (connection.kind === 'agent') connection.commands = new Set(payload.capabilities.commands ?? []);
      connection.layoutModes = connection.snapshots && payload.capabilities.layoutModes === true;
      connection.received = message.sequence;
      connection.lastSeen = connection.updated = connection.heartbeat = now;
      db.prepare('UPDATE devices SET capabilities=?,limits_json=?,app_version=?,last_seen=? WHERE id=?')
        .run(JSON.stringify(payload.capabilities),JSON.stringify(payload.limits),payload.appVersion,now,connection.id);
      connection.welcomed = true;
      connected.set(connection.id,connection);
      if (connection.kind === 'panel') rememberThemes(db,connection.id,connection.themes);
      if (connection.kind === 'agent') agentMetrics.connect(connection.id);
      if (connection.snapshots) subscribe(connection);
      if (previous) previous.transport.finish(1000);
      send(connection,'welcome',{ heartbeatIntervalMs:heartBeatIntervalMs,offlineTimeoutMs,maxMessageBytes:connection.maxBytes,
        ...(connection.kind === 'agent' ? { cpuThermalMetrics:true,cpuTjMax:true,mediaCommands:true } : {}) });
      notify('device.changed',{ id:connection.id,state:'online' });
      const metrics = clock.metrics();
      if (metrics) sendClock(connection,metrics);
      announce(connection.id);
      announceAutomations(connection);
      announceAppearance(connection.id);
      return;
    }

    if (message.sessionId !== connection.sessionId || message.sequence <= connection.received) {
      connection.transport.finish(1008);
      return;
    }
    if (connected.get(connection.id) !== connection) return;
    connection.received = message.sequence;
    connection.lastSeen = now;
    if (now - connection.updated >= 15000) {
      db.prepare('UPDATE devices SET last_seen=? WHERE id=?').run(now,connection.id);
      connection.updated = now;
    }

    switch(message.type) {
      case 'heartbeat':
        send(connection,'heartbeat.ack',{});
        break;
      case 'heartbeat.ack':
        break;
      case 'command.request': {
        if (!connection.computerControls) { send(connection,'error',{code:'forbidden'}); break; }
        const request = message.payload as PcRequest;
        const agent = commandTarget(connection,request.sourceId,now);
        if (!agent || agent.id !== request.computerId ||
          connection.sentCommandAccess.get(request.sourceId)?.computerId !== agent.id ||
          !commandsForSource(connection,request.sourceId,agent).includes(request.command)) {
          send(connection,'command.result',{requestId:request.requestId,command:request.command,status:'unavailable'});
          break;
        }
        pcCommands.request(request,connection.sessionId,agent.sessionId,now,result => {
          if (connected.get(connection.id) === connection) send(connection,'command.result',result);
        },payload => send(agent,'command.execute',payload));
        break;
      }
      case 'command.result':
        if (connection.kind === 'agent') pcCommands.result(connection.sessionId,message.payload,now);
        else send(connection,'error',{code:'forbidden'});
        break;
      case 'action.request':
      case 'action.confirm': {
        if (!connection.snapshots || (message.payload.profileId === factoryAutomationProfile(connection.id) &&
            !connection.factoryAutomations)) { send(connection,'error',{ code:'forbidden' }); break; }
        let sent = '';
        actions.handle(connection.id,connection.sessionId,message.payload,result => {
          const signature = JSON.stringify([result.execution,result.confirmationId]);
          if (signature !== sent && connected.get(connection.id) === connection) {
            send(connection,'action.result',result);
            sent = signature;
          }
          notify('execution.changed',{ id:result.executionId });
        });
        break;
      }
      case 'appearance.report':
        if (reportPanelAppearance(db,connection.id,message.payload)) notify('device.changed',{id:connection.id});
        break;
      case 'snapshot.applied':
        if (connection.snapshots && confirmApplied(db,connection.id,message.payload)) {
          subscribe(connection,message.payload);
          notify('device.changed',{ id:connection.id });
        } else send(connection,'error',{ code:'stale_revision' });
        break;
      case 'metrics.update':
        if (connection.kind !== 'agent') { send(connection,'error',{ code:'forbidden' }); break; }
        if (!agentMetricsEnabled(db,connection.id)) break;
        if (message.payload.sourceId !== undefined && message.payload.sourceId !== connection.id) {
          send(connection,'error',{ code:'forbidden' });
          break;
        }
        try {
          if (agentMetrics.ingest(connection.id,message.payload,connection.logicalLimit,now)) {
            notify('device.changed',{id:connection.id});
          }
        }
        catch { send(connection,'error',{ code:'invalid_input' }); }
        break;
      case 'snapshot.rejected':
        if (connection.snapshots && recordRejection(db,connection.id,message.payload)) {
          notify('snapshot.rejected',{ id:connection.id,code:message.payload.code });
        } else send(connection,'error',{ code:'stale_revision' });
        break;
      case 'capabilities.update':
        if (connection.kind !== 'agent') { send(connection,'error',{ code:'forbidden' }); break; }
        connection.commands = new Set(message.payload.commands ?? []);
        db.prepare('UPDATE devices SET capabilities=? WHERE id=?').run(JSON.stringify(message.payload),connection.id);
        notify('device.changed',{ id:connection.id });
        break;
      default:
        send(connection,'error',{ code:'unavailable' });
    }
  }

  function upgrade(request: IncomingMessage, socket: Duplex, head: Buffer) {
    const target = request.url;
    const kind = target === '/ws/v1/panels' ? 'panel' : target === '/ws/v1/agents' ? 'agent' : null;
    if (!kind) return rejectUpgrade(socket,404);
    const accept = handshakeKey(request);
    if (!accept) return rejectUpgrade(socket,400);
    if (sockets.size >= maxSockets) return rejectUpgrade(socket,503);

    let device;
    try { device = requireDevice(db,bearer(request.headers.authorization),kind); }
    catch(error) { return rejectUpgrade(socket,error instanceof HttpError ? error.status : 503); }
    const connection = {
      id:device.id,deviceId:device.device_id,kind,sessionId:randomUUID(),welcomed:false,received:0,sent:0,
      lastSeen:Date.now(),updated:0,heartbeat:0,maxBytes:wsMessageBytes,snapshots:false,layoutModes:false,
      logicalLimit:catalog.limits.logicalProcessors,subscriptions:new Map(),sentMetrics:new Map(),
      commands:new Set(),mediaSources:new Map(),sentCommandAccess:new Map(),
      factoryAutomations:kind === 'panel' && request.headers['x-nexapanel-factory-automations'] === '1',
      themes:kind === 'panel' ? advertisedThemes(request.headers['x-nexapanel-themes']) : [],
    } as Connection;
    connection.transport = createTransport(socket,(text,bytes) => {
      try { processMessage(connection,text,bytes); }
      catch { connection.transport.finish(1011); }
    },() => remove(connection));
    sockets.add(connection);
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: '+accept+'\r\n\r\n');
    connection.transport.receive(head);
  }

  function stream(request: IncomingMessage, response: ServerResponse, session: Session) {
    if (streams.size >= maxEventStreams) throw new HttpError(503,'unavailable','Limite de sessões de eventos.');
    response.writeHead(200,{'Content-Type':'text/event-stream; charset=utf-8','Cache-Control':'no-store','X-Accel-Buffering':'no'});
    response.write('retry: 3000\n: conectado\n\n');
    streams.set(response,{request,session});
    response.once('close',() => streams.delete(response));
  }

  const ticker = setInterval(() => {
    const now = Date.now();
    if (actions.sweep(now)) notify('execution.changed',{});
    pcCommands.sweep(now);
    for (const connection of sockets) {
      if (now - connection.lastSeen >= (connection.welcomed ? offlineTimeoutMs : 5000)) {
        connection.transport.finish(1001);
      } else if (connection.welcomed && now - connection.heartbeat >= heartBeatIntervalMs) {
        connection.heartbeat = now;
        send(connection,'heartbeat',{});
      }
    }
    for (const connection of connected.values()) {
      if (connection.snapshots && now - connection.lastSeen < offlineTimeoutMs) publishMetrics(connection,now);
    }
    for (const [response,state] of streams) {
      if (now >= state.session.expires_at) closeEventStream(response);
      else if (now % 15000 < 1000 && ensureStream(response,state)) response.write(': ativo\n\n');
    }
  },1000);
  ticker.unref();

  return {
    upgrade,stream,announce,announceAppearance,refreshAutomations,notify,revoke,publishClock,
    agentInventory: (id: string) => agentMetrics.inventory(id,Date.now()),
    clearAgentMetrics: (id: string) => {
      if (connected.get(id)?.kind === 'agent') agentMetrics.connect(id);
    },
    online: (id: string) => connected.has(id),
    closeSession: (hash: string) => {
      for (const [response,state] of streams) if (state.session.hash === hash) closeEventStream(response);
    },
    close: () => {
      clearInterval(ticker);
      for (const response of streams.keys()) closeEventStream(response);
      for (const connection of sockets) connection.transport.finish(1001);
    },
  };
}

export type Live = ReturnType<typeof createLive>;
