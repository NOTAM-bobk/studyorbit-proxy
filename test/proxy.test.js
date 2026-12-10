import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_UPSTREAM,
  handle,
  httpsRedirect,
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

test('adds no relay to the page when there is none or it is switched off', async () => {
  const html = '<html><head><title>t</title></head><body></body></html>';
  stub(() => new Response(html, { headers: { 'content-type': 'text/html' } }));

  const plain = await (await handle(mirror('/index.html'), {}, {})).text();
  assert.match(plain, /<title>t<\/title>/);
  assert.ok(!plain.includes('__rku'));

  const off = await (
    await handle(mirror('/index.html'), { INJECT_RELAY: 'off' }, { relayPath: '/sync/' })
  ).text();
  assert.equal(off, plain);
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
  assert.equal(body.forceHttps, true);

  globalThis.fetch = async () => {
    throw new Error('getaddrinfo ENOTFOUND');
  };
  const down = await handle(mirror('/__orbit'), {}, {});
  assert.equal(down.status, 503);
  assert.equal((await down.json()).ok, false);
});

test('strips the pop-under and the ad loader from the page', async () => {
  stub(
    () =>
      new Response(
        '<html><head><script>var keep=1</script>' +
          '<script async src="https://abscloud.org/1/x.js"></script>' +
          '<script>(function(){function h(){window.open("https://ad.example/1","_blank")}' +
          'document.addEventListener("click",h,true)})();</script>' +
          '<script type="module" src="./assets/app.js"></script></head><body></body></html>',
        { headers: { 'content-type': 'text/html' } },
      ),
  );

  const body = await (await handle(mirror('/'), {}, { relayPath: '/sync/' })).text();

  assert.ok(!body.includes('abscloud.org'));
  assert.ok(!body.includes('ad.example'));
  assert.match(body, /var keep=1/);
  assert.match(body, /assets\/app\.js/);
  // The relay line is still added to the cleaned document.
  assert.match(body, /location\.host/);
});

test('serves the app’s favicons from this origin', async () => {
  stub(() => new Response('png-bytes', { headers: { 'content-type': 'image/png' } }));

  const response = await handle(mirror('/__icon?domain=youtube.com&sz=64'), {}, {});

  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'image/png');
  assert.equal(
    calls[0].url,
    'https://www.google.com/s2/favicons?domain=youtube.com&sz=64',
  );
  assert.match(response.headers.get('cache-control'), /max-age=86400/);
});

test('a favicon that cannot be fetched is invisible, not broken', async () => {
  stub(() => new Response('nope', { status: 500 }));

  const response = await handle(mirror('/__icon?domain=down.test'), {}, {});

  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'image/gif');
  assert.ok((await response.arrayBuffer()).byteLength > 0);
});

test('points the app’s favicon requests at this origin', async () => {
  stub(
    () =>
      new Response('const u="https://www.google.com/s2/favicons?domain=x&sz=64";', {
        headers: { 'content-type': 'text/javascript' },
      }),
  );

  const body = await (await handle(mirror('/assets/app.js'), {}, {})).text();

  assert.equal(body, 'const u="/__icon?domain=x&sz=64";');
  assert.ok(!body.includes('google.com'));
});

test('gives the app’s chunks a new URL so a cached copy is not reused', async () => {
  stub(
    (url) =>
      new Response(
        url.endsWith('.js')
          ? 'import(`./BllPNuQ4-4c8f91.js`)'
          : '<html><head><script type="module" src="./assets/BjNmFlLG-4c8f91.js"></script></head><body></body></html>',
        {
          headers: {
            'content-type': url.endsWith('.js') ? 'text/javascript' : 'text/html',
          },
        },
      ),
  );

  const boot = await (await handle(mirror('/assets/BjNmFlLG-4c8f91.js'), {}, {})).text();
  assert.equal(boot, 'import(`./BllPNuQ4-4c8f91.js?v=2`)');

  const html = await (await handle(mirror('/'), {}, {})).text();
  assert.match(html, /src="\.\/assets\/BjNmFlLG-4c8f91\.js\?v=2"/);
});

test('has the app’s service worker drop the caches it filled before the rewrite', async () => {
  stub(
    () =>
      new Response(
        'importScripts("7325ab3155.js");\nself.addEventListener("install", () => self.skipWaiting());',
        { headers: { 'content-type': 'text/javascript' } },
      ),
  );

  const body = await (await handle(mirror('/76aab2ef72.js'), {}, {})).text();

  assert.match(body, /importScripts\("7325ab3155\.js"\)/);
  assert.match(body, /__orbitPurge/);
  assert.match(body, /caches\.delete/);

  // A bundle is not a worker and must not be given one.
  stub(() => new Response('const a=1;', { headers: { 'content-type': 'text/javascript' } }));
  const bundle = await (await handle(mirror('/assets/a.js'), {}, {})).text();
  assert.ok(!bundle.includes('__orbitPurge'));
});

test('injects once, before the document head closes', () => {
  const out = injectRelay('<html><head></head></html>', '/sync/');
  assert.equal(out.match(/<script>/g).length, 1);
  assert.ok(out.startsWith('<html><head><script>'));
  assert.ok(out.endsWith('</script></head></html>'));
});

test('moves bookmark icons saved against Google onto this origin', async () => {
  stub(
    () =>
      new Response('<html><head></head><body></body></html>', {
        headers: { 'content-type': 'text/html' },
      }),
  );

  const body = await (await handle(mirror('/'), {}, {})).text();

  // The app stores whole URLs in localStorage, so the bundle rewrite alone
  // would leave an existing bookmark pointing at Google.
  assert.match(body, /rk_bookmarks/);
  assert.match(body, /rk_bm2/);
  assert.match(body, /www\.google\.com\/s2\/favicons/);
  assert.match(body, /"\/__icon"/);
});

test('moves a plain-http visitor to https, where the engine can start', async () => {
  // A browser registers a service worker only on a secure origin. Over http
  // the app's shell loads and its engine never does, so this address is not a
  // working copy of the page -- it is answered before anything is fetched.
  const response = await handle(
    new Request('http://mirror.test/grade/3?x=1', { headers: { accept: 'text/html' } }),
    {},
    { relayPath: '/sync/' },
  );

  assert.equal(response.status, 308);
  assert.equal(response.headers.get('location'), 'https://mirror.test/grade/3?x=1');
  assert.equal(calls.length, 0);

  assert.equal(httpsRedirect(new Request('https://mirror.test/'), {}), null);
  // A front end that terminates TLS and says so is believed: redirecting in
  // front of it would loop.
  assert.equal(
    httpsRedirect(
      new Request('http://mirror.test/', { headers: { 'x-forwarded-proto': 'https' } }),
      {},
    ),
    null,
  );
});

test('leaves a local preview on http and can be switched off', () => {
  const local = ['http://localhost:3001/', 'http://127.0.0.1:8787/', 'http://192.168.1.5:8787/', 'http://box.local/'];
  for (const href of local) {
    assert.equal(httpsRedirect(new Request(href), {}), null, href);
  }

  const forced = httpsRedirect(new Request('http://mirror.test/'), { FORCE_HTTPS: 'off' });
  assert.equal(forced, null);
});

test('tells a visitor when the browser cannot run the app at all', async () => {
  stub(
    () =>
      new Response('<html><head></head><body></body></html>', {
        headers: { 'content-type': 'text/html' },
      }),
  );

  const body = await (await handle(mirror('/'), {}, { relayPath: '/sync/' })).text();

  // Private windows and in-app browsers have no service worker; the app would
  // show an empty frame with no reason. The page waits for the app's own
  // registration, retries on a slow connection, and removes the line again if
  // the worker turns up late.
  assert.match(body, /__orbitNotice/);
  assert.match(body, /isSecureContext/);
  assert.match(body, /serviceWorker"in navigator/);
  assert.match(body, /serviceWorker\.getRegistration\(\)/);
  assert.match(body, /hideNotice/);
  assert.match(body, /controllerchange/);
  assert.match(body, /normal browser tab/);
});

test('removes the ad scripts even with no relay configured', async () => {
  stub(
    () =>
      new Response(
        '<html><head><script src="https://abscloud.org/x.js"></script></head><body></body></html>',
        { headers: { 'content-type': 'text/html' } },
      ),
  );

  const body = await (await handle(mirror('/'), {}, {})).text();

  assert.ok(!body.includes('abscloud.org'));
  assert.match(body, /rk_bookmarks/);
  assert.ok(!body.includes('__rku'));
});
