import bundle from '../../contracts/v1/nexapanel.schema.json';
import { catalog, ContractViolation, snapshotBytes } from '../../contracts/v1/layout.mjs';
import { contractIssue } from '../../src/schema';
import type { AgentMetric, Binding, Device, Draft, Page, Rect, Widget, WidgetFor, WidgetKind, WidgetProps, WidgetStyle } from './api';

export const { viewport, limits } = catalog;
export const contentEnd = viewport.headerHeight + viewport.contentHeight;
export const widgetLabels: Record<WidgetKind, string> = {
  text: 'Texto', metric: 'Métrica', progress: 'Medidor', button: 'Botão local',
  status: 'Estado', media: 'Mídia', clock: 'Relógio', core_strip: 'Faixa da CPU',
};
export const metricLabels: Record<keyof typeof catalog.metrics, string> = {
  'cpu.total.percent': 'Uso total da CPU',
  'cpu.logical.load': 'Uso por processador lógico',
  'memory.used.percent': 'Uso de memória',
  'memory.used.bytes': 'Memória em uso',
  'memory.total.bytes': 'Memória total',
  'disk.used.bytes': 'Espaço usado no volume',
  'disk.total.bytes': 'Capacidade do volume',
  'gpu.total.percent': 'Uso da GPU',
  'cpu.package.temperature.celsius': 'Temperatura do pacote da CPU',
  'cpu.cores.average.temperature.celsius': 'Temperatura média dos núcleos da CPU',
  'gpu.temperature.celsius': 'Temperatura da GPU',
  'cpu.package.power.watts': 'Potência do pacote da CPU',
  'gpu.board.power.watts': 'Potência da placa de vídeo',
  'system.input.power.watts': 'Potência na entrada do sistema',
  'media.title': 'Título da mídia',
  'media.player': 'Player atual',
  'cpu.thermal.headroom.celsius': 'Margem até o limite térmico da CPU',
  'cpu.package.tjmax.celsius': 'Limite térmico da CPU',
  'media.playing': 'Estado da reprodução',
  'audio.volume.percent': 'Volume',
  'audio.mute': 'Áudio silenciado',
};
export const pcControlLabels = {
  'media.previous': 'Anterior',
  'media.playPause': 'Reproduzir ou pausar',
  'media.next': 'Próxima',
  'audio.setVolume': 'Ajustar volume',
  'audio.setMute': 'Silenciar ou reativar',
};
export const metrics = Object.entries(catalog.metrics).map(([key, metric]) => ({
  key, label: metricLabels[key as keyof typeof metricLabels], ...metric,
}));
export const icons = {
  home: 'Início', light: 'Luz', power: 'Energia', play: 'Reproduzir', pause: 'Pausar',
  next: 'Próximo', previous: 'Anterior', volume: 'Volume', mute: 'Mudo', settings: 'Ajustes',
  clock: 'Relógio', computer: 'Computador', link: 'Link',
};
export const navigationLabels = { manual: 'Manual', automatic: 'Automática', hybrid: 'Híbrida' };
export const models = {
  empty: 'Página em branco', home4: 'Início · 4 favoritos', home6: 'Início · 6 favoritos',
  automation4: 'Automações · 4 posições', automation6: 'Automações · 6 posições',
  computer: 'Computador · Monitor', media: 'Mídia', clock: 'Relógio',
} as const;
export type Model = keyof typeof models;

export function newId() {
  return Array.from(crypto.getRandomValues(new Uint8Array(12)), byte => byte.toString(16).padStart(2, '0')).join('');
}

function widget<K extends WidgetKind>(kind: K, x: number, y: number, width: number, height: number,
                                      props: WidgetProps[K], style?: WidgetStyle): WidgetFor<K> {
  return { id: newId(), kind, rect: { x, y, width, height }, props, ...(style ? { style } : {}) };
}

function slots(pages: Page[], count: number, home: boolean) {
  return Array.from({ length: count }, (_, index) => {
    const columns = count === 4 ? 2 : 3;
    const width = columns === 2 ? 148 : 96;
    const page = home ? pages[index] : undefined;
    return widget('button', 8 + (index % columns) * (width + 8), 32 + Math.floor(index / columns) * 84,
      width, 76, { label: page?.title || (home ? 'Favorito ' : 'Atalho ') + (index + 1),
        ...(page ? { targetPageId: page.id } : {}) });
  });
}

export function metricBinding(sourceId: string, metric: string, reading?: AgentMetric): Binding {
  return {sourceId,metric,hardwareId:reading?.origin.hardwareId,sensorId:reading?.origin.sensorId};
}

export function makePage(model: Model, pages: Page[], arc = true,
                         computer?: { id: string; readings: AgentMetric[] }): Page {
  let widgets: Widget[] = [];
  let title: string;
  switch (model) {
    case 'home4': case 'home6':
      title = 'Início';
      widgets = slots(pages, model === 'home4' ? 4 : 6, true);
      break;
    case 'automation4': case 'automation6':
      title = 'Automações';
      widgets = slots(pages, model === 'automation4' ? 4 : 6, false);
      break;
    case 'computer': {
      title = 'Monitor do PC';
      const readings = computer?.readings ?? [];
      const one = (key: string) => {
        const candidates = readings.filter(item => item.key === key && item.quality === 'fresh');
        return candidates.length === 1 ? candidates[0] : undefined;
      };
      const cpuKeys = ['cpu.total.percent','gpu.total.percent','memory.used.percent'];
      const gpu = one(cpuKeys[1]);
      const logical = one('cpu.logical.load');
      const cpuTemperature = one('cpu.package.temperature.celsius') ?? one('cpu.cores.average.temperature.celsius');
      const gpuTemperature = gpu
        ? readings.find(item => item.key === 'gpu.temperature.celsius' && item.quality === 'fresh' &&
          item.origin.hardwareId === gpu.origin.hardwareId)
        : one('gpu.temperature.celsius');
      const sensor = (reading?: AgentMetric) => computer && reading ? metricBinding(computer.id,reading.key,reading) : undefined;
      widgets = [
        ...['CPU', 'GPU', 'RAM'].map((label, index) => ({...widget('progress', 8 + index * 104, 28, 96, 76,
          { label, variant: arc ? 'arc' : 'bar', unit: '%', min: 0, max: 100 },
          { font: 'large', fg: ['#78DAFF', '#CCAAFF', '#79E8B8'][index] }),
          binding: computer && (index !== 1 || gpu) ? metricBinding(computer.id,cpuKeys[index],index === 1 ? gpu : undefined) : undefined,
        })),
        {...widget('core_strip', 8, 108, 304, 32, { label: 'CPU lógica', offset: 0, count: Math.min(logical?.logicalCount ?? 8,32) }),
          binding: computer ? metricBinding(computer.id,'cpu.logical.load') : undefined},
        {...widget('metric', 8, 144, 148, 48, {
          label: cpuTemperature?.key === 'cpu.cores.average.temperature.celsius' ? 'Temp. média CPU' : 'Temperatura CPU',
          unit: '°C', decimals: 1,
        }, { fg: '#FFE36E' }), binding:sensor(cpuTemperature)},
        {...widget('metric', 164, 144, 148, 48, { label: 'Temperatura GPU', unit: '°C', decimals: 1 }), binding:sensor(gpuTemperature)},
      ];
      break;
    }
    case 'media':
      title = 'Mídia';
      widgets = [{...widget('media', 8, 32, 304, 126, { label: 'Player', controls: Object.keys(pcControlLabels) }),
        binding: computer ? metricBinding(computer.id,'media.title') : undefined}];
      break;
    case 'clock':
      title = 'Relógio';
      widgets = [widget('clock', 8, 32, 304, 86, { format: '24h', showDate: true }, { font: 'large' })];
      break;
    default:
      title = 'Nova página';
  }
  return { id: newId(), title, widgets };
}

export function makeWidget(kind: WidgetKind, index: number): Widget {
  const x = 8 + (index % 2) * 156;
  const y = 28 + (Math.floor(index / 2) % 3) * 54;
  switch (kind) {
    case 'text': return widget(kind, x, y, 148, 38, { text: 'Novo texto', align: 'left' });
    case 'metric': return widget(kind, x, y, 148, 48, { label: 'Métrica' });
    case 'progress': return widget(kind, x, y, 148, 50, { label: 'Medidor', min: 0, max: 100, variant: 'bar' });
    case 'button': return widget(kind, x, y, 148, 50, { label: 'Novo botão' });
    case 'status': return widget(kind, x, y, 148, 48, { label: 'Estado' });
    case 'media': return widget(kind, 8, 32, 304, 126, { label: 'Mídia' });
    case 'clock': return widget(kind, 8, y, 304, 56, { format: '24h', showDate: true }, { font: 'large' });
    case 'core_strip': return widget(kind, 8, y, 304, 40, { label: 'CPU lógica', offset: 0, count: 8 });
  }
}

export const widgetCaption = (item: Widget) => (item.kind === 'text' ? item.props.text :
  'label' in item.props ? item.props.label : '') || widgetLabels[item.kind];

export function moveItem<T>(list: T[], index: number, delta: number) {
  const copy = list.slice();
  const [item] = copy.splice(index, 1);
  copy.splice(index + delta, 0, item);
  return copy;
}

export function fitRect(rect: Rect): Rect {
  const width = Math.max(1, Math.min(viewport.width, rect.width));
  const height = Math.max(1, Math.min(viewport.contentHeight, rect.height));
  return {
    x: Math.max(0, Math.min(viewport.width - width, rect.x)),
    y: Math.max(viewport.headerHeight, Math.min(contentEnd - height, rect.y)),
    width, height,
  };
}

export function supportsWidget(targets: Device[], kind: WidgetKind) {
  return targets.every(({ capabilities }) => !Array.isArray(capabilities.widgets) || capabilities.widgets.includes(kind));
}

export function targetLimit(targets: Device[], limit: string, fallback: number) {
  return Math.min(fallback, ...targets.map(target => target.limits?.[limit] ?? fallback));
}

const issueLabels: Record<string, string> = {
  pages: 'Quantidade de páginas acima do limite.',
  'page.widgets': 'Quantidade de widgets por página acima do limite.',
  widgetsTotal: 'Quantidade total de widgets acima do limite.',
  structuralTokens: 'O layout excede o limite de complexidade. Remova widgets ou propriedades.',
  snapshotBytes: 'O layout excede o tamanho máximo em bytes.',
  'widget.rect': 'Mantenha os widgets dentro da área editável.',
  'button.targetPageId': 'Escolha uma página existente para o botão.',
  'navigation.homePageId': 'Escolha uma página inicial existente.',
  'progress.range': 'O mínimo do medidor precisa ser menor que o máximo.',
  'progress.variant': 'Um dos painéis selecionados não suporta medidores em arco.',
  'core_strip.range': 'A faixa de processadores lógicos ultrapassa o limite.',
  'widget.kind': 'Um dos painéis selecionados não suporta um dos widgets.',
  panelMetricBindings: 'Há mais de 24 vínculos distintos de métricas no painel.',
  text: 'Remova caracteres inválidos dos textos e títulos.',
};

export function snapshotProblem(draft: Draft, profileId: string, targets: Device[], revision = 4294967295) {
  const serialized: Draft = JSON.parse(JSON.stringify(draft));
  for (const page of serialized.pages) {
    for (const item of page.widgets) {
      const type = catalog.widgets[item.kind];
      const issue = type && contractIssue(bundle.$defs, type, item);
      if (issue) return { error: `${page.title} · ${widgetCaption(item)} · confira ${issue.split('.').slice(1).join('.') || 'as propriedades'}.`, bytes: 0 };
    }
  }
  const issue = contractIssue(bundle.$defs, 'ProfileDraft', serialized);
  if (issue) return { error: 'Confira os títulos das páginas, a navegação e os limites do rascunho.', bytes: 0 };
  const snapshot = { ...serialized, schemaVersion: 1, catalogVersion: 1, profileId, revision };
  try {
    const bytes = snapshotBytes(snapshot).length;
    for (const target of targets) {
      if ((target.limits?.width ?? viewport.width) < viewport.width || (target.limits?.height ?? viewport.height) < viewport.height ||
          (Array.isArray(target.capabilities.schemaVersions) && !target.capabilities.schemaVersions.includes(1)) ||
          (Array.isArray(target.capabilities.catalogVersions) && !target.capabilities.catalogVersions.includes(1))) {
        return { error: `${target.name} não aceita o catálogo V1 em 320 × 240.`, bytes };
      }
      try {
        snapshotBytes(snapshot, target.limits, { ...target.capabilities, progressArc: target.capabilities.progressArc === true });
      }
      catch (error) {
        if (!(error instanceof ContractViolation)) throw error;
        return { error: target.name + ' · ' + (issueLabels[error.field] ?? error.field), bytes };
      }
    }
    return { bytes, error: undefined };
  } catch (error) {
    if (!(error instanceof ContractViolation)) throw error;
    return { error: issueLabels[error.field] ?? 'Confira ' + error.field + '.', bytes: 0 };
  }
}
