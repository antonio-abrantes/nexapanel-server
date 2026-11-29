export type Session = { user: { id: string; username: string }; csrfToken: string; expiresAt: string };
export type ApiVersion = { appVersion: string; protocolVersion: number; schemaVersion: number; catalogVersion: number };
export type List<T> = { items: T[]; offset: number; total: number };
export type SnapshotRef = { profileId: string; revision: number; snapshotHash: string };
export type Profile = { id: string; name: string };
export type Device = {
  id: string; kind: 'panel' | 'agent'; name: string; state: 'online' | 'offline' | 'revoked';
  capabilities: Record<string, unknown>; appVersion?: string | null; lastSeenAt?: string | null;
  desired: SnapshotRef | null; applied: SnapshotRef | null;
};
export type Pairing = {
  id: string; kind: Device['kind']; deviceId: string; name: string;
  expiresAt: string; status: 'pending' | 'approved' | 'rejected' | 'expired' | 'revoked';
};
export type Page = { id: string; title: string; widgets: { id: string; kind: string; [key: string]: unknown }[] };
export type Draft = {
  viewport: { width: number; height: number };
  appearance?: Record<string, unknown>;
  navigation: { mode: 'manual' | 'automatic' | 'hybrid'; pageIntervalMs: number; idleResumeMs: number; homePageId?: string };
  pages: Page[];
};
export type Published = Draft & { schemaVersion: number; catalogVersion: number; profileId: string; revision: number };
export type DraftRecord = { editVersion: number; draft: Draft };

export class ApiError extends Error {
  constructor(readonly status: number, readonly code: string, message: string, readonly requestId?: string) {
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
      result?.message ?? 'O servidor não respondeu à API do NexaPanel.', result?.requestId);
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
