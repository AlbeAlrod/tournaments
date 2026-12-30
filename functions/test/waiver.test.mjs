import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { initializeTestEnvironment, assertSucceeds, assertFails } from '@firebase/rules-unit-testing';
import { doc, setDoc, getDoc, updateDoc } from 'firebase/firestore';
import { initializeApp as adminApp } from 'firebase-admin/app';
import { getAuth as adminAuth } from 'firebase-admin/auth';
import { getFirestore as adminDb } from 'firebase-admin/firestore';
import { initializeApp } from 'firebase/app';
import { getAuth, connectAuthEmulator, signInWithCustomToken, signOut } from 'firebase/auth';
import { getFunctions, connectFunctionsEmulator, httpsCallable } from 'firebase/functions';

const projectId = 'demo-luz';
adminApp({ projectId });
const adb = adminDb();
const app = initializeApp({ projectId, apiKey: 'demo' });
const auth = getAuth(app);
connectAuthEmulator(auth, 'http://127.0.0.1:9099', { disableWarnings: true });
const fns = getFunctions(app, 'europe-west1');
connectFunctionsEmulator(fns, '127.0.0.1', 5001);
const call = (name, data) => httpsCallable(fns, name)(data).then(r => r.data);
const code = async p => { try { await p; return 'ok'; } catch (e) { return e.code; } };
const sha = s => createHash('sha256').update(s).digest('hex');

let env;
const W = (extra = {}) => ({ tId: 'leg', regId: 'r1', player: 1, fullName: 'דנה כהן', idNum: '000000018', phone: '0501234567',
  agreed: true, consentPhotos: true, signature: 'data:image/png;base64,AAAA', version: 'volleylab-2026-11-16',
  tournamentName: 'T', tournamentDate: '2026-11-21', ua: 'test', ...extra });

before(async () => {
  env = await initializeTestEnvironment({ projectId, firestore: { rules: readFileSync(new URL('../../firestore.rules', import.meta.url), 'utf8') } });
  await adb.doc('tournaments/leg').set({ meta: { name: 'T', waiver: 'volleylab', masterPassword: sha('master1') } });
  await adb.doc('config/superAdmin').set({ password: sha('superpw') });
});
after(() => env.cleanup());

test('rules: waivers are server only', async () => {
  const db = env.unauthenticatedContext().firestore();
  await adb.doc('waivers/w1').set({ ...W(), signedAt: new Date() });
  await assertFails(setDoc(doc(db, 'waivers/w2'), W()));
  await assertFails(getDoc(doc(db, 'waivers/w1')));
  await assertFails(updateDoc(doc(db, 'waivers/w1'), { idNum: '123456782' }));
  await assertFails(getDoc(doc(db, 'tournaments/leg/private/secrets')));
});

test('viewing password: set only by the signed-in super-admin, checked on the server', async () => {
  assert.equal(await code(call('setWaiverPassword', { tId: 'leg', superPassword: 'superpw', password: 'view123' })), 'functions/permission-denied');
  await signInWithCustomToken(auth, await adminAuth().createCustomToken('sup', { role: 'super' }));
  await call('setWaiverPassword', { tId: 'leg', password: 'view123' });
  assert.equal((await call('listWaivers', { tId: 'leg' })).waivers.length, 1);
  await signOut(auth);
  assert.ok(!JSON.stringify((await adb.doc('tournaments/leg/private/secrets').get()).data()).includes('view123'));

  assert.equal(await code(call('listWaivers', { tId: 'leg', password: 'master1' })), 'functions/permission-denied');
  const { waivers } = await call('listWaivers', { tId: 'leg', password: 'view123' });
  assert.equal(waivers.length, 1);
  assert.equal(waivers[0].idNum, '000000018');
  assert.ok(waivers[0].signature.startsWith('data:image/png'));
  assert.equal(await code(call('listWaivers', { tId: 'leg', password: 'superpw' })), 'functions/permission-denied');   // the old public-hash password
});

test('listWaivers is rate limited', async () => {
  let last;
  for (let i = 0; i < 12; i++) last = await code(call('listWaivers', { tId: 'leg', password: 'bad' }));
  assert.equal(last, 'functions/resource-exhausted');
});
