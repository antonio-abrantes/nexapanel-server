import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { encodeSnapshot } from '../contracts/v1/constraints.mjs';
import { assertContract, HttpError } from './contracts.ts';
import { transaction } from './database.ts';
import { findDevice, snapshotRef } from './devices.ts';
import { switchMetric, switchSourcePrefix, type Binding } from './metrics.ts';

type Widget = { actionId?: string; kind: string; binding?: Binding; props: { variant?: string; targetPageId?: string; actionSwitch?: boolean } };
type Page = { id: string; title: string; widgets: Widget[] };
type Draft = { pages: Page[]; navigation: { mode: string; pageIntervalMs: number; idleResumeMs: number; homePageId?: string } };
type Snapshot = Draft & { profileId: string; revision: number; layoutMode?: 'append' | 'replace' | 'factory' };
type AssignmentMode = 'append' | 'replace' | 'update';
export type SnapshotRef = { profileId: string; revision: number; snapshotHash: string };
type RevisionRow = { profile_id: string; revision: number; hash: string; bytes: Uint8Array; action_versions: string };
type ActionVersions = Map<string,number>;
const emptyDraft = {
  viewport: { width: 320, height: 240 },
  navigation: { mode:'hybrid',pageIntervalMs:10000,idleResumeMs:30000 },
  pages: [{ id:'home',title:'Início',widgets:[] }],
};
const factoryProfile = 'layout-factory';
export const isPanelLayout = (id: string) => id.startsWith('layout-');

export function readProfile(db: DatabaseSync, id: string) {
  const row = db.prepare('SELECT id,name FROM profiles WHERE id=?').get(id) as { id: string; name: string } | undefined;
  if (!row) throw new HttpError(404,'not_found','Perfil inexistente.');
  return row;
}

export function listProfiles(db: DatabaseSync, offset: number, limit: number) {
  const items = db.prepare("SELECT id,name FROM profiles WHERE id NOT LIKE 'layout-%' ORDER BY created_at DESC,id LIMIT ? OFFSET ?")
    .all(limit,offset);
  const total = Number(db.prepare("SELECT count(*) AS n FROM profiles WHERE id NOT LIKE 'layout-%'").get()?.n);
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
  if (isPanelLayout(id)) throw new HttpError(409,'conflict','Este layout pertence à configuração de um painel.');
  const result = db.prepare('UPDATE profiles SET name=? WHERE id=?').run(name,id);
  if (!result.changes) throw new HttpError(404,'not_found','Perfil inexistente.');
  return { id,name };
}

export function deleteProfile(db: DatabaseSync, id: string) {
  if (isPanelLayout(id)) throw new HttpError(409,'conflict','Este layout pertence à configuração de um painel.');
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
    if (draft.pages.some(page => page.widgets.some(widget => widget.props.actionSwitch))) {
      throw new HttpError(400,'invalid_input','O modo ligar e desligar vem da ação escolhida.','actionId');
    }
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
    const versions: ActionVersions = new Map();
    const switches = new Set<string>();
    const get = db.prepare('SELECT version,mode FROM actions WHERE id=? AND enabled=1');
    for (const page of draft.pages) for (const widget of page.widgets) {
      if (!widget.actionId || versions.has(widget.actionId)) continue;
      const action = get.get(widget.actionId);
      if (!action) throw new HttpError(409,'unavailable','Selecione uma ação cadastrada e habilitada.','actionId');
      versions.set(widget.actionId,Number(action.version));
      if (action.mode === 'switch') switches.add(widget.actionId);
    }
    const number = db.prepare('SELECT coalesce(max(revision),0)+1 AS n FROM (' +
      'SELECT max(revision) AS revision FROM revisions WHERE profile_id=? UNION ALL ' +
      'SELECT max(revision) FROM deleted_revisions WHERE profile_id=?)').get(id,id);
    const revision = Number(number?.n);
    assertContract('Revision',revision);
    const pages = draft.pages.map(page => ({...page,widgets:page.widgets.map(widget => {
      if (!widget.actionId || !switches.has(widget.actionId)) return widget;
      return {...widget,props:{...widget.props,actionSwitch:true},
        binding:{sourceId:switchSourcePrefix+widget.actionId,metric:switchMetric}};
    })}));
    const snapshot = encodeSnapshot(snapshotValue(id,revision,{...draft,pages}));
    db.prepare('INSERT INTO revisions (profile_id,revision,hash,bytes,created_at,action_versions) VALUES (?,?,?,?,?,?)')
      .run(id,revision,snapshot.snapshotHash,snapshot.bytes,Date.now(),encodeVersions(versions));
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

export function deleteRevision(db: DatabaseSync, profileId: string, revision: number) {
  if (isPanelLayout(profileId)) throw new HttpError(409,'conflict','Este layout pertence à configuração de um painel.');
  transaction(db, () => {
    const snapshot = readRevision(db,profileId,revision) as Snapshot;
    const inUse = db.prepare(
      'SELECT 1 FROM assignments WHERE profile_id=? AND revision=? UNION ALL ' +
      'SELECT 1 FROM applied_snapshots WHERE profile_id=? AND revision=? LIMIT 1'
    ).get(profileId,revision,profileId,revision);
    if (inUse) throw new HttpError(409,'conflict',
      'A revisão está desejada ou aplicada em um painel. Aplique outra revisão ou restaure as telas de fábrica antes de excluí-la.');
    db.prepare('INSERT INTO deleted_revisions VALUES (?,?,?)')
      .run(profileId,revision,JSON.stringify(snapshot.pages.map(page => page.id)));
    db.prepare('DELETE FROM revisions WHERE profile_id=? AND revision=?').run(profileId,revision);
  });
}

function assignmentLimits(db: DatabaseSync, panelId: string) {
  const panel = findDevice(db,panelId,'panel');
  if (panel.revoked_at) throw new HttpError(409,'revoked','Painel revogado.');
  const capabilities = panel.capabilities ? JSON.parse(panel.capabilities) : {};
  const limits = panel.limits_json ? JSON.parse(panel.limits_json) : {};
  if (capabilities.snapshots === false ||
      (capabilities.schemaVersions && !capabilities.schemaVersions.includes(1)) ||
      (capabilities.catalogVersions && !capabilities.catalogVersions.includes(1)) ||
      (limits.width !== undefined && limits.width < 320) || (limits.height !== undefined && limits.height < 240))
    throw new HttpError(409,'catalog_incompatible','O painel não anunciou suporte a este snapshot.');
  return { capabilities, limits };
}

function validateAssignment(snapshot: Snapshot, target: ReturnType<typeof assignmentLimits>) {
  assertContract('Snapshot',snapshot);
  if (snapshot.layoutMode !== undefined && target.capabilities.layoutModes !== true)
    throw new HttpError(409,'catalog_incompatible','Atualize o firmware do painel para usar esta opção de telas.');
  if (target.capabilities.actionSwitches !== true &&
      snapshot.pages.some(page => page.widgets.some(widget => widget.props.actionSwitch))) {
    throw new HttpError(409,'catalog_incompatible','Atualize o firmware do painel para usar ações de ligar e desligar.');
  }
  if (target.capabilities.snapshots !== undefined && target.capabilities.progressArc !== true &&
      snapshot.pages.some(page => page.widgets.some(widget => widget.kind === 'progress' && widget.props.variant === 'arc')))
    throw new HttpError(409,'catalog_incompatible','O painel não anunciou suporte a arcos.');
  return encodeSnapshot(snapshot,target.limits,target.capabilities);
}

function saveAssignment(db: DatabaseSync, panelId: string, reference: SnapshotRef) {
  db.prepare('INSERT INTO assignments VALUES (?,?,?,?) ON CONFLICT(panel_id) DO UPDATE SET profile_id=excluded.profile_id,revision=excluded.revision,updated_at=excluded.updated_at')
    .run(panelId,reference.profileId,reference.revision,Date.now());
  db.prepare('DELETE FROM snapshot_rejections WHERE panel_id=?').run(panelId);
  return reference;
}

function scopedPageId(profileId: string, pageId: string) {
  return 'page-' + createHash('sha256').update(profileId).update('\0').update(pageId).digest('hex').slice(0,32);
}

function scopedPages(snapshot: Snapshot) {
  if (isPanelLayout(snapshot.profileId)) return snapshot;
  const ids = new Map(snapshot.pages.map(page => [page.id,scopedPageId(snapshot.profileId,page.id)]));
  const navigation = { ...snapshot.navigation };
  if (navigation.homePageId) navigation.homePageId = ids.get(navigation.homePageId)!;
  return { ...snapshot,navigation,pages:snapshot.pages.map(page => ({
    ...page,id:ids.get(page.id)!,
    widgets:page.widgets.map(widget => {
      const target = widget.props.targetPageId;
      return widget.kind === 'button' && target
        ? { ...widget,props:{ ...widget.props,targetPageId:ids.get(target)! } }
        : widget;
    }),
  })) };
}

function updateProfilePages(db: DatabaseSync, base: Snapshot, selected: Snapshot): Draft {
  const owned = new Set<string>();
  const history = db.prepare('SELECT bytes FROM revisions WHERE profile_id=?');
  for (const row of history.iterate(selected.profileId)) {
    const snapshot = JSON.parse(Buffer.from(row.bytes as Uint8Array).toString('utf8')) as Snapshot;
    for (const page of snapshot.pages) owned.add(scopedPageId(selected.profileId,page.id));
  }
  for (const row of db.prepare('SELECT page_ids FROM deleted_revisions WHERE profile_id=?').iterate(selected.profileId)) {
    for (const id of JSON.parse(String(row.page_ids)) as string[]) owned.add(scopedPageId(selected.profileId,id));
  }
  const first = base.pages.findIndex(page => owned.has(page.id));
  if (first < 0) throw new HttpError(409,'conflict','Este perfil ainda não está no painel. Use Adicionar páginas.');

  const pages = base.pages.filter(page => !owned.has(page.id));
  pages.splice(first,0,...selected.pages);
  const navigation = { ...base.navigation };
  if (navigation.homePageId && owned.has(navigation.homePageId) &&
      !selected.pages.some(page => page.id === navigation.homePageId)) {
    delete navigation.homePageId;
    if (selected.navigation.homePageId) navigation.homePageId = selected.navigation.homePageId;
  }
  return { ...base,navigation,pages };
}

const decodeVersions = (encoded: string): ActionVersions => new Map(Object.entries(JSON.parse(encoded)));
const encodeVersions = (versions: ActionVersions) => JSON.stringify(Object.fromEntries([...versions].sort()));

function layoutVersions(pages: Page[], source: (page: Page) => ActionVersions) {
  const versions: ActionVersions = new Map();
  for (const page of pages) {
    const available = source(page);
    for (const widget of page.widgets) {
      if (!widget.actionId) continue;
      const version = available.get(widget.actionId);
      if (version === undefined || (versions.has(widget.actionId) && versions.get(widget.actionId) !== version)) {
        throw new HttpError(409,'conflict','Publique e atualize as páginas que usam versões diferentes da mesma ação.');
      }
      versions.set(widget.actionId,version);
    }
  }
  return versions;
}

export function publishedActionVersion(db: DatabaseSync, reference: SnapshotRef, id: string) {
  return decodeVersions(requireRevision(db,reference.profileId,reference.revision).action_versions).get(id);
}

function storePanelLayout(db: DatabaseSync, panelId: string, snapshot: Snapshot, name: string,
                          target: ReturnType<typeof assignmentLimits>, previous: SnapshotRef | null, versions: ActionVersions = new Map()) {
  const encoded = validateAssignment(snapshot,target);
  const actions = encodeVersions(versions);
  if (previous?.profileId === snapshot.profileId && previous.snapshotHash === encoded.snapshotHash &&
      requireRevision(db,previous.profileId,previous.revision).action_versions === actions) return previous;
  const last = db.prepare('SELECT max(revision) AS n FROM revisions WHERE profile_id=?').get(snapshot.profileId);
  const revision = Number(last?.n ?? 0) + 1;
  assertContract('Revision',revision);
  const bytes = encodeSnapshot({ ...snapshot,revision },target.limits,target.capabilities);
  const now = Date.now();
  db.prepare('INSERT OR IGNORE INTO profiles VALUES (?,?,?)').run(snapshot.profileId,name,now);
  db.prepare('INSERT INTO revisions (profile_id,revision,hash,bytes,created_at,action_versions) VALUES (?,?,?,?,?,?)')
    .run(snapshot.profileId,revision,bytes.snapshotHash,bytes.bytes,now,actions);
  return saveAssignment(db,panelId,{ profileId:snapshot.profileId,revision,snapshotHash:bytes.snapshotHash });
}

export function assignRevision(db: DatabaseSync, panelId: string, profileId: string, revision: number,
                               mode: AssignmentMode): SnapshotRef {
  return transaction(db, () => {
    const target = assignmentLimits(db,panelId);
    if (isPanelLayout(profileId)) throw new HttpError(404,'not_found','Perfil publicado inexistente.');
    const row = requireRevision(db,profileId,revision);
    const selected = JSON.parse(Buffer.from(row.bytes).toString('utf8')) as Snapshot;
    const previous = snapshotRef(db,panelId,'desired') ?? null;
    if (mode === 'replace' || (mode === 'update' && previous?.profileId === profileId)) {
      validateAssignment(selected,target);
      return saveAssignment(db,panelId,{ profileId,revision,snapshotHash:row.hash });
    }

    if (target.capabilities.layoutModes !== true)
      throw new HttpError(409,'catalog_incompatible','Atualize o firmware do painel para compor páginas.');
    const current = previous ? readRevision(db,previous.profileId,previous.revision) as Snapshot : undefined;
    const base = current && current.layoutMode !== 'factory' ? scopedPages(current) : undefined;
    const incoming = scopedPages(selected);
    const previousVersions = previous && base
      ? decodeVersions(requireRevision(db,previous.profileId,previous.revision).action_versions) : new Map<string,number>();
    const incomingVersions = decodeVersions(row.action_versions);
    if (mode === 'update') {
      if (!base) throw new HttpError(409,'conflict','Este perfil ainda não está no painel. Use Adicionar páginas.');
      const composite = {
        ...updateProfilePages(db,base,incoming),profileId:'layout-'+panelId,
        revision:previous?.profileId === 'layout-'+panelId ? previous.revision : 1,
        layoutMode:base.layoutMode ?? 'replace',
      } satisfies Snapshot;
      const versions = layoutVersions(composite.pages,page => incoming.pages.includes(page) ? incomingVersions : previousVersions);
      return storePanelLayout(db,panelId,composite,'Telas personalizadas',target,previous,versions);
    }
    const merged = new Map((base?.pages ?? []).map(page => [page.id,page]));
    for (const page of incoming.pages) {
      if (!merged.has(page.id)) merged.set(page.id,page);
    }
    if (previous && base && merged.size === base.pages.length) {
      if (incoming.pages.some(page => JSON.stringify(merged.get(page.id)) !== JSON.stringify(page)) ||
          [...incomingVersions].some(([id,version]) => previousVersions.get(id) !== version)) {
        throw new HttpError(409,'conflict',
          'As páginas desta revisão já estão no painel. Clique em Atualizar páginas do perfil para aplicar as edições.',
          'assignment.mode');
      }
      return previous;
    }
    const composite = {
      ...(base ?? incoming),profileId:'layout-'+panelId,
      revision:previous?.profileId === 'layout-'+panelId ? previous.revision : 1,
      layoutMode:base ? base.layoutMode ?? 'replace' : 'append',
      pages:[...merged.values()],
    } satisfies Snapshot;
    const versions = layoutVersions(composite.pages,page => incoming.pages.includes(page) ? incomingVersions : previousVersions);
    return storePanelLayout(db,panelId,composite,'Telas personalizadas',target,previous,versions);
  });
}

function assignFactoryLayout(db: DatabaseSync, panelId: string, target: ReturnType<typeof assignmentLimits>): SnapshotRef {
  const snapshot = { ...snapshotValue(factoryProfile,1,emptyDraft),layoutMode:'factory' } as Snapshot;
  validateAssignment(snapshot,target);
  const existing = db.prepare('SELECT hash FROM revisions WHERE profile_id=? AND revision=1').get(factoryProfile);
  if (existing) return saveAssignment(db,panelId,{profileId:factoryProfile,revision:1,snapshotHash:String(existing.hash)});
  return storePanelLayout(db,panelId,snapshot,'Telas de fábrica',target,null);
}

export function restoreFactoryLayout(db: DatabaseSync, panelId: string): SnapshotRef {
  return transaction(db, () => assignFactoryLayout(db,panelId,assignmentLimits(db,panelId)));
}

export function removePanelPage(db: DatabaseSync, panelId: string, pageId: string, tag: string | undefined): SnapshotRef {
  if (!tag || !/^"[a-f0-9]{64}"$/.test(tag)) throw new HttpError(400,'invalid_input','Informe o hash da configuração em If-Match.');
  return transaction(db, () => {
    const target = assignmentLimits(db,panelId);
    const previous = snapshotRef(db,panelId,'desired');
    if (!previous || tag !== '"' + previous.snapshotHash + '"') {
      throw new HttpError(412,'edit_conflict','A configuração do painel mudou. Confira a lista atual antes de remover.');
    }
    const snapshot = readRevision(db,previous.profileId,previous.revision) as Snapshot;
    if (snapshot.layoutMode === 'factory' || !snapshot.pages.some(page => page.id === pageId)) {
      throw new HttpError(404,'not_found','Tela personalizada não encontrada neste painel.');
    }
    if (snapshot.pages.length === 1) return assignFactoryLayout(db,panelId,target);

    const base = scopedPages(snapshot);
    const removedId = isPanelLayout(snapshot.profileId) ? pageId : scopedPageId(snapshot.profileId,pageId);
    const navigation = { ...base.navigation };
    if (navigation.homePageId === removedId) delete navigation.homePageId;
    const pages = base.pages.filter(page => page.id !== removedId).map(page => ({
      ...page,
      widgets: page.widgets.map(widget => {
        if (widget.kind !== 'button' || widget.props.targetPageId !== removedId) return widget;
        const props = { ...widget.props };
        delete props.targetPageId;
        return { ...widget,props };
      }),
    }));
    const next = {
      ...base,profileId:'layout-'+panelId,revision:base.revision,
      layoutMode:base.layoutMode ?? 'replace',navigation,pages,
    } satisfies Snapshot;
    const previousVersions = decodeVersions(requireRevision(db,previous.profileId,previous.revision).action_versions);
    return storePanelLayout(db,panelId,next,'Telas personalizadas',target,previous,layoutVersions(pages,() => previousVersions));
  });
}

function requireRevision(db: DatabaseSync, profileId: string, revision: number) {
  const row = db.prepare('SELECT profile_id,revision,hash,bytes,action_versions FROM revisions WHERE profile_id=? AND revision=?')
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
    db.prepare('DELETE FROM snapshot_rejections WHERE panel_id=?').run(panelId);
    return true;
  });
}

export function recordRejection(db: DatabaseSync, panelId: string, reference: SnapshotRef & { code: string }) {
  const expected = snapshotRef(db,panelId,'desired');
  if (expected?.profileId !== reference.profileId || expected.revision !== reference.revision ||
      expected.snapshotHash !== reference.snapshotHash.toLowerCase()) return false;
  db.prepare('INSERT INTO snapshot_rejections VALUES (?,?,?) ON CONFLICT(panel_id) DO UPDATE SET snapshot_hash=excluded.snapshot_hash,code=excluded.code')
    .run(panelId,expected.snapshotHash,reference.code);
  return true;
}
