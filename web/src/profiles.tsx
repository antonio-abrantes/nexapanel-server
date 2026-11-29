import { useState, type FormEvent } from 'react';
import { entityPath, listPath, type AdminApi, type Draft, type DraftRecord, type List, type Profile, type Published, type SnapshotRef } from './api';
import { ActionFeedback, Empty, ErrorNotice, Loading, Pager, useAction, useResource } from './shared';

type Props = { api: AdminApi; refresh: number; reload: () => void };
const navigationLabels = { manual: 'Manual', automatic: 'Automática', hybrid: 'Híbrida' };

function PageContents({ draft }: { draft: Draft }) {
  return <ul className="outline">
    {draft.pages.map(page => <li key={page.id}>
      <strong>{page.title}</strong>
      {page.widgets.length === 0 ? <p className="muted">Sem widgets</p> :
        <ul>{page.widgets.map(widget => <li key={widget.id}>{widget.kind} · <span className="mono">{widget.id}</span></li>)}</ul>}
    </li>)}
  </ul>;
}

function DraftEditor({ path, record, api, reload }: Pick<Props, 'api' | 'reload'> & { path: string; record: DraftRecord }) {
  const [edit, setEdit] = useState<DraftRecord>();
  const action = useAction();
  const draft = edit?.draft ?? record.draft;
  const conflict = edit && edit.editVersion !== record.editVersion;
  const maxPages = 16;
  const update = (next: Draft) => setEdit({ draft: next, editVersion: edit?.editVersion ?? record.editVersion });
  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!edit || conflict) return;
    void action.perform(async () => {
      await api.write('PATCH', path + '/draft', edit.draft, '"' + edit.editVersion + '"');
      setEdit(undefined);
      reload();
    }, 'Rascunho salvo.');
  }
  function publish() {
    if (edit) return;
    void action.perform(async () => {
      await api.write('POST', path + '/revisions', {}, '"' + record.editVersion + '"');
      reload();
    }, 'Revisão publicada.');
  }
  return <div className="detail-section stack">
    <div className="panel-heading"><h3>Rascunho</h3><span className="muted">Versão de edição {record.editVersion}</span></div>
    <ActionFeedback action={action} />
    {conflict && <p className="notice error" role="alert">Outra sessão atualizou este rascunho. Abra a versão mais recente antes de editar novamente.</p>}
    <form className="stack" onSubmit={save}>
      <fieldset className="stack" disabled={action.busy}>
        <div className="two-columns">
          <label>Navegação
            <select value={draft.navigation.mode} onChange={event => update({
              ...draft, navigation: { ...draft.navigation, mode: event.target.value as Draft['navigation']['mode'] },
            })}>
              {Object.entries(navigationLabels).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
            </select>
          </label>
          <label>Página inicial
            <select value={draft.navigation.homePageId ?? ''} onChange={event => update({
              ...draft, navigation: { ...draft.navigation, homePageId: event.target.value || undefined },
            })}>
              <option value="">Primeira página</option>
              {draft.pages.map(page => <option key={page.id} value={page.id}>{page.title}</option>)}
            </select>
          </label>
        </div>
        <div className="stack">
          {draft.pages.map((page, index) => <div className="page-row" key={page.id}>
            <label>Título da página {index + 1}
              <input value={page.title} maxLength={96} required onChange={event => update({
                ...draft, pages: draft.pages.map(item => item.id === page.id ? { ...item, title: event.target.value } : item),
              })} />
            </label>
            <span className="muted">{page.widgets.length} {page.widgets.length === 1 ? 'widget' : 'widgets'}</span>
            <button type="button" disabled={draft.pages.length === 1} onClick={() => {
              if (page.widgets.length && !window.confirm('Remover “' + page.title + '” e seus widgets do rascunho?')) return;
              update({
                ...draft, pages: draft.pages.filter(item => item.id !== page.id),
                navigation: { ...draft.navigation, homePageId: draft.navigation.homePageId === page.id ? undefined : draft.navigation.homePageId },
              });
            }} aria-label={'Remover página ' + page.title}>Remover</button>
          </div>)}
          <button type="button" disabled={draft.pages.length >= maxPages} onClick={() => update({
            ...draft, pages: [...draft.pages, { id: crypto.randomUUID(), title: 'Nova página', widgets: [] }],
          })}>Adicionar página</button>
        </div>
      </fieldset>
      <div className="actions">
        <button className="primary" disabled={!edit || Boolean(conflict) || action.busy}>Salvar rascunho</button>
        {edit && <button type="button" disabled={action.busy} onClick={() => setEdit(undefined)}>
          {conflict ? 'Abrir versão mais recente' : 'Descartar alterações'}
        </button>}
        <button type="button" onClick={publish} disabled={Boolean(edit) || action.busy}>Publicar revisão</button>
      </div>
    </form>
    <details><summary>Conteúdo do rascunho</summary><PageContents draft={draft} /></details>
  </div>;
}

function RevisionList({ path, api, refresh }: Pick<Props, 'api' | 'refresh'> & { path: string }) {
  const [offset, setOffset] = useState(0);
  const [selected, setSelected] = useState<number>();
  const revisions = useResource<List<SnapshotRef>>(api, listPath(path + '/revisions', offset), refresh);
  const detail = useResource<Published>(api, selected ? path + '/revisions/' + selected : null, 0);
  return <div className="detail-section stack">
    <h3>Revisões publicadas</h3>
    <ErrorNotice error={revisions.error} />
    {revisions.pending && !revisions.value && <Loading />}
    {revisions.value && <>
      {revisions.value.total === 0 ? <p className="muted">O perfil ainda não tem revisões publicadas.</p>
        : <div className="actions">{revisions.value.items.map(item => <button type="button" key={item.revision}
          aria-pressed={selected === item.revision} onClick={() => setSelected(item.revision)}>Revisão {item.revision}</button>)}</div>}
      <Pager data={revisions.value} onChange={setOffset} />
    </>}
    {selected && <div className="inset">
      <div className="panel-heading"><h4>Revisão {selected}</h4><button type="button" onClick={() => setSelected(undefined)}>Fechar revisão</button></div>
      <ErrorNotice error={detail.error} />
      {detail.pending && <Loading />}
      {detail.value && <>
        <p className="muted">{detail.value.viewport.width} × {detail.value.viewport.height} · Navegação {navigationLabels[detail.value.navigation.mode]}</p>
        <PageContents draft={detail.value} />
      </>}
    </div>}
  </div>;
}

function ProfileDetails({ id, api, refresh, reload, onClose, onDelete }: Props & {
  id: string; onClose: () => void; onDelete: () => void;
}) {
  const path = entityPath('/profiles', id);
  const profile = useResource<Profile>(api, path, refresh);
  const draft = useResource<DraftRecord>(api, path + '/draft', refresh);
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
      {draft.pending && !draft.value && <Loading>Carregando rascunho…</Loading>}
      {draft.value && <DraftEditor {...{ path, api, reload }} record={draft.value} />}
      <RevisionList {...{ path, api, refresh }} />
    </>}
  </section>;
}

export function Profiles({ api, refresh, reload }: Props) {
  const [offset, setOffset] = useState(0);
  const [selected, setSelected] = useState('');
  const list = useResource<List<Profile>>(api, listPath('/profiles', offset), refresh);
  const action = useAction();
  function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const name = String(new FormData(form).get('name')).trim();
    if (!name) return;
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
            <button type="button" className="link-button" aria-pressed={selected === item.id} onClick={() => setSelected(item.id)}>{item.name}</button>
          </li>)}
        </ul> : <Empty title="Nenhum perfil nesta lista">Crie um perfil para configurar as páginas do painel.</Empty>}
        <Pager data={list.value} onChange={setOffset} />
      </>}
    </section>
    {selected && <ProfileDetails key={selected} id={selected} {...{ api, refresh, reload }}
      onClose={() => setSelected('')} onDelete={() => { setSelected(''); setOffset(0); }} />}
  </div>;
}
