import { copyFileSync, constants, mkdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync, backup } from 'node:sqlite';
import { readConfig } from './config.ts';
import { databaseName, keyName } from './database.ts';

const destination = process.argv[2];
if (!destination || process.argv.length !== 3) {
  throw new Error('Uso: npm run backup -- <novo-diretorio>');
}

const { dataDir } = readConfig();
const output = resolve(destination);
const sourceKey = join(dataDir, keyName);
if (statSync(sourceKey).size !== 32) throw new Error('Chave persistente inválida.');
const source = new DatabaseSync(join(dataDir, databaseName), { readOnly: true });
try {
  mkdirSync(output, { mode: 0o700 });
  const file = join(output, databaseName);
  await backup(source, file);
  const restored = new DatabaseSync(file, { readOnly: true });
  try {
    const checks = restored.prepare('PRAGMA integrity_check').all();
    if (checks.length !== 1 || checks[0].integrity_check !== 'ok') {
      throw new Error('O backup falhou na verificação de integridade.');
    }
  } finally {
    restored.close();
  }
  copyFileSync(sourceKey, join(output, keyName), constants.COPYFILE_EXCL);
  console.log('Backup gravado em ' + output);
} finally {
  source.close();
}
