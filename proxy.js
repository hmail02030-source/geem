import base, { Room as BaseRoom } from './worker.js';

// The game client is a static asset on the geem-client worker; the root of this domain redirects to it,
// keeping the query string so invite links like /?r=CODE still open the room.
const CLIENT = 'https://geem-play2.geemgame.workers.dev/2-index';

const BOT_NAMES = ['نور', 'سيف', 'ميرو', 'فاروق', 'ليلى', 'زياد', 'هبة', 'كريم'];
const LEVELS = ['easy', 'medium', 'hard'];

class Room extends BaseRoom {
  // ---------- bots ----------
  addBots(n, level) {
    const s = this.s; if (!s || s.phase !== 'lobby') return;
    level = LEVELS.includes(level) ? level : 'medium';
    n = Math.max(0, Math.min(n | 0, 6 - s.players.length));
    for (let i = 0; i < n; i++) {
      const used = s.players.map(p => p.name);
      const name = BOT_NAMES.find(x => !used.includes(x)) || ('بوت ' + (s.players.length + 1));
      s.players.push({ id: 'p' + (this.nextId++), token: 'bot' + Math.random().toString(36).slice(2), name, score: 0, hand: [], connected: true, ready: false, bot: true, level, knows: {} });
    }
  }

  join(ws, m) {
    const p = super.join(ws, m);
    if (p && m && m.bots) this.addBots(m.bots, m.level);
    const s = this.s;
    if (s) { for (const x of s.players) if (x.bot) x.connected = true; this.broadcast(); this.save(); }
    return p;
  }

  act(pid, m) {
    if (m && m.a === 'addbot') {
      const s = this.s, p = this.pl(pid);
      if (!s || !p || p.bot || s.phase !== 'lobby' || s.hostId !== pid) return;
      this.addBots(1, m.level);
      this.broadcast(); this.save();
      return;
    }
    return super.act(pid, m);
  }

  viewFor(pid) {
    const v = super.viewFor(pid);
    if (v && v.players) for (const row of v.players) { const p = this.pl(row.id); if (p && p.bot) row.bot = true; }
    return v;
  }

  broadcast() { super.broadcast(); this.kick(); }

  kick() {
    if (this._bt) return;
    this._bt = setTimeout(() => { this._bt = null; try { this.botStep(); } catch (e) { } }, 900);
  }

  botStep() {
    const s = this.s; if (!s) return;
    if (s.phase === 'peek') {
      let changed = false;
      for (const p of s.players) {
        if (!p.bot || p.picked) continue;
        p.knows = p.knows || {};
        if (p.level !== 'easy') p.hand.slice(0, 2).forEach(c => { p.knows[c.id] = c.v; });
        p.picked = true; p.ready = true; changed = true;
      }
      if (changed) { this.checkPeekDone(); this.broadcast(); this.save(); }
      return;
    }
    if (s.phase === 'play' && s.turn) {
      const p = this.pl(s.turn);
      if (p && p.bot) { this.botMove(p); return; }
    }
    if (s.phase === 'thief' && s.bank) {
      const p = this.pl(s.bank);
      if (p && p.bot) {
        const others = s.players.filter(x => x.id !== p.id);
        const pick = others[Math.floor(Math.random() * others.length)];
        if (pick) this.act(p.id, { a: 'thiefguess', pid: pick.id });
        return;
      }
    }
  }

  knownVals(p) { const k = p.knows || {}; return p.hand.map(c => (c.id in k ? k[c.id] : null)); }

  est(p) {
    return this.knownVals(p).reduce((a, v) => a + (v == null ? 5.5 : v), 0);
  }

  pickSwapOut(p) {
    const kv = this.knownVals(p);
    let best = -1, bestV = -1;
    for (let i = 0; i < p.hand.length; i++) {
      if (this.isThief(p.hand[i])) continue;
      const v = kv[i] == null ? -1 : kv[i];
      if (v > bestV) { bestV = v; best = i; }
    }
    if (best < 0) for (let i = 0; i < p.hand.length; i++) if (!this.isThief(p.hand[i])) { best = i; break; }
    return best >= 0 ? p.hand[best].id : null;
  }

  botMove(p) {
    const s = this.s;
    if (s.step === 'start') {
      if (!s.bank && (p.turns || 0) >= 4) {
        const t = p.turns || 0, e = this.est(p), lv = p.level;
        const lf = lv === 'hard' ? 0.85 : lv === 'medium' ? 0.6 : 0.35;
        let chance = Math.min(0.95, Math.max(0, (t - 3) / 8) * lf);
        if (e <= 12) chance = Math.min(0.97, chance + 0.4);
        else if (e <= 18) chance = Math.min(0.95, chance + 0.2);
        if (t >= 10) chance = Math.max(chance, lv === 'easy' ? 0.55 : 0.8);
        if (Math.random() < chance) { this.act(p.id, { a: 'bank' }); return; }
      }
      this.act(p.id, { a: 'draw' });
      return;
    }
    if (s.step === 'drawn') {
      const d = s.drawn;
      if (!d) { this.act(p.id, { a: 'throw' }); return; }
      if (this.isThief(d)) { const cid = this.pickSwapOut(p); this.act(p.id, cid ? { a: 'keep', cid } : { a: 'keep' }); return; }
      const known = this.knownVals(p).filter(v => v != null);
      const worst = known.length ? Math.max.apply(null, known) : null;
      const lv = p.level;
      const keep = lv === 'easy' ? (d.v <= 2 && Math.random() < 0.5)
        : lv === 'medium' ? (worst != null ? d.v < worst : d.v <= 5)
          : (worst != null ? d.v <= worst : d.v <= 6);
      if (keep) { const cid = this.pickSwapOut(p); this.act(p.id, cid ? { a: 'keep', cid } : { a: 'keep' }); return; }
      this.act(p.id, { a: 'throw' });
      return;
    }
    if (s.step === 'power') { this.act(p.id, { a: 'skip' }); return; }
  }

  afterDisconnect(p) {
    super.afterDisconnect(p);
    const s = this.s;
    if (s && !s.players.some(x => !x.bot && x.connected)) for (const x of s.players) if (x.bot) x.connected = false;
  }
}

export { Room };

export default {
  async fetch(req, env) {
    const u = new URL(req.url);
    if (u.pathname === '/' || u.pathname === '/index.html') return Response.redirect(CLIENT + u.search, 302);
    return base.fetch(req, env);
  }
};
