import { useState, type FormEvent } from 'react';
import { entityPath, listPath, type AdminApi, type AssignmentMode, type Device, type DraftRecord, type HttpSource, type List, type Profile, type Published, type SnapshotRef } from './api';
import { ActionFeedback, Empty, ErrorNotice, Loading, Pager, useAction, useResource } from './shared';

import { DraftEditor } from './draft-editor';
import { snapshotProblem } from './editor-model';
import { PanelPreview } from './panel-preview';
import { applyRevision, AssignmentModeField, PanelLayoutStatus, assignmentCopy } from './panel-assignment';

type Props = { api: AdminApi; refresh: number; reload: () => void };

async function loadDevices(api: AdminApi, path: string, signal: AbortSignal) {
  const devices: Device[] = [];
  let offset = 0;
  for (;;) {
    const result = await api.get<List<Device>>(path + '?limit=100&offset=' + offset, signal);
    devices.push(...result.items);
    offset += result.items.length;
    if (result.items.length === 0 || offset >= result.total) return devices;
  }
}

function RevisionAssignment({ revision, panels, api, refresh, reload }: Props & { revision: Published; panels: Device[] }) {
  const [panelId, setPanelId] = useState('');
  const [mode, setMode] = useState<AssignmentMode>('append');
  const action = useAction();
  const target = useResource<Device>(api, panelId ? entityPath('/panels', panelId) : null, refresh);
  const device = target.value;
  const { appearance, navigation, pages, viewport, profileId } = revision;
  const check = device ? snapshotProblem({ ...(appearance ? { appearance } : {}), navigation, pages, viewport },
    profileId, [device], revision.revision) : undefined;
  const enabled = device?.state !== 'revoked' && device?.capabilities.snapshots === true &&
    (mode === 'replace' || device.capabilities.layoutModes === true) && !check?.error;
  return <div className="stack">
    <ActionFeedback action={action} />
    <ErrorNotice error={target.error} />
    <div className="two-columns revision-assignment-fields">
      <label>Painel<select value={panelId} onChange={event => setPanelId(event.target.value)} disabled={action.busy}>
        <option value="">Selecione um painel</option>
        {panels.map(panel => <option key={panel.id} value={panel.id}>{panel.name}</option>)}
      </select></label>
      <div className="editor-fields"><AssignmentModeField {...{ mode, device }} onChange={setMode} disabled={action.busy} /></div>
    </div>
    {panels.length === 0 && <p className="muted">Pareie um painel para aplicar a revisão.</p>}
    {device && device.capabilities.snapshots !== true && <p className="muted">Aguardando suporte a snapshots neste painel.</p>}
    {check?.error && <p className="notice error">{check.error}</p>}
    <div className="actions">
      <button type="button" className="primary" disabled={!enabled || action.busy} onClick={() => {
        if (!device || !enabled) return;
        if (mode === 'replace' && !window.confirm('Exibir somente as páginas desta revisão em "' + device.name + '"?')) return;
        void action.perform(() => applyRevision(api, entityPath('/panels', device.id), profileId, revision.revision,
          mode, setMode, reload));
      }}>{assignmentCopy[mode].button}</button>
    </div>
    {device && <PanelLayoutStatus {...{ device, api, refresh }} />}
  </div>;
}

function RevisionList({ path, api, refresh, reload, selected, setSelected, panels }: Props & {
  path: string; selected?: number; setSelected: (revision?: number) => void; panels: Device[];
}) {
  const [offset, setOffset] = useState(0);
  const [pageId, setPageId] = useState('');
  const removal = useAction();
  const revisions = useResource<List<SnapshotRef>>(api, listPath(path + '/revisions', offset), refresh);
  const revisionPath = selected ? path + '/revisions/' + selected : null;
  const detail = useResource<Published>(api, revisionPath, refresh);
  function remove() {
    if (!revisionPath || !window.confirm('Excluir a revisão ' + selected + ' do histórico? As páginas já copiadas para um painel continuam no layout dele.')) return;
    void removal.perform(async () => {
      await api.write('DELETE', revisionPath);
      setSelected(undefined);
      setPageId('');
      setOffset(0);
      reload();
    }, 'Revisão excluída.');
  }
  return <div className="detail-section stack">
    <h3>Revisões publicadas</h3>
    <ActionFeedback action={removal} />
    <ErrorNotice error={revisions.error} />
    {revisions.pending && !revisions.value && <Loading />}
    {revisions.value && <>
      {revisions.value.total === 0 ? <p className="muted">O perfil ainda não tem revisões publicadas.</p>
        : <div className="actions">{revisions.value.items.map(item => <button type="button" key={item.revision}
          aria-pressed={selected === item.revision} disabled={removal.busy}
          onClick={() => { setPageId(''); setSelected(item.revision); }}>Revisão {item.revision}</button>)}</div>}
      <Pager data={revisions.value} onChange={setOffset} />
    </>}
    {selected && <div className="inset revision-detail">
      <div className="panel-heading"><h4>Revisão {selected}</h4><div className="actions">
        {detail.value && <button type="button" className="danger" disabled={removal.busy} onClick={remove}>Excluir revisão</button>}
        <button type="button" disabled={removal.busy} onClick={() => setSelected(undefined)}>Fechar revisão</button>
      </div></div>
      <ErrorNotice error={detail.error} />
      {detail.pending && <Loading />}
      {detail.value && <>
        <small>Revisão publicada · conteúdo imutável</small>
        <div className="revision-preview"><PanelPreview draft={detail.value} {...{ pageId }} onPage={setPageId} /></div>
        <RevisionAssignment key={selected} revision={detail.value} {...{ panels, api, refresh, reload }} />
      </>}
    </div>}
  </div>;
}

function ProfileDetails({ id, api, refresh, reload, onClose, onDelete, onDirty }: Props & {
  id: string; onClose: () => void; onDelete: () => void; onDirty: (dirty: boolean) => void;
}) {
  const path = entityPath('/profiles', id);
  const profile = useResource<Profile>(api, path, refresh);
  const draft = useResource<DraftRecord>(api, path + '/draft', refresh);
  const panels = useResource(api, '/panels', refresh, loadDevices);
  const computers = useResource(api, '/computers', refresh, loadDevices);
  const sources = useResource<{items:HttpSource[]}>(api,'/sources',refresh);
  const [revision, setRevision] = useState<number>();
  const [targetIds, setTargetIds] = useState<string[]>([]);
  const eligible = (panels.value ?? []).filter(panel => panel.state !== 'revoked');
  const targets = eligible.filter(panel => targetIds.includes(panel.id));
  const action = useAction();
  function rename(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const name = String(new FormData(event.currentTarget).get('name')).trim();
    if (!name) return;
    void action.perform(async () => { await api.write('PATCH', path, { name }); reload(); }, 'Nome atualizado.');
  }
  return <section className="panel detail" aria-label="Detalhes do perfil">
    <div className="panel-heading"><h2>{profile.value?.name ?? 'Detalhes do perfil'}</h2><button type="button" onClick={onClose}>Fechar detalhes</button></div>
    <ErrorNotice error={profile.error} />
    {profile.pending && !profile.value && <Loading />}
    {profile.value && <>
      <ActionFeedback action={action} />
      <div className="actions space-between">
        <form className="inline-form" onSubmit={rename}>
          <label>Nome <input name="name" key={profile.value.name} defaultValue={profile.value.name} maxLength={96} required /></label>
          <button disabled={action.busy}>Salvar nome</button>
        </form>
        <button type="button" className="danger" disabled={action.busy} onClick={() => {
          if (window.confirm('Excluir o perfil “' + profile.value?.name + '” e suas revisões publicadas?')) {
            void action.perform(async () => { await api.write('DELETE', path); onDelete(); reload(); });
          }
        }}>Excluir perfil</button>
      </div>
      <ErrorNotice error={draft.error} />
      <ErrorNotice error={panels.error ?? computers.error ?? sources.error} />
      {eligible.length > 0 && <details className="editor-targets">
        <summary>Painéis de referência{targets.length > 0 ? ' · ' + targets.length : ''}</summary>
        <p className="muted">O editor usa a capacidade comum dos painéis selecionados.</p>
        <div className="actions">
          {eligible.map(panel => <label className="editor-check" key={panel.id}>
            <input type="checkbox" checked={targetIds.includes(panel.id)} onChange={event => setTargetIds(previous =>
              event.target.checked ? [...previous, panel.id] : previous.filter(value => value !== panel.id))} />{panel.name}
          </label>)}
        </div>
      </details>}
      {draft.pending && !draft.value && <Loading>Carregando rascunho.</Loading>}
      {draft.value && <DraftEditor {...{ path, api, reload, targets, onDirty }} profileId={id} record={draft.value}
        computers={computers.value ?? []} sources={sources.value?.items ?? []} onPublished={setRevision} />}
      <RevisionList {...{ path, api, refresh, reload }} panels={eligible} selected={revision} setSelected={setRevision} />
    </>}
  </section>;
}

export function Profiles({ api, refresh, reload }: Props) {
  const [offset, setOffset] = useState(0);
  const [selected, setSelected] = useState('');
  const [dirty, setDirty] = useState(false);
  const list = useResource<List<Profile>>(api, listPath('/profiles', offset), refresh);
  const action = useAction();
  const canLeave = () => !dirty || window.confirm('Descartar as alterações sem salvar deste perfil?');
  function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const name = String(new FormData(form).get('name')).trim();
    if (!name || !canLeave()) return;
    void action.perform(async () => {
      const profile = await api.write<Profile>('POST', '/profiles', { name });
      form.reset();
      setOffset(0);
      setSelected(profile.id);
      reload();
    }, 'Perfil criado.');
  }
  return <div className="stack">
    <section className="panel detail">
      <h2>Novo perfil</h2>
      <ActionFeedback action={action} />
      <form className="inline-form" onSubmit={create}>
        <label>Nome <input name="name" maxLength={96} required /></label>
        <button className="primary" disabled={action.busy}>Criar perfil</button>
      </form>
    </section>
    <section className="panel" aria-label="Perfis cadastrados">
      <ErrorNotice error={list.error} />
      {list.pending && !list.value && <Loading />}
      {list.value && <>
        {list.value.items.length ? <ul className="rows">
          {list.value.items.map(item => <li key={item.id}>
            <button type="button" className="link-button" aria-pressed={selected === item.id}
              onClick={() => { if (selected !== item.id && canLeave()) setSelected(item.id); }}>{item.name}</button>
          </li>)}
        </ul> : <Empty title="Nenhum perfil nesta lista">Crie um perfil para configurar as páginas do painel.</Empty>}
        <Pager data={list.value} onChange={setOffset} />
      </>}
    </section>
    {selected && <ProfileDetails key={selected} id={selected} {...{ api, refresh, reload }} onDirty={setDirty}
      onClose={() => { if (canLeave()) setSelected(''); }} onDelete={() => { setSelected(''); setOffset(0); }} />}
  </div>;
}
