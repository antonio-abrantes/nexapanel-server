import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { validateHeaderValue } from 'node:http';
import { HttpError } from './contracts.ts';
import { openSecret, sealSecret, transaction } from './database.ts';
import { checkAutomationCapacity } from './factory-automations.ts';
import { destinationUrl, type OutboundRequest } from './http-destination.ts';
import { readHeaders } from './sources.ts';

type Hook = { url?: string; method: string; headers?: {name: string; value: string}[]; body?: unknown; resultTextPath?: string };
type HomeAssistant = { url: string; credential?: string; text: string; agentId?: string };
type Voice = { url: string; apiKey: string; deviceId?: string };
export type SwitchTarget = 'on' | 'off';
type WebhookSwitch = {on: Hook; off: Hook; statePath: string; successPath?: string; onValue?: string; offValue?: string};
type HomeAssistantSwitch = {url: string; credential?: string; entityId: string};
type Input = {
  name: string; kind: 'webhook' | 'home_assistant'; enabled: boolean; confirmationRequired: boolean;
  timeoutMs: number; allowedPanelIds: string[]; config?: Hook | HomeAssistant;
  notification?: (Omit<Voice,'apiKey'> & {apiKey?: string}) | null;
  mode?: 'trigger' | 'switch'; switchConfig?: WebhookSwitch | HomeAssistantSwitch;
};
type SwitchSettings = {
  on: OutboundRequest; off: OutboundRequest; statePath: string; successPath?: string; onValue?: string; offValue?: string;
  read?: OutboundRequest;
};
type State = { request?: OutboundRequest; notification?: Voice; resultTextPath?: string; switch?: SwitchSettings };
export type ActionRow = {
  id: string; name: string; kind: Input['kind']; version: number; enabled: number; confirmation: number;
  allowed_panels: string; timeout_ms: number; encrypted: Uint8Array; mode: NonNullable<Input['mode']>;
  show_in_automations: number;
};

function webhookRequest({url,method,headers,body}: Hook, previous?: OutboundRequest): OutboundRequest {
  if (method === 'GET' && body !== undefined && body !== null) {
    throw new HttpError(400,'invalid_input','Consultas GET não recebem corpo.','config.body');
  }
  const updated = url ?? previous?.url;
  if (!updated) throw new HttpError(400,'invalid_input','Informe a URL do webhook.','config.url');
  const target = destinationUrl(updated).href;
  const same = previous?.url === target;
  if (previous && !same && headers === undefined && Object.keys(previous.headers).length) {
    throw new HttpError(400,'invalid_input','Confirme a substituição dos cabeçalhos antes de trocar o destino.','config.headers');
  }
  const payload = body === undefined && same ? previous?.body : body;
  return {url:target,method,headers:headers === undefined && same ? previous!.headers : readHeaders(headers ?? []),
    ...(method === 'GET' || payload === undefined || payload === null ? {} : {body:payload})};
}

function homeAssistantHeaders(url: URL, credential?: string, previous?: OutboundRequest) {
  if (credential) return readHeaders([{name:'Authorization',value:'Bearer '+credential}]);
  if (previous && url.origin === new URL(previous.url).origin) return previous.headers;
  throw new HttpError(400,'invalid_input','Informe o token do Home Assistant para este endereço.','config.credential');
}

function switchSettings(kind: Input['kind'], input: NonNullable<Input['switchConfig']>, previous?: State): SwitchSettings {
  if (kind === 'webhook') {
    const {on,off,statePath,successPath,onValue,offValue} = input as WebhookSwitch;
    const onText = (onValue ?? 'on').trim().toLowerCase();
    const offText = (offValue ?? 'off').trim().toLowerCase();
    if (!onText || !offText || onText === offText) {
      throw new HttpError(400,'invalid_input','Informe valores distintos para ligado e desligado.','switchConfig');
    }
    return {on:webhookRequest(on,previous?.switch?.on),off:webhookRequest(off,previous?.switch?.off),statePath,successPath,onValue,offValue};
  }
  const {url,credential,entityId} = input as HomeAssistantSwitch;
  const target = destinationUrl(url);
  if (target.pathname !== '/' || target.search) {
    throw new HttpError(400,'invalid_input','Informe o endereço base do Home Assistant, incluindo a porta.','switchConfig.url');
  }
  const headers = homeAssistantHeaders(target,credential,previous?.switch?.read ?? previous?.request);
  const [domain] = entityId.split('.');
  const route = '/api/services/'+domain+'/turn_';
  const set = (intent: SwitchTarget) => ({url:new URL(route+intent,target).href,method:'POST',headers,body:{entity_id:entityId}});
  return {on:set('on'),off:set('off'),statePath:'state',
    read:{url:new URL('/api/states/'+entityId,target).href,headers,method:'GET'}};
}

function webhookDetails(request: OutboundRequest) {
  return {origin:new URL(request.url).origin,method:request.method,
    hasHeaders:Object.keys(request.headers).length > 0,hasBody:request.body !== undefined};
}

export function createActionRegistry(db: DatabaseSync, key: Buffer) {
  const secret = (row: ActionRow) =>
    JSON.parse(openSecret(key,'action:'+row.id,Buffer.from(row.encrypted)).toString('utf8')) as State;
  const find = (id: string) => db.prepare('SELECT * FROM actions WHERE id=?').get(id) as ActionRow | undefined;
  function requireAction(id: string) {
    const row = find(id);
    if (!row) throw new HttpError(404,'not_found','Ação inexistente.');
    return row;
  }
  const state = (id: string, version: number) =>
    db.prepare('SELECT value,observed_at FROM action_states WHERE action_id=? AND version=?').get(id,version) as
      {value: SwitchTarget; observed_at: number} | undefined;
  function remember(row: ActionRow, observed?: ReturnType<typeof state>) {
    if (!observed) {
      db.prepare('DELETE FROM action_states WHERE action_id=? AND version=?').run(row.id,row.version);
    } else if (find(row.id)?.version === row.version) {
      db.prepare('INSERT INTO action_states VALUES (?,?,?,?) ON CONFLICT(action_id) DO UPDATE SET ' +
        'version=excluded.version,value=excluded.value,observed_at=excluded.observed_at')
        .run(row.id,row.version,observed.value,observed.observed_at);
    }
  }
  function view(row: ActionRow) {
    const config = secret(row);
    const request = config.request ?? config.switch!.on;
    const observed = row.mode === 'switch' ? state(row.id,row.version) : undefined;
    return {
      id:row.id,name:row.name,kind:row.kind,mode:row.mode,version:row.version,enabled:Boolean(row.enabled),
      confirmationRequired:Boolean(row.confirmation),allowedPanelIds:JSON.parse(row.allowed_panels) as string[],
      showInAutomations:Boolean(row.show_in_automations),
      timeoutMs:row.timeout_ms,origin:new URL(request.url).origin,method:request.method,
      hasNotification:Boolean(config.notification),
      switchState:observed ? {value:observed.value,observedAt:new Date(observed.observed_at).toISOString()} : null,
    };
  }
  function details(row: ActionRow) {
    const stored = secret(row);
    let config;
    let switchConfig;
    if (stored.switch) {
      const {on,off,read,statePath,successPath,onValue,offValue} = stored.switch;
      switchConfig = read ? {url:new URL(read.url).origin,entityId:new URL(read.url).pathname.split('/').at(-1),hasCredential:true} :
        {on:webhookDetails(on),off:webhookDetails(off),statePath,successPath,onValue,offValue};
    } else if (stored.request) {
      const request = stored.request;
      if (row.kind === 'home_assistant') {
        const body = request.body as {text: string; agent_id?: string};
        config = {url:request.url,text:body.text,agentId:body.agent_id,hasCredential:true};
      } else {
        config = {...webhookDetails(request),resultTextPath:stored.resultTextPath};
      }
    }
    const notification = stored.notification && {
      url:stored.notification.url,deviceId:stored.notification.deviceId,hasCredential:true,
    };
    return {id:row.id,version:row.version,kind:row.kind,mode:row.mode,config,switchConfig,notification};
  }
  function save(input: Input, id?: string, version?: number) {
    return transaction(db,() => {
      const old = id ? requireAction(id) : undefined;
      if (old && old.version !== version) throw new HttpError(412,'edit_conflict','A ação já foi atualizada. Reabra o cadastro.');
      if (!old && Number(db.prepare('SELECT count(*) n FROM actions').get()?.n) >= 128) {
        throw new HttpError(409,'capacity_exceeded','Limite de 128 ações atingido.');
      }
      if (!input.name.trim()) throw new HttpError(400,'invalid_input','Informe o nome da ação.','name');
      const panel = db.prepare("SELECT 1 FROM devices WHERE id=? AND kind='panel' AND revoked_at IS NULL");
      if (input.enabled && !input.allowedPanelIds.every(id => panel.get(id))) {
        throw new HttpError(400,'invalid_input','Selecione os painéis autorizados e pareados.','allowedPanelIds');
      }
      const mode = input.mode ?? old?.mode ?? 'trigger';
      if ((mode === 'switch' && input.config) || (mode === 'trigger' && input.switchConfig) ||
          (mode === 'switch' && input.notification)) {
        throw new HttpError(400,'invalid_input','Os campos do destino precisam corresponder ao modo selecionado.','mode');
      }
      if ((!old || old.kind !== input.kind || old.mode !== mode) && !input.config && !input.switchConfig) {
        throw new HttpError(400,'invalid_input','Informe o destino e os dados da ação.','config');
      }
      const previous = old && secret(old);
      let state: State;
      const sameKind = old?.mode === mode && old.kind === input.kind;
      if (input.switchConfig) {
        state = {switch:switchSettings(input.kind,input.switchConfig,old?.kind === input.kind ? previous : undefined)};
      } else if (!input.config) {
        state = {...previous!};
      } else if (input.kind === 'home_assistant') {
        const {url,credential,text,agentId} = input.config as HomeAssistant;
        const target = destinationUrl(url);
        if (target.pathname !== '/api/conversation/process' || target.search || !text.trim()) {
          throw new HttpError(400,'invalid_input','Informe o endpoint /api/conversation/process e o comando do Home Assistant.','config');
        }
        if (agentId && /^(?:switch|light|fan|input_boolean)\./.test(agentId)) {
          throw new HttpError(400,'invalid_input',
            'Para usar esse ID de entidade, selecione Ação direta. No agente de conversa, informe o ID do agente.','config.agentId');
        }
        const previousRequest = old?.kind === 'home_assistant' ? previous?.request ?? previous?.switch?.read : undefined;
        const headers = homeAssistantHeaders(target,credential,previousRequest);
        state = {request:{url:target.href,method:'POST',headers,
          body:{text:text.trim(),language:'pt-BR',...(agentId ? {agent_id:agentId} : {})}}};
      } else {
        state = {request:webhookRequest(input.config as Hook,sameKind ? previous?.request : undefined),
          resultTextPath:(input.config as Hook).resultTextPath};
      }
      state.notification = input.kind === 'home_assistant' && mode === 'trigger' ? previous?.notification : undefined;
      if (input.notification === null) state.notification = undefined;
      if (input.notification) {
        const url = destinationUrl(input.notification.url);
        if (input.kind !== 'home_assistant' || url.pathname !== '/api/events' || url.search) {
          throw new HttpError(400,'invalid_input','Informe o endpoint /api/events do Juvenal para esta ação Home Assistant.','notification');
        }
        const saved = previous?.notification;
        const apiKey = input.notification.apiKey ?? (saved?.url === url.href ? saved.apiKey : undefined);
        if (!apiKey) throw new HttpError(400,'invalid_input','Informe a chave do Juvenal para este endereço.','notification.apiKey');
        try { validateHeaderValue('apikey',apiKey); }
        catch { throw new HttpError(400,'invalid_input','Chave do Juvenal inválida.','notification.apiKey'); }
        state.notification = {...input.notification,url:url.href,apiKey};
      }
      const name = input.name.trim();
      const permissions = JSON.stringify(input.allowedPanelIds);
      if (old && sameKind && old.name === name && old.enabled === Number(input.enabled) &&
          old.confirmation === Number(input.confirmationRequired) && old.timeout_ms === input.timeoutMs &&
          old.allowed_panels === permissions && JSON.stringify(previous) === JSON.stringify(state)) return view(old);
      const actionId = old?.id ?? randomUUID();
      const next = (old?.version ?? 0)+1;
      const encrypted = sealSecret(key,'action:'+actionId,Buffer.from(JSON.stringify(state)));
      db.prepare('INSERT INTO actions (id,name,kind,version,enabled,confirmation,allowed_panels,timeout_ms,encrypted,mode) ' +
        'VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name,kind=excluded.kind,' +
        'version=excluded.version,enabled=excluded.enabled,confirmation=excluded.confirmation,allowed_panels=excluded.allowed_panels,' +
        'timeout_ms=excluded.timeout_ms,encrypted=excluded.encrypted,mode=excluded.mode')
        .run(actionId,name,input.kind,next,Number(input.enabled),Number(input.confirmationRequired),
          permissions,input.timeoutMs,encrypted,mode);
      if (old?.show_in_automations && input.enabled) checkAutomationCapacity(db,input.allowedPanelIds);
      if (old) {
        if (sameKind && mode === 'switch' && JSON.stringify(previous?.switch) === JSON.stringify(state.switch) && input.enabled) {
          db.prepare('UPDATE action_states SET version=? WHERE action_id=? AND version=?').run(next,actionId,old.version);
        } else db.prepare('DELETE FROM action_states WHERE action_id=?').run(actionId);
      }
      return view(requireAction(actionId));
    });
  }
  function setAutomationVisibility(id: string, version: number, visible: boolean) {
    return transaction(db,() => {
      const action = requireAction(id);
      if (action.version !== version) throw new HttpError(412,'edit_conflict','A ação mudou. Atualize a lista.');
      db.prepare('UPDATE actions SET show_in_automations=? WHERE id=?').run(Number(visible),id);
      if (visible && action.enabled) checkAutomationCapacity(db,JSON.parse(action.allowed_panels));
      return view({...action,show_in_automations:Number(visible)});
    });
  }
  function remove(id: string, version: number) {
    transaction(db,() => {
      const action = requireAction(id);
      if (action.version !== version) {
        throw new HttpError(412,'edit_conflict','A ação mudou. Atualize a lista antes de excluir.');
      }
      db.prepare("UPDATE action_executions SET action_name=? WHERE json_extract(result,'$.actionId')=?")
        .run(action.name,id);
      db.prepare('DELETE FROM action_states WHERE action_id=?').run(id);
      db.prepare('DELETE FROM actions WHERE id=?').run(id);
    });
  }
  return {find,secret,save,remove,setAutomationVisibility,view,details,requireAction,state,remember,list:() =>
    (db.prepare('SELECT * FROM actions ORDER BY name COLLATE NOCASE,id').all() as ActionRow[]).map(view)};
}

export type ActionRegistry = ReturnType<typeof createActionRegistry>;
