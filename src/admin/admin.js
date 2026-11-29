const element = id => document.getElementById(id);
let session;
let events;
let refreshVersion = 0;

function report(message) {
  element('message').textContent = message;
  element('message').hidden = !message;
}

async function api(path, method = 'GET', body) {
  const headers = {};
  if (session && method !== 'GET') headers['X-CSRF-Token'] = session.csrfToken;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const response = await fetch('/api/v1' + path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (response.status === 204) return;
  const data = await response.json();
  if (!response.ok) {
    if (response.status === 401 && session) showLogin();
    throw new Error(data.message ?? data.error?.message ?? 'Falha na solicitação.');
  }
  return data;
}

function run(button, operation) {
  return async event => {
    event.preventDefault();
    button.disabled = true;
    report('');
    try {
      await operation();
    } catch (error) {
      report(error.message);
    } finally {
      button.disabled = false;
    }
  };
}

function bindForm(id, operation) {
  const form = element(id);
  form.addEventListener('submit', run(form.querySelector('button'), async () => {
    await operation(Object.fromEntries(new FormData(form)));
    form.reset();
  }));
}

function row(text) {
  const item = document.createElement('li');
  item.textContent = text;
  return item;
}

function button(text, operation) {
  const control = document.createElement('button');
  control.type = 'button';
  control.textContent = text;
  control.addEventListener('click', run(control, operation));
  return control;
}

function showLogin() {
  session = undefined;
  events?.close();
  element('sign-in').hidden = false;
  element('dashboard').hidden = true;
  element('logout').hidden = true;
}

async function refresh() {
  const version = ++refreshVersion;
  const [pairings, panels, computers] = await Promise.all([
    api('/admin/pairings?limit=100'), api('/panels?limit=100'), api('/computers?limit=100'),
  ]);
  if (!session || version !== refreshVersion) return;
  const requests = pairings.items.filter(item => ['pending', 'approved'].includes(item.status));
  const rows = requests.map(item => {
    const pending = item.status === 'pending';
    const deviceKind = item.kind === 'panel' ? 'Painel' : 'Computador';
    const label = pending ? deviceKind : 'Aprovado, aguardando o ' + deviceKind.toLowerCase();
    const node = row(item.name + ' · ' + label + ' · ' + item.deviceId);
    if (pending) {
      const actions = document.createElement('form');
      actions.className = 'actions';
      const code = document.createElement('input');
      code.placeholder = 'Código no dispositivo';
      code.setAttribute('aria-label', 'Código no dispositivo');
      code.autocomplete = 'off';
      code.maxLength = 8;
      code.required = true;
      const approve = document.createElement('button');
      approve.textContent = 'Aprovar';
      actions.addEventListener('submit', run(approve, async () => {
        await api('/admin/pairings/' + item.id + '/approve', 'POST', { code: code.value.trim().toUpperCase() });
        await refresh();
        report('Código aprovado.');
      }));
      actions.append(code, approve, button('Rejeitar', async () => {
        await api('/admin/pairings/' + item.id + '/reject', 'POST');
        await refresh();
        report('Solicitação rejeitada.');
      }));
      node.append(actions);
    }
    return node;
  });
  element('pairings').replaceChildren(...(rows.length ? rows : [row('Nenhuma solicitação pendente.')]));
  const states = { online: 'Online', offline: 'Offline', revoked: 'Revogado' };
  const inventory = [...panels.items, ...computers.items].map(device => {
    const kind = device.kind === 'panel' ? 'Painel' : 'Computador';
    const node = row(device.name + ' · ' + kind + ' · ' + states[device.state]);
    if (device.state !== 'revoked') {
      node.append(button('Revogar acesso', async () => {
        if (!window.confirm('Revogar o acesso de ' + device.name + '?')) return;
        const base = device.kind === 'panel' ? '/panels/' : '/computers/';
        await api(base + device.id + '/revoke', 'POST');
        await refresh();
        report('Acesso revogado.');
      }));
    }
    return node;
  });
  element('devices').replaceChildren(...(inventory.length ? inventory : [row('Nenhum dispositivo pareado.')]));
}

async function showDashboard(activeSession) {
  session = activeSession;
  element('sign-in').hidden = true;
  element('dashboard').hidden = false;
  element('logout').hidden = false;
  events?.close();
  events = new EventSource('/api/v1/events');
  for (const type of ['pairing.changed', 'device.changed', 'device.presence']) {
    events.addEventListener(type, () => refresh().catch(error => report(error.message)));
  }
  await refresh();
}

bindForm('bootstrap', async credentials => {
  await api('/setup', 'POST', credentials);
  element('setup').open = false;
  await showDashboard(await api('/auth/login', 'POST', {
    username: credentials.username, password: credentials.password,
  }));
});
bindForm('login', async credentials => showDashboard(await api('/auth/login', 'POST', credentials)));
element('refresh').addEventListener('click', run(element('refresh'), refresh));
element('logout').addEventListener('click', run(element('logout'), async () => {
  await api('/auth/logout', 'POST');
  showLogin();
}));

try {
  await showDashboard(await api('/auth/session'));
} catch {
  showLogin();
}
