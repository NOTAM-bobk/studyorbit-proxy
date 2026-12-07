// Vercel: Routing Middleware runs before the static output, so one file is the
// whole deployment. There is no WebSocket upgrade in middleware, so no relay
// is advertised and the page keeps the relays it shipped with.
import { handle } from './src/proxy.js';

export const config = {
  // robots.txt is a static file in public/; everything else is the mirror.
  matcher: ['/((?!robots\\.txt).*)'],
};

export default function middleware(request) {
  const upstream = typeof process !== 'undefined' ? process.env.UPSTREAM : undefined;
  return handle(request, { UPSTREAM: upstream }, { relayPath: null });
}
