import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { createActionExecutor, type Execution, type Feedback } from './action-executor.ts';
import type { ActionRegistry, ActionRow, SwitchTarget } from './action-registry.ts';
import { HttpError } from './contracts.ts';
import { transaction } from './database.ts';
import { snapshotRef } from './devices.ts';
import { factoryAutomationProfile, factoryAutomationSnapshot, factorySwitchSourcePrefix } from './factory-automations.ts';
import type { createDestinationPolicy } from './http-destination.ts';
import { switchMetric, switchSourcePrefix, type Metric } from './metrics.ts';
import { publishedActionVersion, type SnapshotRef } from './profiles.ts';

type Intent = SnapshotRef & {requestId: string; actionId: string; confirmationId?: string; targetState?: SwitchTarget};
type Result = Intent & {executionId: string; execution: Execution; feedback: Feedback};
type Stored = {panel_id: string; session_id: string; expires_at: number; result: string};
type Notify = (result: Result) => void;
const retention = 86400000;
const confirmationMs = 15000;
const capacity = 4096;
const concurrency = 4;
const webTest = '$web';

function sameSnapshot(a: SnapshotRef | null | undefined, b: SnapshotRef) {
  return a?.profileId === b.profileId && a.revision === b.revision && a.snapshotHash === b.snapshotHash;
}

export function createActions(db: DatabaseSync, registry: ActionRegistry, policy: Pick<ReturnType<typeof createDestinationPolicy>,'exchange'>) {
  const executor = createActionExecutor(registry,policy);
  const inFlight = new Map<string,AbortController>();
  const feedbackInFlight = new Map<string,AbortController>();
  const activeSwitches = new Set<string>();
  let closed = false;
  let lastSweep = 0;
  const table = 'action_executions';
  const get = db.prepare('SELECT * FROM '+table+' WHERE panel_id=? AND request_id=?');
  const update = db.prepare('UPDATE '+table+' SET execution_state=?,feedback_state=?,result=? WHERE panel_id=? AND request_id=?');
  const insert = db.prepare('INSERT INTO '+table+
    ' (panel_id,request_id,session_id,created_at,expires_at,execution_state,feedback_state,result) VALUES (?,?,?,?,?,?,?,?)');

  function save(panel: string, result: Result) {
    update.run(result.execution.status,result.feedback.status,JSON.stringify(result),panel,result.requestId);
  }

  function finish(panel: string, result: Result, execution: Execution) {
    delete result.confirmationId;
    result.execution = execution;
    save(panel,result);
  }

  function sweep(now = Date.now()) {
    if (now - lastSweep < 1000) return false;
    const rows = db.prepare("SELECT * FROM "+table+" WHERE execution_state='confirmation_required' AND expires_at<=?")
      .all(now) as Stored[];
    for (const row of rows) finish(row.panel_id,JSON.parse(row.result),{status:'expired'});
    let removed = false;
    if (Math.floor(lastSweep/60000) !== Math.floor(now/60000)) {
      removed = Boolean(db.prepare('DELETE FROM '+table+' WHERE created_at<=?').run(now-retention).changes);
    }
    lastSweep = now;
    return rows.length > 0 || removed;
  }

  function recover() {
    const rows = db.prepare("SELECT * FROM "+table+" WHERE execution_state IN ('executing','confirmation_required') OR feedback_state IN ('pending','accepted')")
      .all() as Stored[];
    for (const row of rows) {
      const result = JSON.parse(row.result) as Result;
      if (result.execution.status === 'executing') result.execution = {status:'uncertain',code:'interrupted'};
      if (result.execution.status === 'confirmation_required') {
        delete result.confirmationId;
        result.execution = {status:'expired'};
      }
      if (result.feedback.status === 'pending' || result.feedback.status === 'accepted') {
        result.feedback = {...result.feedback,status:'uncertain',code:'interrupted'};
      }
      save(row.panel_id,result);
    }
  }
  recover();
  sweep();

  function authorize(panel: string, intent: SnapshotRef & {actionId: string}): ActionRow | Execution {
    const action = registry.find(intent.actionId);
    if (intent.profileId === factoryAutomationProfile(panel)) {
      if (!action?.show_in_automations) return {status:'unavailable',code:'not_assigned'};
      if (!action.enabled || !JSON.parse(action.allowed_panels).includes(panel)) {
        return {status:'unavailable',code:'forbidden'};
      }
      return sameSnapshot(factoryAutomationSnapshot(db,panel).reference,intent)
        ? action : {status:'unavailable',code:'stale_revision'};
    }
    const desired = snapshotRef(db,panel,'desired');
    const applied = snapshotRef(db,panel,'applied');
    if (!sameSnapshot(desired,intent) || !sameSnapshot(applied,intent)) {
      return {status:'unavailable',code:'stale_revision'};
    }
    const publishedVersion = publishedActionVersion(db,intent,intent.actionId);
    if (!action || publishedVersion === undefined) return {status:'unavailable',code:'not_assigned'};
    if (!action.enabled || !JSON.parse(action.allowed_panels).includes(panel)) {
      return {status:'unavailable',code:'forbidden'};
    }
    if (publishedVersion !== action.version) return {status:'unavailable',code:'stale_revision'};
    return action;
  }

  async function dispatch(panel: string, result: Result, action: ActionRow, notify: Notify) {
    const controller = new AbortController();
    const target = result.targetState;
    inFlight.set(result.executionId,controller);
    if (target) activeSwitches.add(action.id);
    try {
      const previous = target ? registry.state(action.id,action.version) : undefined;
      if (target) registry.remember(action);
      const {execution,notification,speech} = await executor.execute(action,controller.signal,target);
      if (closed) return;
      const deliver = notification && speech;
      result.feedback = {status:deliver ? 'pending' : notification ? 'failed' : 'disabled',
        ...(notification && !speech ? {code:'voice_text_unavailable'} : {})};
      transaction(db,() => {
        if (execution.observedState) registry.remember(action,{value:execution.observedState,observed_at:Date.now()});
        else if (target && execution.status === 'failed' && previous) registry.remember(action,previous);
        finish(panel,result,execution);
      });
      if (target) activeSwitches.delete(action.id);
      notify(result);
      if (deliver && notification) {
        if (feedbackInFlight.size >= concurrency) {
          result.feedback = {status:'failed',code:'busy'};
          save(panel,result);
          notify(result);
          return;
        }
        feedbackInFlight.set(result.executionId,controller);
        inFlight.delete(result.executionId);
        try {
          await executor.speak(notification,result.executionId,deliver,controller.signal,feedback => {
            if (closed) return;
            result.feedback = feedback;
            save(panel,result);
            notify(result);
          });
        } finally {
          feedbackInFlight.delete(result.executionId);
        }
      }
    } catch {
      if (!closed) {
        if (result.execution.status === 'executing') finish(panel,result,{status:'uncertain',code:'interrupted'});
        else {
          result.feedback = {...result.feedback,status:'uncertain',code:'interrupted'};
          save(panel,result);
        }
        notify(result);
      }
    } finally {
      if (target) activeSwitches.delete(action.id);
      inFlight.delete(result.executionId);
    }
  }

  function handle(panel: string, session: string, intent: Intent, notify: Notify) {
    if (closed) return;
    const now = Date.now();
    const known = get.get(panel,intent.requestId) as Stored | undefined;
    const {confirmationId,...reference} = intent;
    const result: Result = known ? JSON.parse(known.result) : {
      ...reference,executionId:randomUUID(),execution:{status:'unavailable'},feedback:{status:'disabled'},
    };
    const refuse = (execution: Execution) => notify({...result,...reference,confirmationId:undefined,execution});
    if (known) {
      if (result.actionId !== intent.actionId || result.targetState !== intent.targetState || !sameSnapshot(result,intent)) {
        return refuse({status:'unavailable',code:'request_conflict'});
      }
      if (result.execution.status !== 'confirmation_required') return notify(result);
      if (now >= known.expires_at || known.session_id !== session) {
        finish(panel,result,{status:'expired'});
        return notify(result);
      }
      if (!confirmationId) return notify(result);
      if (confirmationId !== result.confirmationId) return refuse({status:'unavailable',code:'invalid_confirmation'});
    } else {
      if (confirmationId) return refuse({status:'expired'});
      if (Number(db.prepare('SELECT count(*) n FROM '+table).get()?.n) >= capacity) {
        return refuse({status:'unavailable',code:'capacity_exceeded'});
      }
      const recent = db.prepare('SELECT count(*) n FROM '+table+' WHERE panel_id=? AND created_at>?').get(panel,now-10000);
      if (Number(recent?.n) >= 4) return refuse({status:'unavailable',code:'rate_limited'});
    }

    const action = authorize(panel,intent);
    if ('status' in action) result.execution = action;
    else if ((action.mode === 'switch') !== Boolean(intent.targetState)) {
      result.execution = {status:'unavailable',code:'invalid_action_target'};
    }
    else if (action.confirmation && !known) {
      result.execution = {status:'confirmation_required'};
      result.confirmationId = randomUUID();
    } else if (inFlight.size >= concurrency || activeSwitches.has(action.id)) result.execution = {status:'unavailable',code:'busy'};
    else result.execution = {status:'executing'};
    if (result.execution.status !== 'confirmation_required') delete result.confirmationId;

    if (known) save(panel,result);
    else insert.run(panel,intent.requestId,session,now,now+confirmationMs,
      result.execution.status,result.feedback.status,JSON.stringify(result));
    if (result.execution.status === 'executing' && !('status' in action)) {
      void dispatch(panel,result,action,notify);
    }
    notify(result);
  }

  function test(id: string, version: number, session: string, targetState: SwitchTarget | undefined, notify: Notify) {
    const action = registry.requireAction(id);
    if (action.version !== version) throw new HttpError(412,'edit_conflict','A ação mudou. Atualize antes de testar.');
    if (!action.enabled || (action.mode === 'switch') !== Boolean(targetState)) {
      throw new HttpError(409,'unavailable','Habilite a ação e selecione a operação do teste.');
    }
    if (closed || inFlight.size >= concurrency || activeSwitches.has(id)) {
      throw new HttpError(409,'busy','Há uma execução em andamento. Aguarde e tente novamente.');
    }
    if (Number(db.prepare('SELECT count(*) n FROM '+table).get()?.n) >= capacity) {
      throw new HttpError(409,'capacity_exceeded','O histórico atingiu o limite da janela de retenção.');
    }
    const now = Date.now();
    const result: Result = {requestId:randomUUID(),actionId:id,executionId:randomUUID(),targetState,
      profileId:'web-test',revision:version,snapshotHash:'0'.repeat(64),
      execution:{status:'executing'},feedback:{status:'disabled'}};
    insert.run(webTest,result.requestId,session,now,now,'executing','disabled',JSON.stringify(result));
    void dispatch(webTest,result,action,notify);
    return {executionId:result.executionId};
  }

  function readState(panel: string, reference: SnapshotRef | undefined, sourceId: string, now: number): Metric[] {
    if (!reference) return [];
    const prefix = reference.profileId === factoryAutomationProfile(panel) ? factorySwitchSourcePrefix : switchSourcePrefix;
    const actionId = sourceId.slice(prefix.length);
    const action = authorize(panel,{...reference,actionId});
    if ('status' in action || action.mode !== 'switch') return [];
    const observed = registry.state(action.id,action.version);
    const metric = {key:switchMetric,type:'boolean' as const,unit:'bool' as const,
      origin:{provider:'http',scope:'external'}};
    if (!observed) return [{...metric,value:null,quality:'unavailable',reason:'state_unconfirmed'}];
    return [{...metric,value:observed.value === 'on',quality:'fresh',ttlMs:15000,
      observedAt:new Date(observed.observed_at).toISOString(),receivedAt:new Date(Math.floor(now/5000)*5000).toISOString()}];
  }

  return {
    handle,test,readState,sweep,
    list: (offset: number, limit: number, actionId?: string) => {
      const filter = actionId ? " WHERE json_extract(result,'$.actionId')=?" : '';
      const parameters = actionId ? [actionId] : [];
      const items = db.prepare('SELECT panel_id,created_at,action_name,result FROM '+table+filter+
        ' ORDER BY created_at DESC,panel_id,request_id LIMIT ? OFFSET ?')
        .all(...parameters,limit,offset).map(row => {
          const {confirmationId,...result} = JSON.parse(String(row.result)) as Result;
          const createdAt = new Date(Number(row.created_at)).toISOString();
          const actionName = typeof row.action_name === 'string' ? row.action_name : undefined;
          if (row.panel_id === webTest) {
            const {profileId,revision,snapshotHash,...execution} = result;
            return {...execution,origin:'web',createdAt,actionName};
          }
          return {...result,origin:'panel',panelId:row.panel_id,createdAt,actionName};
        });
      return {items,offset,total:Number(db.prepare('SELECT count(*) n FROM '+table+filter).get(...parameters)?.n)};
    },
    close: () => {
      closed = true;
      for (const controller of [...inFlight.values(),...feedbackInFlight.values()]) controller.abort();
      recover();
    },
  };
}

export type Actions = ReturnType<typeof createActions>;
