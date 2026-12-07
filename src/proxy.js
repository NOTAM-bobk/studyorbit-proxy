// ================================================================ the mirror
//
// One upstream, one origin. A request for a path is answered with the same
// path under UPSTREAM, and the body is passed through untouched. That is what
// keeps a bundled single-page app working from another host: its own URLs are
// relative to the document (`./assets/...`, `/m/...`, `/sync/`), so as long as
// the document is served from here, they all come back here.
//
// The upstream below is a StudyLeaf-themed wrapper and the browser app it
// frames, sitting in a public S3 bucket. This file never contains that app
// and rewrites nothing inside it, with one documented exception: `injectRelay`
// adds a single line of configuration so the app knows about the relay this
// deployment also serves.

export const DEFAULT_UPSTREAM = 'https://s3.amazonaws.com/studyorbit/';

const ALLOWED_METHODS = 'GET, HEAD, OPTIONS';
const ALLOWED = new Set(ALLOWED_METHODS.split(', '));

// What a static bucket can legitimately answer. Visitor identity (cookies,
// authorization, origin, referer) is deliberately not forwarded: the bucket is
// public and none of it is ours to hand over. `Range` is not forwarded either:
// S3 stores these files gzip-encoded, and the runtime decodes the *compressed*
// prefix before this code sees it, so a partial response would be the wrong
// bytes with a header claiming otherwise. A mirror answers in full instead,
// and drops `Accept-Ranges` so nothing tries.
const REQUEST_HEADERS = [
  'accept',
  'accept-language',
  'if-modified-since',
  'if-none-match',
];

// Hop-by-hop headers, plus the ones that describe bytes we no longer have. A
// runtime decodes a gzip body but keeps `content-encoding`, so passing it on
// makes the browser decode a second time; `content-length` then describes the
// compressed size. S3's request IDs and `Server` say nothing a visitor needs,
// and a cookie from that bucket would be issued to the wrong origin.
const RESPONSE_HEADERS_DROP = [
  'connection',
  'keep-alive',
  'transfer-encoding',
  'upgrade',
  'content-encoding',
  'content-length',
  'accept-ranges',
  'set-cookie',
  'server',
  'x-amz-id-2',
  'x-amz-request-id',
  'x-amz-server-side-encryption',
];

// Types that carry a document or text and should say so. A browser sniffs
// these correctly anyway; declaring utf-8 stops one that does not.
const TEXTUAL =
  /^(?:text\/[^;]+|application\/(?:javascript|json|xml)|image\/svg\+xml)$/i;

function baseUrl(upstream = DEFAULT_UPSTREAM) {
  const root = new URL(upstream);
  if (!root.pathname.endsWith('/')) root.pathname += '/';
  root.search = '';
  root.hash = '';
  return root;
}

/**
 * The upstream URL for an incoming path, or null when it would leave the
 * upstream directory.
 *
 * A leading `//` is protocol-relative and a `..` segment climbs out of the
 * prefix; URL resolution collapses both, and the origin/prefix check proves
 * the result still sits under the upstream. The result keeps the incoming
 * query string, which the app uses for its own routes.
 */
export function upstreamFor(pathname, search, upstream = DEFAULT_UPSTREAM) {
  const root = baseUrl(upstream);
  // `/` is the app. The upstream's own `/index.svg` wrapper is kept at its
  // path, so the original link works here too.
  const wanted = pathname === '/' || pathname === '' ? '/index.html' : pathname;

  let target;
  try {
    target = new URL(wanted.replace(/^\/+/, ''), root);
  } catch {
    return null;
  }
  target.search = search || '';

  if (target.origin !== root.origin) return null;
  if (!target.pathname.startsWith(root.pathname)) return null;
  return target;
}

/** Keep an upstream redirect pointing at this origin, not at S3. */
export function rewriteLocation(value, upstream, origin) {
  if (!value) return value;
  const root = baseUrl(upstream);

  let target;
  try {
    target = new URL(value, root);
  } catch {
    return value;
  }
  if (target.origin !== root.origin) return value;
  if (!target.pathname.startsWith(root.pathname)) return value;

  const rest = target.pathname.slice(root.pathname.length);
  return `${origin}/${rest}${target.search}${target.hash}`;
}

/** `text/javascript` -> `text/javascript; charset=utf-8`, without doubling. */
export function withCharset(type) {
  if (!type) return type;
  if (/;\s*charset=/i.test(type)) return type;
  return TEXTUAL.test(type.trim()) ? `${type}; charset=utf-8` : type;
}

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function page(title, detail) {
  return `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${escapeHtml(title)}</title>
<style>
  :root { color-scheme: dark }
  body {
    margin: 0; min-height: 100vh; display: grid; place-items: center;
    background: #0b0f0d; color: #e7efe9;
    font: 16px/1.55 ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif;
  }
  main { max-width: 34rem; padding: 2rem }
  h1 { font-size: 1.15rem; font-weight: 600; margin: 0 0 .6rem; color: #9ee2b8 }
  p { margin: 0; color: #a9b8ae }
</style>
<main>
  <h1>${escapeHtml(title)}</h1>
  <p>${detail}</p>
</main>
`;
}

function wantsHtml(request) {
  return (request.headers.get('accept') || '').toLowerCase().includes('text/html');
}

function relayDisabled(value) {
  return value === 'off' || value === '0' || value === 'false' || value === 'no';
}

/**
 * Point the app's first relay at this deployment.
 *
 * The page ships with two public relays in `window.__rku`. A Worker deployment
 * also serves a relay of its own (`options.relayPath`) and tells the page to
 * try that one first, keeping the shipped relays behind it so a blocked or
 * broken upstream cannot strand the app. Without a relay — on Vercel, for
 * example — the HTML goes out byte for byte as upstream sent it.
 *
 * The URL is built in the page, from `location`, not here. A host-rewriting
 * proxy in front of the Worker gives it a request URL that is not the address
 * the browser typed; baking that in would send the page to a private host, or
 * to `ws://` from an `https://` document. The page knows where it is.
 */
export function injectRelay(html, relayPath) {
  const script =
    `<script>(function(){try{` +
    `var r=(location.protocol==="https:"?"wss:":"ws:")+"//"+location.host+${JSON.stringify(relayPath)};` +
    `var l=Array.isArray(window.__rku)?window.__rku.filter(function(u){return u!==r}):[];` +
    `window.__rku=[r].concat(l)}catch(e){}})();</script>`;

  const head = html.search(/<\/head\s*>/i);
  if (head === -1) return html + script;
  return html.slice(0, head) + script + html.slice(head);
}

/** Headers as this origin should send them, including a rewritten redirect. */
async function toClient(response, upstream, url, relayPath, request) {
  const headers = new Headers(response.headers);
  for (const name of RESPONSE_HEADERS_DROP) headers.delete(name);

  const location = headers.get('location');
  if (location) headers.set('location', rewriteLocation(location, upstream, url.origin));

  const type = headers.get('content-type');
  if (type) headers.set('content-type', withCharset(type));

  // A mirror should not be indexed as if it were the site it copies.
  headers.set('x-robots-tag', 'noindex, nofollow');

  const isHtml =
    request.method === 'GET' &&
    response.status === 200 &&
    /^text\/html\b/i.test(type || '');
  if (isHtml && relayPath) {
    // Small enough to hold in memory; the app's HTML is a few kilobytes.
    const html = await response.text();
    return new Response(injectRelay(html, relayPath), {
      status: 200,
      statusText: response.statusText,
      headers,
    });
  }

  const noBody =
    request.method === 'HEAD' ||
    response.status === 204 ||
    response.status === 205 ||
    response.status === 304;
  return new Response(noBody ? null : response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

/**
 * A navigation to a path the app does not have should land on the app, not on
 * the bucket's XML error. Only real navigations are rewritten: a missing
 * script must still fail as a missing script rather than parse HTML.
 */
async function entryFallback(upstream, url, relayPath, request) {
  const target = upstreamFor('/index.html', '', upstream);
  if (!target) return null;

  let response;
  try {
    response = await fetch(target.href, { redirect: 'manual' });
  } catch {
    return null;
  }
  if (!response.ok) return null;

  const out = await toClient(response, upstream, url, relayPath, request);
  out.headers.set('x-orbit-fallback', 'index.html');
  return out;
}

async function health(env, options) {
  const upstream = env.UPSTREAM || DEFAULT_UPSTREAM;
  const started = Date.now();

  let status = 0;
  let ok = false;
  let error = null;
  try {
    const probe = upstreamFor('/index.html', '', upstream);
    if (!probe) throw new Error('UPSTREAM does not point at a directory');
    const response = await fetch(probe.href, { method: 'HEAD' });
    status = response.status;
    ok = response.ok;
  } catch (err) {
    error = String((err && err.message) || err);
  }

  const relayPath = options.relayPath || null;
  const body = {
    name: 'studyorbit-proxy',
    ok,
    upstream,
    upstreamStatus: status,
    latencyMs: Date.now() - started,
    relay: relayPath,
    injectRelay: Boolean(relayPath) && !relayDisabled(env.INJECT_RELAY),
    checkedAt: new Date().toISOString(),
    ...(error ? { error } : {}),
  };

  return new Response(JSON.stringify(body, null, 2) + '\n', {
    status: ok ? 200 : 503,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    },
  });
}

/**
 * Answer one request on this origin.
 *
 * @param {Request} request
 * @param {Record<string, string|undefined>} env   UPSTREAM, INJECT_RELAY
 * @param {{ relayPath?: string|null }} options    relay this deployment serves
 */
export async function handle(request, env = {}, options = {}) {
  const url = new URL(request.url);

  if (url.pathname === '/__orbit') return health(env, options);

  if (!ALLOWED.has(request.method)) {
    return new Response('Method not allowed\n', {
      status: 405,
      headers: {
        'content-type': 'text/plain; charset=utf-8',
        'cache-control': 'no-store',
        allow: ALLOWED_METHODS,
      },
    });
  }
  if (request.method === 'OPTIONS') {
    return new Response(null, {
      status: 204,
      headers: { allow: ALLOWED_METHODS, 'cache-control': 'no-store' },
    });
  }

  const upstream = env.UPSTREAM || DEFAULT_UPSTREAM;
  const relayPath =
    options.relayPath && !relayDisabled(env.INJECT_RELAY) ? options.relayPath : null;

  const target = upstreamFor(url.pathname, url.search, upstream);
  if (!target) {
    return new Response(page('No such path', 'That path does not exist on this mirror.'), {
      status: 404,
      headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
    });
  }

  const headers = new Headers();
  for (const name of REQUEST_HEADERS) {
    const value = request.headers.get(name);
    if (value) headers.set(name, value);
  }

  let response;
  try {
    response = await fetch(target.href, {
      method: request.method,
      headers,
      redirect: 'manual',
    });
  } catch (err) {
    return new Response(
      page(
        'The mirror could not reach upstream',
        `${escapeHtml((err && err.message) || String(err))}. Try again in a moment.`,
      ),
      {
        status: 502,
        headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
      },
    );
  }

  if (
    (response.status === 403 || response.status === 404) &&
    request.method === 'GET' &&
    wantsHtml(request)
  ) {
    const fallback = await entryFallback(upstream, url, relayPath, request);
    if (fallback) return fallback;
  }

  return toClient(response, upstream, url, relayPath, request);
}
