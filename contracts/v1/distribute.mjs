import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const source = dirname(fileURLToPath(import.meta.url));
const portable = ['nexapanel.schema.json', 'catalog.json', '.gitattributes'];
const serverOnly = ['openapi.json', 'examples.json', 'constraints.mjs', 'layout.mjs'];
const manifestFile = 'manifest.json';

function hashes(directory, names) {
  return Object.fromEntries(names.map(name => [
    name, createHash('sha256').update(readFileSync(join(directory, name))).digest('hex'),
  ]));
}

function currentManifest() {
  const { contractVersion, protocolVersion, schemaVersion, catalogVersion } =
    JSON.parse(readFileSync(join(source, 'catalog.json'), 'utf8'));
  return {
    origin: 'nexapanel-server/contracts/v1',
    contractVersion,
    protocolVersion,
    schemaVersion,
    catalogVersion,
    algorithm: 'sha256',
    files: hashes(source, portable),
    serverFiles: hashes(source, serverOnly),
  };
}

function assertHashes(directory, expected) {
  const actual = hashes(directory, Object.keys(expected));
  for (const [name, hash] of Object.entries(expected)) {
    if (actual[name] !== hash) throw new Error('SHA-256 divergente em ' + join(directory, name));
  }
}

function readManifest(directory) {
  return JSON.parse(readFileSync(join(directory, manifestFile), 'utf8'));
}

function assertManifest(directory, expected) {
  const actual = readManifest(directory);
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error('Manifesto divergente em ' + directory);
  }
}

function run() {
  const [action = 'verify', target, ...extra] = process.argv.slice(2);
  if (extra.length || !['seal', 'verify', 'export'].includes(action) ||
      (action === 'seal' && target) || (action === 'export' && !target)) {
    throw new Error('Uso: node distribute.mjs seal | verify [diretório] | export <diretório>');
  }

  const generated = currentManifest();
  if (action === 'seal') {
    writeFileSync(join(source, manifestFile), JSON.stringify(generated, null, 2) + '\n', 'utf8');
    console.log('Manifesto gerado para ' + generated.contractVersion);
    return;
  }

  assertManifest(source, generated);
  if (!target) {
    console.log('Contrato canônico ' + generated.contractVersion + ' verificado');
    return;
  }

  const directory = resolve(target);
  if (action === 'export') {
    if (directory === source) throw new Error('Escolha um destino diferente do contrato canônico.');
    mkdirSync(directory, { recursive: true });
    for (const name of [...portable, manifestFile]) {
      const destination = join(directory, name);
      if (existsSync(destination) &&
          !readFileSync(destination).equals(readFileSync(join(source, name)))) {
        throw new Error('Arquivo do contrato já existe com outro conteúdo: ' + destination);
      }
    }
    for (const name of [...portable, manifestFile]) copyFileSync(join(source, name), join(directory, name));
  }

  assertManifest(directory, generated);
  assertHashes(directory, generated.files);
  console.log('Cópia ' + generated.contractVersion + ' verificada em ' + directory);
}

try {
  run();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
