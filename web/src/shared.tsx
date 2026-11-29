import { useEffect, useState, type ReactNode } from 'react';
import { ApiError, pageSize, type AdminApi, type List } from './api';

type Resource<T> = { value?: T; error?: unknown; pending: boolean };

export function useResource<T>(api: AdminApi, path: string | null, refresh: number,
                               load?: (api: AdminApi, path: string, signal: AbortSignal) => Promise<T>): Resource<T> {
  const [state, setState] = useState<Resource<T> & { path: string }>();
  useEffect(() => {
    if (!path) return;
    const controller = new AbortController();
    setState(previous => ({ path, value: previous?.path === path ? previous.value : undefined, pending: true }));
    const request = load ? load(api, path, controller.signal) : api.get<T>(path, controller.signal);
    request.then(value => {
      if (!controller.signal.aborted) setState({ path, value, pending: false });
    }).catch(error => {
      if (!controller.signal.aborted) setState(previous => ({ path, value: previous?.value, error, pending: false }));
    });
    return () => controller.abort();
  }, [api, path, refresh, load]);
  return state?.path === path ? state : { pending: Boolean(path) };
}

export function ErrorNotice({ error }: { error: unknown }) {
  if (!error) return null;
  return <div className="notice error" role="alert">
    {error instanceof Error ? error.message : 'Não foi possível concluir a operação.'}
    {error instanceof ApiError && error.requestId && <small>Solicitação {error.requestId}</small>}
  </div>;
}

export function Loading({ children = 'Carregando…' }: { children?: ReactNode }) {
  return <p className="empty" role="status">{children}</p>;
}

export function Empty({ title, children }: { title: string; children: ReactNode }) {
  return <div className="empty"><strong>{title}</strong><p>{children}</p></div>;
}

export function Pager<T>({ data, onChange }: { data: List<T>; onChange: (offset: number) => void }) {
  if (data.total <= pageSize && data.offset === 0) return null;
  return <div className="pager">
    <span>{data.items.length ? data.offset + 1 + '–' + (data.offset + data.items.length) : '0'} de {data.total}</span>
    <div className="actions">
      <button type="button" disabled={data.offset === 0} onClick={() => onChange(Math.max(0, data.offset - pageSize))}>Anterior</button>
      <button type="button" disabled={data.offset + pageSize >= data.total} onClick={() => onChange(data.offset + pageSize)}>Próxima</button>
    </div>
  </div>;
}

export function StateBadge({ tone, children }: { tone: 'good' | 'muted' | 'bad' | 'warn'; children: ReactNode }) {
  return <span className={'badge ' + tone}>{children}</span>;
}

export function useAction() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>();
  const [message, setMessage] = useState('');
  async function perform(action: () => Promise<void | string>, success?: string) {
    setBusy(true);
    setError(undefined);
    setMessage('');
    try {
      const feedback = await action();
      setMessage(success || feedback || '');
    } catch (failure) {
      setError(failure);
    } finally {
      setBusy(false);
    }
  }
  return { busy, error, message, perform };
}

export function ActionFeedback({ action }: { action: ReturnType<typeof useAction> }) {
  return <><ErrorNotice error={action.error} />{action.message && <p className="notice success" role="status">{action.message}</p>}</>;
}

const dateFormat = new Intl.DateTimeFormat('pt-BR', { dateStyle: 'short', timeStyle: 'short' });
export const formatDate = (date: string) => dateFormat.format(new Date(date));
