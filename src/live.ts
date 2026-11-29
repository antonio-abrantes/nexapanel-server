import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import { assertWireLimits, catalog } from '../contracts/v1/constraints.mjs';
import { authenticate, bearer, type Session } from './auth.ts';
import type { Clock, ClockMetrics } from './clock.ts';
import { assertContract, HttpError } from './contracts.ts';
import { requireDevice, snapshotRef, type Kind } from './devices.ts';
import { confirmApplied, isPanelLayout, recordRejection, type SnapshotRef } from './profiles.ts';
import { createTransport, handshakeKey } from './ws-transport.ts';

type Envelope = {
  protocolVersion: number; type: string; messageId: string; sessionId?: string;
  sequence: number; payload: any;
};
type Connection = {
  id: string; deviceId: string; kind: Kind; sessionId: string; welcomed: boolean;
  received: number; sent: number; lastSeen: number; updated: number; heartbeat: number;
  maxBytes: number; snapshots: boolean; layoutModes: boolean; transport: ReturnType<typeof createTransport>;
};

const { heartBeatIntervalMs, offlineTimeoutMs, wsMessageBytes } = catalog.limits;
const maxSockets = 64;
const maxEventStreams = 16;

function rejectUpgrade(socket: Duplex, status: number) {
  const names: Record<number,string> = {400:'Bad Request',401:'Unauthorized',403:'Forbidden',404:'Not Found',429:'Too Many Requests',503:'Service Unavailable'};
  socket.on('error',() => socket.destroy());
  socket.end('HTTP/1.1 '+status+' '+(names[status] ?? 'Service Unavailable')+'\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
}

export function createLive(db: DatabaseSync, clock: Clock) {
  const connected = new Map<string, Connection>();
  const sockets = new Set<Connection>();
  const streams = new Map<ServerResponse, { request: IncomingMessage; session: Session }>();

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
      return;
    }
    connection.transport.sendText(text);
  }

  function announce(id: string, reference?: SnapshotRef) {
    const connection = connected.get(id);
    if (!connection?.snapshots) return;
    const target = reference ?? snapshotRef(db,id,'desired');
    if (target && (connection.layoutModes || !isPanelLayout(target.profileId))) send(connection,'snapshot.available',target);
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

  function remove(connection: Connection) {
    sockets.delete(connection);
    if (connected.get(connection.id) === connection) {
      connected.delete(connection.id);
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
      assertContract('Envelope',message);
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
      connection.snapshots = connection.kind === 'panel' && payload.capabilities.snapshots === true;
      connection.layoutModes = connection.snapshots && payload.capabilities.layoutModes === true;
      connection.received = message.sequence;
      connection.lastSeen = connection.updated = connection.heartbeat = now;
      db.prepare('UPDATE devices SET capabilities=?,limits_json=?,app_version=?,last_seen=? WHERE id=?')
        .run(JSON.stringify(payload.capabilities),JSON.stringify(payload.limits),payload.appVersion,now,connection.id);
      connection.welcomed = true;
      connected.set(connection.id,connection);
      if (previous) previous.transport.finish(1000);
      send(connection,'welcome',{ heartbeatIntervalMs:heartBeatIntervalMs,offlineTimeoutMs,maxMessageBytes:connection.maxBytes });
      notify('device.changed',{ id:connection.id,state:'online' });
      const metrics = clock.metrics();
      if (metrics) sendClock(connection,metrics);
      announce(connection.id);
      return;
    }

    if (message.sessionId !== connection.sessionId || message.sequence <= connection.received) {
      connection.transport.finish(1008);
      return;
    }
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
      case 'snapshot.applied':
        if (connection.snapshots && confirmApplied(db,connection.id,message.payload)) {
          notify('device.changed',{ id:connection.id });
        } else send(connection,'error',{ code:'stale_revision' });
        break;
      case 'snapshot.rejected':
        if (connection.snapshots && recordRejection(db,connection.id,message.payload)) {
          notify('snapshot.rejected',{ id:connection.id,code:message.payload.code });
        } else send(connection,'error',{ code:'stale_revision' });
        break;
      case 'capabilities.update':
        if (connection.kind !== 'agent') { send(connection,'error',{ code:'forbidden' }); break; }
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
    for (const connection of sockets) {
      if (now - connection.lastSeen >= (connection.welcomed ? offlineTimeoutMs : 5000)) {
        connection.transport.finish(1001);
      } else if (connection.welcomed && now - connection.heartbeat >= heartBeatIntervalMs) {
        connection.heartbeat = now;
        send(connection,'heartbeat',{});
      }
    }
    for (const [response,state] of streams) {
      if (now >= state.session.expires_at) closeEventStream(response);
      else if (now % 15000 < 1000 && ensureStream(response,state)) response.write(': ativo\n\n');
    }
  },1000);
  ticker.unref();

  return {
    upgrade,stream,announce,notify,revoke,publishClock,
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
