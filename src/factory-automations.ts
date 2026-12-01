import type { DatabaseSync } from 'node:sqlite';
import { encodeSnapshot } from '../contracts/v1/constraints.mjs';
import { HttpError } from './contracts.ts';
import { switchMetric } from './metrics.ts';

const maxShortcuts = 6;
export const factorySwitchSourcePrefix = 'factory-action-';

export function factoryAutomationProfile(panelId: string) {
  return 'layout-automation-' + panelId;
}

function shortcuts(db: DatabaseSync, panelId: string) {
  return db.prepare(`
    SELECT id, name, version, mode FROM actions
    WHERE show_in_automations=1 AND enabled=1
      AND EXISTS (SELECT 1 FROM json_each(allowed_panels) WHERE value=?)
    ORDER BY name COLLATE NOCASE, id
  `).all(panelId) as {id: string; name: string; version: number; mode: 'switch' | 'trigger'}[];
}

export function checkAutomationCapacity(db: DatabaseSync, panelIds: string[]) {
  const panel = db.prepare("SELECT name FROM devices WHERE id=? AND kind='panel' AND revoked_at IS NULL");
  for (const id of panelIds) {
    const device = panel.get(id);
    if (device && shortcuts(db,id).length > maxShortcuts) {
      throw new HttpError(409,'capacity_exceeded',
        'A tela Automações de '+device.name+' já tem seis atalhos. Remova um atalho antes de adicionar outro.');
    }
  }
}

function displayLabel(name: string) {
  let label = '';
  for (const character of name.toWellFormed().replace(/[\u0000-\u001f\u007f]/g,' ').trim()) {
    if (Buffer.byteLength(label + character) > 96) return label;
    label += character;
  }
  return label || 'Ação';
}

export function factoryAutomationSnapshot(db: DatabaseSync, panelId: string) {
  const profileId = factoryAutomationProfile(panelId);
  const revision = 1;
  const widgets = shortcuts(db,panelId).map((action,index) => ({
    id: 'shortcut-'+action.version+'-'+action.id, kind:'button', actionId:action.id,
    rect:{x:8+104*(index%3),y:index < 3 ? 32 : 116,width:96,height:76},
    props:{label:displayLabel(action.name),...(action.mode === 'switch' ? {actionSwitch:true} : {})},
    ...(action.mode === 'switch' ? {binding:{sourceId:factorySwitchSourcePrefix+action.id,metric:switchMetric}} : {}),
  }));
  const layout = {
    schemaVersion:1,catalogVersion:1,profileId,revision,viewport:{width:320,height:240},
    navigation:{mode:'manual',pageIntervalMs:10000,idleResumeMs:30000,homePageId:'automation'},
    pages:[{id:'automation',title:'Automações',widgets}],
  };
  const {bytes,snapshotHash} = encodeSnapshot(layout);
  return {layout,bytes,reference:{profileId,revision,snapshotHash}};
}
