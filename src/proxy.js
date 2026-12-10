// ================================================================ the mirror
//
// One upstream, one origin. A request for a path is answered with the same
// path under UPSTREAM, and the body is passed through untouched. That is what
// keeps a bundled single-page app working from another host: its own URLs are
// relative to the document (`./assets/...`, `/m/...`, `/sync/`), so as long as
// the document is served from here, they all come back here.
//
// The upstream below is a StudyLeaf-themed wrapper and the browser app it
// frames, sitting in a public S3 bucket. This file never contains that app.
// It makes five documented edits on the way through: the page's pop-under and
// ad loader are removed (`isAdScript`), one line of configuration is added so
// the app knows about the relay this deployment serves (`injectRelay`), the
// app's favicon URL is pointed at `/__icon` (`toClient`), the app's chunk URLs
// are versioned so a browser's year-long cache does not hide the first three
// (`versionHtml`, `versionChunks`), and the app's service worker drops the
// caches it filled before any of that (`CACHE_PURGE`).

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

function switchedOff(value) {
  return value === 'off' || value === '0' || value === 'false' || value === 'no';
}

// Loopback and private names are where this is developed and previewed; the
// redirect below must not send a LAN preview to an https port that is not there.
const LOCAL_HOST =
  /^(?:localhost|0\.0\.0\.0|127(?:\.\d{1,3}){3}|\[::1\]|10(?:\.\d{1,3}){3}|192\.168(?:\.\d{1,3}){2}|172\.(?:1[6-9]|2\d|3[01])(?:\.\d{1,3}){2}|.+\.local)$/i;

/**
 * The page is a service-worker proxy browser: no worker, no engine, and a
 * browser only registers a worker on a secure origin. Over `http://` the page
 * therefore loads its shell and nothing inside it ever works.
 *
 * A desktop that saved the `https://` address never sees that. A phone that
 * follows a typed host name or a link without a scheme can land on `http://`,
 * and there the app looks broken rather than unreachable. The redirect is
 * answered here, by the Worker, so it does not depend on an "Always Use HTTPS"
 * setting in one zone. `FORCE_HTTPS=off` turns it off, and a front end that
 * terminates TLS and says so in `x-forwarded-proto` is believed: a redirect in
 * front of that front end would loop.
 */
export function httpsRedirect(request, env = {}) {
  const url = new URL(request.url);
  if (url.protocol !== 'http:') return null;
  if (switchedOff(env.FORCE_HTTPS)) return null;
  if (LOCAL_HOST.test(url.hostname)) return null;
  if ((request.headers.get('x-forwarded-proto') || '').toLowerCase() === 'https') {
    return null;
  }

  const target = new URL(url.href);
  target.protocol = 'https:';
  return new Response(null, {
    status: 308,
    headers: {
      location: target.href,
      'cache-control': 'public, max-age=3600',
    },
  });
}

// The page is monetised: an inline script that opens an ad on the first click
// of the day (`window.open` from a capture-phase click listener) and a
// third-party loader. Neither is the app the visitor asked for, and the first
// one hijacks a click anywhere on the page. The HTML is already rewritten for
// the relay line, so they are removed there. Matching is structural as well as
// by host: an ad network that rotates its domain still loses the pop-under.
const AD_SCRIPT_HOSTS = new Set(['abscloud.org']);

function isAdScript(tag) {
  const src = tag.match(/\bsrc\s*=\s*["']([^"']+)["']/i);
  if (src) {
    try {
      return AD_SCRIPT_HOSTS.has(new URL(src[1]).hostname);
    } catch {
      return false;
    }
  }
  return /window\.open\s*\(/.test(tag) && /addEventListener\s*\(\s*["']click["']/.test(tag);
}

/** The page as this origin should send it: no ads, and our one script. */
export function rewriteHtml(html, relayPath) {
  const clean = html.replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, (tag) =>
    isAdScript(tag) ? '' : tag,
  );
  return injectRelay(versionHtml(clean), relayPath);
}

// The app asks Google for its favicons -- the shortcut tiles and the site icon
// in every tab. A network that blocks Google therefore loses exactly those
// icons while the app itself keeps working. `/__icon` answers the same query
// from here, and the app's one request URL is pointed at it when its bundle is
// served (see `toClient`).
const ICON_UPSTREAM = 'https://www.google.com/s2/favicons';
const ICON_PATH = '/__icon';

// A 1x1 transparent GIF: a favicon that cannot be fetched is better invisible
// than a broken-image glyph in the tab.
const BLANK_ICON = Uint8Array.from(
  atob('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7'),
  (char) => char.charCodeAt(0),
);

// The app's own chunks are served from the bucket with `max-age=31536000,
// immutable`, so a browser that loaded the page once keeps that copy for a
// year -- including the one this mirror rewrites. Every chunk URL the page
// asks for carries this version, which makes the fixed bytes a new URL
// instead of a cache hit. Bump it whenever a served asset changes.
const BUILD = '2';
const CHUNK = '[\\w-]+-[0-9a-f]{6,}\\.js';

/** Point the page's script tag at a fresh copy. */
function versionHtml(html) {
  return html.replace(
    new RegExp(`(src|href)="\\./assets/(${CHUNK})"`, 'g'),
    `$1="./assets/$2?v=${BUILD}"`,
  );
}

/** Point the chunks one bundle imports at the same fresh copy. */
function versionChunks(code) {
  return code
    .replace(new RegExp(`(["'\`])\\./(${CHUNK})`, 'g'), `$1./$2?v=${BUILD}`)
    .replace(new RegExp(`(["'\`])assets/(${CHUNK})`, 'g'), `$1assets/$2?v=${BUILD}`);
}

// The app registers a service worker at scope `/`, and that worker answers
// navigations for the document -- from its own cache, which was filled before
// this mirror rewrote anything. A returning visitor would therefore keep
// asking for the old chunks however fresh the mirror's bytes are. Appending an
// activate listener to the worker it fetches clears those caches once, the
// next time the worker updates (which our changed bytes trigger).
const CACHE_PURGE =
  `;/* __orbitPurge v${BUILD} */self.addEventListener("activate",function(e){e.waitUntil(caches.keys().then(function(k){` +
  'return Promise.all(k.map(function(n){return caches.delete(n)}))}).catch(function(){}))});';

function isServiceWorker(code) {
  return /self\.addEventListener\(\s*["']install["']/.test(code) && /\bimportScripts\s*\(/.test(code);
}

async function icon(url) {
  try {
    const response = await fetch(`${ICON_UPSTREAM}${url.search}`, {
      headers: { accept: 'image/*' },
    });
    if (!response.ok) throw new Error(String(response.status));
    return new Response(response.body, {
      status: 200,
      headers: {
        'content-type': response.headers.get('content-type') || 'image/png',
        'cache-control': 'public, max-age=86400, stale-while-revalidate=604800',
        'x-robots-tag': 'noindex, nofollow',
      },
    });
  } catch {
    return new Response(BLANK_ICON, {
      status: 200,
      headers: { 'content-type': 'image/gif', 'cache-control': 'public, max-age=300' },
    });
  }
}

/**
 * Point the app's first relay at this deployment, and fix bookmarks saved
 * against Google before this mirror existed.
 *
 * The page ships with two public relays in `window.__rku`. A Worker deployment
 * also serves a relay of its own (`options.relayPath`) and tells the page to
 * try that one first, keeping the shipped relays behind it so a blocked or
 * broken upstream cannot strand the app. Without a relay — on Vercel, for
 * example — the document is still cleaned of ads, but no line is added.
 *
 * The URL is built in the page, from `location`, not here. A host-rewriting
 * proxy in front of the Worker gives it a request URL that is not the address
 * the browser typed; baking that in would send the page to a private host, or
 * to `ws://` from an `https://` document. The page knows where it is.
 *
 * The bookmark migration is here for the same reason the bundle rewrite in
 * `toClient` exists: a tile saved before the mirror existed holds the whole
 * `google.com/s2/favicons` URL in localStorage, and the image is built from
 * that stored string, not from the bundle. (In practice the app stores only a
 * name and a URL and builds the icon itself, so the bundle carries this; the
 * migration covers a store that was written with whole URLs.)
 */
export function injectRelay(html, relayPath) {
  const migrate =
    `["rk_bookmarks","rk_bm2"].forEach(function(k){try{` +
    `var v=localStorage.getItem(k);` +
    `if(v&&v.indexOf(${JSON.stringify(ICON_UPSTREAM)})>-1)` +
    `localStorage.setItem(k,v.split(${JSON.stringify(ICON_UPSTREAM)}).join(${JSON.stringify(ICON_PATH)}))` +
    `}catch(e){}});`;

  const relay = relayPath
    ? `var r=(location.protocol==="https:"?"wss:":"ws:")+"//"+location.host+${JSON.stringify(relayPath)};` +
      `var l=Array.isArray(window.__rku)?window.__rku.filter(function(u){return u!==r}):[];` +
      `window.__rku=[r].concat(l);`
    : '';

  // The app's engine is its service worker. Where one cannot be registered (a
  // private window, an app's built-in browser, an insecure page) the page still
  // draws its shell and then every tab stays empty, with no reason shown. The
  // app registers that worker as it boots, so its presence is the test -- but a
  // slow connection can take seconds to register, so absence is checked more
  // than once, and the line is removed again the moment a worker appears.
  const notice = `
var showNotice=function(){
  if(document.getElementById("__orbitNotice"))return;
  var b=document.createElement("div");
  b.id="__orbitNotice";
  b.setAttribute("role","alert");
  b.style.cssText="position:fixed;left:0;right:0;bottom:0;z-index:2147483647;padding:12px 16px;"+
    "background:#1b2320;color:#e7efe9;border-top:1px solid #33433a;"+
    "font:14px/1.45 ui-sans-serif,system-ui,-apple-system,'Segoe UI',sans-serif";
  b.textContent="This app needs a normal browser tab. Open https://"+location.host+location.pathname+
    " in Chrome, Safari or Firefox. A private window or an app's built-in browser cannot run it.";
  if(document.body)document.body.appendChild(b);
};
var hideNotice=function(){
  var b=document.getElementById("__orbitNotice");
  if(b&&b.parentNode)b.parentNode.removeChild(b);
};
var checkEngine=function(left){
  if(!window.isSecureContext||!("serviceWorker"in navigator)){showNotice();return}
  navigator.serviceWorker.getRegistration().then(function(r){
    if(r){hideNotice();return}
    if(left>1){setTimeout(function(){checkEngine(left-1)},4000);return}
    showNotice();
    setTimeout(function(){
      navigator.serviceWorker.getRegistration().then(function(late){if(late)hideNotice()}).catch(function(){});
    },8000);
  }).catch(function(){
    if(left>1){setTimeout(function(){checkEngine(left-1)},4000);return}
    showNotice();
  });
};
var startCheck=function(){
  try{
    if("serviceWorker"in navigator)addEventListener("controllerchange",hideNotice);
    checkEngine(7);
  }catch(e){}
};
if(document.readyState==="loading")document.addEventListener("DOMContentLoaded",startCheck);else startCheck();
`;

  const script = `<script>(function(){try{${migrate}${relay}}catch(e){}${notice}})();</script>`;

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

  const readable = request.method === 'GET' && response.status === 200;

  const isHtml = readable && /^text\/html\b/i.test(type || '');
  if (isHtml) {
    // Small enough to hold in memory; the app's HTML is a few kilobytes.
    const html = await response.text();
    return new Response(rewriteHtml(html, relayPath), {
      status: 200,
      statusText: response.statusText,
      headers,
    });
  }

  // Only JavaScript is read; everything else is passed through as bytes.
  // The favicon swap is a string substitution on the address of the icon
  // service, made for the app's own bundles; the chunk versioning keeps a
  // browser's year-long cache from serving a copy from before that swap.
  const isScript = readable && /^(?:text|application)\/javascript\b/i.test(type || '');
  if (isScript) {
    let code = await response.text();
    if (code.includes(ICON_UPSTREAM)) code = code.split(ICON_UPSTREAM).join(ICON_PATH);
    if (url.pathname.startsWith('/assets/')) code = versionChunks(code);
    if (isServiceWorker(code) && !code.includes('__orbitPurge')) code += CACHE_PURGE;
    return new Response(code, {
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
    injectRelay: Boolean(relayPath) && !switchedOff(env.INJECT_RELAY),
    forceHttps: !switchedOff(env.FORCE_HTTPS),
    build: BUILD,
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

  const upgrade = httpsRedirect(request, env);
  if (upgrade) return upgrade;

  if (url.pathname === '/__orbit') return health(env, options);
  if (url.pathname === ICON_PATH) return icon(url);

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
    options.relayPath && !switchedOff(env.INJECT_RELAY) ? options.relayPath : null;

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
