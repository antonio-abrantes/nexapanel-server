import type { DatabaseSync } from 'node:sqlite';
import { HttpError } from './contracts.ts';
import { findDevice } from './devices.ts';

type Appearance = {
  supported: string[]; themeId: string | null; revision: number; activeThemeId: string | null;
  status: 'pending' | 'applied' | 'failed' | 'unsupported';
};

export function advertisedThemes(header: string | string[] | undefined) {
  if (typeof header !== 'string' || header.length > 192) return [];
  const ids = header.split(',');
  if (!ids.includes('nexa-dark') || ids.length > 8 || ids.some(id => !/^[a-z][a-z0-9-]{0,22}$/.test(id))) return [];
  return [...new Set(ids)];
}

export function panelAppearance(db: DatabaseSync, id: string): Appearance {
  const row = db.prepare('SELECT * FROM panel_appearance WHERE panel_id=?').get(id);
  const supported: string[] = row ? JSON.parse(String(row.supported)) : [];
  return {
    supported, themeId: row?.theme_id as string | null ?? null, revision: Number(row?.revision ?? 0),
    activeThemeId: row?.active_theme_id as string | null ?? null,
    status: supported.length ? row!.status as Appearance['status'] : 'unsupported',
  };
}

export function rememberThemes(db: DatabaseSync, id: string, themes: string[]) {
  if (!themes.length) {
    db.prepare("UPDATE panel_appearance SET supported='[]',status='pending',active_theme_id=NULL WHERE panel_id=?")
      .run(id);
    return;
  }
  db.prepare('INSERT INTO panel_appearance(panel_id,supported) VALUES(?,?) ' +
    'ON CONFLICT(panel_id) DO UPDATE SET supported=excluded.supported ' +
    'WHERE supported<>excluded.supported').run(id,JSON.stringify(themes));
}

export function setPanelAppearance(db: DatabaseSync, id: string, themeId: string | null) {
  const device = findDevice(db,id,'panel');
  const current = panelAppearance(db,id);
  if (device.revoked_at !== null || !current.supported.length || (themeId !== null && !current.supported.includes(themeId))) {
    throw new HttpError(409,'unavailable','O tema selecionado está indisponível neste painel.');
  }
  if (current.themeId !== themeId || current.status === 'failed') {
    db.prepare("UPDATE panel_appearance SET theme_id=?,revision=revision%4294967295+1,status='pending' WHERE panel_id=?")
      .run(themeId,id);
  }
  return panelAppearance(db,id);
}

export function reportPanelAppearance(db: DatabaseSync, id: string, report: {
  revision: number; activeThemeId: string; applied: boolean;
}) {
  const current = panelAppearance(db,id);
  if (current.revision !== report.revision || !current.supported.includes(report.activeThemeId) ||
      (report.applied && current.themeId !== null && current.themeId !== report.activeThemeId)) return false;
  const status = report.applied ? 'applied' : 'failed';
  const result = db.prepare('UPDATE panel_appearance SET active_theme_id=?,status=? WHERE panel_id=? ' +
    'AND (active_theme_id IS NOT ? OR status<>?)').run(report.activeThemeId,status,id,report.activeThemeId,status);
  return result.changes > 0;
}
