import { readFileSync } from 'node:fs';
import { get as getHttp } from 'node:http';
import { get as getHttps } from 'node:https';

const port = Number(process.env.NEXAPANEL_PORT ?? '8787');
const certificate = process.env.NEXAPANEL_TLS_CERT;
const options = { hostname: '127.0.0.1', port, path: '/health', timeout: 3000 };
const get = certificate ? getHttps : getHttp;
const tls = certificate ? {
  ca: readFileSync(certificate),
  allowPartialTrustChain: true,
  checkServerIdentity: () => undefined,
} : {};
const request = get({ ...options, ...tls }, response => {
  response.resume();
  if (response.statusCode !== 200) process.exitCode = 1;
});
request.on('timeout', () => request.destroy());
request.on('error', () => { process.exitCode = 1; });
