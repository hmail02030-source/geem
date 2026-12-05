import base, { Room } from './worker.js';
export { Room };

// The game client is a static asset on the geem-play worker; the root of this domain redirects to it,
// keeping the query string so invite links like /?r=CODE still open the room.
const CLIENT = 'https://geem-play.geemgame.workers.dev/1-index';

export default {
  async fetch(req, env) {
    const u = new URL(req.url);
    if (u.pathname === '/' || u.pathname === '/index.html') return Response.redirect(CLIENT + u.search, 302);
    return base.fetch(req, env);
  }
};
