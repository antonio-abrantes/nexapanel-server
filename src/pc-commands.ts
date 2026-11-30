import type { DatabaseSync } from 'node:sqlite';
import { catalog } from '../contracts/v1/constraints.mjs';

export const mediaMetrics = ['media.player','media.title','media.playing','audio.volume.percent','audio.mute'] as const;

export type PcRequest = {
  requestId: string; sourceId: string; computerId: string;
  command: string; params: Record<string,unknown>;
};
export type PcResult = {
  requestId: string; command: string;
  status: 'accepted' | 'unavailable' | 'failed' | 'expired' | 'uncertain';
};

type Pending = {
  request: PcRequest; panelSession: string; agentSession: string;
  deadline: number; retainUntil: number; reply: (result: PcResult) => void; result?: PcResult;
};

export function allowedPcCommands(db: DatabaseSync, panel: string, pc: string, advertised: ReadonlySet<string>) {
  const grants = db.prepare(`SELECT c.command FROM agent_command_permissions c
    JOIN agent_permissions a ON a.computer_id=c.computer_id AND a.metrics_enabled=1
    JOIN agent_panel_permissions p ON p.computer_id=c.computer_id AND p.panel_id=c.panel_id
    JOIN devices d ON d.id=c.computer_id AND d.revoked_at IS NULL
    WHERE c.computer_id=? AND c.panel_id=? ORDER BY c.command`).all(pc,panel);
  return grants.map(row => String(row.command)).filter(name => catalog.commands.includes(name) && advertised.has(name));
}

export function createPcCommands() {
  const records = new Map<string, Pending>();
  const response = (request: PcRequest, status: PcResult['status']): PcResult =>
    ({requestId:request.requestId,command:request.command,status});

  function sweep(now: number) {
    for (const [id, record] of records) {
      if (!record.result && now >= record.deadline) finish(record,'uncertain');
      if (now >= record.retainUntil) records.delete(id);
    }
  }

  function finish(record: Pending, status: PcResult['status']) {
    if (record.result) return;
    record.result = response(record.request,status);
    record.reply(record.result);
  }

  function request(body: PcRequest, panelSession: string, agentSession: string, now: number,
    reply: Pending['reply'], dispatch: (payload: object) => boolean) {
    sweep(now);
    const existing = records.get(body.requestId);
    if (existing) {
      if (existing.panelSession !== panelSession || existing.request.command !== body.command ||
        existing.request.computerId !== body.computerId || existing.request.sourceId !== body.sourceId ||
        JSON.stringify(existing.request.params) !== JSON.stringify(body.params)) reply(response(body,'unavailable'));
      else if (existing.result) reply(existing.result);
      return;
    }
    if (records.size >= 256 || Array.from(records.values()).some(entry => !entry.result &&
        (entry.panelSession === panelSession || entry.agentSession === agentSession))) {
      reply(response(body,'unavailable'));
      return;
    }
    const deadline = now + 6000;
    const record: Pending = {request:body,panelSession,agentSession,deadline,retainUntil:now+60000,reply};
    records.set(body.requestId,record);
    if (!dispatch({requestId:body.requestId,command:body.command,params:body.params,expiresAt:new Date(deadline).toISOString()}))
      finish(record,'uncertain');
  }

  return {
    sweep, request,
    result(session: string, result: PcResult, now: number) {
      const record = records.get(result.requestId);
      if (record?.agentSession !== session || record.request.command !== result.command) return;
      finish(record,now < record.deadline ? result.status : 'uncertain');
    },
    disconnect(session: string) {
      for (const record of records.values())
        if (record.agentSession === session || record.panelSession === session) finish(record,'uncertain');
    },
  };
}
