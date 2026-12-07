import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_UPSTREAM,
  handle,
  injectRelay,
  rewriteLocation,
  upstreamFor,
  withCharset,
} from '../src/proxy.js';

// The handler reads the platform's fetch at call time, so a stub is all the
// upstream this needs: no network in the test run.
const realFetch = globalThis.fetch;
let calls = [];

function stub(handler) {
  calls = [];
  globalThis.fetch = async (input, init = {}) => {
    const url = String(input);
    calls.push({ url, init });
    return handler(url, init);
  };
}

afterEach(() => {
  globalThis.fetch = realFetch;
  calls = [];
});

const mirror = (path, init) => new Request(`https://mirror.test${path}`, init);

test('maps paths onto the upstream directory', () => {
  assert.equal(upstreamFor('/', '').href, `${DEFAULT_UPSTREAM}index.html`);
  assert.equal(upstreamFor('/index.svg', '').href, `${DEFAULT_UPSTREAM}index.svg`);
  assert.equal(
    upstreamFor('/assets/app.js', '?v=2').href,
    `${DEFAULT_UPSTREAM}assets/app.js?v=2`,
  );
});

test('refuses paths that would leave the upstream directory', () => {
  assert.equal(upstreamFor('/../../elsewhere', ''), null);
  assert.equal(upstreamFor(String.raw`/\\evil.example/x`, ''), null);
  assert.equal(upstreamFor('/x/../../../y', ''), null);

  // An encoded traversal is a literal key for a public bucket, not a way out.
  const encoded = upstreamFor('/..%2fadmin', '');
  assert.ok(encoded);
  assert.ok(encoded.pathname.startsWith('/studyorbit/'));
});

test('keeps upstream redirects pointing at this origin', () => {
  assert.equal(
    rewriteLocation(`${DEFAULT_UPSTREAM}index.html`, DEFAULT_UPSTREAM, 'https://mirror.test'),
    'https://mirror.test/index.html',
  );
  assert.equal(
    rewriteLocation('/studyorbit/assets/a.css?x=1#top', DEFAULT_UPSTREAM, 'https://mirror.test'),
    'https://mirror.test/assets/a.css?x=1#top',
  );
  assert.equal(
    rewriteLocation('https://elsewhere.test/x', DEFAULT_UPSTREAM, 'https://mirror.test'),
    'https://elsewhere.test/x',
  );
});

test('declares a charset only where the type needs one', () => {
  assert.equal(withCharset('text/javascript'), 'text/javascript; charset=utf-8');
  assert.equal(withCharset('text/html; charset=utf-8'), 'text/html; charset=utf-8');
  assert.equal(withCharset('text/html;charset=iso-8859-1'), 'text/html;charset=iso-8859-1');
  assert.equal(withCharset('image/svg+xml'), 'image/svg+xml; charset=utf-8');
  assert.equal(withCharset('application/wasm'), 'application/wasm');
  assert.equal(withCharset(undefined), undefined);
});

test('answers the root with the app and drops headers about the encoded body', async () => {
  stub(
    () =>
      new Response('<html><head></head><body>app</body></html>', {
        status: 200,
        headers: {
          'content-type': 'text/html',
          'content-encoding': 'gzip',
          'content-length': '1234',
          'set-cookie': 'a=b',
          'x-amz-id-2': 'request',
          'cache-control': 'public, max-age=300',
        },
      }),
  );

  const response = await handle(mirror('/'), {}, {});

  assert.equal(response.status, 200);
  assert.equal(calls[0].url, `${DEFAULT_UPSTREAM}index.html`);
  assert.equal(calls[0].init.method, 'GET');
  assert.equal(response.headers.get('content-encoding'), null);
  assert.equal(response.headers.get('content-length'), null);
  assert.equal(response.headers.get('set-cookie'), null);
  assert.equal(response.headers.get('x-amz-id-2'), null);
  assert.equal(response.headers.get('content-type'), 'text/html; charset=utf-8');
  assert.equal(response.headers.get('x-robots-tag'), 'noindex, nofollow');
  assert.equal(response.headers.get('cache-control'), 'public, max-age=300');
  assert.match(await response.text(), /app/);
});

test('forwards only the headers a static origin needs', async () => {
  stub(() => new Response('ok', { headers: { 'content-type': 'text/plain' } }));

  await handle(
    mirror('/assets/a.js', {
      headers: {
        accept: '*/*',
        cookie: 'session=secret',
        authorization: 'Bearer secret',
        referer: 'https://mirror.test/index.html',
        range: 'bytes=0-10',
      },
    }),
    {},
    {},
  );

  const sent = new Headers(calls[0].init.headers);
  assert.equal(sent.get('accept'), '*/*');
  // S3 stores these gzip-encoded, and the runtime decodes the compressed
  // prefix before the proxy sees it: a partial response would be wrong bytes.
  assert.equal(sent.get('range'), null);
  assert.equal(sent.get('cookie'), null);
  assert.equal(sent.get('authorization'), null);
  assert.equal(sent.get('referer'), null);
});

test('answers HEAD without a body even if upstream sends one', async () => {
  stub(() => new Response('body', { status: 200, headers: { 'content-type': 'text/html' } }));

  const response = await handle(mirror('/index.html', { method: 'HEAD' }), {}, {});

  assert.equal(response.status, 200);
  assert.equal(response.body, null);
});

test('ignores Range and stops advertising it, rather than serving a decoded slice', async () => {
  stub(
    () =>
      new Response('the whole file', {
        headers: {
          'content-type': 'text/css',
          'accept-ranges': 'bytes',
          'content-encoding': 'gzip',
        },
      }),
  );

  const response = await handle(
    mirror('/assets/a.css', { headers: { range: 'bytes=0-9' } }),
    {},
    {},
  );

  assert.equal(response.status, 200);
  assert.equal(response.headers.get('accept-ranges'), null);
  assert.equal(await response.text(), 'the whole file');
});

test('passes a conditional request through and keeps a 304 empty', async () => {
  stub(
    () =>
      new Response(null, {
        status: 304,
        headers: { etag: '"abc"', 'content-encoding': 'gzip' },
      }),
  );

  const response = await handle(
    mirror('/assets/a.js', { headers: { 'if-none-match': '"abc"' } }),
    {},
    {},
  );

  assert.equal(response.status, 304);
  assert.equal(response.headers.get('etag'), '"abc"');
  assert.equal(response.headers.get('content-encoding'), null);
  assert.equal(response.body, null);
  assert.equal(new Headers(calls[0].init.headers).get('if-none-match'), '"abc"');
});

test('refuses methods the mirror cannot answer', async () => {
  const response = await handle(mirror('/', { method: 'POST' }), {}, {});

  assert.equal(response.status, 405);
  assert.equal(response.headers.get('allow'), 'GET, HEAD, OPTIONS');
  assert.equal(calls.length, 0);

  const preflight = await handle(mirror('/', { method: 'OPTIONS' }), {}, {});
  assert.equal(preflight.status, 204);
});

test('sends a navigation to the app, but lets a missing asset fail', async () => {
  stub((url) =>
    url.endsWith('/index.html')
      ? new Response('<html>app</html>', { headers: { 'content-type': 'text/html' } })
      : new Response('<Error/>', {
          status: 403,
          headers: { 'content-type': 'application/xml' },
        }),
  );

  const navigation = await handle(
    mirror('/grade/3/worksheets', { headers: { accept: 'text/html,application/xhtml+xml' } }),
    {},
    {},
  );
  assert.equal(navigation.status, 200);
  assert.equal(navigation.headers.get('x-orbit-fallback'), 'index.html');
  assert.match(await navigation.text(), /app/);

  const asset = await handle(
    mirror('/assets/missing.js', { headers: { accept: '*/*' } }),
    {},
    {},
  );
  assert.equal(asset.status, 403);
  assert.equal(asset.headers.get('x-orbit-fallback'), null);
});

test('points the page at the relay this deployment serves', async () => {
  stub(
    () =>
      new Response('<html><head><title>t</title></head><body></body></html>', {
        headers: { 'content-type': 'text/html' },
      }),
  );

  const body = await (
    await handle(mirror('/index.html'), {}, { relayPath: '/sync/' })
  ).text();

  // Built from the page's own location, so a proxy in front of the Worker
  // cannot make it dial a private host or a ws:// URL on an https:// page.
  assert.match(body, /location\.host/);
  assert.match(body, /location\.protocol==="https:"\?"wss:":"ws:"/);
  assert.match(body, /\+"\/sync\/"/);
  assert.ok(!body.includes('mirror.test'));
  assert.match(body, /window\.__rku=\[r\]\.concat\(l\)/);
  assert.ok(body.indexOf('/sync/') < body.indexOf('</head>'));
});

test('leaves the page alone when there is no relay or it is switched off', async () => {
  const html = '<html><head><title>t</title></head><body></body></html>';
  stub(() => new Response(html, { headers: { 'content-type': 'text/html' } }));

  const plain = await (await handle(mirror('/index.html'), {}, {})).text();
  assert.equal(plain, html);

  const off = await (
    await handle(mirror('/index.html'), { INJECT_RELAY: 'off' }, { relayPath: '/sync/' })
  ).text();
  assert.equal(off, html);
});

test('reports upstream health without guessing', async () => {
  stub(() => new Response(null, { status: 200 }));

  const healthy = await handle(mirror('/__orbit'), {}, { relayPath: '/sync/' });
  assert.equal(healthy.status, 200);
  const body = await healthy.json();
  assert.equal(body.ok, true);
  assert.equal(body.upstreamStatus, 200);
  assert.equal(body.relay, '/sync/');
  assert.equal(body.injectRelay, true);

  globalThis.fetch = async () => {
    throw new Error('getaddrinfo ENOTFOUND');
  };
  const down = await handle(mirror('/__orbit'), {}, {});
  assert.equal(down.status, 503);
  assert.equal((await down.json()).ok, false);
});

test('injects once, before the document head closes', () => {
  const out = injectRelay('<html><head></head></html>', '/sync/');
  assert.equal(out.match(/<script>/g).length, 1);
  assert.ok(out.startsWith('<html><head><script>'));
  assert.ok(out.endsWith('</script></head></html>'));
});
