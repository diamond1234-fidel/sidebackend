// The race server. It holds every room in memory, passes each car's position to the others, keeps the clock,
// the places and the scores, and lets a player who drops out come straight back to the same seat.
// Settings (environment variables, all optional): PORT, ORIGIN (only accept players from this site, for example https://my-game.vercel.app)
import http from 'node:http';
import { randomInt } from 'node:crypto';
import { WebSocketServer } from 'ws';

const PORT = process.env.PORT || 8080, ORIGIN = (process.env.ORIGIN || '').split(',').map(s => s.trim().replace(/\/$/, '')).filter(Boolean);
const RACERS = 20, WATCHERS = 40, MAX_ROOMS = 500, KEEP_SEAT = 45000, KEEP_ROOM = 10 * 60000, HAND_OVER = 12000;
const ABC = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const rooms = new Map(), now = () => performance.timeOrigin + performance.now();
const rate = n => n <= 4 ? 30 : n <= 8 ? 20 : n <= 12 ? 15 : 12; // updates a second for a field of n

// ---------- Checking what arrives
const num = Number.isFinite, clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const text = (s, n) => typeof s === 'string' ? s.replace(/[\u0000-\u001f]/g, '').slice(0, n).trim() : '';
const word = (s, n = 24) => typeof s === 'string' && /^[\w-]*$/.test(s) ? s.slice(0, n) : '';
const cleanCode = s => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 5);
const who = o => ({ said: text(o?.name, 14), car: word(o?.car), real: word(o?.real), color: word(o?.color), ready: !!o?.ready });
const readCfg = c => ({ k: 'cfg', track: word(c?.track) || 'city', length: clamp(Math.round(+c?.length || 402), 50, 10000), laps: clamp(Math.round(+c?.laps || 3), 1, 20), deg: +c?.deg || 90, rain: clamp(+c?.rain || 0, 0, 100), air: num(c?.air) ? clamp(c.air, -10, 42) : 22, contact: !!c?.contact, fair: !!c?.fair, help: word(c?.help), deal: word(c?.deal), list: !!c?.list });
const readResult = r => r?.dnf ? { dnf: true } : r && num(r.total) && r.total > 0 ? Object.fromEntries(['total', 'et', 'rt', 'speed', 't100', 'best', 'pen'].map(k => [k, num(r[k]) ? r[k] : null])) : null;
function readBoard(b) { const o = { wins: {}, races: [] }; if (!b || typeof b !== 'object') return o; for (const [k, v] of Object.entries(b.wins || {}).slice(0, 40)) if (num(v)) o.wins[text(k, 20)] = clamp(v | 0, 0, 9999); for (const r of (Array.isArray(b.races) ? b.races : []).slice(0, 12)) if (Array.isArray(r?.list)) o.races.push({ track: word(r.track), length: +r.length || 402, laps: +r.laps || 1, list: r.list.slice(0, RACERS).map(x => ({ n: text(x?.n, 20), t: num(x?.t) ? x.t : null, p: num(x?.p) ? x.p : 0 })) }); return o; }

// ---------- Rooms
const put = (s, m) => { if (s?.readyState === 1) s.send(typeof m === 'string' ? m : JSON.stringify(m)); };
class Room {
  constructor(code, cfg, board) { this.code = code; this.cfg = readCfg(cfg); this.board = readBoard(board); this.racers = new Map(); this.watchers = new Set(); this.boss = -1; this.run = null; this.fresh = new Map(); this.empty = now(); this.timer = null; this.next = 0; this.ordT = 0; rooms.set(code, this); }
  *sockets() { for (const p of this.racers.values()) if (p.ws) yield p.ws; yield* this.watchers; }
  all(m, but) { const s = JSON.stringify(m); for (const w of this.sockets()) if (w !== but) put(w, s); }
  // Everyone racing, no two names alike
  roster() { const used = new Set(); return [...this.racers.values()].sort((a, b) => a.id - b.id).map(p => { const n = p.said || 'Player ' + (p.id + 1); let m = n, k = 2; while (used.has(m)) m = `${n} (${k++})`; used.add(m); p.name = m; return { id: p.id, name: m, car: p.car, real: p.real, color: p.color, ready: p.ready, away: !p.ws }; }); }
  people() { this.all({ k: 'people', p: this.roster(), boss: this.boss }); }
  crowd() { this.all({ k: 'crowd', n: this.watchers.size }); }
  pickBoss() { const p = this.racers.get(this.boss); if (p && (p.ws || now() - p.gone < HAND_OVER)) return; const q = [...this.racers.values()].filter(x => x.ws).sort((a, b) => a.since - b.since)[0]; const id = q ? q.id : -1; if (id !== this.boss && (q || !p)) { this.boss = id; this.people(); } }
  join(ws, role, m) {
    this.empty = 0; const token = word(m.token, 40); let p = token && [...this.racers.values()].find(x => x.token === token), back = !!p; ws.room = this;
    const old = Number.isInteger(m.id) && m.id >= 0 && m.id < RACERS && !this.racers.has(m.id) ? m.id : -1;
    if (!p && role !== 'watch' && this.revived && old >= 0) { p = { id: old, token, since: now(), lap: 0, prog: 0 }; this.racers.set(old, p); }
    if (!p && role !== 'watch') for (let id = 0; id < RACERS; id++) if (!this.racers.has(id)) { p = { id, token, since: now(), lap: 0, prog: 0 }; this.racers.set(id, p); break; }
    if (p) { if (p.ws && p.ws !== ws) { p.ws.seat = null; p.ws.close(4001, 'opened elsewhere'); } p.ws = ws; p.gone = 0; Object.assign(p, who(m.me)); ws.seat = p; if (this.boss < 0 || this.revived && m.boss) this.boss = p.id; }
    else { if (this.watchers.size >= WATCHERS) { put(ws, { k: 'full' }); ws.close(); return; } this.watchers.add(ws); }
    const list = this.roster();
    put(ws, { k: 'role', role: p ? 'race' : 'watch', id: p ? p.id : -1, code: this.code, asked: role !== 'watch', back, boss: this.boss, h: now() });
    put(ws, this.cfg); put(ws, { k: 'people', p: list, boss: this.boss }); put(ws, { k: 'board', b: this.board }); if (this.run) put(ws, { k: 'start', late: true, ...this.run }); this.people(); this.crowd();
    if (!this.timer) this.timer = setInterval(() => this.tick(), 16);
  }
  part(ws, forGood) {
    if (this.watchers.delete(ws)) this.crowd(); const p = ws.seat; ws.room = ws.seat = null; if (p && p.ws === ws) { p.ws = null; p.gone = now(); if (forGood) this.drop(p); else this.people(); }
  }
  drop(p) { const name = p.name; this.racers.delete(p.id); this.fresh.delete(p.id); this.result(p.id, { dnf: true }); this.all({ k: 'left', id: p.id, name }); if (this.boss === p.id) this.boss = -1; this.pickBoss(); this.people(); }
  // After a server restart, the first player back brings the race that was running
  resume(o) { this.revived = true; if (!o || !num(o.at) || Math.abs(now() - o.at) > 3600000 || !Array.isArray(o.ids)) return; const ids = o.ids.filter((i, k, a) => Number.isInteger(i) && i >= 0 && i < RACERS && a.indexOf(i) === k).slice(0, RACERS), pick = (q, f) => Object.fromEntries(ids.filter(i => q?.[i] != null).map(i => [i, f(q[i])])); if (!ids.length) return;
    this.run = { at: o.at, ids, names: pick(o.names, x => text(x, 20)), cars: pick(o.cars, x => text(x, 44)), deal: o.deal ? pick(o.deal, q => ({ car: word(q?.car), real: word(q?.real) })) : null, r: pick(o.r, readResult), lap: pick(o.lap, x => x | 0), sp: {} }; this.over = false; this.back = now(); }
  // ---------- Racing
  start(m) {
    const here = this.roster().filter(p => !p.away || m.ids?.includes(p.id)), ids = (Array.isArray(m.ids) ? m.ids : []).filter((i, k, a) => this.racers.has(i) && a.indexOf(i) === k); if (!ids.length) return; this.close(); this.back = 0;
    const pick = (o, f) => Object.fromEntries(ids.filter(i => o?.[i] !== undefined).map(i => [i, f(o[i])])), deal = m.deal ? pick(m.deal, q => ({ car: word(q?.car), real: word(q?.real) })) : null;
    this.run = { at: now() + clamp(+m.delay || 5600, 3500, 9000), ids, names: Object.fromEntries(here.map(p => [p.id, p.name])), cars: pick(m.cars, s => text(s, 44)), deal, r: {}, lap: {}, sp: {} }; this.over = false; this.fresh.clear();
    for (const p of this.racers.values()) { p.ready = false; p.prog = 0; p.lap = 0; } this.all({ k: 'start', ...this.run }); this.people();
  }
  result(id, r) { const R = this.run; if (!R || this.over || !r || R.r[id] || !R.ids.includes(id)) return; R.r[id] = r; this.all({ k: 'done', id, r }); if (R.ids.every(i => R.r[i])) this.close(); }
  // Write the race into the scoreboard. Anyone without a result did not finish
  close() {
    const R = this.run; if (!R || this.over) return; this.over = true; if (R.ids.length < 2) return; const rank = r => !r || r.dnf ? 1 : 0, L = R.ids.map(i => ({ n: R.names[i], r: R.r[i] })).sort((a, b) => rank(a.r) - rank(b.r) || (a.r?.total ?? 0) - (b.r?.total ?? 0)); if (rank(L[0].r)) return;
    const b = this.board, strip = this.cfg.track === 'drag' || this.cfg.track === 'bend'; for (const x of L) b.wins[x.n] = b.wins[x.n] || 0; b.wins[L[0].n]++; b.races.unshift({ track: this.cfg.track, length: this.cfg.length, laps: this.cfg.laps, list: L.map(x => ({ n: x.n, t: rank(x.r) ? null : strip ? x.r.et ?? x.r.total : x.r.total, p: x.r?.pen || 0 })) }); b.races.length = Math.min(12, b.races.length);
    const k = Object.keys(b.wins); if (k.length > 40) for (const n of k.sort((x, y) => b.wins[x] - b.wins[y]).slice(0, k.length - 40)) delete b.wins[n]; this.all({ k: 'board', b });
  }
  tick() {
    const t = now(), n = Math.max(1, this.racers.size); if (t >= this.next) { this.next = Math.max(t - 20, this.next) + 1000 / rate(n); if (this.fresh.size) { const s = JSON.stringify({ k: 'w', s: [...this.fresh].flat() }); this.fresh.clear(); for (const w of this.sockets()) if (w.bufferedAmount < 60000) put(w, s); } }
    if (this.run && !this.over && t - this.ordT > 200) { this.ordT = t; const R = this.run, L = R.ids.map(i => [i, R.r[i], this.racers.get(i)?.prog || 0]).sort((a, b) => { const f = x => !x[1] ? 1 : x[1].dnf ? 2 : 0; return f(a) - f(b) || (a[1] && !a[1].dnf ? a[1].total - b[1].total : b[2] - a[2]); }); this.all({ k: 'ord', l: L.flatMap(x => [x[0], x[2]]) }); }
  }
  // Once a second: seats of people who left for good, a new host if needed, empty rooms
  sweep() { const t = now(); if (this.back && t - this.back > KEEP_SEAT) { this.back = 0; for (const i of this.run?.ids || []) if (!this.racers.has(i)) this.result(i, { dnf: true }); } for (const p of [...this.racers.values()]) if (!p.ws && t - p.gone > KEEP_SEAT) this.drop(p); this.pickBoss(); let any = false; for (const _ of this.sockets()) { any = true; break; } if (any) this.empty = 0; else { this.empty = this.empty || t; if (this.timer) { clearInterval(this.timer); this.timer = null; } if (t - this.empty > KEEP_ROOM) rooms.delete(this.code); } }
  take(ws, m) {
    const p = ws.seat; if (!p) return; const boss = p.id === this.boss;
    switch (m.k) {
      case 's': if (typeof m.d === 'string' && m.d.length === 88) { this.fresh.set(p.id, m.d); if (num(m.p)) p.prog = Math.round(m.p * 10) / 10; } break;
      case 'me': Object.assign(p, who(m)); this.people(); break;
      case 'done': this.result(p.id, readResult(m.r)); break;
      case 'lap': p.lap = m.n | 0; if (this.run) this.run.lap[p.id] = p.lap; this.all({ k: 'lap', id: p.id, n: p.lap }, ws); break;
      case 'sp': { const x = m.x, k = String(m.m).slice(0, 8); if (this.run?.ids.includes(p.id) && /^[a-z][\w.]*$/.test(k) && x && [x.t, x.g, x.v].every(num)) { const o = this.run.sp[p.id] || (this.run.sp[p.id] = {}); if (Object.keys(o).length < 45) { o[k] = { t: x.t, g: x.g, v: x.v }; this.all({ k: 'sp', id: p.id, m: k, x: o[k] }, ws); } } break; }
      case 'dent': if (Array.isArray(m.d) && m.d.length < 2000 && m.d.every(num)) this.all({ k: 'dent', id: p.id, d: m.d }, ws); break;
      case 'again': p.ready = true; this.people(); put(this.racers.get(this.boss)?.ws, { k: 'again', name: p.name }); break;
      case 'cfg': if (boss) { this.cfg = readCfg(m); this.all(this.cfg, ws); } break;
      case 'start': if (boss) this.start(m); break;
      case 'clear': if (boss) { this.board = { wins: {}, races: [] }; this.all({ k: 'board', b: this.board }); } break;
    }
  }
}
const newCode = () => { for (;;) { const c = Array.from({ length: 5 }, () => ABC[randomInt(ABC.length)]).join(''); if (!rooms.has(c)) return c; } };

// ---------- Web address: a health check, and the list of rooms whose host chose to show them
const listed = () => [...rooms.values()].filter(r => r.cfg.list && !r.empty && r.racers.size).slice(0, 50).map(r => ({ code: r.code, host: r.racers.get(r.boss)?.name || 'Someone', n: r.racers.size, max: RACERS, watching: r.watchers.size, track: r.cfg.track, racing: !!r.run && !r.over }));
const server = http.createServer((q, s) => {
  s.setHeader('Access-Control-Allow-Origin', '*'); s.setHeader('Cache-Control', 'no-store'); const path = (q.url || '/').split('?')[0];
  if (path === '/rooms') { s.setHeader('Content-Type', 'application/json'); s.end(JSON.stringify(listed())); return; }
  if (path === '/' || path === '/health') { let n = 0; for (const r of rooms.values()) for (const _ of r.sockets()) n++; s.setHeader('Content-Type', 'application/json'); s.end(JSON.stringify({ ok: true, name: 'Side by Side race server', rooms: rooms.size, people: n })); return; }
  s.statusCode = 404; s.end('Not found');
});
const wss = new WebSocketServer({ server, maxPayload: 65536, perMessageDeflate: false, verifyClient: ({ origin }) => !ORIGIN.length || ORIGIN.includes(String(origin || '').replace(/\/$/, '')) });
wss.on('connection', ws => {
  ws._socket?.setNoDelay(true); ws.alive = now(); ws.count = 0; ws.room = ws.seat = null; ws.on('error', () => {}); ws.on('pong', () => { ws.alive = now(); });
  const hello = setTimeout(() => { if (!ws.room) ws.close(); }, 10000);
  ws.on('message', raw => {
    ws.alive = now(); if (++ws.count > 400) return; let m; try { m = JSON.parse(raw); } catch { return; } if (!m || typeof m !== 'object') return;
    if (m.k === 'ping') { put(ws, { k: 'pong', t: m.t, h: now() }); return; }
    if (m.k === 'hi') {
      if (ws.room) return; clearTimeout(hello); let r;
      if (m.make) { if (rooms.size >= MAX_ROOMS) { put(ws, { k: 'full' }); return; } r = new Room(newCode(), m.cfg, m.board); }
      else { const c = cleanCode(m.code); r = rooms.get(c); if (!r && m.revive && c.length === 5 && rooms.size < MAX_ROOMS) { r = new Room(c, m.cfg, m.board); r.resume(m.run); } /* the server restarted: rebuild the room for people coming back */ if (!r) { put(ws, { k: 'none' }); return; } }
      r.join(ws, m.role === 'watch' ? 'watch' : 'race', m); return;
    }
    if (m.k === 'bye') { ws.room?.part(ws, true); ws.close(); return; }
    ws.room?.take(ws, m);
  });
  ws.on('close', () => { clearTimeout(hello); ws.room?.part(ws, false); });
});
setInterval(() => { for (const r of rooms.values()) r.sweep(); for (const w of wss.clients) w.count = 0; }, 1000);
setInterval(() => { const t = now(); for (const w of wss.clients) { if (t - w.alive > 25000) w.terminate(); else w.ping(); } }, 10000);
server.listen(PORT, () => console.log('Side by Side race server on port ' + PORT));
