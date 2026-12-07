import { handle } from './proxy.js';
import { isRelayPath, wisp } from './relay.js';

export default {
  async fetch(request, env) {
    if (isRelayPath(new URL(request.url).pathname)) {
      return wisp(request, env);
    }
    return handle(request, env, { relayPath: '/sync/' });
  },
};
