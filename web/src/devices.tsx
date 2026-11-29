import { useState, type FormEvent } from 'react';
import { entityPath, listPath, type AdminApi, type Device, type List, type Profile, type SnapshotRef } from './api';
import { ActionFeedback, Empty, ErrorNotice, formatDate, Loading, Pager, StateBadge, useAction, useResource } from './shared';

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

function SnapshotSummary({ label, reference, name }: { label: string; reference: SnapshotRef | null; name?: string }) {
  return <div className="inset">
    <span className="muted">{label}</span>
    <strong>{reference ? name ?? 'Perfil atribuído' : '—'}</strong>
    {reference && <><span>Revisão {reference.revision}</span>
      <small className="mono" title={reference.snapshotHash}>SHA-256 {reference.snapshotHash.slice(0, 12)}</small></>}
  </div>;
}

function AssignRevision({ device, path, api, refresh, reload }: Props & { device: Device; path: string }) {
  const [mode, setMode] = useState<'append' | 'replace'>('append');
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
    if (!profile || !revision || (mode === 'append' && !canAdd)) return;
    if (mode === 'replace' && !window.confirm('Exibir somente as páginas da revisão selecionada neste painel?')) return;
    void action.perform(async () => {
      await api.write('PUT', path + '/assignment', { profileId: profile.id, revision: revision.revision, mode });
      reload();
    }, 'Alteração solicitada. Acompanhe a confirmação em Revisão aplicada.');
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
    <label>Como aplicar
      <select value={mode} disabled={action.busy} onChange={event => setMode(event.target.value === 'replace' ? 'replace' : 'append')}>
        <option value="append">Adicionar às telas existentes</option>
        <option value="replace">Substituir todas as telas</option>
      </select>
    </label>
    <p className="muted">{mode === 'append'
      ? canAdd ? 'Mantém as páginas da configuração atual e acrescenta as da revisão escolhida.'
        : 'Atualize o firmware do painel para adicionar páginas.'
      : 'O painel passa a exibir somente as páginas desta revisão.'}</p>
    <button className="primary" disabled={action.busy || !profile || !revision || device.state === 'revoked' || (mode === 'append' && !canAdd)}>
      {mode === 'append' ? 'Adicionar páginas' : 'Substituir telas'}
    </button>
  </form>;
}

function DeviceDetails({ path, api, refresh, reload, onClose }: Props & { path: string; onClose: () => void }) {
  const { value: device, pending, error } = useResource<Device>(api, path, refresh);
  const desired = useResource<Profile>(api, device?.desired ? entityPath('/profiles', device.desired.profileId) : null, refresh);
  const otherApplied = device?.applied && device.applied.profileId !== device.desired?.profileId ? device.applied : null;
  const applied = useResource<Profile>(api, otherApplied ? entityPath('/profiles', otherApplied.profileId) : null, refresh);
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
        <div className="two-columns">
          <SnapshotSummary label="Revisão desejada" reference={device.desired} name={desired.value?.name} />
          <SnapshotSummary label="Revisão aplicada" reference={device.applied} name={(otherApplied ? applied : desired).value?.name} />
        </div>
        {device.desired && device.desired.snapshotHash !== device.applied?.snapshotHash &&
          <p className="muted">O painel ainda não confirmou a revisão desejada.</p>}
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
