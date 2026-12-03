import { randomBytes, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { digest, sameSecret, token, utc } from './auth.ts';
import { HttpError } from './contracts.ts';
import { transaction } from './database.ts';

export type Kind = 'panel' | 'agent';
type Status = 'pending' | 'approved' | 'rejected' | 'expired' | 'revoked' | 'consumed';
type Pairing = {
  id: string; kind: Kind; device_id: string; name: string; secret_hash: string;
  code: string; expires_at: number; status: Status;
};
export type Device = {
  id: string; kind: Kind; device_id: string; name: string; revoked_at: number | null;
  capabilities: string | null; limits_json: string | null; app_version: string | null; last_seen: number | null;
};
type PairRequest = { kind: Kind; deviceId: string; name: string; requestSecret: string; protocolVersion: number };

const active = (state: Status) => state === 'pending' || state === 'approved';
const alphabet = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';

function pairingCode() {
  return Array.from(randomBytes(8), byte => alphabet[byte & 31]).join('');
}

function expirePairings(db: DatabaseSync, now: number) {
  db.prepare("UPDATE pairings SET status='expired' WHERE expires_at<=? AND status IN ('pending','approved')").run(now);
}

function pairingUnavailable(status: Status): never {
  if (status === 'expired') throw new HttpError(410, 'pairing_expired', 'Solicitação de pareamento expirada.');
  if (status === 'consumed') throw new HttpError(409, 'pairing_consumed', 'A credencial já foi entregue.');
  if (status === 'rejected' || status === 'revoked') throw new HttpError(403, status === 'revoked' ? 'revoked' : 'pairing_rejected', 'Solicitação de pareamento indisponível.');
  throw new HttpError(409, 'pairing_not_approved', 'Aprovação administrativa necessária.');
}

export function createPairing(db: DatabaseSync, input: PairRequest, idempotencyKey: string) {
  const now = Date.now();
  const secret = digest(input.requestSecret);
  return transaction(db, () => {
    expirePairings(db, now);
    db.prepare('DELETE FROM pairings WHERE expires_at<?').run(now - 86400000);
    const found = db.prepare('SELECT * FROM pairings WHERE kind=? AND device_id=? AND idem=?').get(input.kind,input.deviceId,idempotencyKey) as Pairing | undefined;
    if (found) {
      if (!sameSecret(found.secret_hash, secret) || found.name !== input.name) {
        throw new HttpError(409, 'conflict', 'Chave de idempotência já vinculada.');
      }
      if (!active(found.status)) pairingUnavailable(found.status);
      return { created: false, response: { id: found.id, code: found.code, expiresInSeconds: Math.ceil((found.expires_at-now)/1000) } };
    }
    const pending = db.prepare("SELECT 1 FROM pairings WHERE kind=? AND device_id=? AND status IN ('pending','approved')").get(input.kind,input.deviceId);
    if (pending) throw new HttpError(409, 'conflict', 'Este dispositivo já tem uma solicitação ativa.');
    const count = db.prepare("SELECT count(*) AS n FROM pairings WHERE status IN ('pending','approved')").get();
    if (Number(count?.n) >= 256) throw new HttpError(429, 'rate_limited', 'Limite de solicitações de pareamento.');
    const id = randomUUID();
    let code = pairingCode();
    const existing = db.prepare("SELECT 1 FROM pairings WHERE code=? AND status IN ('pending','approved')");
    while (existing.get(code)) code = pairingCode();
    db.prepare('INSERT INTO pairings VALUES (?,?,?,?,?,?,?,?,?,?)')
      .run(id,input.kind,input.deviceId,input.name,secret,idempotencyKey,code,now+600000,now,'pending');
    return { created: true, response: { id, code, expiresInSeconds: 600 } };
  });
}

function readPairing(db: DatabaseSync, id: string, now: number) {
  const row = db.prepare('SELECT * FROM pairings WHERE id=?').get(id) as Pairing | undefined;
  if (!row) throw new HttpError(404, 'not_found', 'Solicitação de pareamento inexistente.');
  const status: Status = active(row.status) && row.expires_at <= now ? 'expired' : row.status;
  return { ...row, status };
}

function authorizedPairing(db: DatabaseSync, id: string, secret: string, now: number) {
  const row = readPairing(db,id,now);
  if (!/^[a-f0-9]{64}$/.test(secret) || !sameSecret(row.secret_hash, digest(secret))) {
    throw new HttpError(401, 'unauthorized', 'Segredo de pareamento inválido.');
  }
  return row;
}

export function getPairingStatus(db: DatabaseSync, id: string, secret: string) {
  const { status } = authorizedPairing(db,id,secret,Date.now());
  if (status === 'consumed') throw new HttpError(410,'pairing_consumed','A credencial já foi entregue.');
  return { status };
}

export function listPairings(db: DatabaseSync, offset: number, limit: number) {
  expirePairings(db,Date.now());
  const total = Number(db.prepare("SELECT count(*) AS n FROM pairings WHERE status!='consumed'").get()?.n);
  const rows = db.prepare("SELECT id,kind,device_id,name,code,expires_at,status FROM pairings WHERE status!='consumed' ORDER BY created_at DESC,id LIMIT ? OFFSET ?").all(limit,offset) as Pairing[];
  return { items: rows.map(row => ({
    id:row.id,kind:row.kind,deviceId:row.device_id,name:row.name,code:row.code,expiresAt:utc(row.expires_at),status:row.status,
  })), offset, total };
}

export function decidePairing(db: DatabaseSync, id: string, approve: boolean, code?: string) {
  return transaction(db, () => {
    const row = readPairing(db,id,Date.now());
    if (!active(row.status)) pairingUnavailable(row.status);
    if (approve && (!code || !sameSecret(row.code,code))) throw new HttpError(403,'forbidden','Código do painel não confere.');
    const status = approve ? 'approved' : 'rejected';
    db.prepare('UPDATE pairings SET status=? WHERE id=?').run(status,id);
    return { status };
  });
}

export function exchangePairing(db: DatabaseSync, id: string, secret: string) {
  return transaction(db, () => {
    const now = Date.now();
    const row = authorizedPairing(db,id,secret,now);
    if (row.status !== 'approved') pairingUnavailable(row.status);
    const old = db.prepare('SELECT id FROM devices WHERE kind=? AND device_id=?').get(row.kind,row.device_id);
    const deviceId = old?.id as string | undefined ?? randomUUID();
    const credential = token();
    if (old) {
      db.prepare('UPDATE devices SET name=?, credential_hash=?, revoked_at=NULL, last_seen=NULL WHERE id=?')
        .run(row.name,digest(credential),deviceId);
      if (row.kind === 'panel') db.prepare('DELETE FROM panel_appearance WHERE panel_id=?').run(deviceId);
    } else {
      db.prepare('INSERT INTO devices (id,kind,device_id,name,credential_hash,created_at) VALUES (?,?,?,?,?,?)')
        .run(deviceId,row.kind,row.device_id,row.name,digest(credential),now);
    }
    db.prepare("UPDATE pairings SET status='consumed' WHERE id=?").run(id);
    return { id: deviceId, rotated: Boolean(old), response: row.kind === 'panel' ? { panelId: deviceId, credential } : { computerId: deviceId, credential } };
  });
}

export function requireDevice(db: DatabaseSync, secret: string, kind: Kind) {
  const row = db.prepare('SELECT * FROM devices WHERE credential_hash=? AND revoked_at IS NULL').get(digest(secret)) as Device | undefined;
  if (!row) throw new HttpError(401,'unauthorized','Credencial inválida ou revogada.');
  if (row.kind !== kind) throw new HttpError(403,'forbidden','Credencial de outro tipo de dispositivo.');
  return row;
}

export function findDevice(db: DatabaseSync, id: string, kind: Kind) {
  const row = db.prepare('SELECT * FROM devices WHERE id=? AND kind=?').get(id,kind) as Device | undefined;
  if (!row) throw new HttpError(404,'not_found','Dispositivo inexistente.');
  return row;
}

export type AgentPermissions = {
  metricsEnabled: boolean; allowedPanels: string[];
  commandPermissions?: {panelId: string; commands: string[]}[];
};

export function panelComputer(db: DatabaseSync, panelId: string) {
  const selection = db.prepare('SELECT computer_id FROM panel_computers WHERE panel_id=?').get(panelId);
  if (selection) return selection.computer_id as string | null;
  const allowed = db.prepare(`SELECT p.computer_id FROM agent_panel_permissions p
    JOIN agent_permissions a USING(computer_id) JOIN devices d ON d.id=p.computer_id
    WHERE p.panel_id=? AND a.metrics_enabled=1 AND d.revoked_at IS NULL LIMIT 2`).all(panelId);
  return allowed.length === 1 ? String(allowed[0].computer_id) : null;
}

export function selectPanelComputer(db: DatabaseSync, panelId: string, computerId: string | null) {
  transaction(db, () => {
    if (findDevice(db,panelId,'panel').revoked_at !== null) throw new HttpError(409,'conflict','O painel está revogado.');
    if (computerId) {
      if (findDevice(db,computerId,'agent').revoked_at !== null)
        throw new HttpError(409,'conflict','O computador está revogado.');
      if (!agentMetricsEnabled(db,computerId))
        throw new HttpError(409,'conflict','Ative o recebimento de métricas nos detalhes do computador.');
      db.prepare('INSERT OR IGNORE INTO agent_permissions VALUES (?,1)').run(computerId);
      db.prepare('INSERT OR IGNORE INTO agent_panel_permissions VALUES (?,?)').run(computerId,panelId);
    }
    db.prepare('INSERT INTO panel_computers VALUES (?,?) ON CONFLICT(panel_id) DO UPDATE SET computer_id=excluded.computer_id')
      .run(panelId,computerId);
  });
}

export function agentMetricsEnabled(db: DatabaseSync, id: string) {
  return db.prepare('SELECT metrics_enabled FROM agent_permissions WHERE computer_id=?').get(id)?.metrics_enabled !== 0;
}

export function readAgentPermissions(db: DatabaseSync, id: string): AgentPermissions {
  const grants = new Map<string, string[]>();
  for (const row of db.prepare('SELECT panel_id,command FROM agent_command_permissions WHERE computer_id=? ORDER BY panel_id,command').all(id)) {
    const panelId = String(row.panel_id);
    const commands = grants.get(panelId) ?? [];
    commands.push(String(row.command));
    grants.set(panelId, commands);
  }
  return {
    metricsEnabled: agentMetricsEnabled(db,id),
    allowedPanels: db.prepare('SELECT panel_id FROM agent_panel_permissions WHERE computer_id=? ORDER BY panel_id')
      .all(id).map(row => String(row.panel_id)),
    commandPermissions: Array.from(grants, ([panelId, commands]) => ({panelId, commands})),
  };
}

export function updateAgentPermissions(db: DatabaseSync, id: string, permissions: AgentPermissions) {
  return transaction(db, () => {
    if (findDevice(db,id,'agent').revoked_at !== null) throw new HttpError(409,'conflict','O computador está revogado.');
    const panel = db.prepare("SELECT 1 FROM devices WHERE id=? AND kind='panel' AND revoked_at IS NULL");
    for (const panelId of permissions.allowedPanels) {
      if (!panel.get(panelId)) throw new HttpError(400,'invalid_input','Selecione apenas painéis pareados ativos.','allowedPanels');
    }
    if (permissions.commandPermissions) {
      const unique = new Set<string>();
      for (const grant of permissions.commandPermissions) {
        if (unique.has(grant.panelId) || !panel.get(grant.panelId))
          throw new HttpError(400,'invalid_input','Selecione painéis ativos, sem repetir permissões.','commandPermissions');
        unique.add(grant.panelId);
      }
      db.prepare('DELETE FROM agent_command_permissions WHERE computer_id=?').run(id);
      const allowCommand = db.prepare('INSERT INTO agent_command_permissions VALUES (?,?,?)');
      for (const grant of permissions.commandPermissions)
        for (const command of grant.commands) allowCommand.run(id,grant.panelId,command);
    }
    db.prepare('INSERT INTO agent_permissions VALUES (?,?) ON CONFLICT(computer_id) DO UPDATE SET metrics_enabled=excluded.metrics_enabled')
      .run(id,Number(permissions.metricsEnabled));
    db.prepare('DELETE FROM agent_panel_permissions WHERE computer_id=?').run(id);
    const allow = db.prepare('INSERT INTO agent_panel_permissions VALUES (?,?)');
    for (const panelId of permissions.allowedPanels) allow.run(id,panelId);
    db.prepare(`DELETE FROM agent_command_permissions WHERE computer_id=? AND NOT EXISTS (
      SELECT 1 FROM agent_panel_permissions a WHERE a.computer_id=agent_command_permissions.computer_id
      AND a.panel_id=agent_command_permissions.panel_id)`).run(id);
    return readAgentPermissions(db,id);
  });
}

export function snapshotRef(db: DatabaseSync, id: string, kind: 'desired' | 'applied') {
  const table = kind === 'desired' ? 'assignments' : 'applied_snapshots';
  const row = db.prepare('SELECT a.profile_id,a.revision,r.hash FROM '+table+' a JOIN revisions r ON r.profile_id=a.profile_id AND r.revision=a.revision WHERE a.panel_id=?').get(id);
  return row ? { profileId:row.profile_id,revision:row.revision,snapshotHash:row.hash } : null;
}

export function deviceView(db: DatabaseSync, row: Device, online: boolean) {
  const desired = snapshotRef(db,row.id,'desired');
  const rejection = desired && db.prepare('SELECT code FROM snapshot_rejections WHERE panel_id=? AND snapshot_hash=?')
    .get(row.id,desired.snapshotHash);
  return {
    id:row.id,kind:row.kind,name:row.name,state:row.revoked_at ? 'revoked' : online ? 'online' : 'offline',
    capabilities:row.capabilities ? JSON.parse(row.capabilities) : {},
    ...(row.limits_json ? { limits:JSON.parse(row.limits_json) } : {}),
    appVersion:row.app_version,
    lastSeenAt:row.last_seen === null ? null : utc(row.last_seen),
    desired,applied:snapshotRef(db,row.id,'applied'),
    rejected:rejection ? { ...desired,code:rejection.code } : null,
  };
}

export function revokeDevice(db: DatabaseSync, id: string, kind: Kind) {
  transaction(db, () => {
    const row = findDevice(db,id,kind);
    if (kind === 'agent') db.prepare('DELETE FROM agent_permissions WHERE computer_id=?').run(id);
    else {
      db.prepare('DELETE FROM agent_panel_permissions WHERE panel_id=?').run(id);
      db.prepare('DELETE FROM panel_appearance WHERE panel_id=?').run(id);
    }
    db.prepare('DELETE FROM agent_command_permissions WHERE computer_id=? OR panel_id=?').run(id,id);
    db.prepare('UPDATE devices SET credential_hash=NULL,revoked_at=? WHERE id=?').run(Date.now(),id);
    db.prepare("UPDATE pairings SET status='revoked' WHERE kind=? AND device_id=? AND status IN ('pending','approved')")
      .run(row.kind,row.device_id);
  });
}
