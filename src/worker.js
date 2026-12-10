import { handle, httpsRedirect } from './proxy.js';
import { isRelayPath, wisp } from './relay.js';

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    // Before the relay branch: a plain-http request for the relay has to move
    // to https too, or the page would be told to use a socket it cannot open.
    const upgrade = httpsRedirect(request, env);
    if (upgrade) return upgrade;

    if (isRelayPath(url.pathname)) {
      return wisp(request, env);
    }
    return handle(request, env, { relayPath: '/sync/' });
  },
};
