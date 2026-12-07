import { handle } from './proxy.js';
import { wisp } from './relay.js';

// The app dials `/sync/` on its own origin; `/wisp` is the alias for its
// "Custom server" field. Both reach the same relay.
const RELAY_PATHS = ['/sync', '/wisp'];

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    if (RELAY_PATHS.some((path) => pathname === path || pathname.startsWith(path + '/'))) {
      return wisp(request, env);
    }
    return handle(request, env, { relayPath: '/sync/' });
  },
};
