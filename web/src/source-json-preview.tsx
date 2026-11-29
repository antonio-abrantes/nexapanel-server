import { useState, type ReactNode } from 'react';
import { convertSourceValue, type SourceFieldType } from '../../src/source-field';

export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

type NodeProps = {
  name?: string;
  value: JsonValue;
  segments: string[];
  type: SourceFieldType;
  scale?: number;
  onPick: (path: string) => void;
};
const pageSize = 50;

function JsonNode({ name, value, segments, type, scale, onPick }: NodeProps) {
  const prefix = name === undefined ? null : <><span className="json-key">{JSON.stringify(name)}</span>{': '}</>;
  if (value !== null && typeof value === 'object') {
    return <JsonBranch {...{ prefix,value,segments,type,scale,onPick }} />;
  }
  const path = segments.join('.');
  const selectable = path.length > 0 && path.length <= 160 && segments.length <= 12 &&
    segments.every(segment => /^[A-Za-z0-9_-]+$/.test(segment)) &&
    value !== '[Oculto]' && value !== '[Limite de profundidade]' && convertSourceValue(value,type,scale) !== null;
  return <div className="json-leaf">
    <code>{prefix}<span className={'json-value json-' + (value === null ? 'null' : typeof value)}>{JSON.stringify(value)}</span></code>
    {selectable && <button type="button" onClick={() => onPick(path)} aria-label={'Usar caminho ' + path}>Usar caminho</button>}
  </div>;
}

function JsonBranch({ prefix, value, segments, type, scale, onPick }: {
  prefix: ReactNode; value: JsonValue[] | { [key: string]: JsonValue }; segments: string[];
  type: SourceFieldType; scale?: number;
  onPick: (path: string) => void;
}) {
  const [open,setOpen] = useState(segments.length === 0);
  const [page,setPage] = useState(0);
  const entries = open ? Object.entries(value) : [];
  const array = Array.isArray(value);
  const size = array ? value.length : open ? entries.length : Object.keys(value).length;
  const start = page * pageSize;
  return <details open={open} onToggle={event => setOpen(event.currentTarget.open)}>
    <summary><code>{prefix}{array ? '[' : '{'}</code> <small>{size} {array ? 'itens' : 'campos'}</small> <code>{array ? ']' : '}'}</code></summary>
    {open && size > 0 && <div className="json-children">
      {entries.slice(start,start+pageSize).map(([key,entry]) => <JsonNode key={key} name={key} value={entry}
        segments={[...segments,key]} {...{type,scale,onPick}} />)}
      {size > pageSize && <div className="actions json-pages">
        <button type="button" disabled={!page} onClick={() => setPage(page-1)}>Anterior</button>
        <small>{start+1}–{Math.min(start+pageSize,size)} de {size}</small>
        <button type="button" disabled={start+pageSize >= size} onClick={() => setPage(page+1)}>Próxima</button>
      </div>}
    </div>}
  </details>;
}

export function SourceJsonPreview({ json, type, scale, onPick }: {
  json: JsonValue; type: SourceFieldType; scale?: number; onPick: (path: string) => void;
}) {
  return <div className="json-preview" aria-label="Resposta JSON">
    <JsonNode value={json} segments={[]} {...{type,scale,onPick}} />
  </div>;
}
