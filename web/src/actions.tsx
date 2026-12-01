import { useCallback, useState, type FormEvent } from 'react';
import { entityPath, listPath, loadDevices, type ActionDetails, type ActionExecution, type AdminApi, type Device, type List, type RemoteAction, type SavedWebhook, type SwitchTarget } from './api';
import { ActionFeedback, Empty, ErrorNotice, Loading, Pager, StateBadge, formatDate, useAction, useResource } from './shared';

const methods = ['POST', 'PUT', 'PATCH', 'DELETE', 'GET'];
const kindNames = { webhook: 'Webhook HTTP', home_assistant: 'Home Assistant' };
const homeAssistantModes = { trigger: 'Agente de conversa', switch: 'Ação direta' };
const targetLabels = { on: 'Ligar', off: 'Desligar' };
const stateLabels = { on: 'Ligado', off: 'Desligado' };
const executions: Record<string, [string, 'good' | 'muted' | 'bad' | 'warn']> = {
  accepted: ['Aceita pelo destino', 'good'], confirmed_by_destination: ['Confirmada pelo destino', 'good'],
  conversation_reply: ['Resposta do agente', 'muted'],
  executing: ['Executando', 'warn'], confirmation_required: ['Aguardando confirmação', 'warn'],
  partial: ['Execução parcial', 'warn'], expired: ['Expirada', 'muted'], failed: ['Falhou', 'bad'],
  uncertain: ['Resultado incerto', 'warn'], unavailable: ['Indisponível', 'muted'],
};
const voiceStates: Record<string, string> = {
  pending: 'Enviando', accepted: 'Aceita pelo Juvenal', played: 'Reprodução confirmada',
  failed: 'Falhou', expired: 'Expirada', uncertain: 'Entrega incerta',
};
const reasons: Record<string, string> = {
  stale_revision: 'Publique e aplique uma nova revisão para usar a configuração atual da ação.',
  timeout: 'Tempo limite atingido.', forbidden: 'Ação desabilitada ou painel sem permissão.',
  destination_blocked: 'Destino bloqueado pela política de rede.', dns_error: 'Falha ao resolver o destino.',
  http_error: 'O destino respondeu com erro HTTP.', redirect_blocked: 'O destino respondeu com um redirecionamento.',
  not_assigned: 'Ação ausente na revisão aplicada.', busy: 'Limite de execuções simultâneas atingido.',
  interrupted: 'A execução foi interrompida.', transport_error: 'Falha de comunicação com o destino.',
  destination_unconfirmed: 'O destino não confirmou a execução.', destination_error: 'O destino informou falha.',
  conversation_follow_up: 'O agente espera uma nova mensagem para concluir.',
  state_unconfirmed: 'O destino não retornou um estado válido.',
  unexpected_state: 'O estado informado pelo destino difere do solicitado.',
};

function value(form: FormData, name: string) {
  return String(form.get(name) ?? '').trim();
}

function homeAssistantOrigin(address: string) {
  if (!URL.canParse(address)) return;
  const url = new URL(address);
  if ((url.protocol === 'https:' || url.protocol === 'http:') && !url.username && !url.password && !url.search && !url.hash &&
      (url.pathname === '/' || url.pathname === '/api/conversation/process')) return url.origin;
}

function webhookConfig(form: FormData, prefix: string) {
  const method = value(form, prefix + 'method');
  const content = value(form, prefix + 'body');
  let body: unknown = form.has(prefix + 'clearBody') ? null : undefined;
  if (content && method !== 'GET') {
    try { body = JSON.parse(content); }
    catch { throw new Error('Confira o corpo JSON da operação ' + (prefix === 'off' ? 'Desligar.' : prefix === 'on' ? 'Ligar.' : 'do webhook.')); }
    if (!body || typeof body !== 'object') throw new Error('Use um objeto ou um array no corpo JSON.');
  }
  const names = form.getAll(prefix + 'headerName');
  const values = form.getAll(prefix + 'headerValue');
  return { url: value(form, prefix + 'url') || undefined, method, body,
    headers: names.length || form.has(prefix + 'replaceHeaders') ? names.map((name, i) => ({
      name: String(name).trim(), value: String(values[i] ?? ''),
    })).filter(header => header.name) : undefined,
  };
}

function WebhookFields({ prefix, saved }: { prefix: string; saved?: SavedWebhook }) {
  const [method, setMethod] = useState(saved?.method ?? 'POST');
  const [headerCount, setHeaderCount] = useState(0);
  return <>
    <label>URL do webhook<input name={prefix + 'url'} type="url" required={!saved} maxLength={2048}
      placeholder={saved?.origin ?? 'https://seu-servidor/webhook'} /></label>
    {saved && <small>URL guardada. Deixe o campo vazio para manter o destino salvo.</small>}
    <label>Método<select name={prefix + 'method'} value={method} onChange={event => setMethod(event.target.value)}>
      {methods.map(item => <option key={item}>{item}</option>)}
    </select></label>
    {method !== 'GET' && <label>Corpo JSON (opcional)<textarea name={prefix + 'body'} rows={3} maxLength={16384} /></label>}
    {saved?.hasBody && method !== 'GET' && <label className="editor-check">
      <input type="checkbox" name={prefix + 'clearBody'} />Remover o corpo JSON salvo
    </label>}
    <details className="editor-fields" open={headerCount > 0}>
      <summary>Cabeçalhos privados</summary>
      {saved?.hasHeaders && <label className="editor-check">
        <input type="checkbox" name={prefix + 'replaceHeaders'} />Substituir cabeçalhos salvos
      </label>}
      {Array.from({ length: headerCount }, (_, index) => <div className="two-columns" key={index}>
        <label>Nome do cabeçalho<input name={prefix + 'headerName'} maxLength={64} placeholder="Authorization" /></label>
        <label>Valor<input name={prefix + 'headerValue'} type="password" maxLength={2048} /></label>
      </div>)}
      <div className="actions">
        <button type="button" disabled={headerCount >= 16} onClick={() => setHeaderCount(count => count + 1)}>Adicionar cabeçalho</button>
        {headerCount > 0 && <button type="button" onClick={() => setHeaderCount(count => count - 1)}>Remover último</button>}
      </div>
    </details>
  </>;
}

type ActionFormProps = { api: AdminApi; panels: Device[]; onClose: () => void; onSaved: (saved: RemoteAction) => void };

function ActionForm({ initial, details, api, panels, onClose, onSaved }: ActionFormProps & {
  initial?: RemoteAction; details?: ActionDetails;
}) {
  const [kind, setKind] = useState<RemoteAction['kind']>(initial?.kind ?? 'webhook');
  const [mode, setMode] = useState<RemoteAction['mode']>(initial?.mode ?? 'trigger');
  const [haAddress, setHaAddress] = useState(initial?.kind === 'home_assistant' ? initial.origin : '');
  const [voice, setVoice] = useState('keep');
  const action = useAction();
  const ha = kind === 'home_assistant';
  const unchangedKind = initial?.kind === kind && initial.mode === mode;
  const savedConfig = unchangedKind ? details?.config : undefined;
  const savedSwitch = unchangedKind ? details?.switchConfig : undefined;
  const savedOnceHa = details?.config && 'url' in details.config ? details.config : undefined;
  const savedSwitchHa = details?.switchConfig && 'url' in details.switchConfig ? details.switchConfig : undefined;
  const savedToken = initial?.kind === 'home_assistant' && (savedOnceHa?.hasCredential || savedSwitchHa?.hasCredential);
  const canKeepToken = savedToken && homeAssistantOrigin(haAddress) === initial.origin;
  const savedHook = savedConfig && 'origin' in savedConfig ? savedConfig : undefined;
  const savedHookSwitch = savedSwitch && 'on' in savedSwitch ? savedSwitch : undefined;
  const savedVoice = unchangedKind ? details?.notification : undefined;

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const field = (name: string) => value(form, name);
    void action.perform(async () => {
      const common = {
        kind, mode, name: field('name'), enabled: form.has('enabled'), confirmationRequired: form.has('confirmation'),
        timeoutMs: Math.round(Number(field('timeout')) * 1000), allowedPanelIds: form.getAll('panel'),
      };
      let config: unknown;
      let switchConfig: unknown;
      if (ha) {
        const origin = homeAssistantOrigin(field('url'));
        if (!origin) throw new Error('Informe um endereço base como https://meu-home-assistant.local.');
        const credential = field('credential') || undefined;
        if (mode === 'switch') {
          switchConfig = {url:origin,credential,entityId:field('entityId')};
        } else {
          config = {url:origin + '/api/conversation/process',credential,text:field('text'),agentId:field('agentId') || undefined};
        }
      } else if (mode === 'switch') {
        switchConfig = {
          on: webhookConfig(form, 'on'), off: webhookConfig(form, 'off'), statePath: field('statePath'),
          successPath: field('successPath') || undefined,
          onValue: field('onValue') || undefined, offValue: field('offValue') || undefined,
        };
      } else {
        config = { ...webhookConfig(form, ''), resultTextPath: field('resultTextPath') || undefined };
      }
      const notification = mode === 'switch' || kind !== 'home_assistant' || voice === 'keep' ? undefined : voice === 'off' ? null : {
        url: field('voiceUrl'), apiKey: field('voiceKey') || undefined, deviceId: field('voiceDevice') || undefined,
      };
      const saved = await api.write<RemoteAction>(initial ? 'PUT' : 'POST', initial ? entityPath('/actions', initial.id) : '/actions',
        { ...common, config, switchConfig, notification }, initial && '"' + initial.version + '"');
      onSaved(saved);
    });
  }

  return <section className="panel detail stack">
    <div className="panel-heading"><h2>{initial ? 'Editar ação' : 'Nova ação'}</h2>
      <button type="button" disabled={action.busy} onClick={onClose}>Cancelar</button></div>
    <ActionFeedback action={action} />
    <form className="stack" onSubmit={submit} autoComplete="off">
      <div className="two-columns">
        <label>Nome<input name="name" defaultValue={initial?.name} required maxLength={96} /></label>
        <label>Integração<select value={kind} onChange={event => setKind(event.target.value as RemoteAction['kind'])}>
          {Object.entries(kindNames).map(([key, name]) => <option key={key} value={key}>{name}</option>)}
        </select></label>
      </div>
      {ha ? <fieldset className="inset editor-fields">
        <legend>Como executar</legend>
        <div className="actions">
          <label className="editor-check"><input type="radio" name="haMode" value="switch" checked={mode === 'switch'}
            onChange={() => setMode('switch')} />{homeAssistantModes.switch}</label>
          <label className="editor-check"><input type="radio" name="haMode" value="trigger" checked={mode === 'trigger'}
            onChange={() => setMode('trigger')} />{homeAssistantModes.trigger}</label>
        </div>
        <small>{mode === 'switch' ? 'Liga e desliga pelo ID da entidade e consulta o estado.' :
          'Envia a frase ao agente de conversa selecionado.'}</small>
      </fieldset> : <label>Modo<select value={mode} onChange={event => setMode(event.target.value as RemoteAction['mode'])}>
        <option value="trigger">Execução única</option><option value="switch">Ligar / desligar</option>
      </select></label>}
      <div className="inset editor-fields" key={ha ? kind : kind + mode}>
        {ha ? <>
          <label>Endereço base do Home Assistant
            <input name="url" type="url" required maxLength={2048} value={haAddress}
              onChange={event => setHaAddress(event.target.value)} placeholder="http://192.168.1.10:8123" />
          </label>
          <label>Token de acesso<input name="credential" type="password" required={!canKeepToken} maxLength={2048} />
            {canKeepToken && <small>Token salvo para este endereço. Deixe vazio para manter.</small>}
          </label>
          {mode === 'switch' ? <label>ID da entidade<input name="entityId" required maxLength={96} placeholder="switch.interruptor_sala"
            defaultValue={savedSwitchHa?.entityId} />
            <small>Copie o ID em Ferramentas do desenvolvedor → Estados no Home Assistant.</small>
          </label> : <>
            <label>Frase do comando<textarea name="text" rows={5} required maxLength={1024} placeholder="Desligue a luz da sala"
              defaultValue={savedOnceHa?.text} /></label>
            <label>ID do agente de conversa (opcional)<input name="agentId" maxLength={96}
              placeholder="conversation.meu_agente" defaultValue={savedOnceHa?.agentId} /></label>
          </>}
        </> : mode === 'switch' ? <>
          <div className="two-columns">
            <fieldset className="inset editor-fields"><legend>Ligar</legend><WebhookFields prefix="on" saved={savedHookSwitch?.on} /></fieldset>
            <fieldset className="inset editor-fields"><legend>Desligar</legend><WebhookFields prefix="off" saved={savedHookSwitch?.off} /></fieldset>
          </div>
          <div className="two-columns">
            <label>Caminho do estado no JSON<input name="statePath" required maxLength={160} placeholder="state" defaultValue={savedHookSwitch?.statePath} /></label>
            <label>Caminho do sucesso (opcional)<input name="successPath" maxLength={160} placeholder="success" defaultValue={savedHookSwitch?.successPath} /></label>
            <label>Valor para ligado<input name="onValue" maxLength={64} placeholder="on" defaultValue={savedHookSwitch?.onValue} /></label>
            <label>Valor para desligado<input name="offValue" maxLength={64} placeholder="off" defaultValue={savedHookSwitch?.offValue} /></label>
          </div>
          <small>O estado pode ser booleano ou vir como texto, como on e off. Se informar o caminho do sucesso, o destino precisa devolver true ou false nesse campo.</small>
        </> : <>
          <WebhookFields prefix="" saved={savedHook} />
          <label>Caminho do texto na resposta JSON (opcional)<input name="resultTextPath" maxLength={160} placeholder="resultado.mensagem"
            defaultValue={savedHook?.resultTextPath} /></label>
        </>}
      </div>
      {kind === 'home_assistant' && mode === 'trigger' && <div className="inset editor-fields">
        <label>Resposta falada pelo Juvenal<select value={voice} onChange={event => setVoice(event.target.value)}>
          <option value="keep">{initial?.hasNotification ? 'Manter configuração salva' : 'Desativada'}</option>
          <option value="set">Configurar destino da fala</option>
          {initial?.hasNotification && <option value="off">Desativar</option>}
        </select></label>
        {voice === 'set' && <>
          <label>URL de eventos do Juvenal<input name="voiceUrl" type="url" required maxLength={2048}
            placeholder="http://192.168.1.11:8080/api/events" defaultValue={savedVoice?.url} /></label>
          <label>Chave de API<input name="voiceKey" type="password" required={!savedVoice?.hasCredential} maxLength={2048} />
            {savedVoice?.hasCredential && <small>Chave salva. Deixe vazio para manter no mesmo endereço.</small>}</label>
          <label>ID do dispositivo Juvenal (opcional)<input name="voiceDevice" maxLength={96} defaultValue={savedVoice?.deviceId} /></label>
        </>}
      </div>}
      <label>Tempo limite (s)<input name="timeout" type="number" required min={0.1} max={30} step={0.1} defaultValue={(initial?.timeoutMs ?? 5000) / 1000} /></label>
      <fieldset className="inset editor-fields">
        <legend>Painéis autorizados</legend>
        {panels.length ? <div className="actions">
          {panels.map(panel => <label className="editor-check" key={panel.id}>
            <input type="checkbox" name="panel" value={panel.id} defaultChecked={initial?.allowedPanelIds.includes(panel.id)} />{panel.name}
          </label>)}
        </div> : <p className="muted">Pareie um painel para disponibilizar a ação no ESP.</p>}
      </fieldset>
      <label className="editor-check"><input name="enabled" type="checkbox" defaultChecked={initial?.enabled ?? true} />Ação habilitada</label>
      <label className="editor-check"><input name="confirmation" type="checkbox" defaultChecked={initial?.confirmationRequired ?? false} />Pedir confirmação no painel</label>
      <small>A confirmação aparece no ESP quando alguém toca no botão vinculado à ação.</small>
      {initial && <p className="muted">Após salvar alterações, publique e aplique uma nova revisão dos perfis que usam esta ação.</p>}
      <div className="actions"><button className="primary" disabled={action.busy}>Salvar ação</button></div>
    </form>
  </section>;
}

function EditAction({ item, ...form }: ActionFormProps & { item: RemoteAction }) {
  const load = useCallback(async (api: AdminApi, path: string, signal: AbortSignal) => {
    const details = await api.get<ActionDetails>(path, signal);
    if (details.version === item.version) return { initial: item, details };
    const { items } = await api.get<{ items: RemoteAction[] }>('/actions', signal);
    const initial = items.find(action => action.id === item.id);
    if (!initial || initial.version !== details.version) {
      throw new Error('A ação mudou enquanto o formulário abria. Abra a edição novamente.');
    }
    return { initial, details };
  }, [item]);
  const resource = useResource(form.api, entityPath('/actions', item.id), 0, load);
  if (resource.value) return <ActionForm {...form} {...resource.value} />;
  return <div className="panel detail stack">
    <ErrorNotice error={resource.error} />
    {resource.pending && <Loading>Carregando configuração salva.</Loading>}
    <div className="actions"><button type="button" onClick={form.onClose}>Cancelar</button></div>
  </div>;
}

function ExecutionList({ items, actions, devices, testId }: {
  items: ActionExecution[]; actions: ReadonlyMap<string, RemoteAction>; devices: Device[]; testId?: string;
}) {
  if (!items.length) return <p className="muted">Nenhuma execução registrada.</p>;
  return <>{items.map(item => {
    const { status, code, message } = item.execution;
    const isAgentReply = code === 'conversation_reply' || (code === 'destination_unconfirmed' && Boolean(message));
    const [label, tone] = executions[isAgentReply ? 'conversation_reply' : status] ?? ['Indisponível', 'muted'];
    const reason = !isAgentReply && code && reasons[code];
    return <div className="inset" key={item.executionId}>
      <div className="panel-heading">
        <strong>{actions.get(item.actionId)?.name ?? item.actionName ?? item.actionId}
          {item.targetState && ' · ' + targetLabels[item.targetState]}</strong>
        <StateBadge tone={tone}>{label}</StateBadge>
      </div>
      <small>{item.executionId === testId ? 'Último teste' : item.origin === 'web' ? 'Teste pela web' :
        devices.find(panel => panel.id === item.panelId)?.name ?? item.panelId} · {formatDate(item.createdAt)}</small>
      {item.execution.observedState && <small>Estado retornado · {stateLabels[item.execution.observedState]}</small>}
      {item.execution.message && <p>{item.execution.message}</p>}
      {reason && <p className="muted">{reason}</p>}
      {voiceStates[item.feedback.status] && <small>Fala · {voiceStates[item.feedback.status]}</small>}
    </div>;
  })}</>;
}

function ActionHistory({ api, refresh, item, actions, devices, testId, onClose }: {
  api: AdminApi; refresh: number; item: RemoteAction; actions: ReadonlyMap<string, RemoteAction>;
  devices: Device[]; testId?: string; onClose: () => void;
}) {
  const [offset, setOffset] = useState(0);
  const path = listPath('/action-executions', offset) + '&actionId=' + encodeURIComponent(item.id);
  const history = useResource<List<ActionExecution>>(api, path, refresh);
  return <section className="stack" id={'historico-acao-' + item.id} aria-labelledby={'titulo-historico-' + item.id}>
    <div className="panel-heading">
      <h3 id={'titulo-historico-' + item.id}>Histórico de {item.name}</h3>
      <button type="button" onClick={onClose}>Fechar histórico</button>
    </div>
    <ErrorNotice error={history.error} />
    {history.pending && !history.value && <Loading />}
    {history.value && <>
      <ExecutionList items={history.value.items} {...{ actions, devices, testId }} />
      <Pager data={history.value} onChange={setOffset} />
    </>}
  </section>;
}

export function Actions({ api, refresh, reload }: { api: AdminApi; refresh: number; reload: () => void }) {
  const [selected, setSelected] = useState<RemoteAction | 'new'>();
  const [actionChanges, setActionChanges] = useState<Map<string, RemoteAction | null>>(() => new Map());
  const [notice, setNotice] = useState('');
  const [historyId, setHistoryId] = useState<string>();
  const [testId, setTestId] = useState<string>();
  const testAction = useAction();
  const removal = useAction();
  const automation = useAction();
  const actions = useResource<{ items: RemoteAction[] }>(api, '/actions', refresh);
  const panels = useResource(api, '/panels', refresh, loadDevices);
  const history = useResource<List<ActionExecution>>(api, '/action-executions?limit=10', refresh);
  const registeredById = new Map((actions.value?.items ?? []).map(item => [item.id, item]));
  for (const [id, saved] of actionChanges) {
    if (saved === null) registeredById.delete(id);
    else if ((registeredById.get(id)?.version ?? 0) < saved.version) registeredById.set(id, saved);
  }
  const registered = [...registeredById.values()];
  const devices = panels.value ?? [];
  const form = {
    api, panels: devices.filter(panel => panel.state !== 'revoked'),
    onClose: () => setSelected(undefined),
    onSaved: (saved: RemoteAction) => {
      setActionChanges(previous => new Map(previous).set(saved.id, saved));
      setNotice(selected === 'new' || !selected || selected.version === saved.version ? 'Ação salva.' :
        'Ação atualizada. Publique e aplique uma nova revisão dos perfis que usam esta ação.');
      setSelected(undefined);
      reload();
    },
  };
  function remove(item: RemoteAction) {
    if (removal.busy || !window.confirm('Excluir a ação "' + item.name + '"? Os botões vinculados ficarão indisponíveis.')) return;
    setNotice('');
    void removal.perform(async () => {
      await api.write('DELETE', entityPath('/actions', item.id), undefined, '"' + item.version + '"');
      setActionChanges(previous => new Map(previous).set(item.id, null));
      setHistoryId(current => current === item.id ? undefined : current);
      reload();
    }, 'Ação excluída.');
  }
  function toggleAutomation(item: RemoteAction) {
    setNotice('');
    const visible = !item.showInAutomations;
    void automation.perform(async () => {
      await api.write('PUT', entityPath('/actions', item.id) + '/automation', visible, '"' + item.version + '"');
      reload();
    }, visible ? 'Atalho adicionado à tela Automações dos painéis autorizados.' : 'Atalho removido da tela Automações.');
  }
  function test(item: RemoteAction, targetState?: SwitchTarget) {
    const command = targetState ? '“' + targetLabels[targetState] + '” em ' : '';
    if (!window.confirm('Enviar ' + command + '“' + item.name + '” para o destino configurado agora?')) return;
    void testAction.perform(async () => {
      const job = await api.write<{executionId: string}>('POST', entityPath('/actions', item.id) + '/test',
        targetState ? {targetState} : {}, '"' + item.version + '"');
      setTestId(job.executionId);
      reload();
      document.getElementById('historico-acoes')?.scrollIntoView();
    });
  }
  return <div className="stack">
    {notice && <p className="notice success" role="status">{notice}</p>}
    <ErrorNotice error={actions.error ?? panels.error} />
    <ActionFeedback action={testAction} />
    <ActionFeedback action={removal} />
    <ActionFeedback action={automation} />
    <div className="actions"><button type="button" className="primary" disabled={Boolean(selected) || removal.busy} onClick={() => {
      setNotice(''); setSelected('new');
    }}>Nova ação</button></div>
    {selected === 'new' && <ActionForm {...form} />}
    {selected && selected !== 'new' && <EditAction key={selected.id} item={selected} {...form} />}
    {actions.pending && !actions.value && <Loading />}
    {actions.value && !registered.length && <Empty title="Nenhuma ação cadastrada">Cadastre uma ação para adicioná-la à tela Automações do ESP.</Empty>}
    {registered.map(item => <section className="panel detail stack" key={item.id}>
      <div className="panel-heading">
        <div><h2>{item.name}</h2><small>{kindNames[item.kind]} · {
          item.kind === 'home_assistant' ? homeAssistantModes[item.mode] : item.mode === 'switch' ? 'Ligar / desligar' : item.method
        } · {item.origin}</small></div>
        <div className="actions">
          <button type="button" disabled={Boolean(selected) || removal.busy || automation.busy || actions.pending ||
            (!item.showInAutomations && (!item.enabled || !item.allowedPanelIds.length))}
            onClick={() => toggleAutomation(item)}>{item.showInAutomations ? 'Remover de Automações' : 'Mostrar em Automações'}</button>
          <button type="button" aria-expanded={historyId === item.id} aria-controls={'historico-acao-' + item.id}
            onClick={() => setHistoryId(current => current === item.id ? undefined : item.id)}>Ver histórico</button>
          <button type="button" disabled={Boolean(selected) || removal.busy} onClick={() => { setNotice(''); setSelected(item); }}>Editar ação</button>
          <button type="button" className="danger" disabled={Boolean(selected) || removal.busy}
            onClick={() => remove(item)}>Excluir ação</button>
        </div>
      </div>
      <div className="actions">
        <StateBadge tone={item.enabled ? 'good' : 'muted'}>{item.enabled ? 'Habilitada' : 'Desabilitada'}</StateBadge>
        <small>{item.allowedPanelIds.length} {item.allowedPanelIds.length === 1 ? 'painel autorizado' : 'painéis autorizados'}</small>
        {item.showInAutomations && <small>{item.enabled && item.allowedPanelIds.length ?
          'Vinculada à tela Automações' : 'Atalho oculto até habilitar a ação e autorizar um painel'}</small>}
        {!item.showInAutomations && item.enabled && !item.allowedPanelIds.length &&
          <small>Autorize um painel em Editar ação para criar o atalho.</small>}
        {item.confirmationRequired && <small>Confirmação no painel</small>}
        {item.hasNotification && <small>Resposta falada</small>}
      </div>
      {item.mode === 'switch' && <p>{item.switchState ?
        'Último estado confirmado: ' + stateLabels[item.switchState.value] + ' · ' + formatDate(item.switchState.observedAt) :
        'Estado ainda não confirmado pelo destino.'}</p>}
      {item.enabled && <div className="actions">
        {item.mode === 'switch' ? <>
          <button type="button" disabled={testAction.busy} onClick={() => test(item, 'on')}>Testar ligar</button>
          <button type="button" disabled={testAction.busy} onClick={() => test(item, 'off')}>Testar desligar</button>
        </> : <button type="button" disabled={testAction.busy} onClick={() => test(item)}>Testar ação</button>}
      </div>}
      {historyId === item.id && <ActionHistory {...{ api, refresh, item, devices, testId }} actions={registeredById}
        onClose={() => setHistoryId(undefined)} />}
    </section>)}
    <section className="panel detail stack" id="historico-acoes"><h2>Execuções recentes</h2>
      <ErrorNotice error={history.error} />
      {history.pending && !history.value && <Loading />}
      {history.value && <ExecutionList items={history.value.items} actions={registeredById} {...{ devices, testId }} />}
    </section>
  </div>;
}
