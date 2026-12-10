import { handle, httpsRedirect } from './proxy.js';
import { isRelayPath, wisp } from './relay.js';

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    // Before the relay branch: a plain-http handshake has to move to https
    // too, or the app would be told to open a socket it cannot use.
    const upgrade = httpsRedirect(url, env);
    if (upgrade) return upgrade;

    if (isRelayPath(url.pathname)) {
      return wisp(request, env);
    }
    return handle(request, env, { relayPath: '/sync/' });
  },
};
