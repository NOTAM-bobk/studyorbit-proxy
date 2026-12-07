// Local preview with no dependencies: Node's http server in front of the same
// handler the Worker and the Vercel entry use. The relay is Workers-only, so
// the page keeps the relays it shipped with here; everything else is identical.
//
//   npm run dev            http://127.0.0.1:8787
//   PORT=3001 HOST=0.0.0.0 npm run dev

import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { handle } from './proxy.js';

const PORT = Number(process.env.PORT || 8787);
const HOST = process.env.HOST || '127.0.0.1';
const ROBOTS = fileURLToPath(new URL('../public/robots.txt', import.meta.url));

const server = createServer(async (req, res) => {
  try {
    if (req.url === '/robots.txt') {
      const body = await readFile(ROBOTS);
      res.writeHead(200, {
        'content-type': 'text/plain; charset=utf-8',
        'cache-control': 'public, max-age=3600',
      });
      return res.end(body);
    }

    const origin = `http://${req.headers.host || `${HOST}:${PORT}`}`;
    const request = new Request(origin + req.url, {
      method: req.method,
      headers: req.headers,
      // Only GET/HEAD/OPTIONS are proxied, so a request body is never read.
    });

    const response = await handle(request, { UPSTREAM: process.env.UPSTREAM }, { relayPath: null });

    res.statusCode = response.status;
    if (response.statusText) res.statusMessage = response.statusText;
    for (const [name, value] of response.headers) res.setHeader(name, value);

    if (!response.body) return res.end();
    Readable.fromWeb(response.body).pipe(res);
  } catch (err) {
    if (!res.headersSent) {
      res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
    }
    res.end(`The mirror could not answer: ${(err && err.message) || err}\n`);
  }
});

server.listen(PORT, HOST, () => {
  console.log(`studyorbit-proxy on http://${HOST}:${PORT}  (upstream ${process.env.UPSTREAM || 'default'})`);
});
