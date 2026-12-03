import { useEffect, useRef, useState, type FormEvent } from 'react';
import { ApiError, agentInventoryPath, entityPath, listPath, loadDevices, type AdminApi, type AgentInventory, type AgentPermissions, type AssignmentMode, type Device, type List, type Page, type Profile, type Published, type SnapshotRef } from './api';
import { metricLabels, pcControlLabels, widgetLabels } from './editor-model';
import { ActionFeedback, Empty, ErrorNotice, formatDate, Loading, Pager, StateBadge, useAction, useResource } from './shared';
import { applyRevision, AssignmentModeField, PanelLayoutStatus, assignmentCopy } from './panel-assignment';

const deviceStates = {
  online: { label: 'Online', tone: 'good' },
  offline: { label: 'Offline', tone: 'muted' },
  revoked: { label: 'Revogado', tone: 'bad' },
} as const;
const capabilityNames: Record<string, string> = {
  display: 'Tela', touch: 'Toque', snapshots: 'Revisões de telas', progressArc: 'Medidores em arco',
  schemaVersions: 'Versões de esquema', catalogVersions: 'Versões de catálogo', layoutModes: 'Adicionar e restaurar telas',
  logicalCpu: 'Processadores lógicos', gpu: 'GPU', temperature: 'Temperatura', power: 'Potência',
  computerMonitor: 'Monitor do computador',
  computerControls: 'Controle de mídia e áudio',
  computerTemperatures: 'Temperaturas de CPU e GPU',
  computerAverageTemperature: 'Temperatura média dos núcleos',
  computerThermalHeadroom: 'Margem térmica da CPU',
  computerTjMax: 'Limite térmico da CPU (TjMax)',
  actionSwitches: 'Ações de ligar e desligar',
  widgets: 'Widgets compatíveis',
  commands: 'Comandos disponíveis no computador',
};
const capabilityLists: Partial<Record<string, Record<string, string>>> = { widgets: widgetLabels, commands: pcControlLabels };
type Props = { api: AdminApi; refresh: number; reload: () => void };

function DeviceStatus({ state }: { state: Device['state'] }) {
  const { label, tone } = deviceStates[state];
  return <StateBadge tone={tone}>{label}</StateBadge>;
}

function capabilityValue(name: string, value: unknown) {
  if (typeof value === 'boolean') return value ? 'Sim' : 'Não';
  if (typeof value === 'string' || typeof value === 'number') return String(value);
  if (Array.isArray(value)) {
    const labels = capabilityLists[name];
    return value.map(item => typeof item === 'object' ? JSON.stringify(item) : labels?.[String(item)] ?? String(item)).join(', ') || 'Nenhum';
  }
  return '—';
}

function DeviceCapabilities({ capabilities }: { capabilities: Device['capabilities'] }) {
  const entries = Object.entries(capabilities).sort(([a], [b]) =>
    Number(Boolean(capabilityLists[a])) - Number(Boolean(capabilityLists[b])) ||
    (capabilityNames[a] ?? a).localeCompare(capabilityNames[b] ?? b, 'pt-BR'));
  return <div className="detail-section stack">
    <h3>Capacidades</h3>
    {entries.length === 0 ? <p className="muted">Aguardando informações do dispositivo.</p>
      : <dl className="details device-capabilities">{entries.map(([name, value]) =>
        <div key={name} className={capabilityLists[name] ? 'inset capability-list' : 'inset'}>
          <dt>{capabilityNames[name] ?? name}</dt>
          <dd>{capabilityValue(name, value)}</dd>
        </div>)}</dl>}
  </div>;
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

const themeNames: Record<string, string> = { 'nexa-dark': 'Nexa Dark', 'terminal-crt': 'Terminal CRT' };
type Appearance = {
  supported: string[]; themeId: string | null; activeThemeId: string | null;
  status: 'pending' | 'applied' | 'failed' | 'unsupported';
};

function PanelAppearance({ device, path, api, refresh, reload }: Props & { device: Device; path: string }) {
  const resource = useResource<Appearance>(api,path + '/appearance',refresh);
  const [draft,setDraft] = useState<string>();
  const action = useAction();
  const value = resource.value;
  const selected = draft ?? value?.themeId ?? '';
  const canSave = value && (selected === '' || value.supported.includes(selected)) &&
    (selected !== (value.themeId ?? '') || value.status === 'failed');
  const active = value?.activeThemeId;
  return <form className="detail-section stack" onSubmit={event => {
    event.preventDefault();
    if (!canSave) return;
    void action.perform(async () => {
      await api.write('PUT',path + '/appearance',{themeId:selected || null});
      setDraft(undefined);
      reload();
    });
  }}>
    <h3>Aparência</h3>
    <ErrorNotice error={resource.error} />
    <ActionFeedback action={action} />
    {value?.status === 'unsupported' && <p className="muted">Conecte o ESP com um firmware que ofereça seleção de temas.</p>}
    {value && value.status !== 'unsupported' && <>
      <label>Tema do painel
        <select value={selected} disabled={action.busy} onChange={event => setDraft(event.target.value)}>
          <option value="">Usar escolha do ESP</option>
          {selected && !value.supported.includes(selected) &&
            <option value={selected} disabled>{themeNames[selected] ?? selected} (indisponível)</option>}
          {value.supported.map(id => <option key={id} value={id}>{themeNames[id] ?? id}</option>)}
        </select>
      </label>
      <div aria-live="polite">
        {active && <div>Tema confirmado no ESP <strong>{themeNames[active] ?? active}</strong></div>}
        {value.status === 'pending' && <small>{device.state === 'online'
          ? 'Aguardando a confirmação do ESP.' : 'Pendente até o painel se reconectar.'}</small>}
        {value.status === 'failed' && <small>O ESP informou que não conseguiu aplicar o tema.</small>}
      </div>
      <div className="actions">
        <button className="primary" disabled={!canSave || action.busy}>{value.status === 'failed' &&
          selected === (value.themeId ?? '') ? 'Tentar novamente' : 'Salvar aparência'}</button>
      </div>
    </>}
  </form>;
}

function PanelComputer({ device, path, api, refresh, reload }: Props & { device: Device; path: string }) {
  const primary = useResource<{computerId: string | null}>(api, path + '/computer', refresh);
  const computers = useResource<Device[]>(api, '/computers', refresh, loadDevices);
  const [draft, setDraft] = useState<string>();
  const action = useAction();
  const selected = draft ?? primary.value?.computerId ?? '';
  const active = computers.value?.filter(item => item.state !== 'revoked') ?? [];
  const savedComputer = active.find(item => item.id === primary.value?.computerId);
  return <form className="detail-section stack" onSubmit={event => {
    event.preventDefault();
    void action.perform(async () => {
      await api.write('PUT',path + '/computer',{computerId:selected || null});
      setDraft(undefined);
      reload();
    },'Computador selecionado.');
  }}>
    <h3>Computador e Mídia</h3>
    <p className="muted">Escolha o PC usado pelas telas de fábrica Computador e Mídia.</p>
    <ActionFeedback action={action} />
    <ErrorNotice error={primary.error ?? computers.error} />
    {device.capabilities.computerMonitor !== true && <small>Atualize o firmware do ESP para ativar as leituras na tela de fábrica.</small>}
    <label>Computador
      <select value={selected} onChange={event => setDraft(event.target.value)} disabled={!primary.value || action.busy}>
        <option value="">Nenhum</option>
        {selected && !active.some(item => item.id === selected) && <option value={selected} disabled>Computador indisponível</option>}
        {active.map(item => <option key={item.id} value={item.id}>{item.name}{item.state === 'offline' ? ' · Offline' : ''}</option>)}
      </select>
    </label>
    {active.length === 0 && computers.value && <small>Conecte o agente e aprove o pedido em <a href="#pareamento">Pareamento</a>.</small>}
    <div className="actions">
      <button type="submit" className="primary" disabled={action.busy || !primary.value || (selected
        ? !active.some(item => item.id === selected) : draft === undefined)}>Salvar computador</button>
      {savedComputer && selected === savedComputer.id &&
        <a href={entityPath('#computadores', savedComputer.id)}>Configurar permissões de mídia e áudio</a>}
    </div>
  </form>;
}

function ComputerMetrics({ device, path, api, refresh, reload }: Props & { device: Device; path: string }) {
  const permissions = useResource<AgentPermissions>(api, path + '/permissions', refresh);
  const panels = useResource<Device[]>(api, '/panels', refresh, loadDevices);
  const inventory = useResource<AgentInventory>(api, agentInventoryPath(device.id), refresh);
  const [draft, setDraft] = useState<AgentPermissions>();
  const action = useAction();
  const current = draft ?? permissions.value;
  const candidates = panels.value?.filter(entry => entry.state !== 'revoked');
  const allowed = candidates?.filter(panel => current?.allowedPanels.includes(panel.id));
  const visible = inventory.value?.items ?? [];
  return <div className="detail-section stack">
    <h3>Métricas e controles do computador</h3>
    <ErrorNotice error={permissions.error ?? panels.error ?? inventory.error} />
    <ActionFeedback action={action} />
    {!current && permissions.pending && <Loading />}
    {current && <form className="stack" onSubmit={event => {
      event.preventDefault();
      if (!draft) return;
      void action.perform(async () => {
        await api.write<AgentPermissions>('PUT', path + '/permissions', draft);
        setDraft(undefined);
        reload();
      }, 'Permissões salvas.');
    }}>
      <label className="editor-check"><input type="checkbox" checked={current.metricsEnabled} disabled={action.busy}
        onChange={event => setDraft({ ...current, metricsEnabled: event.target.checked })} /> Receber métricas no servidor</label>
      <fieldset className="device-permissions inset" disabled={!current.metricsEnabled || action.busy}>
        <legend>Painéis autorizados a receber métricas</legend>
        {candidates?.map(panel => <label key={panel.id} className="editor-check">
          <input type="checkbox" checked={current.allowedPanels.includes(panel.id)} onChange={event => setDraft({
            ...current, allowedPanels: event.target.checked ? [...current.allowedPanels, panel.id] :
              current.allowedPanels.filter(id => id !== panel.id),
          })} /> {panel.name}
        </label>)}
        {candidates?.length === 0 && <small>Nenhum painel ativo.</small>}
      </fieldset>
      {candidates?.length ? <small>Marque o painel acima para escolher os comandos de mídia e áudio que ele pode enviar.</small> : null}
      {allowed?.map(panel => {
        const grants = (current.commandPermissions ?? []).filter(grant => grant.panelId !== panel.id);
        const selected = current.commandPermissions?.find(grant => grant.panelId === panel.id)?.commands ?? [];
        return <fieldset key={panel.id} className="device-permissions inset" disabled={!current.metricsEnabled || action.busy}>
          <legend>Controle de mídia e áudio · {panel.name}</legend>
          <div className="command-checks">
            {Object.entries(pcControlLabels).map(([command,label]) => <label className="editor-check" key={command}>
              <input type="checkbox" checked={selected.includes(command)} onChange={event => {
                const commands = event.target.checked ? [...selected,command] : selected.filter(value => value !== command);
                setDraft({...current,commandPermissions:commands.length ? [...grants,{panelId:panel.id,commands}] : grants});
              }} /> {label}
            </label>)}
          </div>
          <small>Habilite também os controles correspondentes no NexaPanel Agent deste PC.</small>
        </fieldset>;
      })}
      <button type="submit" className="primary" disabled={action.busy || !draft}>Salvar permissões</button>
    </form>}
    {permissions.value?.metricsEnabled && permissions.value.allowedPanels.length > 0 && <p className="muted">
      Escolha o PC das telas de fábrica na seção <strong>Computador e Mídia</strong> dos <a href="#paineis">detalhes do painel</a>.
    </p>}
    <h4>Métricas anunciadas</h4>
    {visible.length ? <ul className="rows">
      {visible.map(({key, origin, quality, logicalCount, physicalCores}) => <li key={JSON.stringify([key,origin.hardwareId,origin.sensorId])}>
        {metricLabels[key as keyof typeof metricLabels] ?? key}
        <small> {[origin.provider, origin.hardwareId, origin.sensorId,
          logicalCount && logicalCount + ' lógicos', physicalCores && physicalCores + ' físicos',
          quality === 'unavailable' ? 'Indisponível' : quality === 'stale' ? 'Leitura vencida' : ''].filter(Boolean).join(' · ')}</small>
      </li>)}
    </ul> : <p className="muted">{permissions.value?.metricsEnabled === false ? 'Coleta desabilitada.' :
      device.state === 'offline' ? 'As fontes serão mostradas quando o agente se conectar.' : 'Aguardando as primeiras leituras.'}</p>}
  </div>;
}

function DeviceDetails({ path, api, refresh, reload, onClose }: Props & { path: string; onClose: () => void }) {
  const { value: device, pending, error } = useResource<Device>(api, path, refresh);
  const action = useAction();
  const restore = useAction();
  const detail = useRef<HTMLElement>(null);
  const loaded = Boolean(device || error);
  useEffect(() => {
    if (loaded) detail.current?.focus();
  }, [loaded]);

  function rename(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const name = String(new FormData(event.currentTarget).get('name')).trim();
    if (!name) return;
    void action.perform(async () => {
      await api.write('PATCH', path, { name });
      reload();
    }, 'Nome atualizado.');
  }
  return <section ref={detail} tabIndex={-1} className="panel detail" aria-label="Detalhes do dispositivo">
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
      {device.kind === 'panel' && device.state !== 'revoked' && <>
        <PanelAppearance {...{device,path,api,refresh,reload}} />
        <PanelComputer {...{device,path,api,refresh,reload}} />
      </>}
      {device.kind === 'agent' && device.state !== 'revoked' && <ComputerMetrics key={device.id} {...{device,path,api,refresh,reload}} />}
      <DeviceCapabilities capabilities={device.capabilities} />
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

export function Devices({ kind, selected, api, refresh, reload }: Props & { kind: Device['kind']; selected: string }) {
  const [offset, setOffset] = useState(0);
  const base = kind === 'panel' ? '/panels' : '/computers';
  const page = kind === 'panel' ? '#paineis' : '#computadores';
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
              <td><a className="link-button device-link" aria-current={selected === device.id ? 'location' : undefined}
                href={entityPath(page, device.id)}>{device.name}</a></td>
              <td><DeviceStatus state={device.state} /></td><td>{device.appVersion ?? '—'}</td>
            </tr>)}</tbody></table>
        </div>}
        <Pager data={data.value} onChange={setOffset} />
      </>}
    </section>
    {selected && <DeviceDetails key={selected} path={entityPath(base, selected)} {...{ api, refresh, reload }}
      onClose={() => { window.location.hash = page; }} />}
  </div>;
}
