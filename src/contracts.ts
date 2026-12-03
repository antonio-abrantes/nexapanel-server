import { readFileSync } from 'node:fs';
import { contractIssue } from './schema.ts';

const bundle = JSON.parse(readFileSync(new URL('../contracts/v1/nexapanel.schema.json', import.meta.url), 'utf8'));
const api = JSON.parse(readFileSync(new URL('../contracts/v1/openapi.json', import.meta.url), 'utf8'));
const appearanceTheme = { type:'string', pattern:'^[a-z][a-z0-9-]{0,22}$', maxLength:23 };
const appearanceReport = {
  type:'object', additionalProperties:false, required:['revision','activeThemeId','applied'],
  properties:{
    revision:{type:'integer',minimum:1,maximum:4294967295},
    activeThemeId:appearanceTheme,
    applied:{type:'boolean'},
  },
};
const definitions = {
  ...bundle.$defs, ...api.components.schemas,
  PanelAppearance:{
    type:'object', additionalProperties:false, required:['themeId'],
    properties:{themeId:{anyOf:[{ type:'null' },appearanceTheme]}},
  },
  AppearanceReportMessage:{
    ...bundle.$defs.HeartbeatAckMessage,
    properties:{
      ...bundle.$defs.HeartbeatAckMessage.properties,
      type:{const:'appearance.report'}, payload:appearanceReport,
    },
  },
};

export class HttpError extends Error {
  status: number;
  code: string;
  field?: string;

  constructor(status: number, code: string, message: string, field?: string) {
    super(message);
    this.status = status;
    this.code = code;
    this.field = field;
  }
}

export function assertContract(name: string, value: unknown): void {
  const field = contractIssue(definitions, name, value);
  if (field) throw new HttpError(400, 'invalid_input', 'Campo incompatível com o contrato V1.', field);
}
