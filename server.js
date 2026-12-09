'use strict';
/*
 * Entry point for Render. Wires the Express app (app.js) to Firebase using a
 * service account, which is the ONLY thing allowed to write scores, bans and
 * moderator data. All secrets come from environment variables, never from the
 * game file.
 */
const path = require('path');
const crypto = require('crypto');
const admin = require('firebase-admin');
const { createApp } = require('./app');

function need(name) {
  const v = process.env[name];
  if (!v) { console.error('Missing required environment variable: ' + name); process.exit(1); }
  return v;
}

let sa = need('FIREBASE_SERVICE_ACCOUNT').trim();
if (sa[0] !== '{') sa = Buffer.from(sa, 'base64').toString('utf8'); // also accepts base64
try { sa = JSON.parse(sa); } catch (e) { console.error('FIREBASE_SERVICE_ACCOUNT is not valid JSON'); process.exit(1); }

admin.initializeApp({
  credential: admin.credential.cert(sa),
  databaseURL: process.env.FIREBASE_DB_URL || 'https://datavbase-51771-default-rtdb.firebaseio.com'
});
const rtdb = admin.database();

const db = {
  get: async p => (await rtdb.ref(p).get()).val(),
  set: (p, v) => rtdb.ref(p).set(v),
  remove: p => rtdb.ref(p).remove(),
  // write only if there is no value, or the new score is higher
  setIfHigher: async (p, rec) => {
    const r = await rtdb.ref(p).transaction(cur => (cur && typeof cur.s === 'number' && cur.s >= rec.s) ? undefined : rec);
    return r.committed;
  },
  setIfAbsent: async (p, rec) => {
    const r = await rtdb.ref(p).transaction(cur => cur == null ? rec : undefined);
    return r.committed;
  }
};

let secret = process.env.TOKEN_SECRET;
if (!secret) {
  secret = crypto.randomBytes(32).toString('hex');
  console.warn('TOKEN_SECRET is not set: using a random one. Sessions will reset whenever the server restarts.');
}
if (!process.env.MOD_PASSWORD) console.warn('MOD_PASSWORD is not set: nobody will be able to unlock the mod menu.');

let limits = {};
if (process.env.SCORE_LIMITS) {
  try { limits = JSON.parse(process.env.SCORE_LIMITS); } catch (e) { console.warn('SCORE_LIMITS ignored (invalid JSON)'); }
}

const app = createApp({
  db,
  verifyToken: async tok => { const d = await admin.auth().verifyIdToken(tok); return { uid: d.uid, email: d.email }; },
  emailOfUid: async uid => (await admin.auth().getUser(uid)).email,
  config: {
    owners: (process.env.OWNERS || 'duck').split(','),
    modPassword: process.env.MOD_PASSWORD || '',
    secret,
    limits,
    publicDir: path.join(__dirname, 'public')
  }
});

const port = process.env.PORT || 3000;
app.listen(port, () => console.log('Wrecking Orbit server listening on ' + port));
