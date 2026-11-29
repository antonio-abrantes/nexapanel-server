import { useEffect, useRef, useState, type CSSProperties, type PointerEvent, type ReactNode } from 'react';
import { catalog } from '../../contracts/v1/layout.mjs';
import type { Draft, Rect, Widget } from './api';
import { fitRect, viewport, widgetCaption } from './editor-model';

const symbols: Record<string, string> = {
  home: '⌂', light: '☀', power: '⏻', play: '▶', pause: 'Ⅱ', next: '»', previous: '«',
  volume: '◖))', mute: '×', settings: '⚙', clock: '◷', computer: '▣', link: '↗',
};

function paint(value: string | undefined) {
  if (value === undefined) return undefined;
  if (/^#[a-f\d]{6}$/i.test(value)) return value;
  return catalog.theme.colors[value as keyof typeof catalog.theme.colors];
}

function appearance(item: Widget): CSSProperties {
  const pos = item.rect;
  return {
    top: (pos.y * 100 / viewport.height) + '%', left: (pos.x * 100 / viewport.width) + '%',
    width: (pos.width * 100 / viewport.width) + '%', height: (pos.height * 100 / viewport.height) + '%',
    color: paint(item.style?.fg),
    backgroundColor: paint(item.style?.bg) ?? (item.kind === 'text' ? 'transparent' : undefined),
    fontSize: ({ small: '3.75cqw', regular: '4.375cqw', large: '6.875cqw' } as const)[item.style?.font ?? 'regular'],
    ...(item.kind === 'text' ? { textAlign: item.props.align ?? 'left' } : {}),
  };
}

function face(item: Widget): ReactNode {
  switch (item.kind) {
    case 'text': return <span>{item.props.text}</span>;
    case 'clock': return <div className="preview-center">--:--<small>Aguardando hora</small></div>;
    case 'button': return <div className="preview-center">
      <span>{symbols[item.props.icon ?? ''] ? symbols[item.props.icon!] + ' ' : ''}{item.props.label}</span>
      {!item.props.targetPageId && !item.actionId && <small>Indisponível</small>}
    </div>;
    case 'progress': return item.props.variant === 'arc'
      ? <div className="preview-arc"><div aria-hidden="true" /><span>—</span><small>{item.props.label}</small></div>
      : <><small>{item.props.label}</small><span>—</span><div className="preview-bar" /></>;
    case 'core_strip': return <>
      <small>{item.props.label} · {item.props.offset + 1}–{item.props.offset + item.props.count} · Indisponível</small>
      <div className="preview-cores" aria-hidden="true">{Array.from({ length: Math.min(32, Math.max(0, item.props.count)) }, (_, i) => <i key={i} />)}</div>
    </>;
    default: return <><small>{item.props.label}</small><span className="preview-missing">Indisponível</span></>;
  }
}

type Editing = {
  selected: string; onSelect: (id: string) => void; onMove: (id: string, rect: Rect) => void;
};
type Drag = { id: string; x: number; y: number; rect: Rect; ratio: number; last: Rect };

export function PanelPreview({ draft, pageId, onPage, editing }: {
  draft: Draft; pageId: string; onPage: (id: string) => void; editing?: Editing;
}) {
  const canvas = useRef<HTMLDivElement>(null);
  const drag = useRef<Drag>(null);
  const [grid, setGrid] = useState(true);
  const [browse, setBrowse] = useState(false);
  const [lastInteraction, setLastInteraction] = useState(0);
  const { pages, navigation } = draft;
  const index = Math.max(0, pages.findIndex(page => page.id === pageId));
  const page = pages[index];
  const design = editing && !browse ? editing : undefined;

  useEffect(() => {
    if (!browse || navigation.mode === 'manual' || pages.length < 2) return;
    const idleLeft = navigation.mode === 'hybrid' ? navigation.idleResumeMs - (Date.now() - lastInteraction) : 0;
    const timer = window.setTimeout(() => onPage(pages[(index + 1) % pages.length].id),
      Math.max(3000, navigation.pageIntervalMs, idleLeft));
    return () => window.clearTimeout(timer);
  }, [browse, index, lastInteraction, navigation, onPage, pages]);

  function navigate(id: string) {
    setLastInteraction(Date.now());
    onPage(id);
  }

  function start(event: PointerEvent<HTMLButtonElement>, item: Widget) {
    if (!design || event.button !== 0) return;
    const width = canvas.current?.getBoundingClientRect().width;
    if (!width) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    drag.current = { id: item.id, rect: item.rect, x: event.clientX, y: event.clientY, ratio: viewport.width / width, last: item.rect };
    design.onSelect(item.id);
  }
  function move(event: PointerEvent<HTMLButtonElement>) {
    const origin = drag.current;
    if (!design || !origin) return;
    const x = origin.rect.x + Math.round((event.clientX - origin.x) * origin.ratio);
    const y = origin.rect.y + Math.round((event.clientY - origin.y) * origin.ratio);
    const next = fitRect({ ...origin.rect, x, y });
    if (origin.last.x === next.x && origin.last.y === next.y) return;
    origin.last = next;
    design.onMove(origin.id, next);
  }
  function step(delta: number) {
    navigate(pages[(index + delta + pages.length) % pages.length].id);
  }
  return <div className="preview-wrap">
    <div className="panel-heading">
      <strong>Prévia <small>320 × 240</small></strong>
      {editing && <div className="actions">
        <button type="button" aria-pressed={grid} disabled={browse} onClick={() => setGrid(!grid)}>Grade</button>
        <button type="button" aria-pressed={browse} onClick={() => {
          setLastInteraction(Date.now());
          setBrowse(!browse);
        }}>{browse ? 'Voltar à edição' : 'Testar navegação'}</button>
      </div>}
    </div>
    <div className="panel-preview" ref={canvas}>
      <div className="preview-header"><strong>{page.title}</strong><span>Prévia</span></div>
      {grid && design && <div className="preview-grid" aria-hidden="true" />}
      {page.widgets.map(item => {
        const className = 'preview-widget preview-' + item.kind + (item.style?.bg ? ' has-background' : '');
        const label = widgetCaption(item);
        if (design) return <button type="button" key={item.id} className={className} style={appearance(item)}
          aria-label={label} aria-pressed={design.selected === item.id} onClick={() => design.onSelect(item.id)}
          onPointerDown={event => start(event, item)} onPointerMove={move}
          onPointerUp={() => { drag.current = null; }} onLostPointerCapture={() => { drag.current = null; }}
          onPointerCancel={() => { drag.current = null; }} onKeyDown={event => {
            const shifts: Record<string, [number, number]> = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };
            const shift = shifts[event.key];
            if (!shift) return;
            event.preventDefault();
            const factor = event.shiftKey ? 8 : 1;
            design.onMove(item.id, fitRect({ ...item.rect, x: item.rect.x + shift[0] * factor, y: item.rect.y + shift[1] * factor }));
          }}>{face(item)}</button>;
        if (item.kind === 'button' && item.props.targetPageId) return <button type="button" key={item.id} className={className}
          style={appearance(item)} onClick={() => navigate(item.props.targetPageId!)}>{face(item)}</button>;
        return <div className={className} key={item.id} style={appearance(item)}>{face(item)}</div>;
      })}
      <div className="preview-nav">
        <button type="button" onClick={() => step(-1)} aria-label="Página anterior">‹</button>
        <button type="button" onClick={() => navigate(navigation.homePageId ?? pages[0].id)}>⌂ Início</button>
        <span>{({ manual: 'MANUAL', automatic: 'AUTO', hybrid: 'HÍBR.' })[navigation.mode]}</span>
        <span>Wi-Fi</span>
        <button type="button" onClick={() => step(1)} aria-label="Próxima página">›</button>
      </div>
    </div>
  </div>;
}
