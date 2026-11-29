import { readFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const projectDir = fileURLToPath(new URL('../', import.meta.url));

export function loopback(address: string | undefined) {
  return address === '::1' || /^(?:127\.|::ffff:127\.)/.test(address ?? '');
}

export function readConfig(env = process.env) {
  const host = env.NEXAPANEL_HOST ?? '127.0.0.1';
  if (!isIP(host)) throw new Error('NEXAPANEL_HOST precisa ser um endereço IP.');
  const value = env.NEXAPANEL_PORT ?? '8787';
  const port = Number(value);
  if (!/^\d+$/.test(value) || port < 1 || port > 65535) throw new Error('NEXAPANEL_PORT inválida.');
  const lanValue = env.NEXAPANEL_HTTP_LAN ?? '0';
  if (!['0', '1'].includes(lanValue)) throw new Error('NEXAPANEL_HTTP_LAN aceita somente 0 ou 1.');
  const allowHttpLan = lanValue === '1';
  const cert = env.NEXAPANEL_TLS_CERT;
  const key = env.NEXAPANEL_TLS_KEY;
  if (Boolean(cert) !== Boolean(key)) throw new Error('Informe NEXAPANEL_TLS_CERT e NEXAPANEL_TLS_KEY juntos.');
  const tls = cert && key ? { cert: readFileSync(cert), key: readFileSync(key) } : undefined;
  if (!tls && !allowHttpLan && !loopback(host)) throw new Error('Para escutar fora do loopback, configure TLS ou habilite NEXAPANEL_HTTP_LAN=1.');
  const setupToken = env.NEXAPANEL_SETUP_TOKEN;
  if (setupToken && (setupToken.length < 32 || setupToken.length > 256)) {
    throw new Error('NEXAPANEL_SETUP_TOKEN precisa ter entre 32 e 256 caracteres.');
  }
  return { host, port, tls, allowHttpLan, setupToken, sourcePrivateCidrs: env.NEXAPANEL_SOURCE_PRIVATE_CIDRS ?? '',
    dataDir: resolve(env.NEXAPANEL_DATA_DIR ?? resolve(projectDir, '.data')) };
}

export type Config = ReturnType<typeof readConfig>;
