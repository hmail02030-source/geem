// Geem server: one Durable Object per room. Rules v2 (6 players max).
const MAX = 6, MIN = 3, HAND = 4;
const POWER = { '7': 'eye', '8': 'eye', '9': 'spy', '10': 'spy', swap: 'swap', sweep: 'sweep', burn: 'burn', gift: 'gift', lakhbata: 'lakh', kefk: 'wild' };
const WILD_CHOICES = ['swap', 'sweep', 'burn', 'gift', 'lakh'];
const VALUE = { gskull: 0, rskull: 25, gift: -1, plus20: 20, swap: 10, sweep: 10, burn: 10, kefk: 10, lakhbata: 10, harami: 10 };
const COPIES = { gskull: 2, plus20: 2, gift: 4, swap: 3, sweep: 3, burn: 3, kefk: 2, lakhbata: 6, rskull: 2, harami: 1 };
const NOT_DEALT = ['kefk', 'burn', 'harami'];

const rnd = n => Math.floor(Math.random() * n);
function shuffle(a) { for (let i = a.length - 1; i > 0; i--) { const j = rnd(i + 1);[a[i], a[j]] = [a[j], a[i]] } return a }
const valOf = c => (c.r in VALUE) ? VALUE[c.r] : +c.r;
// "kind" for بصرة: same rank, or same ability family (7/8 look-own, 9/10 look-other, the two skulls are not matched)
function kind(c) { return POWER[c.r] === 'eye' ? 'eye' : POWER[c.r] === 'spy' ? 'spy' : (c.r === 'gskull' || c.r === 'rskull') ? 'skull' : c.r }

export default {
  async fetch(req, env) {
    const u = new URL(req.url);
    if (u.pathname !== '/ws') return new Response('Geem server', { status: 200 });
    if (req.headers.get('Upgrade') !== 'websocket') return new Response('expected websocket', { status: 426 });
    const code = (u.searchParams.get('room') || '').toUpperCase().slice(0, 12);
    if (!/^[A-Z0-9]{3,12}$/.test(code)) return new Response('bad room', { status: 400 });
    return env.ROOM.get(env.ROOM.idFromName(code)).fetch(req);
  }
};

export class Room {
  constructor(state) {
    this.state = state; this.s = null; this.socks = new Map(); this.timers = new Map(); this.nextId = 1; this.loaded = false;
  }
  async load() {
    if (this.loaded) return; this.loaded = true;
    this.s = (await this.state.storage.get('s')) || null;
    if (this.s) { this.nextId = this.s.nextId || 1; for (const p of this.s.players) p.connected = false }
  }
  save() { if (this.s) { this.s.nextId = this.nextId; this.state.storage.put('s', this.s); this.state.storage.setAlarm(Date.now() + 12 * 3600e3) } }
  async alarm() { await this.load(); const idle = this.s && !this.s.players.some(p => p.connected); if (idle) { this.s = null; await this.state.storage.deleteAll() } else this.save() }

  async fetch(req) {
    await this.load();
    const pair = new WebSocketPair(); const [client, server] = Object.values(pair);
    server.accept();
    let me = null;
    server.addEventListener('message', ev => {
      let m; try { m = JSON.parse(ev.data) } catch (e) { return }
      if (m.t === 'ping') { server.send('{"t":"pong"}'); return }
      if (!me) { me = this.join(server, m); return }
      if (m.t === 'left') { this.leave(me.id, true); try { server.close() } catch (e) { } return }
      if (m.t === 'act') { try { this.act(me.id, m) } catch (e) { } }
    });
    const gone = () => { if (me && this.socks.get(me.id) === server) { this.socks.delete(me.id); const p = this.pl(me.id); if (p) { p.connected = false; this.afterDisconnect(p) } this.broadcast() } };
    server.addEventListener('close', gone); server.addEventListener('error', gone);
    return new Response(null, { status: 101, webSocket: client });
  }

  rej(ws, why) { try { ws.send(JSON.stringify({ t: 'reject', why })); ws.close() } catch (e) { } return null }
  pl(id) { return this.s && this.s.players.find(p => p.id === id) }

  join(ws, m) {
    if (m.t !== 'join') return this.rej(ws, 'notfound');
    const name = String(m.name || '').trim().slice(0, 16) || 'لاعب';
    const token = String(m.token || '').slice(0, 40);
    if (m.create) {
      if (this.s && this.s.players.length) return this.rej(ws, 'exists');
      this.s = { room: String(m.room || ''), quick: !!m.quick, pw: String(m.pw || '').slice(0, 20), players: [], hostId: null, phase: 'lobby', round: 0, rounds: 5, skull: 'penalty', gift: 'power', log: [], last: false, deck: [], discard: [], turn: null, step: 'start', pending: null, drawn: null, bank: null, result: null, thief: null };
    }
    if (!this.s) return this.rej(ws, 'notfound');
    let p = this.s.players.find(x => x.token === token);
    if (!p) {
      if (this.s.pw && m.pw !== this.s.pw) return this.rej(ws, 'pw');
      if (this.s.phase !== 'lobby') return this.rej(ws, 'started');
      if (this.s.players.length >= MAX) return this.rej(ws, 'full');
      p = { id: 'p' + (this.nextId++), token, name, score: 0, hand: [], connected: true, ready: false };
      this.s.players.push(p);
      if (!this.s.hostId) this.s.hostId = p.id;
    } else { p.name = name; p.connected = true }
    p.connected = true;
    this.cancelTimer(p.id);
    const old = this.socks.get(p.id); if (old && old !== ws) { try { old.close() } catch (e) { } }
    this.socks.set(p.id, ws);
    ws.send(JSON.stringify({ t: 'welcome', pid: p.id, room: this.s.room }));
    if (this.s.phase === 'peek' && p.picked && !p.ready) { p.ready = true; this.checkPeekDone() }
    this.broadcast(); this.save();
    return p;
  }

  leave(id) {
    const s = this.s; if (!s) return;
    this.socks.delete(id);
    if (s.phase === 'lobby') {
      s.players = s.players.filter(p => p.id !== id);
      if (s.hostId === id) s.hostId = s.players.length ? s.players[0].id : null;
    } else { const p = this.pl(id); if (p) { p.connected = false; this.afterDisconnect(p) } }
    this.broadcast(); this.save();
  }

  // a disconnected player must not stall the table: after 60s their turn is skipped
  afterDisconnect(p) {
    this.cancelTimer(p.id);
    this.timers.set(p.id, setTimeout(() => {
      const s = this.s; if (!s || p.connected) return;
      if (s.phase === 'peek' && !p.ready) { p.ready = true; this.checkPeekDone() }
      else if (s.phase === 'play' && s.turn === p.id) { if (s.drawn) { this.toDiscard(s.drawn); s.drawn = null } this.endTurn() }
      else if (s.phase === 'thief' && s.bank === p.id) { this.thiefDone(null) }
      this.broadcast(); this.save();
    }, 60000));
  }
  cancelTimer(id) { const t = this.timers.get(id); if (t) { clearTimeout(t); this.timers.delete(id) } }

  log(p, k) { const s = this.s; s.log.push({ n: p ? p.name : '', k }); if (s.log.length > 8) s.log.shift() }

  // ---------- deck
  makeDeck() {
    const s = this.s, d = []; let id = 1;
    const add = r => d.push({ id: id++, r, v: 0 });
    for (let n = 1; n <= 10; n++) for (let i = 0; i < 4; i++) add(String(n));
    for (const r in COPIES) { if (r === 'rskull' && s.skull === 'remove') continue; for (let i = 0; i < COPIES[r]; i++) add(r) }
    d.forEach(c => c.v = valOf(c));
    return d;
  }
  startRound() {
    const s = this.s;
    s.round++; s.phase = 'peek'; s.bank = null; s.autoBank = false; s.result = null; s.drawn = null; s.pending = null; s.step = 'start'; s.thief = null; s.log = [];
    const all = shuffle(this.makeDeck());
    const held = all.filter(c => NOT_DEALT.includes(c.r));
    let deck = all.filter(c => !NOT_DEALT.includes(c.r));
    for (const p of s.players) { p.hand = deck.splice(0, HAND); p.ready = false }
    s.deck = shuffle(deck.concat(held));
    const top = s.deck.findIndex(c => !NOT_DEALT.includes(c.r)); // open card must be a plain card
    s.discard = top >= 0 ? s.deck.splice(top, 1) : [];
    // hidden test switch: a room code like TESTT123 pins the thief to those rounds (TESTT alone = no thief)
    const tm = /^TESTT(\d*)$/.exec(String(s.room || ''));
    if (tm) {
      const want = (tm[1] || '').split('').map(Number);
      const hi = s.deck.findIndex(c => c.r === 'harami');
      if (hi >= 0) {
        const h = s.deck.splice(hi, 1)[0];
        if (want.includes(s.round)) s.deck.splice(Math.max(1, Math.floor(s.deck.length * 0.45)), 0, h);
      }
    }
    s.turn = s.players[(s.round - 1) % s.players.length].id;
    s.blind = s.round === s.rounds;
    for (const p of s.players) { p.picked = false; p.turns = 0; if (s.blind) { p.ready = true; p.picked = true } }
    if (s.blind) { s.phase = 'play'; s.step = 'start' }
    else { const rr = s.round; setTimeout(() => { if (this.s && this.s.phase === 'peek' && this.s.round === rr) { this.s.players.forEach(x => x.ready = true); this.checkPeekDone(); this.broadcast(); this.save() } }, 45000) }
  }
  pub(c) { return { id: c.id, r: c.r, v: c.v } }
  checkPeekDone() { const s = this.s; if (s.players.every(p => p.ready || !p.connected)) { s.phase = 'play'; s.step = 'start' } }
  toDiscard(c) { this.s.discard.push(c) }
  top() { const d = this.s.discard; return d.length ? d[d.length - 1] : null }
  drawCard() {
    const s = this.s;
    if (!s.deck.length && s.discard.length > 1) { const t = s.discard.pop(); s.deck = shuffle(s.discard); s.discard = [t] }
    return s.deck.pop() || null;
  }
  isThief(c) { return c && c.r === 'harami' }

  // ---------- turn flow
  endTurn() {
    const s = this.s; s.step = 'start'; s.pending = null; s.drawn = null;
    const cur = this.pl(s.turn); if (cur) cur.turns = (cur.turns || 0) + 1;
    const i = s.players.findIndex(p => p.id === s.turn);
    const nxt = s.players[(i + 1) % s.players.length];
    if (s.bank && nxt.id === s.bank) return this.afterLastLap();
    s.turn = nxt.id;
  }
  afterLastLap() {
    const s = this.s;
    const holder = s.players.find(p => p.hand.some(c => this.isThief(c)));
    const caller = this.pl(s.bank);
    if (holder && caller && caller.connected) { s.phase = 'thief'; return }
    this.finishRound(null);
  }
  thiefDone(guessPid) { this.finishRound(guessPid) }

  finishRound(guessPid) {
    const s = this.s;
    s.phase = 'reveal';
    const caller = s.bank ? this.pl(s.bank) : null;
    const holder = s.players.find(p => p.hand.some(c => this.isThief(c)));
    let thief = null;
    if (caller && holder && guessPid) {
      const right = guessPid === holder.id;
      thief = { guess: guessPid, holder: holder.id, right };
      // wrong guess: the caller and the real holder trade their whole hands (only those two)
      if (!right && holder.id !== caller.id) { const t = caller.hand; caller.hand = holder.hand; holder.hand = t }
    } else if (caller && holder) thief = { guess: null, holder: holder.id, right: null };
    const tot = {};
    for (const p of s.players) tot[p.id] = p.hand.reduce((a, c) => a + c.v, 0);
    let fail = false;
    if (caller) {
      const others = s.players.filter(p => p.id !== caller.id).map(p => tot[p.id]);
      if (others.length && tot[caller.id] > Math.min(...others)) { fail = true; tot[caller.id] *= 2 }
    }
    // round: the lowest hand total (and everyone tied with it) scores zero, everyone else adds their total
    const low = Math.min(...s.players.map(p => tot[p.id]));
    const zero = s.players.filter(p => tot[p.id] === low).map(p => p.id);
    const add = {};
    for (const p of s.players) { add[p.id] = tot[p.id] === low ? 0 : tot[p.id]; p.score += add[p.id] }
    s.result = { caller: caller ? caller.id : null, fail, tot, zero, low, add, thief };
    s.last = s.round >= s.rounds;
  }

  act(pid, m) {
    const s = this.s; const p = this.pl(pid); if (!s || !p) return;
    const a = m.a;
    if (s.phase === 'lobby') {
      if (a === 'start' && pid === s.hostId && s.players.length >= MIN && s.players.length <= MAX) {
        s.rounds = 5;
        s.skull = 'penalty'; s.gift = 'power';
        s.round = 0; s.players.forEach(x => x.score = 0); this.startRound();
      } else return;
    } else if (s.phase === 'peek') {
      if (a === 'peekpick' && !p.picked) {
        const ids = Array.isArray(m.cids) ? m.cids : []; if (ids.length !== 2 || ids[0] === ids[1]) return;
        const ix = ids.map(c => this.hasCard(p, c)); if (ix.some(i => i < 0)) return;
        p.picked = true; this.peek(p, ix.map(i => ({ pid: p.id, idx: i, card: this.pub(p.hand[i]) })), true)
      } else if (a === 'ready' && p.picked) { p.ready = true; this.checkPeekDone() } else return;
    } else if (s.phase === 'thief') {
      if (a === 'thiefguess' && pid === s.bank && this.pl(m.pid)) this.thiefDone(m.pid); else return;
    } else if (s.phase === 'reveal') {
      if (a === 'next' && pid === s.hostId) {
        if (s.last) { s.phase = 'lobby'; s.round = 0; s.last = false; s.players.forEach(x => { x.score = 0; x.hand = [] }) } else this.startRound();
      } else return;
    } else if (s.phase === 'play' && s.turn === pid) { if (!this.play(p, m)) return; this.autoGeem(p) }
    else return;
    this.broadcast(); this.save();
  }

  // Geem by emptying your hand: counts as calling Geem. Cancelled if the caller gets a card back during the last laps.
  autoGeem(p) {
    const s = this.s; if (s.phase !== 'play') return;
    if (s.bank && s.autoBank) { const c = this.pl(s.bank); if (c && c.hand.length > 0) { s.bank = null; s.autoBank = false; this.log(c, 'l_autocancel') } }
    if (!s.bank && p.hand.length === 0) { s.bank = p.id; s.autoBank = true; this.log(p, 'l_autogeem') }
  }
  hasCard(p, cid) { return p.hand.findIndex(c => c.id === cid) }
  addBlind(p, c) { p.hand.push(c); if (this.isThief(c)) this.peek(p, [{ pid: p.id, idx: p.hand.length - 1, card: this.pub(c) }]) }
  block(p) { const w = this.socks.get(p.id); if (w) try { w.send(JSON.stringify({ t: 'note', k: 'blocked' })) } catch (e) { } return false } // thief cannot be touched: the refusal itself shows who holds it

  play(p, m) {
    const s = this.s, a = m.a;
    if (s.step === 'start') {
      if (a === 'draw') {
        const c = this.drawCard();
        if (!c) { this.finishRound(null); return true }
        this.log(p, 'l_draw');
        if (this.isThief(c)) { s.drawn = c; s.step = 'drawn'; return true }
        if (c.r === 'rskull') { this.toDiscard(c); let x = this.drawCard(); if (x && this.isThief(x)) { s.deck.unshift(x); x = this.drawCard() } if (x) p.hand.push(x); this.log(p, 'l_curse'); this.endTurn(); return true }
        if (c.r === 'burn' || (c.r === 'gift' && s.gift === 'power')) { this.toDiscard(c); s.step = 'power'; s.pending = c.r; return true }
        s.drawn = c; s.step = 'drawn'; return true;
      }
      if (a === 'takeDiscard') {
        const top = this.top(), i = this.hasCard(p, m.cid); if (!top || i < 0) return false;
        if (this.isThief(p.hand[i])) return this.block(p);
        const old = p.hand[i]; p.hand[i] = s.discard.pop(); this.toDiscard(old); this.log(p, 'l_take'); this.endTurn(); return true;
      }
      if (a === 'match') {
        const top = this.top(), i = this.hasCard(p, m.cid); if (!top || i < 0) return false;
        const c = p.hand[i];
        if (this.isThief(c)) return this.block(p);
        if (c.r === top.r || kind(c) === kind(top)) { p.hand.splice(i, 1); this.toDiscard(c); this.log(p, 'l_match') }
        else { p.hand.push(s.discard.pop()); this.log(p, 'l_matchfail') }
        this.endTurn(); return true;
      }
      if (a === 'bank') { if (s.bank || (p.turns || 0) < 4) return false; s.bank = p.id; this.log(p, 'l_bank'); this.endTurn(); return true }
      return false;
    }
    if (s.step === 'drawn') {
      if (a === 'keep') {
        if (!p.hand.length) { p.hand.push(s.drawn); s.drawn = null; this.log(p, 'l_keep'); this.endTurn(); return true }
        const i = this.hasCard(p, m.cid); if (i < 0) return false;
        if (this.isThief(p.hand[i])) return this.block(p);
        const old = p.hand[i]; p.hand[i] = s.drawn; s.drawn = null; this.toDiscard(old); this.log(p, 'l_keep'); this.endTurn(); return true;
      }
      if (a === 'throw') {
        if (this.isThief(s.drawn)) return false;
        const c = s.drawn; s.drawn = null; this.toDiscard(c); this.log(p, 'l_throw');
        let pw = POWER[c.r]; if (c.r === 'gift' && s.gift === 'value') pw = null;
        if (pw) { s.step = 'power'; s.pending = pw } else this.endTurn();
        return true;
      }
      return false;
    }
    if (s.step === 'power') {
      const pend = s.pending;
      if (a === 'skip') { this.endTurn(); return true }
      if (pend === 'wild' && a === 'wildpick') { if (!WILD_CHOICES.includes(m.p)) return false; s.pending = m.p; this.log(p, 'l_wild'); return true }
      const opp = () => { const o = this.pl(m.pid); return o && o.id !== p.id ? o : null };
      if (pend === 'eye' && a === 'eye') {
        const i = this.hasCard(p, m.cid); if (i < 0) return false;
        if (this.isThief(p.hand[i])) return this.block(p);
        this.peek(p, [{ pid: p.id, idx: i, card: this.pub(p.hand[i]) }]); this.log(p, 'l_eye'); this.endTurn(); return true;
      }
      if (pend === 'spy' && a === 'spy') {
        const o = opp(); if (!o) return false; const i = this.hasCard(o, m.cid); if (i < 0) return false;
        if (this.isThief(o.hand[i])) return this.block(p);
        this.peek(p, [{ pid: o.id, idx: i, card: this.pub(o.hand[i]) }]); this.log(p, 'l_spy'); this.endTurn(); return true;
      }
      if (pend === 'swap' && a === 'swap') {
        const o = opp(); if (!o) return false; const i = this.hasCard(p, m.mine), j = this.hasCard(o, m.cid); if (i < 0 || j < 0) return false;
        if (this.isThief(p.hand[i])) return this.block(p);
        if (this.isThief(o.hand[j])) return this.block(p);
        const t = p.hand[i]; p.hand[i] = o.hand[j]; o.hand[j] = t; this.log(p, 'l_swap'); this.endTurn(); return true;
      }
      if (pend === 'gift' && a === 'gift') {
        const o = opp(); if (!o) return false; const i = this.hasCard(p, m.mine); if (i < 0) return false;
        if (this.isThief(p.hand[i])) return this.block(p);
        o.hand.push(p.hand.splice(i, 1)[0]); this.log(p, 'l_gift'); this.endTurn(); return true;
      }
      if (pend === 'burn' && a === 'burn') {
        const i = this.hasCard(p, m.cid); if (i < 0) return false;
        if (this.isThief(p.hand[i])) return this.block(p);
        p.hand.splice(i, 1); this.log(p, 'l_burn'); this.endTurn(); return true;
      }
      if (pend === 'lakh' && a === 'lakh') {
        const o = this.pl(m.pid); if (!o) return false;
        shuffle(o.hand); this.log(o, 'l_lakh'); this.endTurn(); return true;
      }
      if (pend === 'sweep' && a === 'sweep') {
        if (m.mode === 'self') {
          const ids = Array.isArray(m.cids) ? m.cids : []; if (ids.length !== Math.min(2, p.hand.length) || new Set(ids).size !== ids.length) return false;
          const ix = ids.map(c => this.hasCard(p, c)); if (ix.some(i => i < 0)) return false;
          if (ix.some(i => this.isThief(p.hand[i]))) return this.block(p);
          this.peek(p, ix.map(i => ({ pid: p.id, idx: i, card: this.pub(p.hand[i]) }))); this.log(p, 'l_sweep'); this.endTurn(); return true;
        }
        const need = s.players.filter(o => o.hand.length > 0);
        const picks = Array.isArray(m.picks) ? m.picks : []; if (picks.length !== need.length) return false;
        const got = [];
        for (const pk of picks) {
          const o = need.find(x => x.id === pk.pid); if (!o || got.some(g => g.o === o)) return false;
          const i = this.hasCard(o, pk.cid); if (i < 0) return false;
          if (this.isThief(o.hand[i])) return this.block(p);
          got.push({ o, i });
        }
        this.peek(p, got.map(g => ({ pid: g.o.id, idx: g.i, card: this.pub(g.o.hand[g.i]) }))); this.log(p, 'l_sweep'); this.endTurn(); return true;
      }
      return false;
    }
    return false;
  }

  peek(p, items, init) { const w = this.socks.get(p.id); if (w) try { w.send(JSON.stringify(init ? { t: 'peek', init: true, items } : { t: 'peek', items })) } catch (e) { } }

  // ---------- views
  viewFor(pid) {
    const s = this.s, rev = s.phase === 'reveal';
    const me = this.pl(pid);
    return {
      room: s.room, quick: s.quick, pwset: !!s.pw, hostId: s.hostId, you: pid, phase: s.phase, round: s.round, rounds: s.rounds,
      turn: s.turn, step: s.step, pending: s.pending, bank: s.bank, deck: s.deck.length, top: this.top() ? this.pub(this.top()) : null,
      drawn: (s.turn === pid && s.drawn) ? this.pub(s.drawn) : null, forced: !!(s.turn === pid && s.drawn && this.isThief(s.drawn)), log: s.log, last: rev && s.last, ready: !!(me && me.ready), picked: !!(me && me.picked), blind: !!s.blind, myTurns: me ? (me.turns || 0) : 0,
      wild: s.pending === 'wild' ? WILD_CHOICES : null,
      result: s.result,
      players: s.players.map(p => ({ id: p.id, name: p.name, connected: p.connected, score: p.score, n: p.hand.length, ids: p.hand.map(c => c.id), cards: rev ? p.hand.map(c => this.pub(c)) : undefined }))
    };
  }
  broadcast() {
    if (!this.s) return;
    for (const [id, w] of this.socks) { try { w.send(JSON.stringify({ t: 'view', v: this.viewFor(id) })) } catch (e) { } }
  }
}
