import { useEffect, useState, type FormEvent } from 'react';
import { entityPath, listPath, type AdminApi, type List, type Pairing } from './api';
import { ActionFeedback, Empty, ErrorNotice, formatDate, Loading, Pager, StateBadge, useAction, useResource } from './shared';

const statusText = {
  pending: { label: 'Aguardando aprovação', tone: 'warn' },
  approved: { label: 'Aprovado', tone: 'good' },
  rejected: { label: 'Rejeitado', tone: 'bad' },
  expired: { label: 'Expirado', tone: 'muted' },
  revoked: { label: 'Revogado', tone: 'bad' },
} as const;

function PairingCard({ pairing, api, reload, now }: { pairing: Pairing; api: AdminApi; reload: () => void; now: number }) {
  const action = useAction();
  const path = entityPath('/admin/pairings', pairing.id);
  const remaining = Math.max(0, Math.ceil((new Date(pairing.expiresAt).getTime() - now) / 1000));
  const active = pairing.status === 'pending' || pairing.status === 'approved';
  const state = active && remaining === 0 ? 'expired' : pairing.status;
  function approve(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const code = String(new FormData(event.currentTarget).get('code')).trim().toUpperCase();
    if (state !== 'pending') return;
    void action.perform(async () => { await api.write('POST', path + '/approve', { code }); reload(); }, 'Solicitação aprovada.');
  }
  return <article className="pairing-card">
    <div className="panel-heading"><div>
      <h3>{pairing.name}</h3>
      <p className="muted">{pairing.kind === 'panel' ? 'Painel' : 'Computador'} · <span className="mono">{pairing.deviceId}</span></p>
    </div><StateBadge tone={statusText[state].tone}>{statusText[state].label}</StateBadge></div>
    <p className="muted">Validade até {formatDate(pairing.expiresAt)}{active && remaining > 0 &&
      <> · {Math.floor(remaining / 60)}m {remaining % 60}s restantes</>}</p>
    <ActionFeedback action={action} />
    {state === 'approved' && <p className="muted">Aguardando o dispositivo concluir a conexão.</p>}
    {state === 'pending' && <form className="inline-form" onSubmit={approve}>
      <label>Código exibido no dispositivo <input className="code-input" name="code" autoComplete="off" maxLength={16}
        pattern="[A-Za-z0-9_\-]+" required /></label>
      <button className="primary" disabled={action.busy}>Aprovar</button>
      <button type="button" className="danger" disabled={action.busy} onClick={() => void action.perform(async () => {
        await api.write('POST', path + '/reject'); reload();
      }, 'Solicitação rejeitada.')}>Rejeitar</button>
    </form>}
  </article>;
}

export function Pairings({ api, refresh, reload }: { api: AdminApi; refresh: number; reload: () => void }) {
  const [offset, setOffset] = useState(0);
  const [now, setNow] = useState(Date.now);
  const data = useResource<List<Pairing>>(api, listPath('/admin/pairings', offset), refresh);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);
  return <section className="panel" aria-label="Solicitações de pareamento">
    <ErrorNotice error={data.error} />
    {data.pending && !data.value && <Loading />}
    {data.value && <>
      {data.value.items.length === 0
        ? <Empty title="Nenhuma solicitação nesta lista">Configure o endereço deste servidor no dispositivo para ele solicitar pareamento.</Empty>
        : data.value.items.map(pairing => <PairingCard key={pairing.id} {...{ pairing, api, reload, now }} />)}
      <Pager data={data.value} onChange={setOffset} />
    </>}
  </section>;
}
