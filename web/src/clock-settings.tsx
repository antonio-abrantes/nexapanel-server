import { useState, type FormEvent } from 'react';
import type { AdminApi } from './api';
import { ActionFeedback, ErrorNotice, Loading, useAction, useResource } from './shared';

type Settings = { label: string; latitude: number; longitude: number; timezone: string };
type Location = Omit<Settings, 'label'> & { name: string; region: string; country: string };
const timezones = ['UTC', ...Intl.supportedValuesOf('timeZone')];

function SettingsForm({ api, settings }: { api: AdminApi; settings: Settings | null }) {
  const [cities, setCities] = useState<Location[]>();
  const [label, setLabel] = useState(settings?.label ?? '');
  const [latitude, setLatitude] = useState(settings?.latitude.toString() ?? '');
  const [longitude, setLongitude] = useState(settings?.longitude.toString() ?? '');
  const [timezone, setTimezone] = useState(settings?.timezone ?? '');
  const search = useAction();
  const save = useAction();

  function searchCity(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const name = String(new FormData(event.currentTarget).get('name')).trim();
    setCities(undefined);
    void search.perform(async () => {
      const result = await api.get<{ items: Location[] }>('/settings/clock/locations?name=' + encodeURIComponent(name));
      setCities(result.items);
    });
  }

  function select(city: Location) {
    setLabel([city.name, city.region].filter(Boolean).join(', '));
    setLatitude(String(city.latitude));
    setLongitude(String(city.longitude));
    setTimezone(city.timezone);
    setCities(undefined);
  }

  function saveSettings(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void save.perform(async () => {
      await api.write('PUT', '/settings/clock', {
        label: label.trim(), latitude: Number(latitude), longitude: Number(longitude), timezone: timezone.trim(),
      });
    }, 'Configuração salva. Os painéis conectados recebem a atualização automaticamente.');
  }

  return <section className="panel">
    <div className="pairing-card">
      <h2>Relógio e clima</h2>
      <form className="inline-form" onSubmit={searchCity}>
        <label>Cidade<input name="name" required minLength={2} maxLength={100} placeholder="Digite o nome da cidade" /></label>
        <button type="submit" disabled={search.busy}>{search.busy ? 'Buscando…' : 'Buscar cidade'}</button>
      </form>
      <ActionFeedback action={search} />
      {cities && (cities.length ? <ul className="outline" aria-label="Cidades encontradas">
        {cities.map(city => <li key={city.latitude + '/' + city.longitude}>
          <button type="button" onClick={() => select(city)}>
            {[city.name, city.region, city.country].filter(Boolean).join(', ')}
          </button>
        </li>)}
      </ul> : <p role="status">Nenhuma cidade encontrada.</p>)}
      <form className="stack" onSubmit={saveSettings}>
        <label>Nome no painel<input required maxLength={48} value={label} onChange={event => setLabel(event.target.value)} /></label>
        <label>Fuso horário<input required maxLength={64} list="clock-timezones" placeholder="America/Sao_Paulo"
          value={timezone} onChange={event => setTimezone(event.target.value)} /></label>
        <datalist id="clock-timezones">{timezones.map(zone => <option key={zone} value={zone} />)}</datalist>
        <div className="two-columns">
          <label>Latitude<input required type="number" step="any" min={-90} max={90}
            value={latitude} onChange={event => setLatitude(event.target.value)} /></label>
          <label>Longitude<input required type="number" step="any" min={-180} max={180}
            value={longitude} onChange={event => setLongitude(event.target.value)} /></label>
        </div>
        <button type="submit" className="primary" disabled={save.busy}>{save.busy ? 'Salvando…' : 'Salvar configuração'}</button>
      </form>
      <ActionFeedback action={save} />
      <small>Dados meteorológicos de <a href="https://open-meteo.com/" target="_blank" rel="noreferrer">Open-Meteo</a>.</small>
    </div>
  </section>;
}

export function ClockSettings({ api, refresh }: { api: AdminApi; refresh: number }) {
  const resource = useResource<{ settings: Settings | null }>(api, '/settings/clock', refresh);
  return <>
    <ErrorNotice error={resource.error} />
    {resource.value ? <SettingsForm api={api} settings={resource.value.settings} key={JSON.stringify(resource.value.settings)} />
      : resource.pending && <Loading />}
  </>;
}
