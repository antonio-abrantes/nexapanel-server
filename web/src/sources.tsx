import { useEffect, useState, type FormEvent } from 'react';
import { entityPath, sourceMetricKey, type AdminApi, type HttpSource, type SourceField, type SourceReading,
  type SourceSettings, type SourceType, type SourceUnit } from './api';
import { ActionFeedback, ErrorNotice, formatDate, Loading, StateBadge, useAction, useResource } from './shared';
import { SourceJsonPreview, type JsonValue } from './source-json-preview';
import { convertSourceValue, valueAtPath } from '../../src/source-field';

const errors: Record<string,string> = {
  timeout:'A consulta excedeu o tempo limite.', json_invalid:'A resposta não contém JSON válido.',
  unauthorized:'O serviço recusou a autenticação.', response_limit:'A resposta excedeu 256 KiB.',
  redirect_blocked:'O serviço redirecionou a consulta. Informe a URL final.',
  destination_blocked:'O endereço não está autorizado pela política de rede.',
  dns_error:'Não foi possível resolver o nome do servidor.', network_error:'Não foi possível conectar ao serviço.',
  http_error:'O serviço retornou um erro HTTP.',
};
export const sourceQuality = {
  fresh:{label:'Atual',tone:'good'},
  stale:{label:'Desatualizada',tone:'warn'},
  unavailable:{label:'Indisponível',tone:'muted'},
} as const;
const units: Record<SourceType,SourceUnit[]> = {number:['°C','%','B','W'],text:['text'],boolean:['bool']};
const labels = {number:'Número',text:'Texto',boolean:'Verdadeiro ou falso'};
const initialField: SourceField = {key:'valor',label:'Valor',path:'',type:'number',unit:'°C',scale:1};
const defaults: SourceSettings = {name:'',enabled:true,intervalMs:30000,ttlMs:90000,timeoutMs:5000,fields:[initialField]};
type RequestTest = { error:null; json:JsonValue } | { error:string; json?:never };
type EditableSource = HttpSource & {url:string | null};
const expectedValue = {number:'um número',text:'um texto',boolean:'verdadeiro ou falso'};

function mappingIssue(field: SourceField, json: JsonValue | undefined) {
  if (json === undefined || !field.path.trim()) return '';
  const value = valueAtPath(json,field.path);
  if (value === undefined) return 'O caminho selecionado não aparece nesta resposta.';
  if (value === null) return 'O campo selecionado está nulo nesta resposta.';
  if (value === '[Oculto]' || value === '[Limite de profundidade]') return 'O valor deste campo está oculto na prévia.';
  if (convertSourceValue(value,field.type,field.scale) !== null) return '';
  const kind = typeof value === 'string' ? 'texto' : typeof value === 'boolean' ? 'um valor lógico' :
    typeof value === 'number' ? 'um número' : 'um objeto ou lista';
  return 'Este caminho retorna '+kind+'. A métrica espera '+expectedValue[field.type]+'.';
}

export function Reading({ fields, reading }: { fields: SourceField[]; reading: SourceReading | null }) {
  if (!reading) return <p className="muted">Aguardando a primeira consulta.</p>;
  return <div className="stack">
    <small>Última tentativa {formatDate(reading.checkedAt)}</small>
    {reading.error && <p className="notice error">{errors[reading.error] ?? 'Não foi possível concluir a consulta.'}</p>}
    <ul className="rows">
      {fields.map(field => {
        const value = reading.values.find(entry => entry.key === sourceMetricKey(field));
        const state = sourceQuality[value?.quality ?? 'unavailable'];
        const show = value?.value !== null && value?.value !== undefined;
        const unit = field.type === 'number' ? ' ' + field.unit : '';
        return <li className="actions space-between" key={field.key}>
          <strong>{field.label}</strong>
          <span>{show ? (typeof value.value === 'boolean' ? value.value ? 'Verdadeiro' : 'Falso' : String(value.value)) + unit : '—'}</span>
          <StateBadge tone={state.tone}>{state.label}</StateBadge>
          {value?.reason === 'invalid_input' && <small>Confira <code>{field.path}</code>. A métrica espera {expectedValue[field.type]}.</small>}
        </li>;
      })}
    </ul>
  </div>;
}

type FormProps = { api: AdminApi; onSaved: (id: string) => void; onClose: () => void };

function SourceForm({ api, source, onSaved, onClose }: FormProps & { source?: EditableSource }) {
  const [settings,setSettings] = useState<SourceSettings>(source ?? defaults);
  const [version] = useState(source?.version);
  const [url,setUrl] = useState(source?.url ?? '');
  const [replaceHeaders,setReplaceHeaders] = useState(false);
  const [headers,setHeaders] = useState<{name:string;value:string}[]>([]);
  const [result,setResult] = useState<RequestTest>();
  const [metricIndex,setMetricIndex] = useState(0);
  const [pickedPath,setPickedPath] = useState('');
  const action = useAction();
  const test = useAction();
  const busy = action.busy || test.busy;
  const request = { ...(url.trim() ? {url:url.trim()} : {}), ...(replaceHeaders ? {headers} : {}) };
  const targetIndex = Math.min(metricIndex,settings.fields.length-1);
  const target = settings.fields[targetIndex];
  const json = result?.error === null ? result.json : undefined;
  useEffect(() => {
    setResult(undefined);
    setPickedPath('');
  }, [url, headers, replaceHeaders, settings.timeoutMs]);
  const setNumber = (key: 'intervalMs' | 'ttlMs' | 'timeoutMs', value: string) =>
    setSettings(old => ({...old,[key]:Math.round(Number(value)*1000)}));
  const patchField = (index: number, patch: Partial<SourceField>) =>
    setSettings(old => ({...old,fields:old.fields.map((field,i) => i === index ? {...field,...patch} : field)}));
  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const {name,enabled,intervalMs,ttlMs,timeoutMs,fields} = settings;
    const body = {
      name,enabled,intervalMs,ttlMs,timeoutMs,
      fields:fields.map(field => ({...field,scale:field.type === 'number' ? field.scale : undefined})),
      ...request,
    };
    void action.perform(async () => {
      const result = source
        ? await api.write<HttpSource>('PUT',entityPath('/sources',source.id),body,'"'+version+'"')
        : await api.write<HttpSource>('POST','/sources',body);
      onSaved(result.id);
    });
  }
  function testRequest() {
    setPickedPath('');
    setResult(undefined);
    void test.perform(async () => {
      setResult(await api.write<RequestTest>('POST','/sources/test',{
        ...request,timeoutMs:settings.timeoutMs,
        ...(source ? {sourceId:source.id,version} : {}),
      }));
    });
  }
  return <form className="panel detail stack" onSubmit={save}>
    <div className="panel-heading"><h2>{source ? 'Editar fonte' : 'Nova fonte HTTP'}</h2>
      <button type="button" onClick={onClose} disabled={busy}>Cancelar</button></div>
    <ActionFeedback action={action} />
    <fieldset className="stack" disabled={busy}>
      <label>Nome<input required maxLength={64} value={settings.name}
        onChange={e => setSettings(old => ({...old,name:e.target.value}))} /></label>
      <label>URL para consulta GET<input type="url" autoComplete="off" required={source?.url !== null} value={url} maxLength={2048}
        placeholder={source ? source.endpoint : 'https://…'} onChange={e => setUrl(e.target.value)} /></label>
      {source?.url === null && <small>A URL salva contém credenciais. Preencha o campo para substituir o destino.</small>}
      {source?.hasHeaders && <small>Ao trocar a URL, informe novamente os cabeçalhos necessários.</small>}
      <div className="source-timing">
        <label>Intervalo (s)<input type="number" required min={2} max={3600} step={0.001} value={settings.intervalMs/1000}
          onChange={e => setNumber('intervalMs',e.target.value)} /></label>
        <label>Validade da leitura (s)<input type="number" required min={1} max={3600} step={0.001} value={settings.ttlMs/1000}
          onChange={e => setNumber('ttlMs',e.target.value)} /></label>
        <label>Tempo limite (s)<input type="number" required min={1} max={5} step={0.001} value={settings.timeoutMs/1000}
          onChange={e => setNumber('timeoutMs',e.target.value)} /></label>
      </div>
      <label className="editor-check"><input type="checkbox" checked={settings.enabled}
        onChange={e => setSettings(old => ({...old,enabled:e.target.checked}))} /> Coleta automática</label>
      <details>
        <summary>Cabeçalhos privados</summary>
        <div className="stack source-options">
          <small>{source?.hasHeaders ? 'Há cabeçalhos salvos para esta fonte.' : 'Use cabeçalhos quando a API exigir autenticação.'}</small>
          <label className="editor-check"><input type="checkbox" checked={replaceHeaders}
            onChange={e => setReplaceHeaders(e.target.checked)} />{source ? 'Substituir os cabeçalhos salvos' : 'Adicionar cabeçalhos'}</label>
          {replaceHeaders && <>
            {headers.map((header,index) => <div key={index} className="two-columns">
              <label>Nome<input required maxLength={64} value={header.name} placeholder="Authorization"
                onChange={e => setHeaders(old => old.map((entry,i) => i === index ? {...entry,name:e.target.value} : entry))} /></label>
              <label>Valor<input type="password" autoComplete="new-password" required maxLength={2048} value={header.value}
                onChange={e => setHeaders(old => old.map((entry,i) => i === index ? {...entry,value:e.target.value} : entry))} /></label>
            </div>)}
            <div className="actions">
              <button type="button" disabled={headers.length >= 8} onClick={() => setHeaders([...headers,{name:'',value:''}])}>Adicionar cabeçalho</button>
              {headers.length > 0 && <button type="button" onClick={() => setHeaders(headers.slice(0,-1))}>Remover último</button>}
            </div>
            {source && headers.length === 0 && <small>Salvar esta lista vazia remove os cabeçalhos anteriores.</small>}
          </>}
        </div>
      </details>
      <section className="stack detail-section" aria-label="Teste da requisição">
        <div className="actions">
          <button type="button" disabled={(!source && !url.trim()) || settings.timeoutMs < 1000 || settings.timeoutMs > 5000}
            onClick={testRequest}>{test.busy ? 'Consultando…' : 'Testar requisição'}</button>
        </div>
        <ActionFeedback action={test} />
        {result && (json !== undefined ? <>
          {settings.fields.length > 1 && <label>Preencher caminho da métrica
            <select value={targetIndex} onChange={e => {setMetricIndex(Number(e.target.value));setPickedPath('');}}>
              {settings.fields.map((field,index) => <option key={index} value={index}>
                {field.label.trim() || field.key.trim() || 'Métrica '+(index+1)}
              </option>)}
            </select>
          </label>}
          <small>Para esta métrica, selecione um campo que retorne {expectedValue[target.type]}.</small>
          <SourceJsonPreview json={json} type={target.type} scale={target.scale} onPick={path => {
            patchField(targetIndex,{path});
            setPickedPath(path);
          }} />
          {pickedPath && <small role="status">Caminho preenchido <code>{pickedPath}</code></small>}
        </> : <p className="notice error" role="alert">{errors[result.error ?? ''] ?? 'Não foi possível concluir a consulta.'}</p>)}
      </section>
      <div className="stack">
        <h3>Métricas</h3>
        <small>Use o caminho no JSON, como <code>current.temperature_2m</code> ou <code>items.0.valor</code>.</small>
        {settings.fields.map((field,index) => {
          const issue = mappingIssue(field,json);
          return <div className="inset source-field" key={index}>
            <div className="two-columns">
              <label>Nome da métrica<input required maxLength={64} value={field.label} onChange={e => patchField(index,{label:e.target.value})} /></label>
              <label>Identificador<input required pattern="[a-z][a-z0-9_\-]*" maxLength={48} value={field.key}
                onChange={e => patchField(index,{key:e.target.value})} /></label>
            </div>
            <label>Caminho no JSON<input required maxLength={160} value={field.path} aria-invalid={Boolean(issue)}
              aria-describedby={issue ? 'source-field-issue-'+index : undefined} onChange={e => patchField(index,{path:e.target.value})} />
              {issue && <small id={'source-field-issue-'+index} className="source-field-issue">{issue}</small>}
            </label>
            <div className="source-timing">
              <label>Tipo<select value={field.type} onChange={e => {
                const type = e.target.value as SourceType;
                patchField(index,{type,unit:units[type][0]});
              }}>{Object.entries(labels).map(([type,label]) => <option key={type} value={type}>{label}</option>)}</select></label>
              {field.type === 'number' && <>
                <label>Unidade<select value={field.unit} onChange={e => patchField(index,{unit:e.target.value as SourceUnit})}>
                  {units.number.map(unit => <option key={unit}>{unit}</option>)}</select></label>
                <label>Multiplicador<input type="number" step="any" min={-1000000000} max={1000000000}
                  value={field.scale ?? 1} onChange={e => patchField(index,{scale:e.target.value === '' ? undefined : Number(e.target.value)})} /></label>
              </>}
            </div>
            {settings.fields.length > 1 && <button type="button" onClick={() => setSettings(old => ({
              ...old,fields:old.fields.filter((_,i) => i !== index),
            }))}>Remover métrica</button>}
          </div>;
        })}
        <button type="button" disabled={settings.fields.length >= 12} onClick={() => setSettings(old => {
          const keys = new Set(old.fields.map(field => field.key));
          let number = 2;
          while (keys.has('valor-'+number)) number++;
          return {...old,fields:[...old.fields,{...initialField,key:'valor-'+number,label:'Valor '+number}]};
        })}>Adicionar métrica</button>
      </div>
    </fieldset>
    <div className="actions"><button className="primary" disabled={busy}>Salvar fonte</button></div>
  </form>;
}

function EditSource({ id, api, onClose, onSaved }: FormProps & { id: string }) {
  const source = useResource<EditableSource>(api,entityPath('/sources',id),0);
  if (source.value) return <SourceForm {...{api,onClose,onSaved}} source={source.value} />;
  return <section className="panel detail stack">
    <div className="panel-heading"><h2>Editar fonte</h2><button type="button" onClick={onClose}>Cancelar</button></div>
    <ErrorNotice error={source.error} />
    {source.pending && <Loading>Carregando fonte…</Loading>}
  </section>;
}

export function Sources({ api, refresh, reload }: { api: AdminApi; refresh: number; reload: () => void }) {
  const [selected,setSelected] = useState<string>();
  const [edit,setEdit] = useState(false);
  const [poll,setPoll] = useState(0);
  const data = useResource<{items:HttpSource[]}>(api,'/sources',refresh + poll);
  const source = data.value?.items.find(item => item.id === selected);
  const action = useAction();
  useEffect(() => {
    const timer = window.setInterval(() => setPoll(value => value + 1),3000);
    return () => window.clearInterval(timer);
  },[]);
  if (edit) {
    const form = {api,onClose:() => setEdit(false),onSaved:(id: string) => {setSelected(id);setEdit(false);reload();}};
    return selected ? <EditSource key={selected} id={selected} {...form} /> : <SourceForm {...form} />;
  }
  return <div className="stack">
    <div className="actions"><button type="button" className="primary" onClick={() => {setSelected(undefined);setEdit(true);}}>Nova fonte HTTP</button></div>
    <ErrorNotice error={data.error} />
    {!data.value && data.pending && <Loading />}
    {data.value?.items.length === 0 && <p className="muted">Cadastre uma fonte para usar suas métricas no editor de perfis.</p>}
    {Boolean(data.value?.items.length) && <ul className="rows panel">
      {data.value?.items.map(item => <li key={item.id} className="actions space-between">
        <button type="button" className="link-button" aria-pressed={selected === item.id}
          onClick={() => setSelected(item.id)}>{item.name}</button>
        <small>{item.enabled ? 'Coleta automática' : 'Pausada'}</small>
      </li>)}
    </ul>}
    {source && <section className="panel detail stack" aria-label="Detalhes da fonte">
      <div className="panel-heading"><div><h2>{source.name}</h2><small>{source.endpoint}</small></div>
        <div className="actions">
          <button type="button" disabled={action.busy} onClick={() => void action.perform(async () => {
            await api.write('POST',entityPath('/sources',source.id)+'/check',{});
            reload();
          })}>Consultar agora</button>
          <button type="button" disabled={action.busy} onClick={() => setEdit(true)}>Editar</button>
          <button type="button" className="danger" disabled={action.busy} onClick={() => {
            if (window.confirm('Excluir a fonte "'+source.name+'"? Os widgets vinculados ficam sem dados.')) {
              void action.perform(async () => {await api.write('DELETE',entityPath('/sources',source.id));setSelected(undefined);reload();});
            }
          }}>Excluir fonte</button>
        </div></div>
      <ActionFeedback action={action} />
      <Reading fields={source.fields} reading={source.reading} />
    </section>}
  </div>;
}
