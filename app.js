'use strict';
/*
 * Wrecking Orbit - authoritative game server (Express app factory).
 *
 * Everything that must not be editable from the browser console lives here:
 *   - leaderboard scores (validated, capped, rate limited, ban-checked)
 *   - the one-time lifetime jackpot bonus
 *   - moderator / owner actions (password + role checked on every call)
 *
 * The app is built from injected adapters (db, verifyToken, emailOfUid) so the
 * same code runs against Firebase in production (server.js) and against an
 * in-memory fake in test/test.js.
 */
const express = require('express');
const crypto = require('crypto');
const rateLimit = require('express-rate-limit');

// ---------------------------------------------------------------------------
// Score limits. `max` is a hard ceiling for one submitted score. `rate` is the
// most points a player can plausibly earn per second since their server session
// began (plus `slack` flat points). A score must pass BOTH. These are generous
// first guesses: watch the server log for "score rejected" lines and tune them
// (or override with the SCORE_LIMITS env var, a JSON object merged over these).
// ---------------------------------------------------------------------------
const DEFAULT_LIMITS = {
  overall: { max: 1500000, rate: 2000, slack: 500 },
  classic: { max: 150000, rate: 1000, slack: 500 },
  endless: { max: 1500000, rate: 2000, slack: 500 },
  daily:   { max: 150000, rate: 1000, slack: 500 },
  cube:    { max: 1000000, rate: 2000, slack: 500 },
  keyrun:  { max: 400, rate: 0.5, slack: 3 },
  brick:   { max: 500000, rate: 1000, slack: 500 },
  meteor:  { max: 200000, rate: 500, slack: 500 },
  hop:     { max: 500000, rate: 1000, slack: 500 }
};
const JACKPOT_TARGET = 130565242; // same number the game uses for the one-time Level 1 bonus
const BUDGET_HORIZON_MS = 3 * 3600 * 1000; // budget stops growing after 3h of one session
const SESSION_TTL_MS = 24 * 3600 * 1000;
const ADMIN_TTL_MS = 2 * 3600 * 1000;
const KEY_RX = /^[a-z0-9_]{3,16}$/;
const UID_RX = /^[A-Za-z0-9]{10,40}$/;
const DAY_RX = /^(\d{4})-(\d{1,2})-(\d{1,2})$/;

function httpErr(status, code, message) {
  const e = new Error(message || code);
  e.status = status; e.code = code;
  return e;
}

function createApp(opts) {
  const { db, verifyToken, emailOfUid } = opts;
  const cfg = Object.assign({
    owners: ['duck'],
    modPassword: '',
    secret: '',
    publicDir: null,
    limits: {},
    jackpotTarget: JACKPOT_TARGET,
    jackpotMinSessionMs: 20000,
    submitGapMs: 1500,
    roleTtlMs: 15000,
    rateLimits: true,
    now: () => Date.now(),
    log: (...a) => console.log(...a)
  }, opts.config || {});
  if (!cfg.secret) throw new Error('config.secret is required');
  const owners = cfg.owners.map(s => String(s).trim().toLowerCase()).filter(Boolean);
  const limits = {};
  Object.keys(DEFAULT_LIMITS).forEach(m => { limits[m] = Object.assign({}, DEFAULT_LIMITS[m], (cfg.limits || {})[m] || {}); });
  const now = cfg.now;

  // ---------------- signed tokens (stateless, survive restarts) ----------------
  const b64 = s => Buffer.from(s).toString('base64url');
  function sign(obj) {
    const body = b64(JSON.stringify(obj));
    const mac = crypto.createHmac('sha256', cfg.secret).update(body).digest('base64url');
    return body + '.' + mac;
  }
  function unsign(tok, type) {
    if (typeof tok !== 'string' || tok.length > 600) return null;
    const i = tok.indexOf('.');
    if (i < 1) return null;
    const body = tok.slice(0, i), mac = tok.slice(i + 1);
    const want = crypto.createHmac('sha256', cfg.secret).update(body).digest('base64url');
    const a = Buffer.from(mac), b = Buffer.from(want);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
    let o; try { o = JSON.parse(Buffer.from(body, 'base64url').toString()); } catch (e) { return null; }
    if (!o || o.t !== type || !(o.exp > now())) return null;
    return o;
  }

  // ---------------- helpers ----------------
  function keyFromEmail(email) {
    email = String(email || '').toLowerCase();
    if (!email.endsWith('@wo.game')) return '';
    const k = email.slice(0, -8);
    return KEY_RX.test(k) ? k : '';
  }
  async function authUser(req) {
    const m = /^Bearer (.{20,4000})$/.exec(req.headers.authorization || '');
    if (!m) throw httpErr(401, 'auth', 'Sign in first');
    let d;
    try { d = await verifyToken(m[1]); } catch (e) { throw httpErr(401, 'auth', 'Sign in again'); }
    const key = keyFromEmail(d && d.email);
    if (!d || !d.uid || !key) throw httpErr(403, 'account', 'Unsupported account');
    return { uid: d.uid, key };
  }
  const nameCache = new Map();
  async function userName(key) {
    const c = nameCache.get(key);
    if (c && now() - c.at < 300000) return c.n;
    let n = key;
    try { const v = await db.get('users/' + key + '/n'); if (typeof v === 'string' && v.toLowerCase() === key) n = v.slice(0, 16); } catch (e) { /* fall back to key */ }
    nameCache.set(key, { n, at: now() });
    return n;
  }
  function activeBan(r) {
    if (!r) return false;
    if (r === true) return true;
    if (typeof r !== 'object') return false;
    const u = +r.u || 0;
    return u === 0 || u > now();
  }
  const roleCache = new Map();
  async function roleOf(key) {
    if (owners.includes(key)) return 'owner';
    const c = roleCache.get(key);
    if (c && now() - c.at < cfg.roleTtlMs) return c.role;
    let role = null;
    try { if ((await db.get('mods/' + key)) === true) role = 'mod'; } catch (e) { /* no role */ }
    roleCache.set(key, { role, at: now() });
    return role;
  }
  function cleanText(v, n) {
    return String(v == null ? '' : v).replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, n);
  }
  function validDay(s) {
    const m = DAY_RX.exec(String(s || ''));
    if (!m) return false;
    const t = Date.UTC(+m[1], +m[2] - 1, +m[3]);
    return Number.isFinite(t) && Math.abs(t - Math.floor(now() / 864e5) * 864e5) <= 2 * 864e5;
  }
  const safeEq = (a, b) => {
    const ha = crypto.createHash('sha256').update(String(a)).digest();
    const hb = crypto.createHash('sha256').update(String(b)).digest();
    return crypto.timingSafeEqual(ha, hb);
  };

  // ---------------- app ----------------
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);
  app.use((req, res, next) => {
    res.set('X-Content-Type-Options', 'nosniff');
    res.set('Referrer-Policy', 'no-referrer');
    if (req.path.startsWith('/api/')) res.set('Cache-Control', 'no-store');
    next();
  });
  app.use(express.json({ limit: '8kb' }));

  if (cfg.rateLimits) {
    app.use('/api/', rateLimit({ windowMs: 60000, limit: 240, standardHeaders: true, legacyHeaders: false, message: { error: 'rate', message: 'Slow down' } }));
    app.use('/api/admin/login', rateLimit({ windowMs: 15 * 60000, limit: 15, standardHeaders: true, legacyHeaders: false, message: { error: 'rate', message: 'Too many attempts. Try again later.' } }));
  }

  const wrap = fn => (req, res) => fn(req, res).catch(e => {
    if (e && e.status) return res.status(e.status).json({ error: e.code || 'error', message: e.message });
    cfg.log('server error:', e && e.stack || e);
    res.status(500).json({ error: 'server', message: 'Server error' });
  });

  app.get('/healthz', (req, res) => res.json({ ok: true }));

  // ----- session: starts the clock that score budgets are measured against -----
  app.post('/api/session', wrap(async (req, res) => {
    const u = await authUser(req);
    const t = now();
    res.json({ ok: true, st: sign({ t: 's', u: u.uid, s: t, exp: t + SESSION_TTL_MS }) });
  }));

  function readSession(req, u) {
    const s = unsign(req.get('x-session'), 's');
    if (!s || s.u !== u.uid) throw httpErr(401, 'session', 'Session expired');
    return s;
  }

  // ----- scores -----
  const lastSubmit = new Map();
  app.post('/api/score', wrap(async (req, res) => {
    const u = await authUser(req);
    const ses = readSession(req, u);
    const mode = String((req.body || {}).mode || '');
    if (!Object.prototype.hasOwnProperty.call(limits, mode)) throw httpErr(400, 'mode', 'Unknown mode');
    let score = Number((req.body || {}).score);
    if (!Number.isFinite(score) || score <= 0) throw httpErr(400, 'score', 'Bad score');
    score = Math.floor(score);

    const gk = u.uid + ':' + mode;
    const last = lastSubmit.get(gk) || 0;
    if (now() - last < cfg.submitGapMs) throw httpErr(429, 'rate', 'Too fast');
    lastSubmit.set(gk, now());
    if (lastSubmit.size > 20000) lastSubmit.clear();

    const [ban, lbBan] = await Promise.all([db.get('banned/' + u.key), db.get('lbBan/' + u.key)]);
    if (activeBan(ban)) throw httpErr(403, 'banned', 'This account is banned');
    if (activeBan(lbBan)) throw httpErr(403, 'lbban', 'This account is banned from the leaderboards');

    let allowed = false;
    if (score === cfg.jackpotTarget && (mode === 'overall' || mode === 'classic')) {
      allowed = !!(await db.get('jackpot1/' + u.uid)); // only after the server granted the one-time bonus
    }
    if (!allowed) {
      const L = limits[mode];
      const elapsed = Math.min(Math.max(0, now() - ses.s), BUDGET_HORIZON_MS) / 1000;
      const budget = Math.min(L.max, L.rate * elapsed + L.slack);
      if (score > budget) {
        cfg.log('score rejected:', u.key, mode, score, 'budget', Math.floor(budget), 'session', Math.floor(elapsed) + 's');
        throw httpErr(422, 'implausible', 'Score rejected');
      }
    }

    const name = await userName(u.key);
    let path, rec = { n: name, s: score, t: now() };
    if (mode === 'overall') path = 'scores/' + u.uid;
    else if (mode === 'daily') {
      const day = String((req.body || {}).day || '');
      if (!validDay(day)) throw httpErr(400, 'day', 'Bad day');
      path = 'daily/' + day + '/' + u.key;
    } else path = 'lb/' + mode + '/' + u.uid;
    const updated = await db.setIfHigher(path, rec);
    res.json({ ok: true, updated: !!updated });
  }));

  // ----- one-time lifetime jackpot (Level 1 bonus) -----
  app.post('/api/jackpot', wrap(async (req, res) => {
    const u = await authUser(req);
    const ses = readSession(req, u);
    if (now() - ses.s < cfg.jackpotMinSessionMs) throw httpErr(425, 'early', 'Too early');
    const [ban, lbBan] = await Promise.all([db.get('banned/' + u.key), db.get('lbBan/' + u.key)]);
    if (activeBan(ban) || activeBan(lbBan)) throw httpErr(403, 'banned', 'Not allowed');
    const name = await userName(u.key);
    const won = await db.setIfAbsent('jackpot1/' + u.uid, { n: name, s: cfg.jackpotTarget, t: now() });
    if (!won) throw httpErr(409, 'claimed', 'Already claimed');
    res.json({ ok: true });
  }));

  // ----- moderator messages: the recipient clears their own -----
  app.post('/api/modmsg/ack', wrap(async (req, res) => {
    const u = await authUser(req);
    const ids = Array.isArray((req.body || {}).ids) ? req.body.ids.slice(0, 50) : [];
    for (const id of ids) {
      if (typeof id === 'string' && /^[A-Za-z0-9]{1,24}$/.test(id)) await db.remove('modmsg/' + u.key + '/' + id);
    }
    res.json({ ok: true });
  }));

  // ----- admin / moderator -----
  const loginFails = new Map();
  app.post('/api/admin/login', wrap(async (req, res) => {
    const u = await authUser(req);
    const f = loginFails.get(u.key) || { n: 0, until: 0 };
    if (f.until > now()) throw httpErr(429, 'locked', 'Too many attempts. Try again later.');
    const role = await roleOf(u.key);
    const pw = String((req.body || {}).password || '').slice(0, 200);
    const ok = !!cfg.modPassword && safeEq(pw, cfg.modPassword);
    if (!role || !ok) {
      f.n++;
      if (f.n >= 5) { f.n = 0; f.until = now() + 15 * 60000; }
      loginFails.set(u.key, f);
      cfg.log('admin login failed:', u.key, role ? '(bad password)' : '(not staff)');
      throw httpErr(403, 'denied', 'Wrong password');
    }
    loginFails.delete(u.key);
    const t = now();
    cfg.log('admin login:', u.key, role);
    res.json({ ok: true, role, ttl: ADMIN_TTL_MS, at: sign({ t: 'a', u: u.uid, k: u.key, exp: t + ADMIN_TTL_MS }) });
  }));

  const MODES_LB = 'classic|endless|cube|keyrun|brick|meteor|hop';
  const ROUTES = [
    { re: /^banned\/([a-z0-9_]{3,16})$/, ops: ['put', 'del'], need: 'mod', kind: 'ban', target: 1 },
    { re: /^lbBan\/([a-z0-9_]{3,16})$/, ops: ['put', 'del'], need: 'mod', kind: 'ban', target: 1 },
    { re: /^bannedUid\/([A-Za-z0-9]{10,40})$/, ops: ['put', 'del'], need: 'mod', kind: 'ban', targetUid: 1 },
    { re: /^modmsg\/([a-z0-9_]{3,16})\/([A-Za-z0-9]{1,24})$/, ops: ['put'], need: 'mod', kind: 'msg' },
    { re: /^mods\/([a-z0-9_]{3,16})$/, ops: ['put', 'del'], need: 'owner', kind: 'flag', mustExist: true, target: 1 },
    { re: /^verified\/([a-z0-9_]{3,16})$/, ops: ['put', 'del'], need: 'owner', kind: 'flag', mustExist: true, target: 1 },
    { re: /^scores\/([A-Za-z0-9]{10,40})$/, ops: ['del'], need: 'mod', kind: 'none' },
    { re: new RegExp('^lb\\/(?:' + MODES_LB + ')\\/([A-Za-z0-9]{10,40})$'), ops: ['del'], need: 'mod', kind: 'none' },
    { re: /^daily\/\d{4}-\d{1,2}-\d{1,2}\/([a-z0-9_]{3,16})$/, ops: ['del'], need: 'mod', kind: 'none' },
    { re: /^levels\/([A-Za-z0-9_-]{1,64})$/, ops: ['del'], need: 'mod', kind: 'none' },
    { re: /^banwaves\/([A-Za-z0-9]{1,24})$/, ops: ['put'], need: 'mod', kind: 'wave' }
  ];

  app.post('/api/admin/db', wrap(async (req, res) => {
    const u = await authUser(req);
    const adm = unsign(req.get('x-admin'), 'a');
    if (!adm || adm.u !== u.uid || adm.k !== u.key) throw httpErr(401, 'admin', 'Moderator session expired. Unlock again.');
    const role = await roleOf(u.key);
    if (!role) throw httpErr(403, 'role', 'You are not a moderator');
    const b = req.body || {};
    const op = b.op === 'put' || b.op === 'del' ? b.op : '';
    const path = String(b.path || '').replace(/^\/+/, '');
    if (!op || path.length > 120) throw httpErr(400, 'bad', 'Bad request');
    const route = ROUTES.find(r => r.re.test(path));
    if (!route || !route.ops.includes(op)) throw httpErr(403, 'path', 'Not allowed');
    if (route.need === 'owner' && role !== 'owner') throw httpErr(403, 'owner', 'Only an owner can do that');
    const m = route.re.exec(path);

    // who is being acted on?
    let target = '';
    if (route.target) target = m[route.target];
    if (route.targetUid) {
      try { target = keyFromEmail(await emailOfUid(m[route.targetUid])); } catch (e) { target = ''; }
    }
    if (route.kind === 'ban' && op === 'put' && target) {
      if (owners.includes(target)) throw httpErr(403, 'owner', 'You cannot ban an owner');
      if (target === u.key) throw httpErr(400, 'self', 'You cannot ban yourself');
      if (role !== 'owner' && (await roleOf(target))) throw httpErr(403, 'owner', 'Only an owner can ban a moderator');
    }

    const actor = await userName(u.key);
    let value;
    if (op === 'put') {
      const v = b.value;
      if (route.kind === 'ban') {
        if (!v || typeof v !== 'object') throw httpErr(400, 'bad', 'Bad ban');
        let until = Number(v.u) || 0;
        if (until !== 0 && (until <= now() || until > now() + 400 * 864e5)) throw httpErr(400, 'bad', 'Bad ban length');
        value = { t: now(), u: Math.floor(until), by: actor };
        const r = cleanText(v.r, 150); if (r) value.r = r;
      } else if (route.kind === 'msg') {
        const txt = cleanText(v && v.txt, 200);
        if (!txt) throw httpErr(400, 'bad', 'Type the moderator message first');
        value = { txt, by: actor, t: now() };
      } else if (route.kind === 'flag') {
        if (v !== true) throw httpErr(400, 'bad', 'Bad value');
        if (route.mustExist && (await db.get('users/' + target + '/n')) == null) throw httpErr(404, 'nouser', 'No player with that username');
        value = true;
      } else if (route.kind === 'wave') {
        value = { t: now(), by: actor, n: Math.max(0, Math.min(10000, Math.floor(Number(v && v.n) || 0))), w: cleanText(v && v.w, 60) };
      }
      await db.set(path, value);
    } else {
      await db.remove(path);
    }
    if (route.kind === 'flag') roleCache.clear();
    cfg.log('admin:', u.key, op, path);
    res.json({ ok: true });
  }));

  // ----- the game itself -----
  if (cfg.publicDir) {
    app.use(express.static(cfg.publicDir, {
      index: 'index.html',
      setHeaders: (res, p) => { if (/\.html?$/.test(p)) res.set('Cache-Control', 'no-cache'); }
    }));
  }
  app.use((req, res) => res.status(404).json({ error: 'notfound', message: 'Not found' }));
  return app;
}

module.exports = { createApp, DEFAULT_LIMITS, JACKPOT_TARGET };
