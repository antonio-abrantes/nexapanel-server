import { Resolver } from 'node:dns/promises';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { BlockList, isIP } from 'node:net';
import { HttpError } from './contracts.ts';

const privateNetwork = new BlockList();
for (const [ip,bits] of [['10.0.0.0',8], ['172.16.0.0',12], ['192.168.0.0',16]] as const) privateNetwork.addSubnet(ip,bits);
privateNetwork.addSubnet('fc00::',7,'ipv6');
const blocked = new BlockList();
for (const [ip,bits] of [
  ['0.0.0.0',8], ['100.64.0.0',10], ['127.0.0.0',8], ['168.63.129.16',32], ['169.254.0.0',16], ['192.0.0.0',24],
  ['192.0.2.0',24], ['192.88.99.0',24], ['198.18.0.0',15], ['198.51.100.0',24], ['203.0.113.0',24], ['224.0.0.0',3],
] as const) blocked.addSubnet(ip,bits);
for (const [ip,bits] of [['2001::',23], ['2001:db8::',32], ['2002::',16], ['3fff::',20]] as const) {
  blocked.addSubnet(ip,bits,'ipv6');
}
const publicV6 = new BlockList();
publicV6.addSubnet('2000::',3,'ipv6');
const maxBody = 256 * 1024;
export type OutboundRequest = { url: string; headers: Record<string,string>; method: string; body?: unknown };

export class SourceReadError extends Error {
  readonly code: string;

  constructor(code: string) {
    super(code);
    this.code = code;
  }
}

export function destinationUrl(value: string) {
  let url: URL;
  try { url = new URL(value); }
  catch { throw new HttpError(400,'invalid_input','Informe uma URL HTTP ou HTTPS válida.','url'); }
  if (!['http:','https:'].includes(url.protocol) || url.username || url.password || url.href.includes('#')) {
    throw new HttpError(400,'invalid_input','Use HTTP ou HTTPS, com a autenticação nos cabeçalhos.','url');
  }
  return url;
}

export function createDestinationPolicy(ranges = '') {
  const allow = new BlockList();
  const entries = ranges.split(',').map(value => value.trim()).filter(Boolean);
  for (const entry of entries) {
    const [ip,bits,extra] = entry.split('/');
    const family = isIP(ip);
    const type = family === 4 ? 'ipv4' : 'ipv6';
    const prefix = Number(bits);
    const minimum = family === 6 ? 7 : ip.startsWith('10.') ? 8 : ip.startsWith('172.') ? 12 : 16;
    if (!family || !/^\d+$/.test(bits ?? '') || extra !== undefined ||
        prefix < minimum || prefix > (family === 4 ? 32 : 128) ||
        (family === 6 && !/^f[cd]/i.test(ip)) || !privateNetwork.check(ip,type)) {
      throw new Error('Use CIDRs de rede privada em NEXAPANEL_SOURCE_PRIVATE_CIDRS.');
    }
    allow.addSubnet(ip,prefix,type);
  }

  function permits(ip: string) {
    const family = isIP(ip);
    if (!family) return false;
    const type = family === 4 ? 'ipv4' : 'ipv6';
    if (family === 6 && !/^f[cd]/i.test(ip) && !publicV6.check(ip,'ipv6')) return false;
    if (blocked.check(ip,type)) return false;
    if (privateNetwork.check(ip,type)) return allow.check(ip,type);
    return true;
  }

  async function resolve(host: string, signal: AbortSignal) {
    if (isIP(host)) return [host];
    if (host === 'localhost' || host.endsWith('.localhost') || !host.includes('.')) {
      throw new SourceReadError('destination_blocked');
    }
    const dns = new Resolver({timeout:1000,tries:2});
    const cancel = () => dns.cancel();
    signal.throwIfAborted();
    signal.addEventListener('abort',cancel,{once:true});
    const query = (result: Promise<string[]>) => result.catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENODATA' || error.code === 'ENOTFOUND') return [];
      throw new SourceReadError('dns_error');
    });
    try {
      return (await Promise.all([query(dns.resolve4(host)),query(dns.resolve6(host))])).flat();
    } finally {
      signal.removeEventListener('abort',cancel);
      dns.cancel();
    }
  }

  async function exchange(input: OutboundRequest, signal: AbortSignal) {
    const url = destinationUrl(input.url);
    const host = url.hostname.replace(/^\[|\]$/g,'');
    const addresses = await resolve(host,signal);
    signal.throwIfAborted();
    if (addresses.length === 0) throw new SourceReadError('dns_error');
    if (!addresses.every(permits)) throw new SourceReadError('destination_blocked');
    const address = addresses[0];
    const family = isIP(address);
    const request = url.protocol === 'https:' ? httpsRequest : httpRequest;
    const body = input.body === undefined ? undefined : Buffer.from(JSON.stringify(input.body));
    if (body && body.length > 16384) throw new SourceReadError('request_limit');
    return new Promise<{status: number; json: unknown}>((done,fail) => {
      const req = request(url,{
        method:input.method, agent:false, autoSelectFamily:false, family, signal, maxHeaderSize:8192,
        headers:{Accept:'application/json', ...input.headers,
          ...(body && {'content-type':'application/json','content-length':String(body.length)})},
        // Use the verified address while preserving the hostname used for TLS and HTTP.
        lookup:(_host,_opts,callback) => callback(null,address,family),
      },response => {
        const status = response.statusCode ?? 0;
        if (status < 200 || status >= 300) {
          done({status,json:undefined});
          response.destroy();
          return;
        }
        const chunks: Buffer[] = [];
        let size = 0;
        response.on('error',fail);
        function tooLarge() {
          fail(new SourceReadError('response_limit'));
          response.destroy();
        }
        if (Number(response.headers['content-length']) > maxBody) { tooLarge(); return; }
        response.on('data',(chunk: Buffer) => {
          size += chunk.length;
          if (size > maxBody) { tooLarge(); return; }
          chunks.push(chunk);
        });
        response.on('end',() => {
          try { done({status,json:JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks,size)))}); }
          catch { done({status,json:undefined}); }
        });
      });
      req.on('error',fail);
      req.end(body);
    });
  }
  async function getJson(url: string, headers: Record<string,string>, signal: AbortSignal) {
    const {status,json} = await exchange({url,headers,method:'GET'},signal);
    if (status < 200 || status >= 300) throw new SourceReadError(status >= 300 && status < 400 ? 'redirect_blocked' :
      status === 401 || status === 403 ? 'unauthorized' : 'http_error');
    if (json === undefined) throw new SourceReadError('json_invalid');
    return json;
  }
  return { permits,getJson,exchange };
}
