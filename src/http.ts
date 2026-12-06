import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { DatabaseSync } from 'node:sqlite';
import { catalog, ContractViolation } from '../contracts/v1/constraints.mjs';
import type { Actions } from './actions.ts';
import type { ActionRegistry } from './action-registry.ts';
import { authenticate, bearer, bootstrap, hasAdministrator, login, sameSecret, sessionCookie, sessionView, type Session } from './auth.ts';
import { searchClockLocations, type Clock } from './clock.ts';
import { loopback, type Config } from './config.ts';
import { assertContract, HttpError } from './contracts.ts';
import {
  createPairing, decidePairing, deviceView, exchangePairing, findDevice,
  getPairingStatus, listPairings, panelComputer, readAgentPermissions, requireDevice, revokeDevice, selectPanelComputer,
  snapshotRef, updateAgentPermissions, type Kind,
} from './devices.ts';
import { factoryAutomationSnapshot } from './factory-automations.ts';
import { panelAppearance, setPanelAppearance } from './panel-appearance.ts';
import type { Live } from './live.ts';
import type { Sources } from './sources.ts';
import {
  assignRevision, createProfile, deleteProfile, deleteRevision, listProfiles, listRevisions,
  publishProfile, readAssignedSnapshot, readDraft, readProfile, readRevision, removePanelPage, renameProfile, replaceDraft, restoreFactoryLayout,
} from './profiles.ts';

type Context = {
  request: IncomingMessage; response: ServerResponse; path: URL;
  params: Record<string,string>; session?: Session;
};
type Route = { method: string; pattern: string; names: string[]; match: RegExp; access: string; handler: (context: Context) => void | Promise<void> };

const appVersion = JSON.parse(readFileSync(new URL('../package.json',import.meta.url),'utf8')).version;
const webBuild = new URL('../web/dist/', import.meta.url);
const assets = new Map<string, { data: Buffer; type: string }>([
  ['/', { data: readFileSync(new URL('index.html', webBuild)), type: 'text/html; charset=utf-8' }],
  ['/nexapanel.png', { data: readFileSync(new URL('nexapanel.png', webBuild)), type: 'image/png' }],
  ['/licenses.txt', { data: readFileSync(new URL('licenses.txt', webBuild)), type: 'text/plain; charset=utf-8' }],
]);
const webAssets = new URL('assets/', webBuild);
for (const entry of readdirSync(webAssets, { withFileTypes: true })) {
  if (!entry.isFile() || !/^[\w-]+\.(?:js|css)$/.test(entry.name)) continue;
  const type = entry.name.endsWith('.js') ? 'text/javascript' : 'text/css';
  assets.set('/assets/' + entry.name, { data: readFileSync(new URL(entry.name, webAssets)), type: type + '; charset=utf-8' });
}

export function addressKey(request: IncomingMessage) {
  return (request.socket.remoteAddress ?? '').replace(/^::ffff:/,'');
}

export function allowedConnection(config: Config, request: IncomingMessage) {
  if (config.tls || loopback(request.socket.remoteAddress)) return true;
  return config.allowHttpLan && /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2[0-9]|3[01])\.)/.test(addressKey(request));
}

export function rateLimit() {
  const windows = new Map<string,{ until: number; count: number }>();
  let cleanupAt = 0;
  return (key: string, maximum: number) => {
    const now = Date.now();
    if (now >= cleanupAt) {
      for (const [entry,value] of windows) if (value.until <= now) windows.delete(entry);
      cleanupAt = now + 30000;
    }
    let window = windows.get(key);
    if (!window || window.until <= now) {
      if (!window && windows.size >= 4096) return false;
      window = { until:now+60000,count:0 };
      windows.set(key,window);
    }
    window.count++;
    return window.count <= maximum;
  };
}

function rejectRate() {
  throw new HttpError(429,'rate_limited','Muitas requisições. Tente novamente em um minuto.');
}

function respond(response: ServerResponse, status: number, data?: unknown) {
  if (status === 204 || status === 304) {
    response.writeHead(status);
    response.end();
    return;
  }
  const body = JSON.stringify(data);
  response.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Content-Length':Buffer.byteLength(body)});
  response.end(body);
}

async function readJson(request: IncomingMessage, sizeLimit: number) {
  if (request.headers['content-encoding'] && request.headers['content-encoding'] !== 'identity') {
    throw new HttpError(400,'invalid_input','Envie JSON sem compressão.');
  }
  const mime = request.headers['content-type']?.split(';')[0].trim().toLowerCase();
  if (mime !== 'application/json') throw new HttpError(400,'invalid_input','Envie Content-Type application/json.');
  if (Number(request.headers['content-length']) > sizeLimit) throw new HttpError(413,'capacity_exceeded','Corpo acima do limite.');
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request.iterator({destroyOnReturn:false})) {
    size += chunk.length;
    if (size > sizeLimit) throw new HttpError(413,'capacity_exceeded','Corpo acima do limite.');
    chunks.push(chunk);
  }
  try {
    return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks,size)));
  } catch {
    throw new HttpError(400,'invalid_input','JSON UTF-8 inválido.');
  }
}

async function input(context: Context, type: string, limit = 4096) {
  const value = await readJson(context.request,limit);
  assertContract(type,value);
  return value;
}

function pagination(path: URL) {
  const offset = path.searchParams.get('offset') ?? '0';
  const limit = path.searchParams.get('limit') ?? '25';
  if (!/^\d{1,10}$/.test(offset) || !/^\d{1,3}$/.test(limit) ||
      Number(offset) > 2147483647 || Number(limit) < 1 || Number(limit) > 100) {
    throw new HttpError(400,'invalid_input','Paginação inválida.');
  }
  return {offset:Number(offset),limit:Number(limit)};
}

function actionVersion(request: IncomingMessage) {
  const version = request.headers['if-match'];
  if (!version || !/^"[1-9][0-9]{0,9}"$/.test(version)) {
    throw new HttpError(400,'invalid_input','Informe a versão da ação em If-Match.');
  }
  return Number(version.slice(1,-1));
}

function checkAdminOrigin(request: IncomingMessage, config: Config) {
  const host = request.headers.host ?? '';
  if (!config.tls && !config.allowHttpLan && (!loopback(request.socket.remoteAddress) ||
      !/^(?:localhost|127(?:\.\d{1,3}){3}|\[::1\])(?::\d{1,5})?$/i.test(host))) {
    throw new HttpError(403,'forbidden','Administração HTTP disponível somente neste computador.');
  }
  const origin = request.headers.origin;
  const expectedOrigin = (config.tls ? 'https://' : 'http://') + host;
  if (origin && origin !== expectedOrigin) throw new HttpError(403,'forbidden','Origem administrativa inválida.');
}

function matchEtag(header: string | undefined, current: string) {
  return header?.split(',').some(value => {
    const tag = value.trim();
    return tag === '*' || tag.replace(/^W\//,'') === current;
  });
}

export function createHttp(config: Config, db: DatabaseSync, live: Live, allow: ReturnType<typeof rateLimit>,
                           clock: Clock, sources: Sources, registry: ActionRegistry, actions: Actions) {
  const routes: Route[] = [];

  function route(method: string, pattern: string, access: string, handler: Route['handler']) {
    const names: string[] = [];
    const match = new RegExp('^'+pattern.replace(/:([a-zA-Z]+)/g,(_: string,name: string) => {
      names.push(name);
      return '([A-Za-z0-9_-]{1,64})';
    })+'$');
    routes.push({method,pattern,names,match,access,handler});
  }

  for (const [path,asset] of assets) route('GET',path === '/' ? '/' : path.replace('.','\\.'),'local',({response}) => {
    response.setHeader('Content-Security-Policy',"default-src 'self'; frame-ancestors 'none'; form-action 'self'; base-uri 'none'");
    response.writeHead(200,{'Content-Type':asset.type,'Content-Length':asset.data.length});
    response.end(asset.data);
  });

  route('GET','/health','public',({response}) => {
    db.prepare('SELECT 1').get();
    respond(response,200,{status:'ok'});
  });
  route('GET','/api/v1/version','public',({response}) => respond(response,200,{
    protocolVersion:catalog.protocolVersion,schemaVersion:catalog.schemaVersion,catalogVersion:catalog.catalogVersion,appVersion,
  }));
  route('GET','/api/v1/setup','local',({response}) => respond(response,200,{required:!hasAdministrator(db)}));
  route('POST','/api/v1/setup','entry',async context => {
    const data = await input(context,'AdminBootstrap');
    const user = await bootstrap(db,config.setupToken,data);
    respond(context.response,201,user);
  });
  route('POST','/api/v1/auth/login','entry',async context => {
    const data = await input(context,'Login');
    const { secret,session } = await login(db,data);
    context.response.setHeader('Set-Cookie',sessionCookie(secret,Boolean(config.tls)));
    respond(context.response,200,sessionView(session));
  });
  route('GET','/api/v1/auth/session','admin',({response,session}) => respond(response,200,sessionView(session!)));
  route('POST','/api/v1/auth/logout','write',({response,session}) => {
    db.prepare('DELETE FROM sessions WHERE hash=?').run(session!.hash);
    live.closeSession(session!.hash);
    response.setHeader('Set-Cookie',sessionCookie('',Boolean(config.tls)));
    respond(response,204);
  });

  route('GET','/api/v1/settings/clock','admin',({response}) => {
    respond(response,200,{settings:clock.settings()});
  });
  route('GET','/api/v1/settings/clock/locations','admin',async ({request,response,path,session}) => {
    if (!allow('clock-location:'+session!.id+':'+addressKey(request),12)) rejectRate();
    respond(response,200,{items:await searchClockLocations(path.searchParams.get('name') ?? '')});
  });
  route('PUT','/api/v1/settings/clock','write',async ({request,response}) => {
    const settings = clock.save(await readJson(request,1024));
    respond(response,200,{settings});
  });

  route('GET','/api/v1/sources','admin',({response}) => respond(response,200,{items:sources.list()}));
  route('GET','/api/v1/sources/:id','admin',({response,params}) => respond(response,200,sources.details(params.id)));
  route('POST','/api/v1/sources','write',async context => {
    const source = sources.save(await input(context,'SourceConfig',16384));
    respond(context.response,201,source);
  });
  route('PUT','/api/v1/sources/:id','write',async context => {
    const version = context.request.headers['if-match'];
    if (!version || !/^"[1-9][0-9]{0,9}"$/.test(version)) {
      throw new HttpError(400,'invalid_input','Informe a versão da fonte em If-Match.');
    }
    const source = sources.save(await input(context,'SourceConfig',16384),context.params.id,Number(version.slice(1,-1)));
    respond(context.response,200,source);
  });
  route('DELETE','/api/v1/sources/:id','write',({response,params}) => {
    sources.remove(params.id);
    respond(response,204);
  });
  route('POST','/api/v1/sources/:id/check','write',async context => {
    if (!allow('source-check:'+context.session!.id,12) || !allow('source-check:global',60)) rejectRate();
    await input(context,'Empty',256);
    respond(context.response,200,await sources.preview(context.params.id));
  });
  route('POST','/api/v1/sources/test','write',async context => {
    if (!allow('source-check:'+context.session!.id,12) || !allow('source-check:global',60)) rejectRate();
    respond(context.response,200,await sources.inspect(await input(context,'SourceRequestTest',16384)));
  });

  route('GET','/api/v1/actions','admin',({response}) => respond(response,200,{items:registry.list()}));
  route('GET','/api/v1/actions/:id','admin',({response,params}) =>
    respond(response,200,registry.details(registry.requireAction(params.id))));
  route('POST','/api/v1/actions','write',async context => {
    const saved = registry.save(await input(context,'AdminActionSave',110000));
    live.notify('action.changed',{id:saved.id});
    respond(context.response,201,saved);
  });
  route('PUT','/api/v1/actions/:id','write',async context => {
    const version = actionVersion(context.request);
    const saved = registry.save(await input(context,'AdminActionSave',110000),context.params.id,version);
    live.refreshAutomations();
    live.notify('action.changed',{id:saved.id});
    respond(context.response,200,saved);
  });
  route('PUT','/api/v1/actions/:id/automation','write',async ({request,response,params}) => {
    const visible = await readJson(request,256);
    if (typeof visible !== 'boolean') throw new HttpError(400,'invalid_input','Informe se a ação aparece em Automações.');
    const saved = registry.setAutomationVisibility(params.id,actionVersion(request),visible);
    live.refreshAutomations();
    live.notify('action.changed',{id:saved.id});
    respond(response,200,saved);
  });
  route('DELETE','/api/v1/actions/:id','write',({request,response,params}) => {
    registry.remove(params.id,actionVersion(request));
    live.refreshAutomations();
    live.notify('action.changed',{id:params.id});
    respond(response,204);
  });
  route('GET','/api/v1/action-executions','admin',({response,path}) => {
    const {offset,limit} = pagination(path);
    const actionId = path.searchParams.get('actionId') ?? undefined;
    if (actionId !== undefined) assertContract('Id',actionId);
    respond(response,200,actions.list(offset,limit,actionId));
  });
  route('POST','/api/v1/actions/:id/test','write',async context => {
    if (!allow('action-test:'+context.session!.id,12) || !allow('action-test:global',60)) rejectRate();
    const version = actionVersion(context.request);
    const {targetState} = await input(context,'AdminActionTest',256);
    const job = actions.test(context.params.id,version,context.session!.id,targetState,
      result => live.notify('execution.changed',{id:result.executionId}));
    live.notify('execution.changed',{id:job.executionId});
    respond(context.response,202,job);
  });

  route('POST','/api/v1/pairings','pair-create',async context => {
    const value = await readJson(context.request,2048);
    if (value && typeof value === 'object' && 'protocolVersion' in value && value.protocolVersion !== 1) {
      throw new HttpError(426,'protocol_incompatible','O servidor usa protocolo 1.');
    }
    assertContract('PairingCreate',value);
    const key = context.request.headers['idempotency-key'];
    assertContract('IdempotencyKey',key);
    const outcome = createPairing(db,value,String(key));
    if (outcome.created) live.notify('pairing.changed',{id:outcome.response.id});
    respond(context.response,outcome.created ? 201 : 200,outcome.response);
  });
  route('GET','/api/v1/pairings/:id/status','pair-client',({request,response,params}) =>
    respond(response,200,getPairingStatus(db,params.id,bearer(request.headers.authorization))));
  route('POST','/api/v1/pairings/:id/exchange','pair-client',async context => {
    await input(context,'Empty',256);
    const result = exchangePairing(db,context.params.id,bearer(context.request.headers.authorization));
    if (result.rotated) live.revoke(result.id);
    live.notify('pairing.changed',{id:context.params.id});
    live.notify('device.changed',{id:result.id});
    respond(context.response,200,result.response);
  });
  route('GET','/api/v1/admin/pairings','admin',({path,response}) => {
    const {offset,limit} = pagination(path);
    respond(response,200,listPairings(db,offset,limit));
  });
  for (const operation of ['approve','reject']) {
    route('POST','/api/v1/admin/pairings/:id/'+operation,'write',async context => {
      const approve = operation === 'approve';
      const data = approve ? await input(context,'PairingApprove') : undefined;
      const result = decidePairing(db,context.params.id,approve,data?.code);
      live.notify('pairing.changed',{id:context.params.id});
      respond(context.response,200,result);
    });
  }

  route('GET','/api/v1/computers/:id/permissions','admin',({response,params}) => {
    findDevice(db,params.id,'agent');
    respond(response,200,readAgentPermissions(db,params.id));
  });
  route('PUT','/api/v1/computers/:id/permissions','write',async context => {
    const permissions = updateAgentPermissions(db,context.params.id,await input(context,'AgentPermissions',8192));
    if (!permissions.metricsEnabled) live.clearAgentMetrics(context.params.id);
    live.notify('device.changed',{id:context.params.id});
    respond(context.response,200,permissions);
  });
  route('GET','/api/v1/computers/:id/metrics','admin',({response,params}) => {
    findDevice(db,params.id,'agent');
    respond(response,200,{items:live.agentInventory(params.id)});
  });
  route('GET','/api/v1/panels/:id/computer','admin',({response,params}) => {
    findDevice(db,params.id,'panel');
    respond(response,200,{computerId:panelComputer(db,params.id)});
  });
  route('GET','/api/v1/panels/:id/appearance','admin',({response,params}) => {
    findDevice(db,params.id,'panel');
    respond(response,200,panelAppearance(db,params.id));
  });
  route('PUT','/api/v1/panels/:id/appearance','write',async context => {
    const {themeId} = await input(context,'PanelAppearance',256);
    const appearance = setPanelAppearance(db,context.params.id,themeId);
    live.announceAppearance(context.params.id);
    live.notify('device.changed',{id:context.params.id});
    respond(context.response,200,appearance);
  });
  route('PUT','/api/v1/panels/:id/computer','write',async context => {
    const {computerId} = await input(context,'PanelComputer');
    selectPanelComputer(db,context.params.id,computerId);
    live.notify('device.changed',{id:context.params.id});
    respond(context.response,200,{computerId});
  });

  for (const [namespace,kind] of [['panels','panel'],['computers','agent']] as [string,Kind][]) {
    const base = '/api/v1/'+namespace;
    route('GET',base,'admin',({path,response}) => {
      const {offset,limit} = pagination(path);
      const rows = db.prepare('SELECT id FROM devices WHERE kind=? ORDER BY created_at DESC,id LIMIT ? OFFSET ?').all(kind,limit,offset);
      const items = rows.map(row => {
        const device = findDevice(db,String(row.id),kind);
        return deviceView(db,device,live.online(device.id));
      });
      const total = Number(db.prepare('SELECT count(*) AS n FROM devices WHERE kind=?').get(kind)?.n);
      respond(response,200,{items,offset,total});
    });
    route('GET',base+'/:id','admin',({response,params}) => {
      const device = findDevice(db,params.id,kind);
      respond(response,200,deviceView(db,device,live.online(device.id)));
    });
    route('PATCH',base+'/:id','write',async context => {
      const {name} = await input(context,'Name');
      if (Buffer.byteLength(name) > 64) throw new HttpError(400,'invalid_input','O nome do dispositivo aceita até 64 bytes.','name');
      findDevice(db,context.params.id,kind);
      db.prepare('UPDATE devices SET name=? WHERE id=?').run(name,context.params.id);
      live.notify('device.changed',{id:context.params.id});
      respond(context.response,200,deviceView(db,findDevice(db,context.params.id,kind),live.online(context.params.id)));
    });
    route('POST',base+'/:id/revoke','write',({response,params}) => {
      revokeDevice(db,params.id,kind);
      live.revoke(params.id);
      live.notify('device.changed',{id:params.id,state:'revoked'});
      live.notify('pairing.changed',{});
      respond(response,204);
    });
  }

  route('GET','/api/v1/profiles','admin',({path,response}) => {
    const {offset,limit} = pagination(path);
    respond(response,200,listProfiles(db,offset,limit));
  });
  route('POST','/api/v1/profiles','write',async context => {
    const {name} = await input(context,'Name');
    const profile = createProfile(db,name);
    live.notify('profile.changed',{id:profile.id});
    respond(context.response,201,profile);
  });
  route('GET','/api/v1/profiles/:id','admin',({response,params}) => respond(response,200,readProfile(db,params.id)));
  route('PATCH','/api/v1/profiles/:id','write',async context => {
    const {name} = await input(context,'Name');
    const profile = renameProfile(db,context.params.id,name);
    live.notify('profile.changed',{id:profile.id});
    respond(context.response,200,profile);
  });
  route('DELETE','/api/v1/profiles/:id','write',({response,params}) => {
    deleteProfile(db,params.id);
    live.notify('profile.changed',{id:params.id});
    respond(response,204);
  });
  route('GET','/api/v1/profiles/:id/draft','admin',({response,params}) => {
    const draft = readDraft(db,params.id);
    response.setHeader('ETag','"'+draft.editVersion+'"');
    respond(response,200,draft);
  });
  route('PATCH','/api/v1/profiles/:id/draft','write',async context => {
    const data = await input(context,'ProfileDraft',32768);
    const result = replaceDraft(db,context.params.id,context.request.headers['if-match'],data);
    context.response.setHeader('ETag','"'+result.editVersion+'"');
    live.notify('profile.changed',{id:context.params.id});
    respond(context.response,200,result);
  });
  route('GET','/api/v1/profiles/:id/revisions','admin',({response,params,path}) => {
    const {offset,limit} = pagination(path);
    respond(response,200,listRevisions(db,params.id,offset,limit));
  });
  route('POST','/api/v1/profiles/:id/revisions','write',async context => {
    await input(context,'Empty',256);
    const snapshot = publishProfile(db,context.params.id,context.request.headers['if-match']);
    live.notify('profile.published',snapshot);
    respond(context.response,201,snapshot);
  });
  function revisionNumber(value: string) {
    if (!/^[1-9][0-9]{0,9}$/.test(value)) throw new HttpError(400,'invalid_input','Número de revisão inválido.');
    const revision = Number(value);
    assertContract('Revision',revision);
    return revision;
  }
  route('GET','/api/v1/profiles/:id/revisions/:number','admin',({response,params}) => {
    respond(response,200,readRevision(db,params.id,revisionNumber(params.number)));
  });
  route('DELETE','/api/v1/profiles/:id/revisions/:number','write',({response,params}) => {
    deleteRevision(db,params.id,revisionNumber(params.number));
    live.notify('profile.changed',{id:params.id});
    respond(response,204);
  });
  route('PUT','/api/v1/panels/:id/assignment','write',async context => {
    const {profileId,revision,mode} = await input(context,'Assignment');
    const snapshot = assignRevision(db,context.params.id,profileId,revision,mode);
    live.announce(context.params.id,snapshot);
    live.notify('device.changed',{id:context.params.id});
    const unchanged = snapshotRef(db,context.params.id,'applied')?.snapshotHash === snapshot.snapshotHash;
    respond(context.response,200,{...snapshot,unchanged});
  });
  route('POST','/api/v1/panels/:id/factory-layout','write',context => {
    const snapshot = restoreFactoryLayout(db,context.params.id);
    live.announce(context.params.id,snapshot);
    live.notify('device.changed',{id:context.params.id});
    respond(context.response,200,snapshot);
  });
  route('DELETE','/api/v1/panels/:id/pages/:pageId','write',({request,response,params}) => {
    assertContract('Id',params.pageId);
    const snapshot = removePanelPage(db,params.id,params.pageId,request.headers['if-match']);
    live.announce(params.id,snapshot);
    live.notify('device.changed',{id:params.id});
    respond(response,200,snapshot);
  });
  route('GET','/api/v1/panels/:id/snapshot','device',({request,response,params,path}) => {
    const panel = requireDevice(db,bearer(request.headers.authorization),'panel');
    if (panel.id !== params.id) throw new HttpError(403,'forbidden','Credencial de outro painel.');
    const automation = path.searchParams.get('view') === 'automations' ? factoryAutomationSnapshot(db,panel.id) : undefined;
    const snapshot = automation
      ? {bytes:automation.bytes,etag:'"'+automation.reference.snapshotHash+'"'} : readAssignedSnapshot(db,panel.id);
    response.setHeader('ETag',snapshot.etag);
    if (matchEtag(request.headers['if-none-match'],snapshot.etag)) {
      respond(response,304);
      return;
    }
    response.writeHead(200,{'Content-Type':'application/json; charset=utf-8','Content-Length':snapshot.bytes.length});
    response.end(snapshot.bytes);
  });
  route('GET','/api/v1/events','admin',({request,response,session}) => live.stream(request,response,session!));

  return async function serve(request: IncomingMessage,response: ServerResponse) {
    const requestId = randomUUID();
    let label = 'unmatched';
    const start = Date.now();
    response.setHeader('X-Request-Id',requestId);
    response.setHeader('X-Content-Type-Options','nosniff');
    response.setHeader('Referrer-Policy','no-referrer');
    response.setHeader('Cache-Control','no-store');
    response.once('finish',() => console.log(JSON.stringify({
      level:'info',requestId,route:label,status:response.statusCode,elapsedMs:Date.now()-start,
    })));
    try {
      if (!allowedConnection(config,request)) throw new HttpError(403,'forbidden','Conexão não permitida.');
      const raw = request.url ?? '';
      if (!raw.startsWith('/') || raw.startsWith('//') || raw.length > 1024) throw new HttpError(400,'invalid_input','Caminho inválido.');
      const path = new URL(raw,'http://nexapanel.invalid');
      let selected: Route | undefined;
      let captures: RegExpExecArray | null = null;
      for (const candidate of routes) {
        if (candidate.method !== request.method) continue;
        captures = candidate.match.exec(path.pathname);
        if (captures) { selected=candidate; break; }
      }
      if (!selected || !captures) throw new HttpError(404,'not_found','Rota inexistente.');
      label = selected.method+' '+selected.pattern;
      const address = addressKey(request);
      if (!allow('http:'+address,480)) rejectRate();
      const access = selected.access;
      if (['local','entry','admin','write'].includes(access)) checkAdminOrigin(request,config);
      if (access === 'entry' && (!allow('auth:'+address,10) || !allow('auth:global',30))) rejectRate();
      if (access === 'pair-create' && (!allow('pair:'+address,20) || !allow('pair:global',120))) rejectRate();
      if (access === 'pair-client' && !allow('pair-client:'+address,300)) rejectRate();
      const context: Context = {request,response,path,params:Object.fromEntries(selected.names.map((name,index) => [name,captures![index+1]]))};
      if (access === 'admin' || access === 'write') {
        context.session=authenticate(db,request.headers.cookie);
        const csrf = request.headers['x-csrf-token'];
        if (access === 'write' && (typeof csrf !== 'string' || !sameSecret(context.session.csrf,csrf))) {
          throw new HttpError(403,'csrf_invalid','Token CSRF inválido.');
        }
      }
      await selected.handler(context);
    } catch (error) {
      if (response.headersSent) { response.destroy(); return; }
      if (!request.complete) {
        response.setHeader('Connection','close');
        request.resume();
      }
      const known = error instanceof HttpError || error instanceof ContractViolation;
      const status = error instanceof HttpError ? error.status :
        error instanceof ContractViolation ? error.code === 'capacity_exceeded' ? 413 : 400 : 500;
      if (!known) console.error(JSON.stringify({level:'error',requestId,route:label,error:'internal_error'}));
      if (status === 429) response.setHeader('Retry-After','60');
      respond(response,status,{
        code:known ? error.code : 'internal_error',
        message:known ? error.message : 'Falha interna.',
        requestId,
        ...(known && error.field ? {details:{field:error.field}} : {}),
      });
    }
  };
}
