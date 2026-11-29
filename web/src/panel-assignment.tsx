import { ApiError, entityPath, type AdminApi, type AssignmentMode, type Device, type Profile, type SnapshotRef } from './api';
import { useResource } from './shared';

export const assignmentCopy: Record<AssignmentMode, { button: string; detail: string; label: string }> = {
  append: { button: 'Adicionar páginas', label: 'Adicionar às telas existentes',
    detail: 'Acrescenta páginas novas. Para aplicar edições em uma página existente, escolha Atualizar páginas deste perfil.' },
  update: { button: 'Atualizar páginas do perfil', label: 'Atualizar páginas deste perfil',
    detail: 'Aplica esta revisão às páginas do perfil no painel e mantém as demais telas.' },
  replace: { button: 'Substituir telas', label: 'Substituir todas as telas', detail: 'O painel passa a exibir somente as páginas desta revisão.' },
};

export async function applyRevision(api: AdminApi, path: string, profileId: string, revision: number,
                                    mode: AssignmentMode, setMode: (mode: AssignmentMode) => void, reload: () => void) {
  try {
    const result = await api.write<{ unchanged?: boolean }>('PUT', path + '/assignment', { profileId, revision, mode });
    reload();
    return result.unchanged
      ? 'O painel já está exibindo essas páginas.'
      : 'Alteração solicitada. Acompanhe a confirmação em Revisão aplicada.';
  } catch (error) {
    if (mode === 'append' && error instanceof ApiError && error.code === 'conflict' && error.field === 'assignment.mode') {
      setMode('update');
    }
    throw error;
  }
}

export function AssignmentModeField({ mode, onChange, device, disabled }: {
  mode: AssignmentMode; onChange: (mode: AssignmentMode) => void; device?: Device; disabled?: boolean;
}) {
  return <>
    <label>Como aplicar
      <select value={mode} disabled={disabled} onChange={event => onChange(event.target.value as AssignmentMode)}>
        {Object.entries(assignmentCopy).map(([value, copy]) => <option key={value} value={value}
          disabled={Boolean(device && value !== 'replace' && device.capabilities.layoutModes !== true)}>{copy.label}</option>)}
      </select>
    </label>
    <p className="muted">{device && mode !== 'replace' && device.capabilities.layoutModes !== true
      ? 'Atualize o firmware deste painel para usar a composição de telas.' : assignmentCopy[mode].detail}</p>
  </>;
}

function RevisionSummary({ label, reference, name }: { label: string; reference: SnapshotRef; name?: string }) {
  return <div className="inset">
    <span className="muted">{label}</span>
    <strong>{name ?? 'Perfil atribuído'}</strong>
    <span>Revisão {reference.revision}</span>
  </div>;
}

const rejectionLabels: Record<string, string> = {
  capacity_exceeded: 'O layout excedeu a capacidade do painel.',
  invalid_snapshot: 'A configuração foi considerada inválida pelo firmware.',
  hash_mismatch: 'A verificação de integridade do arquivo falhou.',
  unavailable: 'O painel não conseguiu preparar a tela ou concluir a gravação.',
  schema_incompatible: 'O esquema é incompatível com o firmware.',
  catalog_incompatible: 'O catálogo de widgets é incompatível com o firmware.',
};

export function PanelLayoutStatus({ device, api, refresh }: { device: Device; api: AdminApi; refresh: number }) {
  const desired = useResource<Profile>(api, device.desired ? entityPath('/profiles', device.desired.profileId) : null, refresh);
  const other = device.applied && device.applied.profileId !== device.desired?.profileId ? device.applied : null;
  const applied = useResource<Profile>(api, other ? entityPath('/profiles', other.profileId) : null, refresh);
  const pending = device.desired && device.desired.snapshotHash !== device.applied?.snapshotHash;
  return <>
    <div className={pending && device.applied ? 'two-columns' : undefined}>
      {pending && device.desired &&
        <RevisionSummary label="Revisão desejada" reference={device.desired} name={desired.value?.name} />}
      {device.applied &&
        <RevisionSummary label="Revisão aplicada" reference={device.applied} name={(other ? applied : desired).value?.name} />}
    </div>
    {device.rejected ? <p className="notice error" role="status">
      Revisão rejeitada pelo painel. {rejectionLabels[device.rejected.code] ?? device.rejected.code}
      {device.applied && ' A última revisão confirmada continua registrada como aplicada.'}
    </p> : pending ?
      <p className="muted" role="status">{device.state === 'offline'
        ? 'Aguardando o painel voltar a ficar online.' : 'Aguardando confirmação da aplicação pelo painel.'}</p> : null}
  </>;
}
