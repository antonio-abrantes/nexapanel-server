import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { ApiError, agentInventoryPath, type AdminApi, type AgentInventory, type Device, type Draft, type DraftRecord, type HttpSource, type Page, type RemoteAction, type SnapshotRef, type WidgetKind } from './api';
import { limits, makePage, makeWidget, models, moveItem, navigationLabels, newId, snapshotProblem,
  supportsWidget, targetLimit, widgetCaption, widgetLabels, type Model } from './editor-model';
import { PanelPreview } from './panel-preview';
import { ActionFeedback, useAction, useResource } from './shared';
import { NumberField, TextField, WidgetInspector } from './widget-inspector';

function OrderButtons({ label, index, length, move }: { label: string; index: number; length: number; move: (delta: number) => void }) {
  return <div className="actions editor-order">
    <button type="button" disabled={index <= 0} onClick={() => move(-1)} aria-label={'Mover ' + label + ' para cima'}>↑</button>
    <button type="button" disabled={index < 0 || index >= length - 1} onClick={() => move(1)} aria-label={'Mover ' + label + ' para baixo'}>↓</button>
  </div>;
}

function NavigationFields({ draft, onChange }: { draft: Draft; onChange: (value: Draft['navigation']) => void }) {
  const { navigation } = draft;
  return <details className="editor-navigation">
    <summary>Navegação do perfil</summary>
    <div className="two-columns">
      <label>Modo<select value={navigation.mode} onChange={event =>
        onChange({ ...navigation, mode: event.target.value as Draft['navigation']['mode'] })}>
        {Object.entries(navigationLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
      </select></label>
      <label>Página inicial<select value={navigation.homePageId ?? ''} onChange={event =>
        onChange({ ...navigation, homePageId: event.target.value || undefined })}>
        <option value="">Primeira página</option>
        {draft.pages.map(item => <option key={item.id} value={item.id}>{item.title}</option>)}
      </select></label>
      {navigation.mode !== 'manual' && <NumberField label="Intervalo entre páginas (s)"
        min={3} max={3600} step="any" value={navigation.pageIntervalMs / 1000}
        onChange={value => onChange({ ...navigation, pageIntervalMs: Math.round(value * 1000) })} />}
      {navigation.mode === 'hybrid' && <NumberField label="Retomar após inatividade (s)"
        min={0} max={3600} step="any" value={navigation.idleResumeMs / 1000}
        onChange={value => onChange({ ...navigation, idleResumeMs: Math.round(value * 1000) })} />}
    </div>
    <small>Quando o painel mantém as telas de fábrica, Início e modo de navegação seguem os controles do painel.</small>
  </details>;
}

function duplicatePage(page: Page): Page {
  const id = newId();
  const suffix = ' (cópia)';
  const encoder = new TextEncoder();
  const characters = Array.from(page.title);
  while (encoder.encode(characters.join('') + suffix).length > limits.fieldUtf8Bytes) characters.pop();
  return { id, title: characters.join('') + suffix, widgets: page.widgets.map(item => ({
    ...item, id: newId(),
    ...(item.kind === 'button' && item.props.targetPageId === page.id ? { props: { ...item.props, targetPageId: id } } : {}),
  } as Page['widgets'][number])) };
}

export function DraftEditor({ path, profileId, record, api, refresh, reload, targets, computers, sources, actions, onPublished, onDirty }: {
  path: string; profileId: string; record: DraftRecord; api: AdminApi; refresh: number; reload: () => void;
  targets: Device[]; computers: Device[]; sources: HttpSource[]; actions: RemoteAction[];
  onPublished: (revision: number) => void; onDirty: (dirty: boolean) => void;
}) {
  const [edit, setEdit] = useState<DraftRecord>();
  const [saved, setSaved] = useState<DraftRecord>();
  const [pageId, setPageId] = useState('');
  const [widgetId, setWidgetId] = useState('');
  const [model, setModel] = useState<Model>('empty');
  const [modelComputer, setModelComputer] = useState('');
  const modelInventory = useResource<AgentInventory>(api,
    model === 'computer' && modelComputer ? agentInventoryPath(modelComputer) : null, refresh);
  const [widgetKind, setWidgetKind] = useState<WidgetKind>('text');
  const action = useAction();
  const current = saved && saved.editVersion > record.editVersion ? saved : record;
  const draft = edit?.draft ?? current.draft;
  const page = draft.pages.find(item => item.id === pageId) ?? draft.pages[0];
  const item = page.widgets.find(widget => widget.id === widgetId);
  const pageIndex = draft.pages.indexOf(page);
  const widgetIndex = item ? page.widgets.indexOf(item) : -1;
  const totalWidgets = draft.pages.reduce((total, item) => total + item.widgets.length, 0);
  const maxPages = targetLimit(targets, 'maxPages', limits.pages);
  const maxPageWidgets = targetLimit(targets, 'maxWidgetsPerPage', limits.widgetsPerPage);
  const maxWidgets = targetLimit(targets, 'maxWidgets', limits.widgetsTotal);
  const arc = targets.every(target => target.capabilities.progressArc === true);
  const check = snapshotProblem(draft, profileId, targets);
  const conflict = Boolean(edit && edit.editVersion !== current.editVersion);

  const dirty = Boolean(edit);
  useEffect(() => {
    onDirty(dirty);
    if (!dirty) return;
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ''; };
    window.addEventListener('beforeunload', warn);
    return () => {
      onDirty(false);
      window.removeEventListener('beforeunload', warn);
    };
  }, [dirty, onDirty]);

  const selectPage = useCallback((id: string) => {
    setPageId(id);
    setWidgetId('');
  }, []);
  function update(transform: (draft: Draft) => Draft) {
    setEdit(previous => {
      const base = previous ?? current;
      return { editVersion: base.editVersion, draft: transform(base.draft) };
    });
  }
  function updatePage(transform: (page: Page) => Page) {
    update(previous => ({ ...previous, pages: previous.pages.map(entry => entry.id === page.id ? transform(entry) : entry) }));
  }
  function insertPage(next: Page) {
    if (draft.pages.length >= maxPages || next.widgets.length > maxPageWidgets ||
        totalWidgets + next.widgets.length > maxWidgets ||
        next.widgets.some(widget => !supportsWidget(targets, widget.kind))) return;
    update(previous => ({ ...previous, pages: [...previous.pages, next] }));
    selectPage(next.id);
  }
  function removePage() {
    if (draft.pages.length <= 1) return;
    if (!window.confirm('Remover "' + page.title + '" e seus widgets do rascunho?')) return;
    update(previous => ({
      ...previous,
      navigation: {
        ...previous.navigation,
        homePageId: previous.navigation.homePageId === page.id ? undefined : previous.navigation.homePageId,
      },
      pages: previous.pages.filter(entry => entry.id !== page.id).map(entry => ({
        ...entry, widgets: entry.widgets.map(widget => widget.kind === 'button' && widget.props.targetPageId === page.id
          ? { ...widget, props: { ...widget.props, targetPageId: undefined } } : widget),
      })),
    }));
    selectPage(draft.pages[pageIndex === 0 ? 1 : pageIndex - 1].id);
  }
  function insertWidget(next: Page['widgets'][number]) {
    if (page.widgets.length >= maxPageWidgets || totalWidgets >= maxWidgets || !supportsWidget(targets, next.kind)) return;
    updatePage(previous => ({ ...previous, widgets: [...previous.widgets, next] }));
    setWidgetId(next.id);
  }
  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!edit || conflict || check.error) return;
    void action.perform(async () => {
      try {
        const result = await api.write<DraftRecord>('PATCH', path + '/draft', edit.draft, '"' + edit.editVersion + '"');
        setSaved(result);
        setEdit(undefined);
      } catch (error) {
        if (error instanceof ApiError && error.status === 412) reload();
        throw error;
      }
      reload();
    }, 'Rascunho salvo.');
  }
  function publish() {
    if (edit || check.error) return;
    void action.perform(async () => {
      try {
        const published = await api.write<SnapshotRef>('POST', path + '/revisions', {}, '"' + current.editVersion + '"');
        onPublished(published.revision);
      } catch (error) {
        if (error instanceof ApiError && error.status === 412) reload();
        throw error;
      }
      reload();
    }, 'Revisão publicada. Selecione um painel no histórico para aplicá-la.');
  }
  const modelSize = ({ empty: 0, home4: 4, home6: 6, automation4: 4, automation6: 6, computer: 6, media: 1, clock: 1 })[model];
  const modelKinds: WidgetKind[] = model === 'computer' ? ['progress', 'core_strip', 'metric'] :
    model === 'empty' ? [] : model === 'media' || model === 'clock' ? [model] : ['button'];
  const canAddPage = draft.pages.length < maxPages;
  const canAddWidget = page.widgets.length < maxPageWidgets && totalWidgets < maxWidgets;
  return <div className="detail-section stack">
    <div className="panel-heading"><h3>Rascunho</h3><span className="muted">
      {edit ? 'Alterações sem salvar' : 'Versão de edição ' + current.editVersion}
    </span></div>
    <ActionFeedback action={action} />
    {conflict && <p className="notice error" role="alert">Outra sessão salvou uma versão mais recente. Suas alterações ficaram nesta aba.
      Salvar e publicar ficam disponíveis após abrir a versão mais recente.</p>}
    <form className="stack editor-form" onSubmit={save} noValidate>
      <fieldset className="stack" disabled={action.busy}>
        <div className="visual-editor">
          <div className="editor-sidebar editor-fields">
            <div className="panel-heading"><h4>Páginas</h4><small>{draft.pages.length}/{maxPages}</small></div>
            <div className="editor-list" aria-label="Páginas do rascunho">
              {draft.pages.map(entry => <button type="button" key={entry.id} aria-pressed={page.id === entry.id}
                onClick={() => selectPage(entry.id)}>{entry.title || 'Sem título'}</button>)}
            </div>
            <OrderButtons label="página" index={pageIndex} length={draft.pages.length}
              move={delta => update(previous => ({ ...previous, pages: moveItem(previous.pages, pageIndex, delta) }))} />
            <label>Modelo<select value={model} onChange={event => setModel(event.target.value as Model)}>
              {Object.entries(models).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
            </select></label>
            {(model === 'computer' || model === 'media') && <label>Computador para esta página
              <select value={modelComputer} onChange={event => setModelComputer(event.target.value)}>
                <option value="">Configurar depois</option>
                {computers.filter(entry => entry.state !== 'revoked').map(entry =>
                  <option key={entry.id} value={entry.id}>{entry.name}{entry.state === 'offline' ? ' · Offline' : ''}</option>)}
              </select>
            </label>}
            <button type="button" disabled={!canAddPage || modelSize > maxPageWidgets || totalWidgets + modelSize > maxWidgets ||
              modelKinds.some(kind => !supportsWidget(targets, kind)) || (modelInventory.pending && !modelInventory.value)}
              onClick={() => insertPage(makePage(model, draft.pages, arc, modelComputer && (model === 'computer' || model === 'media') ?
                {id:modelComputer,readings:modelInventory.value?.items ?? []} : undefined))}>Adicionar página</button>
            <div className="panel-heading editor-divider"><h4>Widgets</h4><small>{page.widgets.length}/{maxPageWidgets}</small></div>
            <div className="editor-list" aria-label="Widgets da página">
              {page.widgets.map(widget => <button type="button" aria-pressed={widget.id === widgetId}
                key={widget.id} onClick={() => setWidgetId(widget.id)}>{widgetCaption(widget)}</button>)}
              {page.widgets.length === 0 && <small>Página sem widgets.</small>}
            </div>
            <OrderButtons label="widget" index={widgetIndex} length={page.widgets.length}
              move={delta => updatePage(previous => ({ ...previous, widgets: moveItem(previous.widgets, widgetIndex, delta) }))} />
            <label>Tipo de widget<select value={widgetKind} onChange={event => setWidgetKind(event.target.value as WidgetKind)}>
              {Object.entries(widgetLabels).map(([key, label]) => <option key={key} value={key}
                disabled={!supportsWidget(targets, key as WidgetKind)}>{label}</option>)}
            </select></label>
            <button type="button" disabled={!canAddWidget || !supportsWidget(targets, widgetKind)}
              onClick={() => insertWidget(makeWidget(widgetKind, page.widgets.length))}>Adicionar widget</button>
          </div>
          <div className="editor-canvas editor-fields">
            <TextField label="Título da página" value={page.title} onChange={title => updatePage(previous => ({ ...previous, title }))} />
            <PanelPreview {...{ draft }} pageId={page.id} onPage={selectPage} editing={{
              selected: widgetId, onSelect: setWidgetId,
              onMove: (id, rect) => updatePage(previous => ({ ...previous,
                widgets: previous.widgets.map(widget => widget.id === id ? { ...widget, rect } : widget),
              })),
            }} />
            <div className="actions">
              <button type="button" disabled={!canAddPage || totalWidgets + page.widgets.length > maxWidgets ||
                page.widgets.length > maxPageWidgets} onClick={() => insertPage(duplicatePage(page))}>Duplicar página</button>
              <button type="button" className="danger" disabled={draft.pages.length === 1} onClick={removePage}>Remover página</button>
            </div>
          </div>
          <div className="editor-side-properties editor-fields">
            {item ? <>
              <WidgetInspector key={item.id} {...{ item, api, refresh, computers, sources, actions, arc }} pages={draft.pages}
                onChange={next => updatePage(previous => ({ ...previous,
                  widgets: previous.widgets.map(widget => widget.id === next.id ? next : widget),
                }))} />
              <div className="actions">
                <button type="button" disabled={!canAddWidget || !supportsWidget(targets, item.kind)} onClick={() =>
                  insertWidget({ ...item, id: newId() })}>Duplicar widget</button>
                <button type="button" className="danger" onClick={() => {
                  updatePage(previous => ({ ...previous, widgets: previous.widgets.filter(widget => widget.id !== item.id) }));
                  setWidgetId('');
                }}>Remover widget</button>
              </div>
            </> : <p className="muted">Selecione um widget na lista ou na prévia para editar suas propriedades.</p>}
          </div>
        </div>
        <NavigationFields {...{ draft }} onChange={navigation => update(previous => ({ ...previous, navigation }))} />
      </fieldset>
      {check.error && <p className="notice error" role="status">{check.error}</p>}
      <div className="actions editor-save">
        <button className="primary" disabled={!edit || conflict || Boolean(check.error) || action.busy}>Salvar rascunho</button>
        {edit && <button type="button" disabled={action.busy} onClick={() => {
          if (!window.confirm('Descartar as alterações locais deste rascunho?')) return;
          setEdit(undefined);
          setWidgetId('');
          reload();
        }}>{conflict ? 'Descartar e abrir versão mais recente' : 'Descartar alterações'}</button>}
        <button type="button" onClick={publish} disabled={Boolean(edit) || Boolean(check.error) || action.busy}>Publicar revisão</button>
        <small>{totalWidgets}/{maxWidgets} widgets{check.bytes ? ' · ' + check.bytes.toLocaleString('pt-BR') + ' bytes' : ''}</small>
      </div>
    </form>
  </div>;
}
