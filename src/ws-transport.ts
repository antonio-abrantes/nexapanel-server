import { createHash } from 'node:crypto';
import type { Duplex } from 'node:stream';
import type { IncomingMessage } from 'node:http';

const protocolGuid = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const utf8Decoder = new TextDecoder('utf-8', { fatal: true });
const maxMessageBytes = 16384;

export function handshakeKey(request: IncomingMessage) {
  const key = request.headers['sec-websocket-key'];
  const connection = request.headers.connection?.toLowerCase().split(',').map(part => part.trim()) ?? [];
  if (request.method !== 'GET' || request.headers.upgrade?.toLowerCase() !== 'websocket' ||
      !connection.includes('upgrade') || request.headers['sec-websocket-version'] !== '13' ||
      typeof key !== 'string' || !/^[A-Za-z0-9+/]{22}==$/.test(key) || Buffer.from(key,'base64').length !== 16) return null;
  return createHash('sha1').update(key + protocolGuid).digest('base64');
}

function frame(opcode: number, payload: Buffer) {
  const header = Buffer.alloc(payload.length < 126 ? 2 : 4);
  header[0] = 0x80 | opcode;
  if (payload.length < 126) header[1] = payload.length;
  else {
    header[1] = 126;
    header.writeUInt16BE(payload.length,2);
  }
  return Buffer.concat([header,payload]);
}

function closeCode(payload: Buffer) {
  if (payload.length === 0) return 1000;
  if (payload.length === 1) return 1002;
  const code = payload.readUInt16BE();
  if (!(code >= 3000 && code <= 4999) &&
      ![1000,1001,1002,1003,1007,1008,1009,1010,1011,1012,1013,1014].includes(code)) return 1002;
  try { utf8Decoder.decode(payload.subarray(2)); } catch { return 1007; }
  return code;
}

export function createTransport(socket: Duplex, onMessage: (text: string, bytes: number) => void, onClose: () => void) {
  let pending = Buffer.alloc(0);
  let parts: Buffer[] = [];
  let fragmentedBytes = 0;
  let open = true;

  function cleanup() {
    if (!open) return;
    open = false;
    onClose();
  }

  function finish(code: number) {
    if (!open) return;
    cleanup();
    const payload = Buffer.alloc(2);
    payload.writeUInt16BE(code);
    socket.end(frame(8,payload));
    const deadline = setTimeout(() => socket.destroy(),1000);
    deadline.unref();
  }

  function send(opcode: number, payload: Buffer) {
    if (!open || socket.destroyed) return false;
    if (socket.writableLength > maxMessageBytes * 2) {
      finish(1008);
      return false;
    }
    socket.write(frame(opcode,payload));
    return true;
  }

  function complete(payload: Buffer, final: boolean, opcode: number) {
    if (opcode === 8) return finish(closeCode(payload));
    if (opcode === 9) { send(10,payload); return; }
    if (opcode === 10) return;
    if ((opcode === 0 && parts.length === 0) || (opcode === 1 && parts.length > 0)) return finish(1002);
    if (!final || parts.length) {
      parts.push(payload);
      fragmentedBytes += payload.length;
      if (!final) return;
      payload = Buffer.concat(parts,fragmentedBytes);
      parts = [];
      fragmentedBytes = 0;
    }
    let decoded: string;
    try { decoded = utf8Decoder.decode(payload); }
    catch { return finish(1007); }
    onMessage(decoded,payload.length);
  }

  function receive(chunk: Buffer) {
    if (!open || !chunk.length) return;
    pending = pending.length ? Buffer.concat([pending,chunk]) : chunk;
    while (open && pending.length >= 2) {
      const fin = Boolean(pending[0] & 0x80);
      const opcode = pending[0] & 0x0f;
      const control = opcode >= 8;
      let size = pending[1] & 0x7f;
      const masked = Boolean(pending[1] & 0x80);
      if ((pending[0] & 0x70) || !masked || ![0,1,8,9,10].includes(opcode) || (control && (!fin || size > 125))) {
        finish(opcode === 2 ? 1003 : 1002);
        return;
      }
      let start = 2;
      if (size === 127) { finish(1009); return; }
      if (size === 126) {
        if (pending.length < 4) return;
        size = pending.readUInt16BE(2);
        if (size < 126) { finish(1002); return; }
        start = 4;
      }
      if (!control && size + fragmentedBytes > maxMessageBytes) { finish(1009); return; }
      if (!control && parts.length >= 128) { finish(1009); return; }
      if (pending.length < start + 4 + size) return;
      const mask = pending.subarray(start,start+4);
      const payload = Buffer.from(pending.subarray(start+4,start+4+size));
      pending = pending.subarray(start+4+size);
      for (let index = 0; index < payload.length; index++) payload[index] ^= mask[index & 3];
      complete(payload,fin,opcode);
    }
  }

  socket.on('data',receive);
  socket.once('error',() => { cleanup(); socket.destroy(); });
  socket.once('end',() => { cleanup(); socket.end(); });
  socket.once('close',cleanup);
  return { receive,finish,sendText: (message: string) => send(1,Buffer.from(message,'utf8')) };
}
