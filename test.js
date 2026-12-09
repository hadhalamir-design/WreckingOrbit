'use strict';
// Runs the real Express app against an in-memory fake database (no Firebase needed).
const assert = require('assert');
const http = require('http');
const { createApp, JACKPOT_TARGET } = require('../app');

function fakeDb() {
  const data = {};
  const parts = p => p.split('/').filter(Boolean);
  const get = p => parts(p).reduce((o, k) => (o == null ? o : o[k]), data);
  const set = (p, v) => { const a = parts(p); let o = data; a.slice(0, -1).forEach(k => { if (typeof o[k] !== 'object' || o[k] === null) o[k] = {}; o = o[k]; }); o[a[a.length - 1]] = v; };
  return {
    data,
    get: async p => { const v = get(p); return v === undefined ? null : JSON.parse(JSON.stringify(v)); },
    set: async (p, v) => set(p, JSON.parse(JSON.stringify(v))),
    remove: async p => { const a = parts(p); let o = data; for (const k of a.slice(0, -1)) { o = o && o[k]; } if (o) delete o[a[a.length - 1]]; },
    setIfHigher: async (p, rec) => { const c = get(p); if (c && typeof c.s === 'number' && c.s >= rec.s) return false; set(p, rec); return true; },
    setIfAbsent: async (p, rec) => { if (get(p) != null) return false; set(p, rec); return true; }
  };
}

const USERS = { // token -> account, like Firebase ID tokens
  'tok-alice-aaaaaaaaaaaaaaaa': { uid: 'uidAlice00000001', email: 'alice@wo.game' },
  'tok-duck-bbbbbbbbbbbbbbbbb': { uid: 'uidDuck000000002', email: 'duck@wo.game' },
  'tok-mod-ccccccccccccccccccc': { uid: 'uidMod0000000003', email: 'modguy@wo.game' },
  'tok-bob-dddddddddddddddddd': { uid: 'uidBob00000000004', email: 'bob@wo.game' }
};
const bearer = t => ({ Authorization: 'Bearer ' + t });
const ALICE = 'tok-alice-aaaaaaaaaaaaaaaa', DUCK = 'tok-duck-bbbbbbbbbbbbbbbbb', MOD = 'tok-mod-ccccccccccccccccccc', BOB = 'tok-bob-dddddddddddddddddd';

let clock = Date.UTC(2026, 11, 9, 12, 0, 0);
const db = fakeDb();
db.data.users = { alice: { n: 'Alice' }, duck: { n: 'Duck' }, modguy: { n: 'ModGuy' }, bob: { n: 'Bob' } };
db.data.mods = { modguy: true };

const app = createApp({
  db,
  verifyToken: async t => { if (!USERS[t]) throw new Error('bad token'); return USERS[t]; },
  emailOfUid: async uid => (Object.values(USERS).find(u => u.uid === uid) || {}).email,
  config: { owners: ['duck'], modPassword: 'correct horse', secret: 'test-secret', rateLimits: false, roleTtlMs: 0, submitGapMs: 0, now: () => clock, log: () => {} }
});

let server, base;
async function api(method, path, { token, headers, body } = {}) {
  const r = await fetch(base + path, { method, headers: Object.assign({ 'Content-Type': 'application/json' }, token ? bearer(token) : {}, headers || {}), body: body ? JSON.stringify(body) : undefined });
  let j = {}; try { j = await r.json(); } catch (e) { /* none */ }
  return { status: r.status, body: j };
}
const session = async tok => (await api('POST', '/api/session', { token: tok })).body.st;
const submit = async (tok, st, mode, score, extra) => api('POST', '/api/score', { token: tok, headers: { 'X-Session': st }, body: Object.assign({ mode, score }, extra || {}) });
const adminLogin = async (tok, pw) => api('POST', '/api/admin/login', { token: tok, body: { password: pw } });
const adminDb = (tok, at, op, path, value) => api('POST', '/api/admin/db', { token: tok, headers: { 'X-Admin': at || 'x' }, body: { op, path, value } });

let passed = 0;
async function t(name, fn) { try { await fn(); passed++; console.log('  ok  ' + name); } catch (e) { console.log('FAIL  ' + name + '\n      ' + (e && e.message)); process.exitCode = 1; } }

(async () => {
  await new Promise(r => { server = http.createServer(app).listen(0, r); });
  base = 'http://127.0.0.1:' + server.address().port;
  console.log('scores');

  await t('no login token -> 401', async () => { assert.strictEqual((await api('POST', '/api/session')).status, 401); });
  await t('forged login token -> 401', async () => { assert.strictEqual((await api('POST', '/api/session', { token: 'tok-forged-zzzzzzzzzzzzzzzzzz' })).status, 401); });

  const st = await session(ALICE);
  await t('score without session token -> 401', async () => { assert.strictEqual((await api('POST', '/api/score', { token: ALICE, body: { mode: 'classic', score: 100 } })).status, 401); });
  await t("someone else's session token -> 401", async () => { const r = await submit(BOB, st, 'classic', 100); assert.strictEqual(r.status, 401); });
  await t('forged session token -> 401', async () => { assert.strictEqual((await submit(ALICE, 'abc.def', 'classic', 100)).status, 401); });

  clock += 60000; // one minute of play
  await t('console cheat: score 999999999999 rejected', async () => { const r = await submit(ALICE, st, 'overall', 999999999999); assert.strictEqual(r.status, 422); assert.strictEqual(db.data.scores, undefined); });
  await t('console cheat: score above this minute\'s budget rejected', async () => { const r = await submit(ALICE, st, 'classic', 140000); assert.strictEqual(r.status, 422); });
  await t('plausible score accepted and stored under the verified name', async () => {
    const r = await submit(ALICE, st, 'overall', 4200);
    assert.strictEqual(r.status, 200); assert.strictEqual(r.body.updated, true);
    assert.deepStrictEqual([db.data.scores.uidAlice00000001.n, db.data.scores.uidAlice00000001.s], ['Alice', 4200]);
  });
  await t('lower score does not overwrite a higher one', async () => { const r = await submit(ALICE, st, 'overall', 100); assert.strictEqual(r.body.updated, false); assert.strictEqual(db.data.scores.uidAlice00000001.s, 4200); });
  await t('client cannot choose the display name (verified from login)', async () => { await submit(ALICE, st, 'classic', 500, { n: 'Duck', name: 'Duck' }); assert.strictEqual(db.data.lb.classic.uidAlice00000001.n, 'Alice'); });
  await t('unknown mode rejected', async () => { assert.strictEqual((await submit(ALICE, st, 'admin', 5)).status, 400); });
  await t('negative / NaN / string scores rejected', async () => { for (const v of [-5, 'x', null, 0]) assert.strictEqual((await submit(ALICE, st, 'classic', v)).status, 400); });
  await t('daily board: valid day OK, wrong day rejected', async () => {
    assert.strictEqual((await submit(ALICE, st, 'daily', 900, { day: '2026-12-9' })).status, 200);
    assert.strictEqual(db.data.daily['2026-12-9'].alice.s, 900);
    assert.strictEqual((await submit(ALICE, st, 'daily', 900, { day: '2030-1-1' })).status, 400);
  });
  await t('banned player cannot submit', async () => {
    db.data.banned = { bob: { u: 0, by: 'Duck', t: 1 } };
    const sb = await session(BOB); clock += 60000;
    assert.strictEqual((await submit(BOB, sb, 'classic', 100)).status, 403);
    db.data.banned = {};
    db.data.lbBan = { bob: { u: clock + 100000 } };
    assert.strictEqual((await submit(BOB, sb, 'classic', 100)).status, 403);
    db.data.lbBan = {};
  });

  console.log('jackpot');
  await t('jackpot refused when the session is brand new', async () => { const s2 = await session(BOB); assert.strictEqual((await api('POST', '/api/jackpot', { token: BOB, headers: { 'X-Session': s2 } })).status, 425); });
  await t('exact jackpot score refused before the bonus is granted', async () => { const r = await submit(ALICE, st, 'overall', JACKPOT_TARGET); assert.strictEqual(r.status, 422); });
  await t('jackpot granted once, then the exact score is accepted, second claim refused', async () => {
    clock += 30000;
    const j = await api('POST', '/api/jackpot', { token: ALICE, headers: { 'X-Session': st } });
    assert.strictEqual(j.status, 200);
    const r = await submit(ALICE, st, 'overall', JACKPOT_TARGET); assert.strictEqual(r.status, 200);
    assert.strictEqual(db.data.scores.uidAlice00000001.s, JACKPOT_TARGET);
    assert.strictEqual((await api('POST', '/api/jackpot', { token: ALICE, headers: { 'X-Session': st } })).status, 409);
    assert.strictEqual((await submit(ALICE, st, 'overall', JACKPOT_TARGET + 1)).status, 422);
  });

  console.log('admin / moderator');
  await t('normal player cannot unlock (even with the right password)', async () => { assert.strictEqual((await adminLogin(ALICE, 'correct horse')).status, 403); });
  await t('owner with the wrong password refused', async () => { assert.strictEqual((await adminLogin(DUCK, 'nope')).status, 403); });
  await t('owner with the right password gets a token', async () => { const r = await adminLogin(DUCK, 'correct horse'); assert.strictEqual(r.status, 200); assert.ok(r.body.at); });
  await t('lockout after repeated bad passwords', async () => {
    for (let i = 0; i < 5; i++) await adminLogin(MOD, 'bad' + i);
    assert.strictEqual((await adminLogin(MOD, 'correct horse')).status, 429);
    clock += 16 * 60000;
    assert.strictEqual((await adminLogin(MOD, 'correct horse')).status, 200);
  });

  const owner = (await adminLogin(DUCK, 'correct horse')).body.at;
  const mod = (await adminLogin(MOD, 'correct horse')).body.at;
  await t('player cannot use another account\'s admin token', async () => { assert.strictEqual((await adminDb(ALICE, owner, 'put', '/banned/bob', { u: 0 })).status, 401); });
  await t('no admin token -> 401', async () => { assert.strictEqual((await adminDb(DUCK, '', 'put', '/banned/bob', { u: 0 })).status, 401); });
  await t('forged admin token -> 401', async () => { assert.strictEqual((await adminDb(DUCK, 'aaa.bbb', 'put', '/banned/bob', { u: 0 })).status, 401); });
  await t('moderator can ban; server stamps the actor and time', async () => {
    const r = await adminDb(MOD, mod, 'put', '/banned/bob', { u: 0, r: 'spam', by: 'Duck', t: 5 });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(db.data.banned.bob.by, 'ModGuy'); assert.ok(db.data.banned.bob.t > 1e12); assert.strictEqual(db.data.banned.bob.r, 'spam');
  });
  await t('moderator can unban', async () => { assert.strictEqual((await adminDb(MOD, mod, 'del', '/banned/bob')).status, 200); assert.strictEqual(db.data.banned.bob, undefined); });
  await t('nobody can ban an owner', async () => { assert.strictEqual((await adminDb(MOD, mod, 'put', '/banned/duck', { u: 0 })).status, 403); assert.strictEqual((await adminDb(DUCK, owner, 'put', '/banned/duck', { u: 0 })).status, 403); });
  await t('moderator cannot ban another moderator; owner can', async () => {
    db.data.mods.alice = true;
    assert.strictEqual((await adminDb(MOD, mod, 'put', '/banned/alice', { u: 0 })).status, 403);
    assert.strictEqual((await adminDb(DUCK, owner, 'put', '/banned/alice', { u: 0 })).status, 200);
    delete db.data.mods.alice; delete db.data.banned.alice;
  });
  await t('moderator cannot create moderators or verify people; owner can', async () => {
    assert.strictEqual((await adminDb(MOD, mod, 'put', '/mods/bob', true)).status, 403);
    assert.strictEqual((await adminDb(MOD, mod, 'put', '/verified/bob', true)).status, 403);
    assert.strictEqual((await adminDb(DUCK, owner, 'put', '/mods/bob', true)).status, 200);
    assert.strictEqual(db.data.mods.bob, true);
    assert.strictEqual((await adminDb(DUCK, owner, 'put', '/mods/ghost', true)).status, 404);
    assert.strictEqual((await adminDb(DUCK, owner, 'del', '/mods/bob')).status, 200);
  });
  await t('a removed moderator loses access immediately', async () => {
    delete db.data.mods.modguy;
    assert.strictEqual((await adminDb(MOD, mod, 'del', '/scores/uidAlice00000001')).status, 403);
    db.data.mods.modguy = true;
  });
  await t('moderator can remove a leaderboard entry and send a message', async () => {
    assert.strictEqual((await adminDb(MOD, mod, 'del', '/scores/uidAlice00000001')).status, 200);
    assert.strictEqual(db.data.scores.uidAlice00000001, undefined);
    assert.strictEqual((await adminDb(MOD, mod, 'put', '/modmsg/alice/m1abc', { txt: 'hello <b>there</b>' })).status, 200);
    assert.strictEqual(db.data.modmsg.alice.m1abc.txt, 'hello bthere/b');
  });
  await t('only allow-listed paths: cannot write scores, users or arbitrary paths', async () => {
    for (const p of ['/scores/uidAlice00000001', '/users/alice', '/jackpot1/uidAlice00000001', '/', '/unlocked/x', '/lb/classic/uidAlice00000001/s']) {
      const r = await adminDb(DUCK, owner, 'put', p, { s: 1e9 });
      assert.strictEqual(r.status, 403, p);
    }
    assert.strictEqual(db.data.users.alice.n, 'Alice');
  });
  await t('bad ban length rejected', async () => { assert.strictEqual((await adminDb(MOD, mod, 'put', '/banned/bob', { u: 5 })).status, 400); });
  await t('admin token expires after 2 hours', async () => { clock += 2 * 3600 * 1000 + 1000; assert.strictEqual((await adminDb(DUCK, owner, 'del', '/banned/bob')).status, 401); });

  console.log('misc');
  await t('moderator message acknowledge removes only your own', async () => {
    db.data.modmsg = { alice: { m1: { txt: 'a' } }, bob: { m1: { txt: 'b' } } };
    await api('POST', '/api/modmsg/ack', { token: ALICE, body: { ids: ['m1'] } });
    assert.strictEqual(db.data.modmsg.alice.m1, undefined); assert.ok(db.data.modmsg.bob.m1);
  });

  server.close();
  console.log('\n' + passed + ' checks passed' + (process.exitCode ? ' (with failures above)' : ''));
})();
