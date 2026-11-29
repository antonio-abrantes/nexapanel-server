import { createServer as createHttpServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { createActions } from './actions.ts';
import { createActionRegistry } from './action-registry.ts';
import { readConfig } from './config.ts';
import { hasAdministrator } from './auth.ts';
import { openDatabase } from './database.ts';
import { createClock } from './clock.ts';
import { allowedConnection, addressKey, createHttp, rateLimit } from './http.ts';
import { createLive } from './live.ts';
import { createDestinationPolicy } from './http-destination.ts';
import { createSources } from './sources.ts';

async function run() {
  const config = readConfig();
  const policy = createDestinationPolicy(config.sourcePrivateCidrs);
  const { db,key } = openDatabase(config.dataDir,config.setupToken);
  const clock = createClock(db);
  const sources = createSources(db,key,policy);
  const registry = createActionRegistry(db,key);
  const actions = createActions(db,registry,policy);
  const live = createLive(db,clock,sources,actions);
  const limit = rateLimit();
  const handler = createHttp(config,db,live,limit,clock,sources,registry,actions);
  const options = {requestTimeout:15000,headersTimeout:10000,keepAliveTimeout:3000,maxHeaderSize:8192};
  const server = config.tls
    ? createHttpsServer({...options,...config.tls,minVersion:'TLSv1.2'},handler)
    : createHttpServer(options,handler);
  server.maxConnections = 160;
  server.on('upgrade',(request,socket,head) => {
    if (!allowedConnection(config,request) || !limit('upgrade:'+addressKey(request),60)) {
      socket.once('error',() => socket.destroy());
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      return;
    }
    live.upgrade(request,socket,head);
  });

  let stopping = false;
  function shutdown() {
    if (stopping) return;
    stopping = true;
    server.close(() => {
      db.close();
      console.log('NexaPanel encerrado.');
    });
    clock.close();
    sources.close();
    actions.close();
    live.close();
    server.closeIdleConnections();
    const hardStop = setTimeout(() => server.closeAllConnections(),5000);
    hardStop.unref();
  }

  try {
    await new Promise<void>((resolve,reject) => {
      server.once('error',reject);
      server.listen(config.port,config.host,() => {
        server.off('error',reject);
        resolve();
      });
    });
  } catch(error) {
    live.close();
    actions.close();
    db.close();
    throw error;
  }
  process.once('SIGINT',shutdown);
  process.once('SIGTERM',shutdown);
  clock.start(live.publishClock);
  sources.start();
  console.log('NexaPanel em '+(config.tls ? 'https://' : 'http://')+
    (config.host.includes(':') ? '['+config.host+']' : config.host)+':'+config.port);
  if (!hasAdministrator(db)) console.log('Abra a página inicial para criar o primeiro administrador com seu token de setup.');
}

run().catch(error => {
  console.error('Falha ao iniciar NexaPanel. '+(error instanceof Error ? error.message : 'Erro inesperado.'));
  process.exitCode=1;
});
