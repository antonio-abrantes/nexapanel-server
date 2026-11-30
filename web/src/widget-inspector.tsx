import { useState, type ReactNode } from 'react';
import { catalog } from '../../contracts/v1/layout.mjs';
import { agentInventoryPath, sourceMetricKey, type AdminApi, type AgentInventory, type Binding, type Device, type HttpSource, type Page, type Rect, type RemoteAction, type Widget, type WidgetStyle } from './api';
import { contentEnd, fitRect, icons, metricBinding, metrics, pcControlLabels, viewport, widgetLabels } from './editor-model';
import { useResource } from './shared';
import { sourceQuality } from './sources';

const encoder = new TextEncoder();
export function TextField({ label, value, onChange, limit = 96, multiline = false }: {
  label: string; value: string; onChange: (value: string) => void; limit?: number; multiline?: boolean;
}) {
  const bytes = encoder.encode(value).length;
  const props = { value, maxLength: limit, onChange: (event: { target: { value: string } }) => onChange(event.target.value),
    'aria-invalid': bytes > limit || undefined };
  return <label>{label}
    {multiline ? <textarea {...props} rows={3} /> : <input {...props} />}
    {bytes > limit && <small className="field-error">{bytes} de {limit} bytes</small>}
  </label>;
}

export function NumberField({ label, value, min, max, onChange, step = 1 }: {
  label: string; value: number; min: number; max: number; onChange: (value: number) => void; step?: number | 'any';
}) {
  const [pending, setPending] = useState<string>();
  return <label>{label}<input type="number" min={min} max={max} step={step}
    value={pending ?? String(value)} aria-invalid={value < min || value > max || undefined}
    onChange={event => {
      setPending(event.target.value);
      if (Number.isFinite(event.target.valueAsNumber)) onChange(event.target.valueAsNumber);
    }} onBlur={() => setPending(undefined)} /></label>;
}

const roleLabels: Record<string, string> = {
  background: 'Fundo geral', surface: 'Superfície', pressed: 'Pressionado', text: 'Texto',
  muted: 'Suave', accent: 'Destaque', warning: 'Aviso', success: 'Sucesso', error: 'Erro', disabled: 'Indisponível',
};
function PaintField({ label, value, onChange }: {
  label: string; value?: string; onChange: (value: string | undefined) => void;
}) {
  const custom = value?.startsWith('#');
  return <div className="editor-field">
    <label>{label}<select value={custom ? 'custom' : value ?? ''} onChange={event => {
      const next = event.target.value;
      onChange(next === 'custom' ? '#78DAFF' : next || undefined);
    }}>
      <option value="">Padrão do widget</option>
      {Object.keys(catalog.theme.colors).map(role => <option key={role} value={role}>{roleLabels[role]}</option>)}
      <option value="custom">Cor personalizada</option>
    </select></label>
    {custom && <input type="color" aria-label={label + ' personalizada'} value={value}
      onChange={event => onChange(event.target.value)} />}
  </div>;
}

export function canBind(item: Widget) {
  return item.kind === 'metric' || item.kind === 'progress' || item.kind === 'core_strip' ||
    item.kind === 'media' || item.kind === 'status';
}

function BindingFields({ item, api, refresh, computers, sources, onChange }: {
  item: Widget; api: AdminApi; refresh: number; computers: Device[]; sources: HttpSource[]; onChange: (value?: Binding) => void;
}) {
  const compatible = (metric: {key: string; type: string}) => {
    switch (item.kind) {
      case 'progress': return metric.type === 'number';
      case 'core_strip': return metric.type === 'logical_load';
      case 'media': return metric.key === 'media.title';
      case 'status': return metric.type === 'text' || metric.type === 'boolean';
      default: return metric.type !== 'logical_load';
    }
  };
  const [source, setSource] = useState(item.binding?.sourceId ?? '');
  const [measurement, setMeasurement] = useState(item.binding?.metric ?? '');
  const sourceId = item.binding?.sourceId ?? source;
  const metricId = item.binding?.metric ?? measurement;
  const computer = computers.find(entry => entry.id === sourceId);
  const http = sources.find(entry => entry.id === sourceId);
  const inventory = useResource<AgentInventory>(api, computer && computer.state !== 'revoked' ?
    agentInventoryPath(computer.id) : null, refresh);
  function options(id: string) {
    const config = sources.find(entry => entry.id === id);
    return config ? config.fields.map(field => ({...field,key:sourceMetricKey(field)})).filter(compatible) :
      id ? metrics.filter(compatible) : [];
  }
  const available = options(sourceId);
  const metric = available.find(candidate => candidate.key === metricId);
  const origins = inventory.value?.items.filter(entry => entry.key === metricId && entry.origin.hardwareId) ?? [];
  const selectedOrigin = origins.findIndex(({origin}) => origin.hardwareId === item.binding?.hardwareId &&
    origin.sensorId === item.binding?.sensorId);
  const reading = http?.reading?.values.find(entry => entry.key === metricId);
  const active = computers.filter(entry => entry.state !== 'revoked');
  function choose(nextSource: string, nextMetric: string) {
    setSource(nextSource);
    setMeasurement(nextMetric);
    const candidates = nextSource === computer?.id ? inventory.value?.items.filter(entry => entry.key === nextMetric) : undefined;
    onChange(nextSource && nextMetric ? metricBinding(nextSource,nextMetric,candidates?.length === 1 ? candidates[0] : undefined) : undefined);
  }
  return <div className="editor-fields">
    <label>Fonte de dados
      <select value={sourceId} onChange={event => {
        const next = event.target.value;
        const choices = options(next);
        choose(next,choices.some(value => value.key === metricId) ? metricId : choices.length === 1 ? choices[0].key : '');
      }}>
        <option value="">Sem fonte</option>
        {sourceId && !active.some(entry => entry.id === sourceId) && !http && <option value={sourceId}>Fonte cadastrada no widget</option>}
        {item.kind !== 'core_strip' && item.kind !== 'media' && sources.length > 0 && <optgroup label="Fontes HTTP">
          {sources.map(entry => <option key={entry.id} value={entry.id}>{entry.name}{entry.enabled ? '' : ' · Pausada'}</option>)}
        </optgroup>}
        {active.length > 0 && <optgroup label="Computadores">
          {active.map(entry => <option key={entry.id} value={entry.id}>{entry.name}{entry.state === 'offline' ? ' · Offline' : ''}</option>)}
        </optgroup>}
      </select>
    </label>
    <label>Métrica
      <select value={metricId} onChange={event => choose(sourceId, event.target.value)}>
        <option value="">Selecione uma métrica</option>
        {metricId && !metric && <option value={metricId}>{metricId}</option>}
        {available.map(entry => <option value={entry.key} key={entry.key}>{entry.label}{entry.type === 'number' ? ' · ' + entry.unit : ''}</option>)}
      </select>
    </label>
    {!sourceId && active.length === 0 && sources.length === 0 && <small>Cadastre uma <a href="#fontes">fonte HTTP</a> ou pareie um computador.</small>}
    {http && metric && <small>{http.enabled ? sourceQuality[reading?.quality ?? 'unavailable'].label : 'Coleta pausada'}</small>}
    {item.binding && computer && 'capability' in (metric ?? {}) &&
      !computer.capabilities[(metric as { capability: string }).capability] && <small>O computador ainda não anunciou esta capacidade.</small>}
    {item.binding && origins.length > 0 && <label>{metricId.startsWith('disk.') ? 'Volume' : 'Hardware ou sensor'}
      <select value={selectedOrigin === -1 ? '' : String(selectedOrigin)} onChange={event => {
        onChange(metricBinding(sourceId,metricId,origins[Number(event.target.value)]));
      }}>
        <option value="" disabled>{item.binding.hardwareId ? 'Origem salva: ' + item.binding.hardwareId : 'Selecione uma origem'}</option>
        {origins.map(({origin,quality}, index) => <option key={JSON.stringify([origin.hardwareId,origin.sensorId])} value={index}>
          {[origin.hardwareId,origin.sensorId,origin.provider,quality === 'fresh' ? '' : 'Sem leitura'].filter(Boolean).join(' · ')}
        </option>)}
      </select>
    </label>}
    {item.binding && origins.length === 0 && metric && 'hardwareId' in metric && <TextField label={'scope' in metric && (metric.scope === 'gpu_adapter' || metric.scope === 'gpu_board') ? 'ID da GPU' : 'ID do hardware'}
      limit={64} value={item.binding.hardwareId ?? ''} onChange={value => onChange({ ...item.binding!, hardwareId: value || undefined })} />}
    {item.binding && origins.length === 0 && metric && 'sensorId' in metric && <TextField label="ID do sensor" limit={64}
      value={item.binding.sensorId ?? ''} onChange={value => onChange({ ...item.binding!, sensorId: value || undefined })} />}
  </div>;
}

export function WidgetInspector({ item, api, refresh, pages, computers, sources, actions, arc, onChange }: {
  item: Widget; api: AdminApi; refresh: number; pages: Page[]; computers: Device[]; sources: HttpSource[]; actions: RemoteAction[];
  arc: boolean; onChange: (next: Widget) => void;
}) {
  const { rect, style } = item;
  const switchAction = actions.some(action => action.id === item.actionId && action.mode === 'switch');
  function move(key: keyof Rect, value: number) {
    onChange({ ...item, rect: fitRect({ ...rect, [key]: Math.round(value) }) });
  }
  function paint(next: Partial<WidgetStyle>) {
    const value = { ...style, ...next };
    onChange({ ...item, style: Object.values(value).some(entry => entry !== undefined) ? value : undefined });
  }
  function properties(): ReactNode {
    switch (item.kind) {
      case 'text': return <>
        <TextField label="Texto" value={item.props.text} multiline
          onChange={text => onChange({ ...item, props: { ...item.props, text } })} />
        <label>Alinhamento<select value={item.props.align ?? 'left'} onChange={event =>
          onChange({ ...item, props: { ...item.props, align: event.target.value as typeof item.props.align } })}>
          <option value="left">Esquerda</option><option value="center">Centro</option><option value="right">Direita</option>
        </select></label>
      </>;
      case 'clock': return <>
        <label>Formato<select value={item.props.format ?? '24h'} onChange={event =>
          onChange({ ...item, props: { ...item.props, format: event.target.value === '12h' ? '12h' : '24h' } })}>
          <option value="24h">24 horas</option><option value="12h">12 horas</option>
        </select></label>
        <label className="editor-check"><input type="checkbox" checked={item.props.showDate ?? true}
          onChange={event => onChange({ ...item, props: { ...item.props, showDate: event.target.checked } })} /> Mostrar data</label>
      </>;
      default: return <>
        <TextField label="Rótulo" value={item.props.label ?? ''}
          onChange={label => onChange({ ...item, props: { ...item.props, label } } as Widget)} />
        {item.kind === 'button' && <>
          <label>Ícone<select value={item.props.icon ?? ''} onChange={event =>
            onChange({ ...item, props: { ...item.props, icon: event.target.value || undefined } })}>
            <option value="">Sem ícone</option>
            {Object.entries(icons).map(([value, label]) => <option value={value} key={value}>{label}</option>)}
          </select></label>
          <label>Página de destino<select value={item.props.targetPageId ?? ''} onChange={event => {
            const targetPageId = event.target.value || undefined;
            onChange({ ...item, ...(targetPageId ? { actionId: undefined } : {}), props: { ...item.props, targetPageId } });
          }}>
            <option value="">Sem atalho de página</option>
            {pages.map(page => <option key={page.id} value={page.id}>{page.title}</option>)}
          </select></label>
          <label>Ação remota<select value={item.actionId ?? ''} onChange={event => {
            const actionId = event.target.value || undefined;
            onChange({ ...item, actionId, props: { ...item.props, ...(actionId ? { targetPageId: undefined } : {}) } });
          }}>
            <option value="">Sem ação remota</option>
            {item.actionId && !actions.some(action => action.id === item.actionId) &&
              <option value={item.actionId} disabled>Ação indisponível</option>}
            {actions.filter(action => action.enabled || action.id === item.actionId).map(action =>
              <option key={action.id} value={action.id} disabled={!action.enabled}>
                {action.name}{action.mode === 'switch' ? ' · ligar / desligar' : ''}{action.enabled ? '' : ' (desabilitada)'}
              </option>)}
          </select></label>
          {switchAction && <small>O painel abre Ligar e Desligar e mostra o estado retornado pelo destino.</small>}
        </>}
        {(item.kind === 'metric' || item.kind === 'progress') && <div className="two-columns">
          <TextField label="Unidade" limit={24} value={item.props.unit ?? ''}
            onChange={unit => onChange({ ...item, props: { ...item.props, unit } })} />
          <NumberField label="Decimais" min={0} max={3} value={item.props.decimals ?? 0}
            onChange={decimals => onChange({ ...item, props: { ...item.props, decimals } })} />
        </div>}
        {item.kind === 'progress' && <>
          <label>Medidor<select value={item.props.variant ?? 'bar'} onChange={event => onChange({
            ...item, props: { ...item.props, variant: event.target.value === 'arc' ? 'arc' : 'bar' },
          })}>
            <option value="bar">Barra</option><option value="arc" disabled={!arc}>Arco</option>
          </select></label>
          <div className="two-columns">
            <NumberField label="Mínimo" value={item.props.min ?? 0} min={-1e9} max={1e9} step="any"
              onChange={min => onChange({ ...item, props: { ...item.props, min } })} />
            <NumberField label="Máximo" value={item.props.max ?? 100} min={-1e9} max={1e9} step="any"
              onChange={max => onChange({ ...item, props: { ...item.props, max } })} />
          </div>
        </>}
        {item.kind === 'core_strip' && <div className="two-columns">
          <NumberField label="Primeiro lógico" min={1} max={256} value={item.props.offset + 1}
            onChange={start => onChange({ ...item, props: { ...item.props, offset: start - 1 } })} />
          <NumberField label="Quantidade" min={1} max={32} value={item.props.count}
            onChange={count => onChange({ ...item, props: { ...item.props, count } })} />
        </div>}
        {item.kind === 'media' && <fieldset className="stack">
          <legend>Controles do player</legend>
          {Object.entries(pcControlLabels).map(([control,label]) => <label className="editor-check" key={control}>
            <input type="checkbox" checked={item.props.controls?.includes(control) ?? false} onChange={event => {
              const current = item.props.controls ?? [];
              const controls = event.target.checked ? [...current,control] : current.filter(value => value !== control);
              onChange({...item,props:{...item.props,controls}});
            }} /> {label}
          </label>)}
          <small>Os controles precisam de pelo menos 180 × 110 no painel e de permissão para o computador selecionado.</small>
        </fieldset>}
      </>;
    }
  }
  return <section className="editor-inspector editor-fields" aria-label="Propriedades do widget">
    <h4>{widgetLabels[item.kind]}</h4>
    {properties()}
    {canBind(item) && !switchAction && <details><summary>Fonte de dados</summary>
      <BindingFields {...{item,api,refresh,computers,sources}} onChange={binding => onChange({ ...item, binding })} />
    </details>}
    <details open><summary>Posição e tamanho</summary>
      <div className="two-columns">
        <NumberField label="X" value={rect.x} min={0} max={viewport.width - rect.width} onChange={value => move('x', value)} />
        <NumberField label="Y" value={rect.y} min={viewport.headerHeight} max={contentEnd - rect.height} onChange={value => move('y', value)} />
        <NumberField label="Largura" value={rect.width} min={1} max={viewport.width} onChange={value => move('width', value)} />
        <NumberField label="Altura" value={rect.height} min={1} max={viewport.contentHeight} onChange={value => move('height', value)} />
      </div>
    </details>
    <details><summary>Aparência</summary>
      <div className="editor-fields">
        <label>Tamanho da fonte<select value={style?.font ?? ''} onChange={event => paint({
          font: event.target.value as WidgetStyle['font'] || undefined,
        })}>
          <option value="">Padrão do widget</option><option value="small">Pequena</option>
          <option value="regular">Normal</option><option value="large">Grande</option>
        </select></label>
        <PaintField label="Cor do texto" value={style?.fg} onChange={fg => paint({ fg })} />
        <PaintField label="Cor do fundo" value={style?.bg} onChange={bg => paint({ bg })} />
      </div>
    </details>
  </section>;
}
