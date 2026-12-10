# studyorbit-proxy

The **StudyOrbit** link, served from your own domain.

`https://s3.amazonaws.com/studyorbit/index.svg` is an SVG wrapper: inside a
`<foreignObject>` it holds an HTML document with a full-viewport iframe pointed
at `./index.html`. That HTML is a StudyLeaf-branded shell around a bundled
browser — a service worker proxy with its own engines, a relay socket, and a
settings panel behind the worksheet title. Eighteen files are involved: two
documents, three bundle assets, ten scripts and three WebAssembly modules in a
public S3 bucket.

This repository puts the same thing on a hostname you control. Every app path
is fetched from the bucket and returned from here, so the app's own relative
URLs (`./assets/...`, `/m/...`, `/sync/`) keep pointing at the same deployment.
The only paths answered by this code rather than the bucket are **`/sync/`**
(the relay, because the app asks for one there), **`/__icon`** (the shortcut
and tab icons, which the app otherwise asks Google for) and **`/__orbit`**
(health).
On a filtered network, the relays the page shipped with are exactly what cannot
be reached — that is what `/sync/` is for.

Nothing from the app is copied into this repository. The proxy forwards bytes,
with the deliberate edits described under [What it changes](#what-it-changes-and-what-it-does-not).

```
you ──▶ https://study.example.com/
         │
         ├─ /index.html, /assets/*, *.js, *.wasm         ──▶ Cloudflare ──▶ s3.amazonaws.com/studyorbit/*
         │                                                (headers only; body untouched)
         ├─ /m/*                                          handled in the page by the app's
         │                                                own service worker, not by this proxy
         ├─ /sync/  (WebSocket)                          ──▶ Cloudflare ──▶ a public Wisp relay
         ├─ /__icon?domain=…                              ──▶ Cloudflare ──▶ google.com/s2/favicons
         └─ /__orbit                                     health of the mirror
```

## Quick start

```sh
npm run dev          # http://127.0.0.1:8787, no dependencies
npm test             # path mapping, header hygiene, fallback, relay injection
```

`HOST=0.0.0.0 PORT=3001 npm run dev` exposes it on the network. The relay is
Workers-only, so locally the page keeps the relays it shipped with.

## Deploy

### Cloudflare (recommended: this is the one with the relay)

```sh
npx wrangler login
npx wrangler deploy
```

The Worker comes up on its `workers.dev` hostname, HTTPS, service workers and
WebSockets included. For your own name, add a `routes` entry to
`wrangler.jsonc`:

```jsonc
"routes": [{ "pattern": "study.example.com", "custom_domain": true }]
```

or attach it under **Workers → your Worker → Settings → Domains & Routes**.
DNS for the zone must be in the same Cloudflare account.

### Vercel

Import the repository, or run `vercel --prod`. There is no build step and no
dependency to install: `middleware.js` is the whole deployment, and Vercel
serves `public/robots.txt` beside it.

Vercel middleware cannot accept a WebSocket upgrade, so **there is no relay
there**: the injected line is skipped and the page keeps the relays it shipped
with. If you need the relay, deploy the Worker (Cloudflare) and point the app's
**Settings → Server → Custom server** at `wss://<worker-host>/sync/`.

## How the app is put together

Worth knowing before changing anything:

| Piece | What it does |
| --- | --- |
| `index.svg` | The link. An SVG document wrapping an iframe to `./index.html`. |
| `index.html` | The shell: title, favicon, an analytics script, an ad pop-under, and `window.__rku` / `window.__rka` — the relay list and API hosts, XOR-obfuscated. |
| `assets/BjNmFlLG-*.js` | Boots React and lazily imports the UI. |
| `assets/BllPNuQ4-*.js` | The app: tabs, bookmarks, cloak presets, settings. |
| `367b8beb34.js`, `*` engine bundles, `*.wasm` | The proxy engines the service worker loads. |
| `76aab2ef72.js` | The service worker, registered with scope `/` (it is `/studyorbit/` upstream). |

It expects to be served from an origin root: the prefix for proxied pages is
`ze + "m/"` where `ze` is the document's directory, and the relay it looks for
is `wss://<origin>/sync/`. That is why this mirror serves it at `/` rather than
under a path.

## Configuration

Everything has a default, so an empty deployment still works.

| Variable | Default | Where | What it does |
| --- | --- | --- | --- |
| `UPSTREAM` | `https://s3.amazonaws.com/studyorbit/` | Worker var / Vercel env | Directory to mirror. Must end in `/`. |
| `WISP_UPSTREAM` | `https://anura.pro/` | Worker var | Relay endpoint `/sync` and `/wisp` forward to. |
| `INJECT_RELAY` | `on` | Worker var | `off` leaves the page's own relay list untouched. |
| `FORCE_HTTPS` | `on` | Worker var | `off` serves plain HTTP instead of redirecting it. |
| `ALLOW_ORIGIN` | *(unset)* | Worker var | Extra origins allowed to use the relay (each must still send `Origin`), comma separated or `*`. For local development. |

The relay only accepts **this exact origin**, matching the `Origin` a browser
sends with a WebSocket handshake, plus anything named in `ALLOW_ORIGIN`. It
refuses a handshake with no `Origin` at all, and it does not treat a shared
host suffix (`*.workers.dev`, `*.pages.dev`, `*.vercel.app`) as a sibling —
otherwise the endpoint is a bandwidth relay for any script that can reach the
host. Keep it that way.

## What it changes, and what it does not

Forwarded: `accept`, `accept-language`, `if-none-match`, `if-modified-since`.
Everything else a visitor's browser sends — cookies, authorization, referer,
origin — stops at the proxy. The bucket is public; none of it is ours to hand
over.

`Range` is not forwarded and `Accept-Ranges` is removed, so a mirror answers
in full. S3 stores these files gzip-encoded, and the runtime decodes the
compressed prefix before the proxy can see it; serving that as `206` would be
the wrong bytes with a header claiming otherwise. Partial content is therefore
not offered here.

Removed from responses: hop-by-hop headers, `content-encoding` and
`content-length` (the runtime has already decoded the body, so passing the
encoded sizes on would make a browser decode twice), `set-cookie` (a cookie
from that bucket would be issued to the wrong origin), S3's request IDs, and
`Server`. Redirects that point back into the bucket are rewritten to this
origin. `x-robots-tag: noindex` is added, and `robots.txt` disallows the whole
mirror.

**The page's own ads are removed.** The upstream HTML carries a third-party ad
loader and an inline pop-under that opens an ad on the first click of each day
(`window.open` from a click listener). Both are stripped on the way out, along
with any script that opens a window from a click handler. Everything else in
the document, including the analytics tag, is left alone.

**The app's favicons are served from here.** The app asks Google for the icon
on every shortcut tile and in every tab. On a network that blocks Google the
app still works but those icons come up blank, so `/__icon` repeats the query
against Google from this origin, and the one request URL in the app's bundle is
pointed at it when the bundle is served. A shortcut saved before this mirror
existed keeps a whole Google URL in `localStorage`, so the page also rewrites
those stored icons on load. A favicon that cannot be fetched is answered with
a transparent pixel, not a broken image.

The bucket serves the app's chunks with a one-year `immutable` cache, so a
browser that loaded the page once would keep an old copy of a bundle this
mirror rewrites. The chunk URLs the page asks for therefore carry a version
(`?v=2`), which makes fresh bytes a new URL instead of a cache hit; bump
`BUILD` in `src/proxy.js` after changing anything served from `/assets/`.

The app's service worker caches the document it serves, so it would keep
handing a returning visitor the page from before the rewrite. The mirror adds
one line to that worker: when it next activates, it drops its caches. Changing
the worker's bytes is what makes the browser install it; the line carries
`BUILD` so bumping it also refreshes that line.

**Plain `http://` is answered with a redirect to `https://`.** The app is a
service-worker proxy browser, and a browser registers a worker only on a secure
origin. Over `http://` the page therefore loads its shell and nothing inside it
works — which looks like a broken page rather than a wrong address. A desktop
that saved the `https://` link never sees it; a phone that follows a typed host
name or a link without a scheme can. The Worker answers the redirect itself
(`308`, local and private hosts excepted), so it works whether or not the zone
has "Always Use HTTPS" switched on.

**A page that cannot run the app says so.** In a private window or an app's
built-in browser there is no service worker, and the app is that worker: its
one frame stays empty. The injected script waits for the app's own registration
(twice, at a few seconds apart, so a slow phone is not blamed), adds one line
at the bottom of the page with the address to open in a normal tab, and removes
that line again if the worker turns up late.

Added to the HTML when this deployment serves a relay (the document is already
being rewritten to drop the ads): one `<script>` that puts
`wss://<this host>/sync/` at the front of `window.__rku`, keeping the shipped
relays behind it as fallbacks. Set `INJECT_RELAY=off` to keep the relay list
untouched.

A navigation to a path the app does not have is answered with `index.html`
(marked `x-orbit-fallback`) instead of the bucket's XML error. A missing script
or stylesheet still fails as a missing file — the fallback only applies to
requests that ask for `text/html`.

`/__orbit` reports whether the upstream is reachable:

```json
{
  "name": "studyorbit-proxy",
  "ok": true,
  "upstream": "https://s3.amazonaws.com/studyorbit/",
  "upstreamStatus": 200,
  "latencyMs": 41,
  "relay": "/sync/",
  "injectRelay": true,
  "forceHttps": true,
  "build": "2",
  "checkedAt": "2026-12-07T23:40:00.000Z"
}
```

## Limits worth saying out loud

- **Not my app, not affiliated.** The page, the engines and the relay protocol
  belong to whoever publishes the bucket. This repository only moves their
  bytes and adds configuration. If they change or remove the bucket, the
  mirror follows it — check `/__orbit`.
- **The app's service worker takes over the whole origin.** It is registered
  with scope `/` and routes `/m/...`. Put this on its own hostname, not in a
  subdirectory of a site with other content. `/m/...` is only live once that
  worker is installed: before then those requests fall through to the bucket
  and get its 403, exactly as the original does on its first load.
- **A mirror is a new origin.** Cookies, `localStorage` and logins from the
  real StudyLeaf site do not come with it, and nothing is forwarded to S3.
- **The app's own API hosts and analytics are third-party** (`rook.best`,
  `scholarloom.org`, Google). They are untouched and are contacted directly by
  the browser. The page's ad loader and pop-under are the one exception: they
  are removed, and the favicon query is answered from here.
- **No WebSocket relay on Vercel.** Middleware cannot upgrade a connection.
- **The Cloudflare path is the verified one.** It has been run against the real
  bucket in local `workerd`, including the relay, and bundled with
  `wrangler deploy --dry-run`. The Vercel entry is the documented Routing
  Middleware contract exercised by importing `middleware.js` directly, but it
  has not been deployed to Vercel here.
- **A proxy is not a security boundary.** It changes where the bytes come from,
  not what they can read once they run.

## Layout

```
studyorbit-proxy/
├── src/proxy.js       mirror: path mapping, header hygiene, fallback, relay line, health
├── src/relay.js       Wisp relay for /sync and /wisp
├── src/worker.js      Cloudflare entry
├── src/dev.js         local Node entry, same handler
├── middleware.js      Vercel Routing Middleware entry
├── public/robots.txt  the only static file
├── wrangler.jsonc     Worker config, vars, optional custom domain
├── test/proxy.test.js node:test, no network
└── test/relay.test.js relay origin policy and path matcher
```

## License

GPL-3.0-or-later, matching the relay this was built alongside. `LICENSE` holds
the notice; the full text is at <https://www.gnu.org/licenses/gpl-3.0.txt>.
