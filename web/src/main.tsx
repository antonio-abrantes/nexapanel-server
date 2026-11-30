import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import { createRoot } from 'react-dom/client';
import manifest from '../../contracts/v1/manifest.json';
import { isUnauthorized, request, type AdminApi, type ApiVersion, type Session } from './api';
import { Devices } from './devices';
import { Pairings } from './pairings';
import { Profiles } from './profiles';
import { ClockSettings } from './clock-settings';
import { Sources } from './sources';
import { Actions } from './actions';
import { ActionFeedback, ErrorNotice, Loading, StateBadge, useAction, useResource } from './shared';
import './styles.css';

type Screen = 'loading' | 'error' | 'setup' | 'login' | 'admin';
const sections = {
  paineis: { title: 'Painéis', description: 'Acompanhe a conexão e a configuração dos painéis cadastrados.' },
  computadores: { title: 'Computadores', description: 'Consulte os computadores pareados e configure as permissões de cada painel.' },
  pareamento: { title: 'Pareamento', description: 'Aprove uma solicitação com o código exibido no próprio dispositivo.' },
  perfis: { title: 'Perfis', description: 'Gerencie os perfis e as revisões que podem ser atribuídas aos painéis.' },
  fontes: { title: 'Fontes', description: 'Configure consultas HTTP e confira os valores dos widgets.' },
  acoes: { title: 'Ações', description: 'Vincule webhooks e comandos do Home Assistant aos botões dos painéis.' },
  configuracoes: { title: 'Configurações', description: 'Escolha a localização e o fuso horário usados na tela Relógio.' },
} as const;
type Section = keyof typeof sections;
const brand = <><img src="./nexapanel.png" alt="" width={30} height={30} /><span>Nexa<span>Panel</span></span></>;

function currentLocation(): { section: Section; deviceId: string } {
  const [name, deviceId = ''] = window.location.hash.slice(1).split('/');
  return Object.hasOwn(sections, name) ? { section: name as Section, deviceId } : { section: 'paineis', deviceId: '' };
}

function AuthForm({ setup, note, onLogin, onSetup }: {
  setup: boolean; note: string; onLogin: (session: Session) => void; onSetup: () => void;
}) {
  const action = useAction();
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const credentials = { username: String(form.get('username')).trim(), password: String(form.get('password')) };
    void action.perform(async () => {
      if (setup) {
        await request('/setup', { method: 'POST', body: { ...credentials, setupToken: String(form.get('setupToken')).trim() } });
        onSetup();
      } else {
        onLogin(await request<Session>('/auth/login', { method: 'POST', body: credentials }));
      }
    });
  }
  return <div className="auth-layout">
    <section className="auth-card">
      <div className="brand">{brand}</div>
      <h1>{setup ? 'Configuração inicial' : 'Entrar'}</h1>
      <p className="intro">{setup ? 'Crie a primeira conta de administração.' : 'Acesse a administração do NexaPanel.'}</p>
      {note && <p className="notice" role="status">{note}</p>}
      <ActionFeedback action={action} />
      <form className="stack" onSubmit={submit}>
        {setup && <label>Token de configuração<input name="setupToken" type="password" autoComplete="off" required minLength={32} maxLength={256} /></label>}
        <label>Usuário<input name="username" required maxLength={64} autoComplete="username" autoFocus /></label>
        <label>Senha<input name="password" required minLength={setup ? 12 : undefined} maxLength={128}
          type="password" autoComplete={setup ? 'new-password' : 'current-password'} />
          {setup && <small>Mínimo de 12 caracteres.</small>}
        </label>
        <button className="primary" disabled={action.busy}>{action.busy ? 'Aguarde…' : setup ? 'Criar administrador' : 'Entrar'}</button>
      </form>
    </section>
  </div>;
}

function useLive(reload: () => void, checkSession: () => Promise<void>) {
  const [connection, setConnection] = useState<'connecting' | 'connected' | 'retrying'>('connecting');
  useEffect(() => {
    let events: EventSource;
    let pending: ReturnType<typeof setTimeout> | undefined;
    let open = false;
    function scheduleRefresh() {
      if (pending) return;
      pending = setTimeout(() => { pending = undefined; reload(); }, 160);
    }
    function connect() {
      events = new EventSource('/api/v1/events');
      events.onopen = () => {
        open = true;
        setConnection('connected');
        scheduleRefresh();
      };
      events.onerror = () => {
        open = false;
        setConnection('retrying');
        void checkSession();
      };
      for (const type of ['device.changed', 'pairing.changed', 'profile.changed', 'profile.published', 'snapshot.rejected',
        'action.changed', 'execution.changed']) {
        events.addEventListener(type, scheduleRefresh);
      }
    }
    connect();
    const fallback = setInterval(() => {
      if (open) return;
      if (events.readyState === EventSource.CLOSED) connect();
      reload();
    }, 15000);
    return () => {
      events.close();
      clearTimeout(pending);
      clearInterval(fallback);
    };
  }, [reload, checkSession]);
  return connection;
}

function Admin({ session, onExpired, onLogout }: { session: Session; onExpired: () => void; onLogout: () => void }) {
  const [{ section, deviceId }, setLocation] = useState(currentLocation);
  const [refresh, setRefresh] = useState(0);
  const reload = useCallback(() => setRefresh(value => value + 1), []);
  const logout = useAction();
  const api = useMemo<AdminApi>(() => {
    async function handle<T>(operation: () => Promise<T>) {
      try { return await operation(); }
      catch (error) {
        if (isUnauthorized(error)) onExpired();
        throw error;
      }
    }
    return {
      get: (path, signal) => handle(() => request(path, { signal })),
      write: (method, path, body, ifMatch) => handle(() => request(path, { method, body, ifMatch, csrf: session.csrfToken })),
    };
  }, [session.csrfToken, onExpired]);
  const checkSession = useCallback(async () => {
    try { await api.get('/auth/session'); }
    catch { /* A API trata a expiração. O estado da conexão permanece visível durante falhas de rede. */ }
  }, [api]);
  const connection = useLive(reload, checkSession);
  const version = useResource<ApiVersion>(api, '/version', refresh);
  useEffect(() => {
    const update = () => setLocation(currentLocation());
    window.addEventListener('hashchange', update);
    return () => window.removeEventListener('hashchange', update);
  }, []);
  useEffect(() => {
    const timer = setTimeout(onExpired, Math.max(0, new Date(session.expiresAt).getTime() - Date.now()));
    return () => clearTimeout(timer);
  }, [session.expiresAt, onExpired]);
  const incompatible = version.value && version.value.protocolVersion !== manifest.protocolVersion;
  return <div className="shell">
    <a className="skip" href="#conteudo" onClick={event => {
      event.preventDefault();
      document.getElementById('conteudo')?.focus();
    }}>Pular para o conteúdo</a>
    <aside className="sidebar">
      <a className="brand" href="#paineis">{brand}</a>
      <nav aria-label="Administração">
        {Object.entries(sections).map(([key, item]) =>
          <a key={key} href={'#' + key} aria-current={section === key ? 'page' : undefined}>{item.title}</a>)}
      </nav>
      <div className="sidebar-end">
        <span>Contrato {manifest.contractVersion}</span>
        {version.value && <span>Servidor {version.value.appVersion}</span>}
      </div>
    </aside>
    <div className="workspace">
      <header className="topbar">
        <div role="status">
          <StateBadge tone={connection === 'connected' ? 'good' : 'warn'}>
            {connection === 'connected' ? 'Atualização em tempo real' : connection === 'connecting' ? 'Conectando…' : 'Reconectando ao servidor'}
          </StateBadge>
        </div>
        <div className="actions">
          <span className="username">{session.user.username}</span>
          <button type="button" disabled={logout.busy} onClick={() => void logout.perform(async () => {
            await api.write('POST', '/auth/logout');
            onLogout();
          })}>Sair</button>
        </div>
      </header>
      <main id="conteudo" tabIndex={-1} className="content">
        <div className="section-header">
          <div><h1>{sections[section].title}</h1><p className="intro">{sections[section].description}</p></div>
          <button type="button" onClick={reload}>Atualizar</button>
        </div>
        <ActionFeedback action={logout} />
        {connection === 'retrying' && <p className="notice" role="status">Os dados já carregados podem estar desatualizados.</p>}
        {incompatible && <ErrorNotice error={new Error('A versão de protocolo do servidor é incompatível com este painel web.')} />}
        {!incompatible && <>
          {section === 'paineis' && <Devices key="panels" kind="panel" selected={deviceId} {...{ api, refresh, reload }} />}
          {section === 'computadores' && <Devices key="computers" kind="agent" selected={deviceId} {...{ api, refresh, reload }} />}
          {section === 'pareamento' && <Pairings {...{ api, refresh, reload }} />}
          {section === 'perfis' && <Profiles {...{ api, refresh, reload }} />}
          {section === 'fontes' && <Sources {...{ api, refresh, reload }} />}
          {section === 'acoes' && <Actions {...{ api, refresh, reload }} />}
          {section === 'configuracoes' && <ClockSettings {...{ api, refresh }} />}
        </>}
      </main>
    </div>
  </div>;
}

function App() {
  const [screen, setScreen] = useState<Screen>('loading');
  const [session, setSession] = useState<Session>();
  const [note, setNote] = useState('');
  const [error, setError] = useState<unknown>();
  const [retry, setRetry] = useState(0);
  const accept = useCallback((value: Session) => { setSession(value); setNote(''); setScreen('admin'); }, []);
  const endSession = useCallback((message: string) => { setSession(undefined); setNote(message); setScreen('login'); }, []);
  const onExpired = useCallback(() => endSession('Sua sessão expirou. Entre novamente.'), [endSession]);
  const onLogout = useCallback(() => endSession(''), [endSession]);
  useEffect(() => {
    const controller = new AbortController();
    setScreen('loading');
    async function initialize() {
      try {
        const settings = { signal: controller.signal };
        try {
          const existing = await request<Session>('/auth/session', settings);
          if (!controller.signal.aborted) accept(existing);
        } catch (failure) {
          if (!isUnauthorized(failure)) throw failure;
          const setup = await request<{ required: boolean }>('/setup', settings);
          if (!controller.signal.aborted) setScreen(setup.required ? 'setup' : 'login');
        }
      } catch (failure) {
        if (controller.signal.aborted) return;
        setError(failure);
        setScreen('error');
      }
    }
    void initialize();
    return () => controller.abort();
  }, [accept, retry]);
  if (screen === 'admin' && session) return <Admin {...{ session, onExpired, onLogout }} />;
  if (screen === 'loading') return <main className="auth-layout"><Loading>Carregando o NexaPanel…</Loading></main>;
  if (screen === 'error') return <main className="auth-layout"><div className="auth-card">
    <h1>Servidor indisponível</h1><ErrorNotice error={error} />
    <button type="button" onClick={() => setRetry(value => value + 1)}>Tentar novamente</button>
  </div></main>;
  return <AuthForm key={screen} setup={screen === 'setup'} note={note} onLogin={accept}
    onSetup={() => endSession('Administrador criado. Entre com a conta que você configurou.')} />;
}

createRoot(document.getElementById('root')!).render(<App />);
