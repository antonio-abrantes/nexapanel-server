export type Session = { user: { id: string; username: string }; csrfToken: string; expiresAt: string };
export type ApiVersion = { appVersion: string; protocolVersion: number; schemaVersion: number; catalogVersion: number };
export type List<T> = { items: T[]; offset: number; total: number };
export type SnapshotRef = { profileId: string; revision: number; snapshotHash: string };
export type AssignmentMode = 'append' | 'update' | 'replace';
export type Profile = { id: string; name: string };
export type Device = {
  id: string; kind: 'panel' | 'agent'; name: string; state: 'online' | 'offline' | 'revoked';
  capabilities: Record<string, unknown>; appVersion?: string | null; lastSeenAt?: string | null;
  limits?: Record<string, number>;
  desired: SnapshotRef | null; applied: SnapshotRef | null;
  rejected?: (SnapshotRef & { code: string }) | null;
};
export type Pairing = {
  id: string; kind: Device['kind']; deviceId: string; name: string;
  expiresAt: string; status: 'pending' | 'approved' | 'rejected' | 'expired' | 'revoked';
};
export type Rect = { x: number; y: number; width: number; height: number };
export type Binding = { sourceId: string; metric: string; hardwareId?: string; sensorId?: string };
export type WidgetProps = {
  text: { text: string; align?: 'left' | 'center' | 'right' };
  metric: { label?: string; unit?: string; decimals?: number };
  progress: WidgetProps['metric'] & { variant?: 'bar' | 'arc'; min?: number; max?: number };
  button: { label: string; icon?: string; targetPageId?: string; actionSwitch?: true };
  status: { label?: string };
  media: { label?: string; controls?: string[] };
  clock: { format?: '24h' | '12h'; showDate?: boolean };
  core_strip: { label?: string; count: number; offset: number };
};
export type WidgetKind = keyof WidgetProps;
export type WidgetStyle = { fg?: string; bg?: string; font?: 'small' | 'regular' | 'large' };
export type WidgetFor<K extends WidgetKind> = {
  id: string; kind: K; rect: Rect; props: WidgetProps[K]; style?: WidgetStyle;
  binding?: Binding; actionId?: string;
};
export type Widget = { [K in WidgetKind]: WidgetFor<K> }[WidgetKind];
export type Page = { id: string; title: string; widgets: Widget[] };
export type Draft = {
  viewport: { width: number; height: number };
  appearance?: { themeId?: 'nexa-dark' };
  navigation: { mode: 'manual' | 'automatic' | 'hybrid'; pageIntervalMs: number; idleResumeMs: number; homePageId?: string };
  pages: Page[];
};
export type Published = Draft & {
  schemaVersion: number; catalogVersion: number; profileId: string; revision: number;
  layoutMode?: 'append' | 'replace' | 'factory';
};
export type DraftRecord = { editVersion: number; draft: Draft };
export type SourceType = 'number' | 'text' | 'boolean';
export type SourceUnit = '%' | 'B' | '°C' | 'W' | 'text' | 'bool';
export type SourceField = { key: string; label: string; path: string; type: SourceType; unit: SourceUnit; scale?: number };
export type SourceReading = { checkedAt: string; error: string | null; values: {
  key: string; unit: SourceUnit; quality: 'fresh' | 'stale' | 'unavailable'; value: string | number | boolean | null; reason?: string;
}[] };
export type SourceSettings = {
  name: string; enabled: boolean; intervalMs: number; ttlMs: number; timeoutMs: number; fields: SourceField[];
};
export type HttpSource = SourceSettings & {
  id: string; version: number; endpoint: string; hasHeaders: boolean; reading: SourceReading | null;
};
export const sourceMetricKey = (field: SourceField) => 'http.' + field.key;

export type SwitchTarget = 'on' | 'off';
export type RemoteAction = {
  id: string; name: string; kind: 'webhook' | 'home_assistant'; version: number; enabled: boolean;
  confirmationRequired: boolean; allowedPanelIds: string[]; timeoutMs: number; origin: string; method: string;
  hasNotification: boolean;
  showInAutomations: boolean;
  mode: 'trigger' | 'switch';
  switchState: {value: SwitchTarget; observedAt: string} | null;
};
export type SavedWebhook = {origin: string; method: string; hasHeaders: boolean; hasBody: boolean; resultTextPath?: string};
export type ActionDetails = {
  id: string; version: number;
  config?: SavedWebhook | {url: string; text: string; agentId?: string; hasCredential: boolean};
  switchConfig?: {url: string; entityId: string; hasCredential: boolean} |
    {on: SavedWebhook; off: SavedWebhook; statePath: string; successPath?: string; onValue?: string; offValue?: string};
  notification?: {url: string; deviceId?: string; hasCredential: boolean};
};
export type ActionExecution = {
  executionId: string; actionId: string; panelId?: string; createdAt: string; origin: 'panel' | 'web';
  actionName?: string;
  targetState?: SwitchTarget;
  execution: { status: string; code?: string; message?: string; observedState?: SwitchTarget };
  feedback: { status: string; code?: string; reference?: string };
};

export class ApiError extends Error {
  constructor(readonly status: number, readonly code: string, message: string, readonly requestId?: string,
              readonly field?: string) {
    super(message);
  }
}

type Options = {
  method?: string; body?: unknown; csrf?: string; ifMatch?: string; signal?: AbortSignal;
};

export async function request<T>(path: string, options: Options = {}): Promise<T> {
  const { method = 'GET', body, csrf, ifMatch, signal } = options;
  const headers = new Headers({ Accept: 'application/json' });
  if (body !== undefined) headers.set('Content-Type', 'application/json');
  if (csrf) headers.set('X-CSRF-Token', csrf);
  if (ifMatch) headers.set('If-Match', ifMatch);
  let response: Response;
  const timeout = AbortSignal.timeout(12000);
  try {
    response = await fetch('/api/v1' + path, {
      method, headers, body: body === undefined ? undefined : JSON.stringify(body),
      credentials: 'same-origin', cache: 'no-store',
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new ApiError(0, 'network', 'Não foi possível alcançar o servidor NexaPanel.');
  }
  if (response.status === 204) return undefined as T;
  const isJson = response.headers.get('content-type')?.includes('application/json');
  const result = isJson ? await response.json() : null;
  if (!response.ok || !isJson) {
    throw new ApiError(response.status, result?.code ?? 'unavailable',
      result?.message ?? 'O servidor não respondeu à API do NexaPanel.', result?.requestId, result?.details?.field);
  }
  return result as T;
}

export const pageSize = 20;
export const listPath = (path: string, offset: number) => path + '?limit=' + pageSize + '&offset=' + offset;
export const entityPath = (base: string, id: string) => base + '/' + encodeURIComponent(id);
export const isUnauthorized = (error: unknown) => error instanceof ApiError && error.status === 401;

export type AdminApi = {
  get: <T>(path: string, signal?: AbortSignal) => Promise<T>;
  write: <T>(method: string, path: string, body?: unknown, ifMatch?: string) => Promise<T>;
};

export async function loadDevices(api: AdminApi, path: string, signal: AbortSignal) {
  const devices: Device[] = [];
  let offset = 0;
  for (;;) {
    const result = await api.get<List<Device>>(path + '?limit=100&offset=' + offset, signal);
    devices.push(...result.items);
    offset += result.items.length;
    if (result.items.length === 0 || offset >= result.total) return devices;
  }
}

export type AgentPermissions = {
  metricsEnabled: boolean; allowedPanels: string[];
  commandPermissions?: {panelId: string; commands: string[]}[];
};
export type AgentMetric = {
  key: string; type: string; unit: string; quality: 'fresh' | 'stale' | 'unavailable';
  origin: { provider: string; scope: string; hardwareId?: string; sensorId?: string };
  logicalCount?: number; physicalCores?: number;
};
export type AgentInventory = { items: AgentMetric[] };
export const agentInventoryPath = (id: string) => entityPath('/computers', id) + '/metrics';
