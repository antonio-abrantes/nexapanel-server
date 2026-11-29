import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { encodeSnapshot } from '../contracts/v1/constraints.mjs';
import { assertContract, HttpError } from './contracts.ts';
import { transaction } from './database.ts';
import { findDevice, snapshotRef } from './devices.ts';

type Draft = { pages: { widgets: { actionId?: string; kind: string; props: { variant?: string } }[] }[] };
export type SnapshotRef = { profileId: string; revision: number; snapshotHash: string };
type RevisionRow = { profile_id: string; revision: number; hash: string; bytes: Uint8Array };
const emptyDraft = {
  viewport: { width: 320, height: 240 },
  navigation: { mode:'hybrid',pageIntervalMs:10000,idleResumeMs:30000 },
  pages: [{ id:'home',title:'Início',widgets:[] }],
};

export function readProfile(db: DatabaseSync, id: string) {
  const row = db.prepare('SELECT id,name FROM profiles WHERE id=?').get(id) as { id: string; name: string } | undefined;
  if (!row) throw new HttpError(404,'not_found','Perfil inexistente.');
  return row;
}

export function listProfiles(db: DatabaseSync, offset: number, limit: number) {
  const items = db.prepare('SELECT id,name FROM profiles ORDER BY created_at DESC,id LIMIT ? OFFSET ?').all(limit,offset);
  const total = Number(db.prepare('SELECT count(*) AS n FROM profiles').get()?.n);
  return {items,offset,total};
}

export function createProfile(db: DatabaseSync, name: string) {
  const id = randomUUID();
  const now = Date.now();
  transaction(db, () => {
    db.prepare('INSERT INTO profiles VALUES (?,?,?)').run(id,name,now);
    db.prepare('INSERT INTO profile_drafts VALUES (?,?,?,?)').run(id,1,JSON.stringify(emptyDraft),now);
  });
  return { id,name };
}

export function renameProfile(db: DatabaseSync, id: string, name: string) {
  const result = db.prepare('UPDATE profiles SET name=? WHERE id=?').run(name,id);
  if (!result.changes) throw new HttpError(404,'not_found','Perfil inexistente.');
  return { id,name };
}

export function deleteProfile(db: DatabaseSync, id: string) {
  transaction(db, () => {
    readProfile(db,id);
    const referenced = db.prepare('SELECT 1 FROM assignments WHERE profile_id=? UNION ALL SELECT 1 FROM applied_snapshots WHERE profile_id=? LIMIT 1').get(id,id);
    if (referenced) throw new HttpError(409,'conflict','O perfil ainda é desejado ou aplicado em um painel.');
    db.prepare('DELETE FROM revisions WHERE profile_id=?').run(id);
    db.prepare('DELETE FROM profile_drafts WHERE profile_id=?').run(id);
    db.prepare('DELETE FROM profiles WHERE id=?').run(id);
  });
}

export function readDraft(db: DatabaseSync, id: string) {
  const row = db.prepare('SELECT edit_version,draft FROM profile_drafts WHERE profile_id=?').get(id);
  if (!row) throw new HttpError(404,'not_found','Draft inexistente.');
  return { editVersion:Number(row.edit_version),draft:JSON.parse(String(row.draft)) as Draft };
}

export function assertMatch(header: string | undefined, actual: number) {
  if (!header || !/^"[1-9][0-9]{0,9}"$/.test(header)) {
    throw new HttpError(400,'invalid_input','Informe o ETag do draft em If-Match.');
  }
  if (header !== '"' + actual + '"') throw new HttpError(412,'edit_conflict','O draft mudou. Leia a versão atual.');
}

function snapshotValue(id: string, revision: number, draft: Draft) {
  return { ...draft,schemaVersion:1,catalogVersion:1,profileId:id,revision };
}

export function replaceDraft(db: DatabaseSync, id: string, tag: string | undefined, draft: Draft) {
  return transaction(db, () => {
    const current = readDraft(db,id);
    assertMatch(tag,current.editVersion);
    encodeSnapshot(snapshotValue(id,1,draft));
    const editVersion = current.editVersion + 1;
    db.prepare('UPDATE profile_drafts SET edit_version=?,draft=?,updated_at=? WHERE profile_id=?')
      .run(editVersion,JSON.stringify(draft),Date.now(),id);
    return { editVersion,draft };
  });
}

export function publishProfile(db: DatabaseSync, id: string, tag: string | undefined) {
  return transaction(db, () => {
    const { editVersion,draft } = readDraft(db,id);
    assertMatch(tag,editVersion);
    if (draft.pages.some(page => page.widgets.some(widget => widget.actionId !== undefined))) {
      throw new HttpError(409,'unavailable','A publicação de ações exige uma versão registrada da ação.');
    }
    const number = db.prepare('SELECT coalesce(max(revision),0)+1 AS n FROM revisions WHERE profile_id=?').get(id);
    const revision = Number(number?.n);
    assertContract('Revision',revision);
    const snapshot = encodeSnapshot(snapshotValue(id,revision,draft));
    db.prepare('INSERT INTO revisions (profile_id,revision,hash,bytes,created_at) VALUES (?,?,?,?,?)')
      .run(id,revision,snapshot.snapshotHash,snapshot.bytes,Date.now());
    return { profileId:id,revision,snapshotHash:snapshot.snapshotHash };
  });
}

export function listRevisions(db: DatabaseSync, id: string, offset: number, limit: number) {
  readProfile(db,id);
  const total = Number(db.prepare('SELECT count(*) AS n FROM revisions WHERE profile_id=?').get(id)?.n);
  const items = db.prepare('SELECT profile_id,revision,hash FROM revisions WHERE profile_id=? ORDER BY revision DESC LIMIT ? OFFSET ?')
    .all(id,limit,offset).map(row => ({profileId:row.profile_id,revision:row.revision,snapshotHash:row.hash}));
  return { items,offset,total };
}

export function assignRevision(db: DatabaseSync, panelId: string, profileId: string, revision: number): SnapshotRef {
  return transaction(db, () => {
    const panel = findDevice(db,panelId,'panel');
    if (panel.revoked_at) throw new HttpError(409,'revoked','Painel revogado.');
    const row = requireRevision(db,profileId,revision);
    const capabilities = panel.capabilities ? JSON.parse(panel.capabilities) : {};
    const limits = panel.limits_json ? JSON.parse(panel.limits_json) : {};
    if (capabilities.snapshots === false ||
        (capabilities.schemaVersions && !capabilities.schemaVersions.includes(1)) ||
        (capabilities.catalogVersions && !capabilities.catalogVersions.includes(1)) ||
        (limits.width !== undefined && limits.width < 320) || (limits.height !== undefined && limits.height < 240)) {
      throw new HttpError(409,'catalog_incompatible','O painel não anunciou suporte a este snapshot.');
    }
    const snapshot = JSON.parse(Buffer.from(row.bytes).toString('utf8'));
    if (panel.capabilities && capabilities.progressArc !== true &&
        snapshot.pages.some((page: Draft['pages'][number]) => page.widgets.some(widget => widget.kind === 'progress' && widget.props.variant === 'arc'))) {
      throw new HttpError(409,'catalog_incompatible','O painel não anunciou suporte a arcos.');
    }
    encodeSnapshot(snapshot,limits,capabilities);
    db.prepare('INSERT INTO assignments VALUES (?,?,?,?) ON CONFLICT(panel_id) DO UPDATE SET profile_id=excluded.profile_id,revision=excluded.revision,updated_at=excluded.updated_at')
      .run(panelId,profileId,revision,Date.now());
    return { profileId,revision,snapshotHash:row.hash };
  });
}

function requireRevision(db: DatabaseSync, profileId: string, revision: number) {
  const row = db.prepare('SELECT profile_id,revision,hash,bytes FROM revisions WHERE profile_id=? AND revision=?')
    .get(profileId,revision) as RevisionRow | undefined;
  if (!row) throw new HttpError(404,'not_found','Revisão publicada inexistente.');
  return row;
}

export function readRevision(db: DatabaseSync, profileId: string, revision: number) {
  return JSON.parse(Buffer.from(requireRevision(db,profileId,revision).bytes).toString('utf8'));
}

export function readAssignedSnapshot(db: DatabaseSync, panelId: string) {
  const row = db.prepare('SELECT r.hash,r.bytes FROM assignments a JOIN revisions r ON r.profile_id=a.profile_id AND r.revision=a.revision WHERE a.panel_id=?')
    .get(panelId) as RevisionRow | undefined;
  if (!row) throw new HttpError(404,'not_found','Painel sem snapshot atribuído.');
  return { bytes:Buffer.from(row.bytes),etag:'"'+row.hash+'"' };
}

export function confirmApplied(db: DatabaseSync, panelId: string, reference: SnapshotRef) {
  return transaction(db, () => {
    const expected = snapshotRef(db,panelId,'desired');
    if (!expected || expected.profileId !== reference.profileId || expected.revision !== reference.revision ||
        expected.snapshotHash !== reference.snapshotHash.toLowerCase()) return false;
    db.prepare('INSERT INTO applied_snapshots VALUES (?,?,?,?) ON CONFLICT(panel_id) DO UPDATE SET profile_id=excluded.profile_id,revision=excluded.revision,updated_at=excluded.updated_at')
      .run(panelId,reference.profileId,reference.revision,Date.now());
    return true;
  });
}
