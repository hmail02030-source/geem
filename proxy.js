import base, { Room } from './worker.js';
export { Room };

// The game client is a static asset on the geem-play worker; serve it at the root of this domain.
const CLIENT = 'https://geem-play.geemgame.workers.dev/1-index';
let cached = null;

export default {
  async fetch(req, env) {
    const u = new URL(req.url);
    if (u.pathname === '/' || u.pathname === '/index.html') {
      if (!cached) {
        const r = await fetch(CLIENT);
        if (!r.ok) return new Response('Geem: client unavailable', { status: 502 });
        cached = await r.text();
      }
      return new Response(cached, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'public, max-age=300' } });
    }
    return base.fetch(req, env);
  }
};
