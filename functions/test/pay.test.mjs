// Card saved at registration (Hyp J2 + token) and charged on approval, against a fake Hyp server.
import { test, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { initializeApp as adminApp, getApps } from 'firebase-admin/app';
import { getFirestore as adminDb } from 'firebase-admin/firestore';
import { initializeApp } from 'firebase/app';
import { getFunctions, connectFunctionsEmulator, httpsCallable } from 'firebase/functions';

const projectId = 'demo-luz';
if (!getApps().length) adminApp({ projectId });
const adb = adminDb();
const app = initializeApp({ projectId, apiKey: 'demo' }, 'pay');
const fns = getFunctions(app, 'europe-west1');
connectFunctionsEmulator(fns, '127.0.0.1', 5001);
const call = (name, data) => httpsCallable(fns, name)(data).then(r => r.data);
const code = async p => { try { await p; return 'ok'; } catch (e) { return e.code; } };

const calls = [];
let verifyOk = true, softCode = '0';
const hyp = http.createServer((req, res) => {
  const q = Object.fromEntries(new URL(req.url, 'http://x').searchParams);
  calls.push(q);
  const out = q.action === 'APISign' && q.What === 'SIGN' ? `action=pay&Masof=${q.Masof}&Amount=${q.Amount}&Order=${q.Order}&J5=True&signature=abc`
    : q.What === 'VERIFY' ? `CCode=${verifyOk ? 0 : 902}`
    : q.action === 'getToken' ? `Id=${q.TransId}&CCode=0&Token=4580000000000000000&Tokef=2912`
    : q.action === 'soft' ? `Id=777&CCode=${softCode}&Amount=${q.Amount}&ACode=0012345`
    : 'CCode=999';
  res.end(out);
});
// Every call from the tests comes from one IP: start each test with fresh rate-limit counters.
beforeEach(async () => { for (const d of (await adb.collection('rateLimits').get()).docs) await d.ref.delete(); });

before(async () => {
  await new Promise(r => hyp.listen(5999, '127.0.0.1', r));
  await adb.doc('clubs/payclub').set({ name: 'P', cardHold: true });
  await adb.doc('tournaments/paid1').set({ secure: true, clubId: 'payclub', branchId: 'b', approval: 'approved',
    meta: { name: 'T', regOpen: true, phase: 'registration', price: '200' }, categories: [{ id: 'c1', name: 'A' }] });
});
after(() => hyp.close());

const pair = { tId: 'paid1', p1: 'דנה', p2: 'רון', phone: '0541112222', email: 'd@x.co', category: 'c1' };
const back = id => `Id=55501&CCode=0&Amount=200&ACode=0099&Order=${id}&UserId=000000018&Sign=s`;

test('registration in a card club returns a signed Hyp page that checks the card (J2), no charge', async () => {
  const r = await call('registerPair', pair);
  assert.ok(r.payUrl.startsWith('http://127.0.0.1:5999/?action=pay'));
  const sign = calls.find(c => c.What === 'SIGN');
  assert.equal(sign.J5, 'J2'); assert.equal(sign.Amount, '200'); assert.equal(sign.Order, r.id);
  assert.equal((await adb.doc(`payments/${r.id}`).get()).data().amount, 200);
});

test('return from Hyp: verified card token is kept server-side; approval charges it and marks paid', async () => {
  const { id } = await call('registerPair', { ...pair, phone: '0541113333' });
  verifyOk = false;
  assert.equal(await code(call('hypReturn', { query: back(id) })), 'functions/permission-denied');
  verifyOk = true;
  const r = await call('hypReturn', { query: '?' + back(id) });
  assert.deepEqual(r, { tId: 'paid1', ok: true, paid: false });
  const reg = adb.doc(`tournaments/paid1/registrations/${id}`);
  assert.ok((await reg.get()).data().holdAt > 0);
  assert.equal((await adb.doc(`payments/${id}`).get()).data().token, '4580000000000000000');

  await reg.update({ status: 'approved' });
  let d;
  for (let i = 0; i < 50 && !(d = (await reg.get()).data()).paid; i++) await new Promise(res => setTimeout(res, 200));
  assert.equal(d.paid, true);
  const soft = calls.find(c => c.action === 'soft');
  assert.equal(soft.CC, '4580000000000000000'); assert.equal(soft.Token, 'True'); assert.equal(soft.Amount, '200');
  assert.equal(soft.Tmonth, '12'); assert.equal(soft.Tyear, '2029'); assert.equal(soft.AuthNum, undefined);
});

test('a failed charge is shown to the manager and the pair stays unpaid', async () => {
  const { id } = await call('registerPair', { ...pair, phone: '0541114444' });
  await call('hypReturn', { query: back(id) });
  softCode = '33';
  const reg = adb.doc(`tournaments/paid1/registrations/${id}`);
  await reg.update({ status: 'approved' });
  let d;
  for (let i = 0; i < 50 && !(d = (await reg.get()).data()).payError; i++) await new Promise(res => setTimeout(res, 200));
  assert.equal(d.payError, 'CCode 33'); assert.equal(d.paid, false);
  softCode = '0';
});

test('the card page again: only for the pair\'s own phone', async () => {
  const { id } = await call('registerPair', { ...pair, phone: '0541115555' });
  assert.equal(await code(call('hypPayLink', { tId: 'paid1', regId: id, phone: '0549999999' })), 'functions/permission-denied');
  assert.ok((await call('hypPayLink', { tId: 'paid1', regId: id, phone: '054-111-5555' })).payUrl.includes('signature='));
});

test('a club without the card step registers as before (no card page)', async () => {
  await adb.doc('clubs/plain').set({ name: 'X' });
  await adb.doc('tournaments/plain1').set({ secure: true, clubId: 'plain', branchId: 'b', approval: 'approved',
    meta: { name: 'T', regOpen: true, phase: 'registration', price: '200' }, categories: [{ id: 'c1', name: 'A' }] });
  assert.equal((await call('registerPair', { ...pair, tId: 'plain1' })).payUrl, undefined);
});

test('a pair uploads a payment screenshot; only its own phone can, and only a small JPEG', async () => {
  const { id } = await call('registerPair', { ...pair, tId: 'plain1', phone: '0541116666' });
  const image = 'data:image/jpeg;base64,' + Buffer.from('jpeg').toString('base64');
  assert.equal(await code(call('uploadReceipt', { tId: 'plain1', regId: id, phone: '0549999999', image })), 'functions/permission-denied');
  assert.equal(await code(call('uploadReceipt', { tId: 'plain1', regId: id, phone: '0541116666', image: 'data:image/svg+xml;base64,AA==' })), 'functions/invalid-argument');
  assert.deepEqual(await call('uploadReceipt', { tId: 'plain1', regId: id, phone: '054-111-6666', image }), { ok: true });
  const reg = adb.doc(`tournaments/plain1/registrations/${id}`);
  assert.ok((await reg.get()).data().receiptAt1);
  assert.equal((await reg.collection('private').doc('receipt1').get()).data().image, image);
  // Player 2 sends their own.
  assert.deepEqual(await call('uploadReceipt', { tId: 'plain1', regId: id, phone: '0541116666', image, player: 2 }), { ok: true });
  assert.ok((await reg.get()).data().receiptAt2);
});

test('each player gets their own mail; one payment is told to that player, both to the pair', async () => {
  const about = [{ w: 'club', level: 'C' }, { w: 'none', level: 'D', why: 'משחק שנה בחוף', club: 'x' }];
  const { id } = await call('registerPair', { ...pair, tId: 'plain1', phone: '0541117777', email: 'a@x.co', email2: 'b@x.co', about });
  assert.deepEqual((await adb.doc(`tournaments/plain1/registrations/${id}/private/contact`).get()).data().about,
    [{ w: 'club', level: 'C' }, { w: 'none', level: 'D', why: 'משחק שנה בחוף' }]);
  const reg = adb.doc(`tournaments/plain1/registrations/${id}`);
  const log = async () => (await adb.collection('mailLog').where('rId', '==', id).get()).docs.map(d => d.data());
  const until = async (pred, ms = 10000) => { const end = Date.now() + ms; let l; while (!pred(l = await log()) && Date.now() < end) await new Promise(r => setTimeout(r, 200)); return l; };
  // The personal link's key uploads without the phone; a wrong key doesn't.
  const key = (await adb.doc(`tournaments/plain1/registrations/${id}/private/contact`).get()).data().key;
  const image = 'data:image/jpeg;base64,' + Buffer.from('jpeg').toString('base64');
  assert.equal(await code(call('uploadReceipt', { tId: 'plain1', regId: id, key: 'x'.repeat(key.length), image, player: 2 })), 'functions/permission-denied');
  assert.deepEqual(await call('uploadReceipt', { tId: 'plain1', regId: id, key, image, player: 2 }), { ok: true });
  let l = await until(l => l.filter(m => m.kind === 'received').length === 2);
  assert.deepEqual(l.filter(m => m.kind === 'received').map(m => m.to).sort(), ['a@x.co', 'b@x.co']);
  await reg.update({ paid1: true });
  l = await until(l => l.some(m => m.kind === 'paidOne'));
  assert.deepEqual(l.filter(m => m.kind === 'paidOne').map(m => m.to), ['a@x.co']);
  await reg.update({ paid2: true, paid: true });
  l = await until(l => l.filter(m => m.kind === 'paid').length === 2);
  assert.equal(l.filter(m => m.kind === 'paidOne').length, 1);
});
