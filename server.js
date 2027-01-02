// The race server. It holds every room in memory, passes each car's position to the others, keeps the clock,
// the places and the scores, and lets a player who drops out come straight back to the same seat.
// Settings (environment variables, all optional): PORT, ORIGIN (only accept players from this site, for example https://my-game.vercel.app)
import http from 'node:http';
import { randomInt, randomBytes, createHash } from 'node:crypto';
import { WebSocketServer } from 'ws';

const PORT = process.env.PORT || 8080, ORIGIN = (process.env.ORIGIN || '').split(',').map(s => s.trim().replace(/\/$/, '')).filter(Boolean);
const RACERS = 20, WATCHERS = 40, MAX_ROOMS = 500, KEEP_SEAT = 45000, KEEP_RACER = 240000 /* in the middle of a race */, KEEP_ROOM = 10 * 60000, HAND_OVER = 12000;
const ABC = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const rooms = new Map(), now = () => performance.timeOrigin + performance.now();
const rate = n => n <= 4 ? 30 : n <= 8 ? 20 : n <= 12 ? 15 : 12; // updates a second for a field of n

// ---------- Checking what arrives
const num = Number.isFinite, clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const text = (s, n) => typeof s === 'string' ? s.replace(/[\u0000-\u001f]/g, '').slice(0, n).trim() : '';
const word = (s, n = 24) => typeof s === 'string' && /^[\w-]*$/.test(s) ? s.slice(0, n) : '';
const cleanCode = s => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 5);
const who = o => ({ said: text(o?.name, 14), car: word(o?.car), real: word(o?.real), color: word(o?.color), mods: word(o?.mods, 12), gear: word(o?.gear, 4), ready: !!o?.ready });
const readCfg = c => ({ k: 'cfg', kind: word(c?.kind, 8), teams: !!c?.teams, rainy: !!c?.rainy, track: word(c?.track) || 'city', length: clamp(Math.round(+c?.length || 402), 50, 100000), laps: clamp(Math.round(+c?.laps || 3), 1, 20), deg: +c?.deg || 90, rain: clamp(+c?.rain || 0, 0, 100), air: num(c?.air) ? clamp(c.air, -10, 42) : 22, contact: !!c?.contact, fair: !!c?.fair, help: word(c?.help), deal: word(c?.deal), list: !!c?.list, bots: clamp(c?.bots | 0, 0, RACERS - 1), level: word(c?.level), traffic: word(c?.traffic, 4), power: !!c?.power, sky: word(c?.sky, 8) });
const cupOf = c => c && typeof c === 'object' ? { i: clamp(c.i | 0, 1, 20), n: clamp(c.n | 0, 1, 20), p: Object.fromEntries(Object.entries(c.p && typeof c.p === 'object' ? c.p : {}).slice(0, 40).filter(([, v]) => num(v)).map(([k, v]) => [text(k, 20), clamp(v | 0, 0, 9999)])) } : null;
const extra = x => x && typeof x === 'object' ? { md: word(x.md, 8), tm: !!x.tm, rn: Array.isArray(x.rn) && x.rn.length === 2 && x.rn.every(num) ? x.rn : null, cup: cupOf(x.cup), tr: word(x.tr, 4), pw: !!x.pw, seed: num(x.seed) ? x.seed : 1 } : null;
// Things that happen on the road: a power-up used, a trap set off, a traffic car hit. Small, checked, and passed straight on
const event = e => { if (!e || typeof e !== 'object') return null; const o = {}; for (const [k, v] of Object.entries(e).slice(0, 12)) if (/^[a-zA-Z]{1,2}$/.test(k) && (num(v) || typeof v === 'string' && /^\w{1,10}$/.test(v) || Array.isArray(v) && v.length < 5 && v.every(num))) o[k] = v; return o; };
const npc = n => n && typeof n === 'object' ? { level: word(n.level), arcade: !!n.arcade, seed: num(n.seed) ? n.seed : 1, mem: n.mem && Array.isArray(n.mem.m) && n.mem.m.length === 24 && n.mem.m.every(num) ? { m: n.mem.m, n: n.mem.n | 0 } : null } : null;
const readResult = r => r?.dnf ? { dnf: true } : r && num(r.total) && r.total > 0 ? Object.fromEntries(['total', 'et', 'rt', 'speed', 't100', 'best', 'pen'].map(k => [k, num(r[k]) ? r[k] : null])) : null;
function readBoard(b) { const o = { wins: {}, races: [] }; if (!b || typeof b !== 'object') return o; for (const [k, v] of Object.entries(b.wins || {}).slice(0, 40)) if (num(v)) o.wins[text(k, 20)] = clamp(v | 0, 0, 9999); for (const r of (Array.isArray(b.races) ? b.races : []).slice(0, 12)) if (Array.isArray(r?.list)) o.races.push({ md: ['ko', 'drift', 'cops'].includes(r.md) ? r.md : undefined, track: word(r.track), length: +r.length || 402, laps: +r.laps || 1, list: r.list.slice(0, RACERS).map(x => ({ n: text(x?.n, 20), t: num(x?.t) ? x.t : null, p: num(x?.p) ? x.p : 0 })) }); return o; }

// ---------- People. Every phone keeps a secret number of its own. Others only ever see a short code made from it, which can't be turned back,
// so a player can be recognised and invited but not copied
const pidOf = uid => word(uid, 64).length >= 16 ? createHash('sha256').update('side-by-side:' + uid).digest('hex').slice(0, 12) : '';
const here = new Map(); // code of a person -> their open line while they are in the menus
const isPid = x => typeof x === 'string' && /^[0-9a-f]{12}$/.test(x);
// Everyone connected: who they are and what they are doing
function everyone() {
  const m = new Map(); for (const [pid, w] of here) if (w.readyState === 1 && !w.look.hide) m.set(pid, { ws: w, p: pid, name: w.look.said, car: w.look.real || w.look.car, at: w.look.at === 'race' ? 'race' : 'menu' });
  for (const r of rooms.values()) for (const q of r.racers.values()) if (q.ws && q.pid) { const o = m.get(q.pid); m.set(q.pid, { ws: q.ws, p: q.pid, name: q.name || q.said, car: q.real || q.car, at: r.run && !r.over ? 'race' : 'room', room: r, n: r.humans(), lob: o?.ws }); } return m;
}
const listRooms = () => [...rooms.values()].filter(r => r.cfg.list && !r.empty && r.racers.size).sort((a, b) => b.gen - a.gen).slice(0, 40).map(r => ({ rid: r.rid, host: r.racers.get(r.boss)?.name || 'Someone', hp: r.racers.get(r.boss)?.pid || '', n: r.humans(), max: RACERS, track: r.cfg.track, kind: r.cfg.kind, power: r.cfg.power, racing: !!r.run && !r.over }));
// The list for the menus: rooms first, then people. Sent only to phones that are looking at it
function sendLobby(only) {
  const lookers = only ? [only] : [...here.values()].filter(w => w.look.want); if (!lookers.length) return; const all = everyone(), people = [...all.values()].slice(0, 300).map(o => ({ p: o.p, name: o.name || 'Player', car: o.car, at: o.at, rid: o.room?.cfg.list ? o.room.rid : undefined })), R = listRooms();
  for (const w of lookers) { const mates = new Set(w.look.mates), near = people.filter(o => o.p !== w.pid).sort((a, b) => mates.has(b.p) - mates.has(a.p)).slice(0, 60), s = JSON.stringify({ k: 'lobby', n: all.size, rooms: R, people: near }); if (s !== w.told) { w.told = s; put(w, s); } }
}
const roomById = rid => [...rooms.values()].find(r => r.rid === rid);
const often = (o, key, ms) => { const t = now(), q = o.acts || (o.acts = new Map()); if (q.size > 200) q.clear(); if (t - (q.get(key) ?? -1e9) < ms) return true; q.set(key, t); return false; };
// What a phone in the menus can say
function lobbyTake(ws, m) {
  switch (m.k) {
    case 'here': { const pid = pidOf(m.uid); if (!pid) return; const old = here.get(pid); if (old && old !== ws) { old.pid = ''; old.close(4003, 'newer'); } ws.pid = pid; here.set(pid, ws); ws.look = { ...who(m.me), at: m.at === 'race' ? 'race' : 'menu', want: !!m.want, hide: !!m.hide, mates: (Array.isArray(m.mates) ? m.mates : []).filter(isPid).slice(0, 60) }; if (!ws.hello1) { ws.hello1 = true; put(ws, { k: 'you', p: pid }); } if (ws.look.want) sendLobby(ws); return; }
    // Ask the host of a room to let me in
    case 'ask': { if (!ws.pid || often(ws, 'ask', 1500)) return; const r = roomById(word(m.rid, 16)), no = why => put(ws, { k: 'answer', rid: m.rid, ok: false, why }); if (!r || !r.racers.size) return no('gone'); if (r.humans() >= RACERS) return no('full'); if ((r.no?.get(ws.pid) || 0) > now()) return no('no'); const q = { p: ws.pid, name: ws.look.said || 'Player', car: ws.look.real || ws.look.car, t: now() }; (r.asks || (r.asks = new Map())).set(ws.pid, q); r.knock(q); put(ws, { k: 'asked', rid: r.rid }); return; }
    case 'unask': { for (const r of rooms.values()) if (r.asks?.delete(ws.pid)) put(r.racers.get(r.boss)?.ws, { k: 'unknock', p: ws.pid }); return; }
  }
}

// ---------- Rooms
const put = (s, m) => { if (s?.readyState === 1) s.send(typeof m === 'string' ? m : JSON.stringify(m)); };
class Room {
  constructor(code, cfg, board) { this.code = code; this.cfg = readCfg(cfg); this.board = readBoard(board); this.racers = new Map(); this.watchers = new Set(); this.boss = -1; this.run = null; this.fresh = new Map(); this.empty = now(); this.timer = null; this.next = 0; this.ordT = 0; this.gen = now(); this.ver = 0; this.owner = ''; this.rid = randomBytes(5).toString('hex'); this.asks = new Map(); this.no = new Map(); rooms.set(code, this); }
  knock(q) { put(this.racers.get(this.boss)?.ws, { k: 'knock', p: q.p, name: q.name, car: q.car }); }
  *sockets() { for (const p of this.racers.values()) if (p.ws) yield p.ws; yield* this.watchers; }
  all(m, but) { const s = JSON.stringify(m); for (const w of this.sockets()) if (w !== but) put(w, s); }
  // Everyone racing, no two names alike
  roster() { const used = new Set(); return [...this.racers.values()].sort((a, b) => a.id - b.id).map(p => { const n = p.said || 'Player ' + (p.id + 1); let m = n, k = 2; while (used.has(m)) m = `${n} (${k++})`; used.add(m); p.name = m; return { id: p.id, name: m, car: p.car, real: p.real, color: p.color, mods: p.mods, gear: p.gear, ready: p.ready, away: !p.ws && !p.bot, bot: p.bot || undefined, p: p.pid || undefined, ver: p.ver || undefined }; }); }
  humans() { let n = 0; for (const p of this.racers.values()) if (!p.bot) n++; return n; }
  sendBoard(to) { const m = { k: 'board', b: this.board, v: this.ver }; to ? put(to, m) : this.all(m); }
  people() { this.all({ k: 'people', p: this.roster(), boss: this.boss }); if (this.asks.size && this.told !== this.boss) { this.told = this.boss; for (const q of this.asks.values()) this.knock(q); } }
  crowd() { this.all({ k: 'crowd', n: this.watchers.size }); }
  pickBoss() { const p = this.racers.get(this.boss); if (p && (p.ws || now() - p.gone < HAND_OVER)) return; const q = [...this.racers.values()].filter(x => x.ws).sort((a, b) => a.since - b.since)[0]; const id = q ? q.id : -1; if (id !== this.boss && (q || !p)) { this.boss = id; this.people(); } if (q && !this.owner) this.owner = q.token; }
  // The room belongs to whoever made it. If they drop out, someone else looks after it, and they get it back a few seconds after returning:
  // long enough for their phone to hear where the computer drivers are, so nothing jumps
  handBack(wait) { clearTimeout(this.giving); this.giving = setTimeout(() => { const p = [...this.racers.values()].find(x => x.token === this.owner && x.ws); if (p && this.boss !== p.id && rooms.get(this.code) === this) { this.boss = p.id; this.people(); } }, wait); }
  join(ws, role, m) {
    this.empty = 0; if (num(m.v) && m.v > this.ver && m.v < 1e6) { this.board = readBoard(m.board); this.ver = m.v; this.sendBoard(); } /* someone comes back with newer scores than this copy has */ const token = word(m.token, 40); let p = token && [...this.racers.values()].find(x => x.token === token), back = !!p; ws.room = this;
    const old = Number.isInteger(m.id) && m.id >= 0 && m.id < RACERS && !this.racers.has(m.id) ? m.id : -1;
    if (!p && role !== 'watch' && this.revived && old >= 0) { p = { id: old, token, since: now(), lap: 0, prog: 0 }; this.racers.set(old, p); }
    if (!p && role !== 'watch') for (let id = 0; id < RACERS; id++) if (!this.racers.has(id) && !this.held(id)) { p = { id, token, since: now(), lap: 0, prog: 0 }; this.racers.set(id, p); break; }
    if (!p && role !== 'watch') { const b = [...this.racers.values()].filter(x => x.bot && !(this.run && !this.over && this.run.ids.includes(x.id))).pop(); if (b) { this.racers.delete(b.id); p = { id: b.id, token, since: now(), lap: 0, prog: 0 }; this.racers.set(b.id, p); } } // a person takes a computer driver's seat
    if (p) { if (p.ws && p.ws !== ws) { p.ws.seat = null; p.ws.close(4001, 'opened elsewhere'); } p.ws = ws; p.gone = 0; if (this.revived && num(m.prog) && m.prog > p.prog) p.prog = m.prog; Object.assign(p, who(m.me)); p.pid = pidOf(m.uid) || p.pid; p.cap = m.cap | 0; p.ver = text(m.ver, 12).replace(/[^\w.-]/g, ''); if (p.pid) this.asks.delete(p.pid); ws.seat = p; if (this.boss < 0 || this.revived && m.boss) this.boss = p.id; if (!this.owner && (this.revived ? m.own : true)) this.owner = token;
      if (token && token === this.owner) { const racing = this.run && !this.over, other = [...this.racers.values()].find(x => x !== p && x.ws); if (this.boss === p.id && back && m.gen === undefined && racing && other) this.boss = other.id; /* a fresh page knows nothing yet */ if (this.boss !== p.id) this.handBack(racing ? 4000 : 300); } }
    else { if (this.watchers.size >= WATCHERS) { put(ws, { k: 'full' }); ws.close(); return; } this.watchers.add(ws); }
    const list = this.roster();
    put(ws, { k: 'role', role: p ? 'race' : 'watch', id: p ? p.id : -1, code: this.code, asked: role !== 'watch', back, can: 5 /* everybody loads before the lights, */ /* chat, voice, nudges, other kinds of race, asking to join and invites */, boss: this.boss, own: !!p && p.token === this.owner, gen: this.gen, prog: p?.prog || 0, lap: p ? this.run?.lap[p.id] || 0 : 0, h: now() });
    put(ws, this.cfg); put(ws, { k: 'people', p: list, boss: this.boss }); this.sendBoard(ws); if (this.run) put(ws, { k: 'start', late: true, ...this.run }); if (p && this.talk?.length) put(ws, { k: 'said', l: this.talk }); this.people(); this.crowd();
    if (!this.timer) this.timer = setInterval(() => this.tick(), 16);
  }
  part(ws, forGood) {
    if (this.watchers.delete(ws)) this.crowd(); const p = ws.seat; ws.room = ws.seat = null; if (p && p.ws === ws) { p.ws = null; p.gone = now(); if (forGood) { if (p.token === this.owner) this.owner = ''; this.drop(p); } else this.people(); }
  }
  drop(p) { const name = p.name; this.racers.delete(p.id); this.fresh.delete(p.id); this.result(p.id, { dnf: true }); if (!p.bot) this.all({ k: 'left', id: p.id, name }); if (this.boss === p.id) this.boss = -1; this.pickBoss(); this.people(); }
  // After a server restart, the first player back brings the race that was running
  // Everyone's seat too: computer drivers are put back where they were, and players' seats are kept free for a minute until they return
  held(id) { return this.hold?.has(id) && now() < this.holdTill; }
  resume(o, seats) {
    this.revived = true; this.hold = new Set(); this.was = {}; this.holdTill = now() + 60000;
    for (const x of Array.isArray(seats) ? seats.slice(0, RACERS) : []) { if (!Number.isInteger(x?.id) || x.id < 0 || x.id >= RACERS || this.racers.has(x.id)) continue; if (x.bot) this.racers.set(x.id, { id: x.id, bot: true, since: now(), lap: 0, prog: +x.prog || 0, ...who(x), ready: true }); else { this.hold.add(x.id); this.was[x.id] = +x.prog || 0; } }
    this.race(o);
  }
  race(o) { if (!o || !num(o.at) || Math.abs(now() - o.at) > 3600000 || !Array.isArray(o.ids)) return; const ids = o.ids.filter((i, k, a) => Number.isInteger(i) && i >= 0 && i < RACERS && a.indexOf(i) === k).slice(0, RACERS), pick = (q, f) => Object.fromEntries(ids.filter(i => q?.[i] != null).map(i => [i, f(q[i])])); if (!ids.length) return;
    this.run = { at: o.at, ids, names: pick(o.names, x => text(x, 20)), cars: pick(o.cars, x => text(x, 44)), deal: o.deal ? pick(o.deal, q => ({ car: word(q?.car), real: word(q?.real) })) : null, npc: npc(o.npc), x: extra(o.x), bots: (Array.isArray(o.bots) ? o.bots : []).filter(i => ids.includes(i)), r: pick(o.r, readResult), lap: pick(o.lap, x => x | 0), sp: {} }; this.over = false; this.back = now(); }
  // Computer drivers, as the host wants them. Their driving comes from the host's phone
  setBots(l) {
    l = (Array.isArray(l) ? l : []).slice(0, RACERS); const keep = new Set(); let room = RACERS - this.humans() - [...(this.hold || [])].filter(i => this.held(i) && !this.racers.has(i)).length;
    for (const x of l) { if (room-- < 1) break; let p = Number.isInteger(x?.id) ? this.racers.get(x.id) : null; if (p && !p.bot) p = null; if (!p) { let id = Number.isInteger(x?.id) && x.id >= 0 && x.id < RACERS && !this.racers.has(x.id) && !this.held(x.id) ? x.id : -1; if (id < 0) for (let i = 0; i < RACERS; i++) if (!this.racers.has(i) && !this.held(i)) { id = i; break; } if (id < 0) { const old = [...this.racers.values()].find(q => q.bot && !keep.has(q.id)); if (!old) break; id = old.id; } p = { id, bot: true, since: now(), lap: 0, prog: 0 }; this.racers.set(id, p); } Object.assign(p, who(x), { ready: true }); keep.add(p.id); }
    for (const p of [...this.racers.values()]) if (p.bot && !keep.has(p.id)) { this.racers.delete(p.id); this.result(p.id, { dnf: true }); } this.people();
  }
  // Players who are here and have not said they are ready. The host counts as ready, and so does anyone whose phone has dropped out
  waiting() { return [...this.racers.values()].filter(p => !p.bot && p.ws && !p.ready && p.id !== this.boss); }
  // ---------- Racing
  start(m) {
    const here = this.roster().filter(p => !p.away || m.ids?.includes(p.id)), ids = (Array.isArray(m.ids) ? m.ids : []).filter((i, k, a) => this.racers.has(i) && a.indexOf(i) === k); if (!ids.length) return; this.close(); this.back = 0;
    const pick = (o, f) => Object.fromEntries(ids.filter(i => o?.[i] !== undefined).map(i => [i, f(o[i])])), deal = m.deal ? pick(m.deal, q => ({ car: word(q?.car), real: word(q?.real) })) : null;
    this.run = { at: now() + clamp(+m.delay || 5600, 3500, 9000), ids, names: Object.fromEntries(here.map(p => [p.id, p.name])), cars: pick(m.cars, s => text(s, 44)), deal, npc: npc(m.npc), x: extra(m.x), bots: ids.filter(i => this.racers.get(i)?.bot), r: {}, lap: {}, sp: {} }; this.over = false; this.fresh.clear(); this.was = null; this.line = null;
    // The lights wait until everybody has the road ready. Whoever is offline is not waited for, and after twenty seconds it starts anyway
    const hum = ids.map(i => this.racers.get(i)).filter(p => !p.bot && p.ws); if (m.hold && hum.length > 1 && hum.every(p => p.cap >= 5)) { this.line = { t0: now(), till: now() + 20000, set: new Set(), told: '' }; this.run.at = now() + 24500; this.run.w = 1; }
    for (const p of this.racers.values()) { p.ready = !!p.bot; p.prog = 0; p.lap = 0; } this.all({ k: 'start', ...this.run }); this.people();
  }
  lineUp(force) {
    const Q = this.line, R = this.run; if (!Q || !R) return; const left = R.ids.filter(i => { const p = this.racers.get(i); return p && !p.bot && p.ws && !Q.set.has(i); });
    if (!left.length || force || now() > Q.till || this.over) { this.line = null; delete R.w; R.at = now() + 4200; this.all({ k: 'go', at: R.at }); return; }
    const s = left.join(); if (s !== Q.told) { Q.told = s; this.all({ k: 'line', l: left }); }
  }
  result(id, r) { const R = this.run; if (!R || this.over || !r || R.r[id] || !R.ids.includes(id)) return; R.r[id] = r; this.all({ k: 'done', id, r }); if (R.ids.every(i => R.r[i])) this.close(); }
  // Write the race into the scoreboard. Anyone without a result did not finish
  close() {
    const R = this.run; if (!R || this.over) return; this.over = true; if (R.ids.length < 2) return; const rank = r => !r || r.dnf ? 1 : 0, L = R.ids.map(i => ({ n: R.names[i], r: R.r[i], bot: R.bots.includes(i) })).sort((a, b) => rank(a.r) - rank(b.r) || (a.r?.total ?? 0) - (b.r?.total ?? 0)); if (rank(L[0].r)) return;
    const b = this.board, strip = ['drag', 'bend', 'ten'].includes(this.cfg.track); for (const x of L) if (!x.bot) b.wins[x.n] = b.wins[x.n] || 0; if (!L[0].bot) b.wins[L[0].n]++; for (const x of L) if (x.bot && !b.wins[x.n]) delete b.wins[x.n]; this.ver++; b.races.unshift({ track: this.cfg.track, length: this.cfg.length, laps: this.cfg.laps, md: ['ko', 'drift', 'cops'].includes(R.x?.md) ? R.x.md : undefined, list: L.map(x => ({ n: x.n, t: rank(x.r) || ['ko', 'drift', 'cops'].includes(R.x?.md) ? null : strip ? x.r.et ?? x.r.total : x.r.total, p: x.r?.pen || 0 })) }); b.races.length = Math.min(12, b.races.length);
    const k = Object.keys(b.wins); if (k.length > 40) for (const n of k.sort((x, y) => b.wins[x] - b.wins[y]).slice(0, k.length - 40)) delete b.wins[n]; this.sendBoard();
  }
  tick() {
    if (this.line) this.lineUp(); const t = now(), n = Math.max(1, this.racers.size); if (t >= this.next) { this.next = Math.max(t - 20, this.next) + 1000 / rate(n); if (this.fresh.size) { const s = JSON.stringify({ k: 'w', s: [...this.fresh].flat() }); this.fresh.clear(); for (const w of this.sockets()) if (w.bufferedAmount < 60000) put(w, s); } }
    if (this.run && !this.over && t - this.ordT > 200) { this.ordT = t; const R = this.run, L = R.ids.map(i => [i, R.r[i], this.racers.get(i)?.prog || this.was?.[i] || 0]).sort((a, b) => { const f = x => !x[1] ? 1 : x[1].dnf ? 2 : 0; return f(a) - f(b) || (a[1] && !a[1].dnf ? a[1].total - b[1].total : b[2] - a[2]); }); this.all({ k: 'ord', l: L.flatMap(x => [x[0], x[2]]) }); }
  }
  // Once a second: seats of people who left for good, a new host if needed, empty rooms
  sweep() { const t = now(); for (const [k, q] of this.asks) if (t - q.t > 90000) { this.asks.delete(k); put(here.get(k), { k: 'answer', rid: this.rid, ok: false, why: 'late' }); put(this.racers.get(this.boss)?.ws, { k: 'unknock', p: k }); } if (this.back && t - this.back > KEEP_SEAT) { this.back = 0; for (const i of this.run?.ids || []) if (!this.racers.has(i)) this.result(i, { dnf: true }); } for (const p of [...this.racers.values()]) if (!p.ws && !p.bot && t - p.gone > (this.run && !this.over && this.run.ids.includes(p.id) && !this.run.r[p.id] ? KEEP_RACER : KEEP_SEAT)) this.drop(p); if (this.racers.size && !this.humans()) { this.racers.clear(); this.boss = -1; } this.pickBoss(); let any = false; for (const _ of this.sockets()) { any = true; break; } if (any) this.empty = 0; else { this.empty = this.empty || t; if (this.timer) { clearInterval(this.timer); this.timer = null; } if (t - this.empty > KEEP_ROOM) rooms.delete(this.code); } }
  take(ws, m) {
    const p = ws.seat; if (!p) return; const boss = p.id === this.boss, as = () => { if (m.as === undefined) return p; const q = this.racers.get(m.as); return boss && q?.bot ? q : null; }; // the host speaks for the computer drivers
    switch (m.k) {
      case 's': if (typeof m.d === 'string' && m.d.length === 88) { this.fresh.set(p.id, m.d); if (num(m.p)) p.prog = Math.round(m.p * 10) / 10; } break;
      case 'me': Object.assign(p, who(m)); this.people(); break;
      case 'done': { const q = as(); if (q) this.result(q.id, readResult(m.r)); break; }
      case 'fx': { const q = as(), e = event(m.e); if (q && e) this.all({ k: 'fx', id: q.id, e }, ws); break; }
      // The host lets somebody in, or not. Only then do they get the code
      case 'let': { if (!boss || !isPid(m.p)) break; const q = this.asks.get(m.p); if (!q) break; this.asks.delete(m.p); if (!m.ok) this.no.set(m.p, now() + 60000); put(here.get(m.p), { k: 'answer', rid: this.rid, ok: !!m.ok, code: m.ok ? this.code : undefined, host: p.name, why: m.ok ? undefined : 'no' }); break; }
      // The host invites somebody who is online
      case 'invite': { if (!boss || !isPid(m.p) || often(p, 'i' + m.p, 15000)) break; p.inv = (p.inv || []).filter(t => now() - t < 60000); if (p.inv.length >= 15) break; p.inv.push(now()); const o = everyone().get(m.p); if (!o || o.room === this) { put(ws, { k: 'sent', p: m.p, ok: false }); break; } put(o.lob || o.ws, { k: 'invited', p: p.pid, name: p.name, code: this.code, track: this.cfg.track, kind: this.cfg.kind, n: this.humans() }); put(ws, { k: 'sent', p: m.p, ok: true }); break; }
      case 'who': { if (often(p, 'who', 2500)) break; const L = [...everyone().values()].filter(o => o.room !== this && o.p !== p.pid).slice(0, 200), mates = new Set((Array.isArray(m.mates) ? m.mates : []).filter(isPid).slice(0, 60)); put(ws, { k: 'online', l: L.sort((a, b) => mates.has(b.p) - mates.has(a.p)).slice(0, 60).map(o => ({ p: o.p, name: o.name || 'Player', car: o.car, at: o.at })) }); break; }
      case 'bots': if (boss) this.setBots(m.l); break;
      case 'bp': if (boss && num(m.T) && Array.isArray(m.l) && m.l.length <= 5 * RACERS && m.l.every(num)) { for (let i = 0; i + 4 < m.l.length; i += 5) { const q = this.racers.get(m.l[i]); if (q?.bot) q.prog = m.l[i + 1]; } this.all({ k: 'bp', T: m.T, l: m.l }, ws); } break;
      case 'lap': p.lap = m.n | 0; if (this.run) this.run.lap[p.id] = p.lap; this.all({ k: 'lap', id: p.id, n: p.lap }, ws); break;
      case 'sp': { const x = m.x, k = String(m.m).slice(0, 8), p = as(); if (p && this.run?.ids.includes(p.id) && /^[a-z][\w.]*$/.test(k) && x && [x.t, x.g, x.v].every(num)) { const o = this.run.sp[p.id] || (this.run.sp[p.id] = {}); if (Object.keys(o).length < 45) { o[k] = { t: x.t, g: x.g, v: x.v }; this.all({ k: 'sp', id: p.id, m: k, x: o[k] }, ws); } } break; }
      case 'dent': if (Array.isArray(m.d) && m.d.length < 2000 && m.d.every(num)) this.all({ k: 'dent', id: p.id, d: m.d }, ws); break;
      case 'set': this.line?.set.add(p.id); break;
      case 'skip': if (boss && this.line && now() - this.line.t0 > 5000) this.lineUp(true); break;
      case 'again': p.ready = true; this.people(); put(this.racers.get(this.boss)?.ws, { k: 'again', name: p.name }); break;
      case 'cfg': if (boss) { this.cfg = readCfg(m); this.all(this.cfg, ws); } break;
      case 'start': if (boss) { if (this.waiting().length) put(ws, { k: 'wait' }); else this.start(m); } break;
      // The host asks everyone who isn't ready; a player asks the host to start
      case 'nudge': { const t = now(); if (t - (p.nudged || 0) < 2000) break; p.nudged = t; const n = { k: 'nudge', name: p.name, host: boss }; if (boss) for (const q of this.waiting()) put(q.ws, n); else put(this.racers.get(this.boss)?.ws, n); break; }
      case 'kick': { const q = boss && this.racers.get(m.id); if (!q || q.bot || q.id === this.boss) break; const w = q.ws; if (w) { w.room = w.seat = null; q.ws = null; w.close(4002, 'removed'); } this.drop(q); break; }
      case 'say': { const t = text(m.t, 120), at = now(); p.says = (p.says || []).filter(x => at - x < 10000); if (!t || p.says.length >= 8) break; p.says.push(at); const x = { id: p.id, name: p.name, t }; (this.talk || (this.talk = [])).push(x); if (this.talk.length > 30) this.talk.shift(); for (const q of this.racers.values()) put(q.ws, { k: 'say', ...x }); break; }
      // Voice, in pieces of a fifth of a second. Passed on and forgotten
      case 'vo': { const at = now(); if (typeof m.d !== 'string' || m.d.length > 4400 || !/^[A-Za-z0-9+/=]*$/.test(m.d)) break; if (at - (p.vt || 0) > 2000) { p.vt = at; p.vn = 0; } if (++p.vn > 16) break; const s = JSON.stringify({ k: 'vo', id: p.id, d: m.d, e: m.e ? 1 : 0 }), R = this.run, side = i => R.ids.indexOf(i) % 2, mine = m.t && R?.x?.tm && !this.over && R.ids.includes(p.id); /* in a team race only your own team hears you */ for (const q of this.racers.values()) if (q !== p && (!mine || R.ids.includes(q.id) && side(q.id) === side(p.id)) && q.ws && q.ws.bufferedAmount < 40000) put(q.ws, s); break; }
      case 'clear': if (boss) { this.board = { wins: {}, races: [] }; this.ver++; this.sendBoard(); } break;
    }
  }
}
const newCode = () => { for (;;) { const c = Array.from({ length: 5 }, () => ABC[randomInt(ABC.length)]).join(''); if (!rooms.has(c)) return c; } };

// ---------- Web address: a health check, and the list of rooms whose host chose to show them
const listed = () => listRooms().map(r => ({ ...r, hp: undefined }));
const server = http.createServer((q, s) => {
  s.setHeader('Access-Control-Allow-Origin', '*'); s.setHeader('Cache-Control', 'no-store'); const path = (q.url || '/').split('?')[0];
  if (path === '/rooms') { s.setHeader('Content-Type', 'application/json'); s.end(JSON.stringify(listed())); return; }
  if (path === '/' || path === '/health') { let n = 0; for (const r of rooms.values()) for (const _ of r.sockets()) n++; n += here.size; s.setHeader('Content-Type', 'application/json'); s.end(JSON.stringify({ ok: true, name: 'Side by Side race server', rooms: rooms.size, people: n })); return; }
  s.statusCode = 404; s.end('Not found');
});
const wss = new WebSocketServer({ server, maxPayload: 65536, perMessageDeflate: false, verifyClient: ({ origin }) => !ORIGIN.length || ORIGIN.includes(String(origin || '').replace(/\/$/, '')) });
wss.on('connection', ws => {
  ws._socket?.setNoDelay(true); ws.alive = now(); ws.count = 0; ws.room = ws.seat = null; ws.on('error', () => {}); ws.on('pong', () => { ws.alive = now(); });
  const hello = setTimeout(() => { if (!ws.room) ws.close(); }, 10000);
  ws.on('message', raw => {
    ws.alive = now(); if (++ws.count > 400) return; let m; try { m = JSON.parse(raw); } catch { return; } if (!m || typeof m !== 'object') return;
    if (m.k === 'ping') { put(ws, { k: 'pong', t: m.t, h: now() }); return; }
    if (!ws.room && (m.k === 'here' || m.k === 'ask' || m.k === 'unask')) { clearTimeout(hello); lobbyTake(ws, m); return; }
    if (m.k === 'hi') {
      if (ws.pid) { if (here.get(ws.pid) === ws) here.delete(ws.pid); ws.pid = ''; }
      if (ws.room) return; clearTimeout(hello); let r;
      if (m.make) { if (rooms.size >= MAX_ROOMS) { put(ws, { k: 'full' }); return; } r = new Room(newCode(), m.cfg, m.board); }
      else { const c = cleanCode(m.code); r = rooms.get(c); if (r && num(m.gen) && m.gen > r.gen + 1) { rooms.delete(c); clearInterval(r.timer); for (const w of [...r.sockets()]) { w.room = w.seat = null; put(w, { k: 'none' }); } r = null; } /* an old copy of this room: the newer one is on another copy of the server */ if (!r && m.revive && c.length === 5 && rooms.size < MAX_ROOMS) { r = new Room(c, m.cfg, m.board); r.resume(m.run, m.seats); } /* the server restarted: rebuild the room for people coming back */ if (!r) { put(ws, { k: 'none' }); return; } }
      r.join(ws, m.role === 'watch' ? 'watch' : 'race', m); return;
    }
    if (m.k === 'bye') { ws.room?.part(ws, true); ws.close(); return; }
    ws.room?.take(ws, m);
  });
  ws.on('close', () => { clearTimeout(hello); if (ws.pid && here.get(ws.pid) === ws) { here.delete(ws.pid); for (const r of rooms.values()) if (r.asks.delete(ws.pid)) put(r.racers.get(r.boss)?.ws, { k: 'unknock', p: ws.pid }); } ws.room?.part(ws, false); });
});
let beat = 0;
setInterval(() => { for (const r of rooms.values()) r.sweep(); for (const w of wss.clients) w.count = 0; if (++beat % 2 === 0) sendLobby(); }, 1000);
setInterval(() => { const t = now(); for (const w of wss.clients) { if (t - w.alive > 25000) w.terminate(); else w.ping(); } }, 10000);
server.listen(PORT, () => console.log('Side by Side race server on port ' + PORT));
