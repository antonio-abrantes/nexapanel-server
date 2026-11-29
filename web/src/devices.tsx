import { useState, type FormEvent } from 'react';
import { ApiError, entityPath, listPath, type AdminApi, type AssignmentMode, type Device, type List, type Page, type Profile, type Published, type SnapshotRef } from './api';
import { ActionFeedback, Empty, ErrorNotice, formatDate, Loading, Pager, StateBadge, useAction, useResource } from './shared';
import { applyRevision, AssignmentModeField, PanelLayoutStatus, assignmentCopy } from './panel-assignment';

const deviceStates = {
  online: { label: 'Online', tone: 'good' },
  offline: { label: 'Offline', tone: 'muted' },
  revoked: { label: 'Revogado', tone: 'bad' },
} as const;
const capabilityNames: Record<string, string> = {
  display: 'Tela', touch: 'Toque', snapshots: 'Snapshots', progressArc: 'Medidores em arco',
  schemaVersions: 'Versões de esquema', catalogVersions: 'Versões de catálogo', layoutModes: 'Adicionar e restaurar telas',
};
type Props = { api: AdminApi; refresh: number; reload: () => void };

function DeviceStatus({ state }: { state: Device['state'] }) {
  const { label, tone } = deviceStates[state];
  return <StateBadge tone={tone}>{label}</StateBadge>;
}

function capabilityValue(value: unknown) {
  if (typeof value === 'boolean') return value ? 'Sim' : 'Não';
  if (typeof value === 'string' || typeof value === 'number') return String(value);
  if (Array.isArray(value) && value.length) return value.map(item => typeof item === 'object' ? JSON.stringify(item) : String(item)).join(', ');
  return '—';
}

function AssignRevision({ device, path, api, refresh, reload }: Props & { device: Device; path: string }) {
  const [mode, setMode] = useState<AssignmentMode>('append');
  const [selectedProfile, setSelectedProfile] = useState('');
  const [selectedRevision, setSelectedRevision] = useState('');
  const [profileOffset, setProfileOffset] = useState(0);
  const [revisionOffset, setRevisionOffset] = useState(0);
  const profiles = useResource<List<Profile>>(api, listPath('/profiles', profileOffset), refresh);
  const revisions = useResource<List<SnapshotRef>>(api, selectedProfile
    ? listPath(entityPath('/profiles', selectedProfile) + '/revisions', revisionOffset) : null, refresh);
  const action = useAction();
  const profile = profiles.value?.items.find(item => item.id === selectedProfile);
  const revision = revisions.value?.items.find(item => String(item.revision) === selectedRevision);
  const canAdd = device.capabilities.layoutModes === true;
  return <form className="stack" onSubmit={event => {
    event.preventDefault();
    if (!profile || !revision || (mode !== 'replace' && !canAdd)) return;
    if (mode === 'replace' && !window.confirm('Exibir somente as páginas da revisão selecionada neste painel?')) return;
    void action.perform(() => applyRevision(api, path, profile.id, revision.revision, mode, setMode, reload));
  }}>
    <h3>Atribuir revisão</h3>
    <ActionFeedback action={action} />
    <ErrorNotice error={profiles.error ?? revisions.error} />
    <label>Perfil
      <select value={selectedProfile} disabled={!profiles.value?.items.length || action.busy} onChange={event => {
        setSelectedProfile(event.target.value);
        setSelectedRevision('');
        setRevisionOffset(0);
      }} required>
        <option value="">{profiles.pending ? 'Carregando…' : 'Selecione um perfil'}</option>
        {profiles.value?.items.map(profile => <option key={profile.id} value={profile.id}>{profile.name}</option>)}
      </select>
    </label>
    {profiles.value && <Pager data={profiles.value} onChange={offset => { setSelectedProfile(''); setSelectedRevision(''); setProfileOffset(offset); }} />}
    {!profiles.pending && profiles.value?.total === 0 && <p className="muted">Crie um perfil em <a href="#perfis">Perfis</a>.</p>}
    <label>Revisão publicada
      <select value={selectedRevision} required disabled={!revisions.value?.items.length || action.busy}
        onChange={event => setSelectedRevision(event.target.value)}>
        <option value="">{revisions.pending ? 'Carregando…' : 'Selecione uma revisão'}</option>
        {revisions.value?.items.map(item => <option key={item.revision} value={item.revision}>Revisão {item.revision}</option>)}
      </select>
    </label>
    {revisions.value && <Pager data={revisions.value} onChange={offset => { setSelectedRevision(''); setRevisionOffset(offset); }} />}
    {profile && revisions.value?.total === 0 && <p className="muted">Publique uma revisão desse perfil para atribuí-la.</p>}
    <AssignmentModeField {...{ mode, device }} onChange={setMode} disabled={action.busy} />
    <button className="primary" disabled={action.busy || !profile || !revision || device.state === 'revoked' || (mode !== 'replace' && !canAdd)}>
      {assignmentCopy[mode].button}
    </button>
  </form>;
}

function revisionPath(reference: SnapshotRef | null) {
  return reference ? entityPath('/profiles', reference.profileId) + '/revisions/' + reference.revision : null;
}

function customPages(layout?: Published) {
  return layout?.layoutMode === 'factory' ? [] : layout?.pages ?? [];
}

function PanelPageList({ pages, onRemove, busy }: { pages: Page[]; onRemove?: (page: Page) => void; busy: boolean }) {
  return <ul className="rows panel panel-pages">
    {pages.map(page => <li key={page.id} className="actions space-between">
      <strong>{page.title}</strong>
      {onRemove && <button type="button" className="danger" aria-label={'Remover ' + page.title + ' do painel'}
        disabled={busy} onClick={() => onRemove(page)}>Remover do painel</button>}
    </li>)}
  </ul>;
}

function PanelPages({ device, path, api, reload }: Pick<Props, 'api' | 'reload'> & { device: Device; path: string }) {
  const { applied, desired } = device;
  const pending = Boolean(desired && desired.snapshotHash !== applied?.snapshotHash);
  const canRemove = device.state !== 'revoked' && device.capabilities.layoutModes === true;
  const confirmed = useResource<Published>(api, revisionPath(applied), 0);
  const scheduled = useResource<Published>(api, pending && canRemove ? revisionPath(desired) : null, 0);
  const action = useAction();
  const pages = customPages(confirmed.value);
  const scheduledPages = customPages(scheduled.value);

  function remove(page: Page, count: number) {
    if (!desired) return;
    const note = count === 1 ? ' As telas de fábrica serão exibidas.' : '';
    if (!window.confirm('Remover "' + page.title + '" deste painel?' + note)) return;
    void action.perform(async () => {
      try {
        await api.write('DELETE', entityPath(path + '/pages', page.id), undefined, '"' + desired.snapshotHash + '"');
      } catch (error) {
        if (error instanceof ApiError && error.status === 412) reload();
        throw error;
      }
      reload();
    }, 'Remoção solicitada. Confira a confirmação em Revisão aplicada.');
  }

  return <div className="stack">
    <h3>Telas personalizadas no ESP</h3>
    <ActionFeedback action={action} />
    {(pending || device.state === 'offline') && applied && <small>Última configuração confirmada pelo painel.</small>}
    <ErrorNotice error={confirmed.error} />
    {confirmed.pending && <Loading>Carregando telas do painel.</Loading>}
    {!confirmed.pending && !confirmed.error && pages.length === 0 &&
      <p className="muted">Nenhuma tela personalizada confirmada.</p>}
    {pages.length > 0 && <PanelPageList pages={pages} busy={action.busy}
      onRemove={canRemove && !pending ? page => remove(page, pages.length) : undefined} />}
    {pending && canRemove && (scheduledPages.length > 0 || Boolean(scheduled.error)) && <details className="panel-pages-pending">
      <summary>Telas da revisão desejada</summary>
      <ErrorNotice error={scheduled.error} />
      {scheduledPages.length > 0 && <PanelPageList pages={scheduledPages} busy={action.busy}
        onRemove={page => remove(page, scheduledPages.length)} />}
    </details>}
  </div>;
}

function DeviceDetails({ path, api, refresh, reload, onClose }: Props & { path: string; onClose: () => void }) {
  const { value: device, pending, error } = useResource<Device>(api, path, refresh);
  const action = useAction();
  const restore = useAction();
  function rename(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const name = String(new FormData(event.currentTarget).get('name')).trim();
    if (!name) return;
    void action.perform(async () => {
      await api.write('PATCH', path, { name });
      reload();
    }, 'Nome atualizado.');
  }
  return <section className="panel detail" aria-label="Detalhes do dispositivo">
    <div className="panel-heading"><h2>{device?.name ?? 'Detalhes'}</h2>
      <button type="button" onClick={onClose}>Fechar detalhes</button></div>
    <ErrorNotice error={error} />
    {!device && pending && <Loading />}
    {device && <>
      <dl className="details">
        <div><dt>Estado</dt><dd><DeviceStatus state={device.state} /></dd></div>
        <div><dt>{device.kind === 'panel' ? 'Firmware' : 'Versão do agente'}</dt><dd>{device.appVersion ?? 'Não informada'}</dd></div>
        <div><dt>Última atividade</dt><dd>{device.lastSeenAt ? formatDate(device.lastSeenAt) : 'Ainda sem registro'}</dd></div>
      </dl>
      <div className="detail-section">
        <h3>Capacidades</h3>
        {Object.keys(device.capabilities).length === 0 ? <p className="muted">Aguardando informações do dispositivo.</p>
          : <dl className="details">{Object.entries(device.capabilities).sort(([a], [b]) => a.localeCompare(b)).map(([name, value]) =>
            <div key={name}><dt>{capabilityNames[name] ?? name}</dt><dd>{capabilityValue(value)}</dd></div>)}</dl>}
      </div>
      {device.kind === 'panel' && <div className="detail-section stack">
        <h3>Configuração do painel</h3>
        <PanelLayoutStatus {...{ device, api, refresh }} />
        {device.capabilities.snapshots === true && <PanelPages {...{ device, path, api, reload }} />}
        {device.state !== 'revoked' && (device.capabilities.snapshots === true ? <AssignRevision {...{ device, path, api, refresh, reload }} />
          : <p className="muted">{device.capabilities.snapshots === false
            ? 'O firmware atual não aplica snapshots.'
            : 'A atribuição fica disponível quando o firmware anunciar suporte a snapshots.'}</p>)}
        {device.state !== 'revoked' && device.capabilities.snapshots === true && <div className="detail-section stack">
          <ActionFeedback action={restore} />
          <p className="muted">Reabre o menu original e mantém o pareamento, o Wi-Fi e os perfis publicados.</p>
          {device.capabilities.layoutModes !== true && <p className="muted">Atualize o firmware para liberar a restauração.</p>}
          <div className="actions">
            <button type="button" disabled={restore.busy || device.capabilities.layoutModes !== true}
              onClick={() => {
                if (!window.confirm('Restaurar o menu e as telas de fábrica deste painel?')) return;
                void restore.perform(async () => {
                  await api.write('POST',path + '/factory-layout');
                  reload();
                },'Restauração solicitada. Aguarde Telas de fábrica em Revisão aplicada.');
              }}>Restaurar telas de fábrica</button>
          </div>
        </div>}
      </div>}
      <div className="detail-section stack">
        <ActionFeedback action={action} />
        <form className="inline-form" onSubmit={rename}>
          <label>Nome <input name="name" key={device.name} defaultValue={device.name} maxLength={64} required /></label>
          <button disabled={action.busy}>Salvar nome</button>
        </form>
        {device.state !== 'revoked' && <button type="button" className="danger" disabled={action.busy} onClick={() => {
          if (window.confirm('Revogar o acesso de “' + device.name + '”? Será necessário parear de novo.')) {
            void action.perform(async () => { await api.write('POST', path + '/revoke'); reload(); }, 'Acesso revogado.');
          }
        }}>Revogar acesso</button>}
      </div>
    </>}
  </section>;
}

export function Devices({ kind, api, refresh, reload }: Props & { kind: Device['kind'] }) {
  const [offset, setOffset] = useState(0);
  const [selected, setSelected] = useState('');
  const base = kind === 'panel' ? '/panels' : '/computers';
  const data = useResource<List<Device>>(api, listPath(base, offset), refresh);
  return <div className="stack">
    <section className="panel" aria-label="Dispositivos cadastrados">
      <ErrorNotice error={data.error} />
      {data.pending && !data.value && <Loading />}
      {data.value && <>
        {data.value.items.length === 0 ? <Empty title={kind === 'panel' ? 'Nenhum painel nesta lista' : 'Nenhum computador nesta lista'}>
          Para adicionar um dispositivo, abra <a href="#pareamento">Pareamento</a> e aprove a solicitação enviada por ele.
        </Empty> : <div className="table-wrap" tabIndex={0} role="region" aria-label="Tabela de dispositivos">
          <table><thead><tr><th scope="col">Dispositivo</th><th scope="col">Estado</th><th scope="col">Versão</th></tr></thead>
            <tbody>{data.value.items.map(device => <tr key={device.id}>
              <td><button type="button" className="link-button" aria-pressed={selected === device.id}
                onClick={() => setSelected(device.id)}>{device.name}</button></td>
              <td><DeviceStatus state={device.state} /></td><td>{device.appVersion ?? '—'}</td>
            </tr>)}</tbody></table>
        </div>}
        <Pager data={data.value} onChange={setOffset} />
      </>}
    </section>
    {selected && <DeviceDetails key={selected} path={entityPath(base, selected)} {...{ api, refresh, reload }}
      onClose={() => setSelected('')} />}
  </div>;
}
