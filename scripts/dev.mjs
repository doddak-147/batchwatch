import { mkdir, readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openLocalDatabase } from '../src/local-db.mjs';

await import('./build.mjs');
const { default: worker, monitorFor } = await import('../dist/server/index.js');
const root = fileURLToPath(new URL('../', import.meta.url));
const path = resolve(root, process.env.BATCHWATCH_DB ?? '.batchwatch/monitor.sqlite');
const port = Number(process.env.BATCHWATCH_PORT ?? 4280);
await mkdir(dirname(path), { recursive: true });
const schema = await readFile(new URL('../drizzle/0000_batchwatch.sql', import.meta.url), 'utf8');
const database = openLocalDatabase(path, schema);
const env = { DB: database };
const monitor = monitorFor(database);
await monitor.maintain();

const timer = setInterval(() => {
  monitor.maintain().catch((error) => console.error('Schedule check failed:', error));
}, 2000);
timer.unref();

const server = createServer(async (incoming, outgoing) => {
  try {
    const url = new URL(incoming.url, 'http://127.0.0.1:' + port);
    const method = incoming.method;
    const options = { method, headers: incoming.headers };
    if (method !== 'GET' && method !== 'HEAD') {
      const chunks = [];
      let size = 0;
      for await (const chunk of incoming) {
        size += chunk.length;
        if (size > 8192) {
          outgoing.writeHead(413).end();
          return;
        }
        chunks.push(chunk);
      }
      options.body = Buffer.concat(chunks);
    }
    const response = await worker.fetch(new Request(url, options), env);
    outgoing.writeHead(response.status, Object.fromEntries(response.headers));
    outgoing.end(Buffer.from(await response.arrayBuffer()));
  } catch (error) {
    console.error('Local HTTP request failed:', error);
    if (!outgoing.headersSent) outgoing.writeHead(500);
    outgoing.end();
  }
});
server.listen(port, '127.0.0.1', () => console.log('Local: http://127.0.0.1:' + port));

function stop() {
  clearInterval(timer);
  server.close(() => database.close());
}
process.once('SIGINT', stop);
process.once('SIGTERM', stop);
