import { setTimeout as delay } from 'node:timers/promises';
import type { ActionRegistry, ActionRow, SwitchTarget } from './action-registry.ts';
import { SourceReadError, type createDestinationPolicy, type OutboundRequest } from './http-destination.ts';
import { valueAtPath } from './source-field.ts';
import { responsePrivacy } from './sources.ts';

export type Execution = {
  status: 'accepted' | 'executing' | 'confirmed_by_destination' | 'partial' | 'failed' | 'expired' |
    'uncertain' | 'confirmation_required' | 'unavailable';
  code?: string;
  message?: string;
  observedState?: SwitchTarget;
};
export type Feedback = {
  status: 'disabled' | 'pending' | 'accepted' | 'played' | 'failed' | 'expired' | 'uncertain';
  code?: string;
  reference?: string;
};
type Policy = Pick<ReturnType<typeof createDestinationPolicy>,'exchange'>;

function failure(error: unknown, signal: AbortSignal): Execution {
  const code = signal.aborted ? 'timeout' : error instanceof SourceReadError ? error.code : 'transport_error';
  const refused = ['destination_blocked','dns_error','request_limit'].includes(code);
  return {status:refused ? 'failed' : 'uncertain',code};
}

function cleanText(input: unknown, request: Parameters<typeof responsePrivacy>[0], bytes: number) {
  if (typeof input !== 'string' || responsePrivacy(request).containsSecret(input)) return undefined;
  const text = input.replace(/[\p{Cc}\p{Cf}\p{Cs}]+/gu,' ').trim();
  let output = '';
  let size = 0;
  for (const character of text) {
    size += Buffer.byteLength(character);
    if (size > bytes) break;
    output += character;
  }
  return output.trimEnd() || undefined;
}

function homeAssistantResult(json: unknown, hasSpeech: boolean): Execution {
  const type = valueAtPath(json,'response.response_type');
  const failed = valueAtPath(json,'response.data.failed');
  const succeeded = valueAtPath(json,'response.data.success');
  if (type === 'error') return {status:'failed',code:'destination_error'};
  if (type === 'partial_action_done') return {status:'partial',code:'destination_error'};
  if (type === 'action_done') {
    if (Array.isArray(failed) && failed.length) {
      return {status:Array.isArray(succeeded) && succeeded.length ? 'partial' : 'failed',code:'destination_error'};
    }
    if (Array.isArray(failed) && Array.isArray(succeeded) && succeeded.length) {
      return {status:'confirmed_by_destination'};
    }
    if (hasSpeech) {
      return valueAtPath(json,'continue_conversation') === true
        ? {status:'uncertain',code:'conversation_follow_up'}
        : {status:'accepted',code:'conversation_reply'};
    }
  }
  if (type === 'query_answer') return {status:'accepted'};
  return {status:'uncertain',code:'destination_unconfirmed'};
}

function httpFailure(status: number): Execution {
  return {status:status >= 500 || status === 408 ? 'uncertain' : 'failed',
    code:status >= 300 && status < 400 ? 'redirect_blocked' : 'http_error'};
}

function parseSwitchState(value: unknown, on = 'on', off = 'off'): SwitchTarget | undefined {
  if (typeof value === 'boolean') return value ? 'on' : 'off';
  if (typeof value !== 'string' && typeof value !== 'number') return undefined;
  const normalized = String(value).trim().toLowerCase();
  if (normalized === on.trim().toLowerCase()) return 'on';
  if (normalized === off.trim().toLowerCase()) return 'off';
}

export function createActionExecutor(registry: ActionRegistry, policy: Policy) {
  async function confirmHomeAssistantSwitch(read: OutboundRequest, statePath: string, target: SwitchTarget,
                                            signal: AbortSignal): Promise<Execution> {
    let observedState: SwitchTarget | undefined;
    let intervalMs = 300;
    try {
      while (!signal.aborted) {
        const reading = await policy.exchange(read,signal);
        if (reading.status < 200 || reading.status >= 300) {
          return {...httpFailure(reading.status),status:'uncertain',observedState};
        }
        const state = parseSwitchState(valueAtPath(reading.json,statePath));
        if (state === target) return {status:'confirmed_by_destination',observedState:state};
        observedState = state ?? observedState;
        await delay(intervalMs,undefined,{signal});
        intervalMs = Math.min(intervalMs * 2,1000);
      }
    } catch (error) {
      if (!signal.aborted) return {...failure(error,signal),status:'uncertain',observedState};
    }
    return {status:'uncertain',code:observedState ? 'unexpected_state' : 'state_unconfirmed',observedState};
  }

  async function execute(row: ActionRow, stopped: AbortSignal, target?: SwitchTarget) {
    const config = registry.secret(row);
    const signal = AbortSignal.any([stopped,AbortSignal.timeout(row.timeout_ms)]);
    let execution: Execution;
    let speech: string | undefined;
    try {
      const request = target ? config.switch![target] : config.request!;
      const {status,json} = await policy.exchange(request,signal);
      if (status < 200 || status >= 300) {
        execution = httpFailure(status);
      } else if (target && config.switch) {
        const settings = config.switch;
        const success = settings.successPath ? valueAtPath(json,settings.successPath) : true;
        if (success === false) return {execution:{status:'failed',code:'destination_error'} as Execution};
        if (settings.read) {
          execution = await confirmHomeAssistantSwitch(settings.read,settings.statePath,target,signal);
        } else {
          const observedState = success === true
            ? parseSwitchState(valueAtPath(json,settings.statePath),settings.onValue,settings.offValue) : undefined;
          execution = observedState === target ? {status:'confirmed_by_destination',observedState} :
            observedState ? {status:'failed',code:'unexpected_state',observedState} :
            {status:'uncertain',code:'state_unconfirmed'};
        }
      } else if (row.kind === 'webhook') {
        const path = config.resultTextPath;
        const privacy = responsePrivacy(request);
        const message = path && !path.split('.').some(privacy.isPrivate)
          ? cleanText(valueAtPath(json,path),request,96) : undefined;
        execution = {status:'accepted',message};
      } else {
        const text = valueAtPath(json,'response.speech.plain.speech');
        const message = cleanText(text,request,96);
        execution = homeAssistantResult(json,Boolean(message));
        execution.message = message;
        speech = config.notification && execution.status !== 'uncertain' ? cleanText(text,request,512) : undefined;
      }
    } catch (error) {
      execution = failure(error,signal);
    }
    return {execution,notification:config.notification,speech};
  }

  async function speak(config: NonNullable<ReturnType<ActionRegistry['secret']>['notification']>,
                       id: string, text: string, stopped: AbortSignal, update: (feedback: Feedback) => void) {
    const headers = {apikey:config.apiKey};
    const signal = AbortSignal.any([stopped,AbortSignal.timeout(65000)]);
    let reference: string | undefined;
    try {
      const {status,json} = await policy.exchange({url:config.url,headers,method:'POST',body:{
        schema_version:1,event_id:id,kind:'notification',producer:'nexapanel',
        occurred_at:new Date().toISOString(),expires_in_seconds:60,humanize:false,text,
        ...(config.deviceId ? {device_id:config.deviceId} : {}),
      }},AbortSignal.any([signal,AbortSignal.timeout(5000)]));
      if (status !== 202 && status !== 200) {
        update({status:status >= 500 ? 'uncertain' : 'failed',code:'voice_http_error'});
        return;
      }
      const job = valueAtPath(json,'job_id');
      if (typeof job !== 'string' || !/^[a-f0-9]{32}$/.test(job)) {
        update({status:'uncertain',code:'voice_unconfirmed'});
        return;
      }
      reference = job;
      update({status:'accepted',reference});
      const url = config.url + '/' + job;
      while (!signal.aborted) {
        await delay(3000,undefined,{signal});
        const current = await policy.exchange({url,headers,method:'GET'},signal);
        const state = valueAtPath(current.json,'status');
        const delivery = valueAtPath(current.json,'delivery_status');
        if (delivery === 'played' || state === 'played') { update({status:'played',reference}); return; }
        if (state === 'failed' || state === 'expired') { update({status:state,reference}); return; }
        if (state === 'unknown' || delivery === 'unknown') break;
        if (current.status !== 200) break;
      }
    } catch (error) {
      const result = failure(error,signal);
      update({status:result.status === 'failed' ? 'failed' : 'uncertain',code:result.code,reference});
      return;
    }
    update({status:'uncertain',code:'voice_unconfirmed',reference});
  }
  return {execute,speak};
}
