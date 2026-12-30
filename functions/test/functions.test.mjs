import { test, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { initializeApp as adminApp } from 'firebase-admin/app';
import { getAuth as adminAuth } from 'firebase-admin/auth';
import { getFirestore as adminDb } from 'firebase-admin/firestore';
import { initializeApp } from 'firebase/app';
import { getAuth, connectAuthEmulator, signInWithCustomToken, signOut } from 'firebase/auth';
import { getFunctions, connectFunctionsEmulator, httpsCallable } from 'firebase/functions';
import { getFirestore, connectFirestoreEmulator, doc, updateDoc } from 'firebase/firestore';

const projectId = 'demo-luz';
adminApp({ projectId });
const adb = adminDb(), aauth = adminAuth();

const app = initializeApp({ projectId, apiKey: 'demo' });
const auth = getAuth(app);
connectAuthEmulator(auth, 'http://127.0.0.1:9099', { disableWarnings: true });
const fns = getFunctions(app, 'europe-west1');
connectFunctionsEmulator(fns, '127.0.0.1', 5001);
const db = getFirestore(app);
connectFirestoreEmulator(db, '127.0.0.1', 8080);
const call = (name, data) => httpsCallable(fns, name)(data).then(r => r.data);
const code = async p => { try { await p; return 'ok'; } catch (e) { return e.code; } };

async function signInAs(uid, claims) {
  await signOut(auth);
  await signInWithCustomToken(auth, await aauth.createCustomToken(uid, claims));
}

const T = {
  secure: true, clubId: 'mentor', branchId: 'yafo', approval: 'approved',
  meta: { name: 'T', regOpen: true, phase: 'registration' },
  categories: [{ id: 'c1', name: 'BC' }, { id: 'c2', name: 'DE' }],
};
const pair = { tId: 'sec', p1: 'דנה', p2: 'רון', phone: '050-123-4567', email: 'Dana@Mail.com', category: 'c1' };

// Every call from the tests comes from one IP: start each test with fresh rate-limit counters.
beforeEach(async () => { for (const d of (await adb.collection('rateLimits').get()).docs) await d.ref.delete(); });

before(async () => {
  await adb.doc('tournaments/sec').set(T);
  await adb.doc('tournaments/closed').set({ ...T, meta: { ...T.meta, regOpen: false } });
  await adb.doc('tournaments/legacy').set({ meta: { name: 'L' } });
  await adb.doc('clubs/mentor').set({ name: 'מנטור' });
  await adb.doc('clubs/mentor/branches/yafo').set({ name: 'יפו' });
});

test('registerPair stores contact details privately and blocks duplicates', async () => {
  await signOut(auth);
  const { id } = await call('registerPair', pair);
  const pub = (await adb.doc(`tournaments/sec/registrations/${id}`).get()).data();
  assert.equal(pub.status, 'pending');
  assert.equal(pub.phone, undefined);
  const { key, ...contact } = (await adb.doc(`tournaments/sec/registrations/${id}/private/contact`).get()).data();
  assert.deepEqual(contact, { phone: '0501234567', email: 'dana@mail.com' });
  assert.ok(key.length >= 16);   // personal mail-link key
  assert.equal(await code(call('registerPair', pair)), 'functions/already-exists');
  assert.equal(await code(call('registerPair', { ...pair, category: 'c2' })), 'ok');
  assert.equal(await code(call('registerPair', { ...pair, tId: 'closed' })), 'functions/failed-precondition');
  assert.equal(await code(call('registerPair', { ...pair, tId: 'legacy' })), 'functions/not-found');
  assert.equal(await code(call('registerPair', { ...pair, email: 'nope' })), 'functions/invalid-argument');
});

test('a full category puts new pairs on the waitlist', async () => {
  await adb.doc('tournaments/cap').set({ ...T, categories: [{ id: 'c1', name: 'BC', cfg: { maxPairs: 1 } }] });
  const first = await call('registerPair', { ...pair, tId: 'cap', phone: '0521111111' });
  assert.equal(first.status, 'pending');
  await adb.doc(`tournaments/cap/registrations/${first.id}`).update({ status: 'approved' });
  const second = await call('registerPair', { ...pair, tId: 'cap', phone: '0522222222' });
  assert.equal(second.status, 'waitlist');
  assert.ok((await adb.doc(`tournaments/cap/registrations/${second.id}`).get()).data().waitAt > 0);
});

test('checkRegistration returns status without contact details', async () => {
  const { registrations } = await call('checkRegistration', { tId: 'sec', phone: '+972501234567' });
  assert.equal(registrations.length, 2);
  assert.deepEqual(Object.keys(registrations[0]).sort(), ['category', 'id', 'p1', 'p2', 'paid', 'payDeadline', 'status']);
  assert.equal((await call('checkRegistration', { tId: 'sec', phone: '0529999999' })).registrations.length, 0);
});

test('deleting a registration frees the phone for that category', async () => {
  const { registrations } = await call('checkRegistration', { tId: 'sec', phone: '0501234567' });
  const r = registrations.find(x => x.category === 'c1');
  await adb.doc(`tournaments/sec/registrations/${r.id}`).delete();
  // Wait for the delete trigger to free the phone index (retrying registerPair would hit its rate limit).
  const idx = adb.doc('tournaments/sec/private/phones');
  for (let i = 0; i < 100 && ((await idx.get()).data()?.['0501234567'] || []).some(x => x.id === r.id); i++) await new Promise(res => setTimeout(res, 200));
  await call('registerPair', pair);
  const after = await call('checkRegistration', { tId: 'sec', phone: '0501234567' });
  assert.equal(after.registrations.filter(x => x.category === 'c1').length, 1);
});

test('tournament password is checked on the server and grants only that tournament', async () => {
  await signOut(auth);
  assert.equal(await code(call('setTournamentPassword', { tId: 'sec', role: 'admin', password: 'secret1' })), 'functions/permission-denied');
  await signInAs('own', { role: 'owner', club: 'mentor' });
  await call('setTournamentPassword', { tId: 'sec', role: 'admin', password: 'secret1' });
  const stored = (await adb.doc('tournaments/sec/private/secrets').get()).data().admin;
  assert.ok(!stored.includes('secret1'));

  await signOut(auth);
  assert.equal(await code(call('tournamentLogin', { tId: 'sec', role: 'admin', password: 'wrong' })), 'functions/permission-denied');
  const { token } = await call('tournamentLogin', { tId: 'sec', role: 'admin', password: 'secret1' });
  await signInWithCustomToken(auth, token);
  assert.equal(await code(updateDoc(doc(db, 'tournaments/sec'), { 'meta.name': 'ok' })), 'ok');
  assert.equal(await code(updateDoc(doc(db, 'tournaments/closed'), { 'meta.name': 'no' })), 'permission-denied');
  assert.equal(await code(call('setTournamentPassword', { tId: 'sec', role: 'master', password: 'x123456' })), 'functions/permission-denied');
});

test('inviteManager: super invites owners, owners invite branch managers of their club', async () => {
  await signOut(auth);
  assert.equal(await code(call('inviteManager', { email: 'o@m.co', role: 'owner', clubId: 'mentor' })), 'functions/permission-denied');
  await signInAs('sup', { role: 'super' });
  const { link } = await call('inviteManager', { email: 'o@m.co', role: 'owner', clubId: 'mentor' });
  assert.ok(link.startsWith('http'));
  const u = await aauth.getUserByEmail('o@m.co');
  assert.deepEqual(u.customClaims, { role: 'owner', club: 'mentor' });

  await signInAs(u.uid, u.customClaims);
  assert.equal(await code(call('inviteManager', { email: 'o2@m.co', role: 'owner', clubId: 'mentor' })), 'functions/permission-denied');
  assert.equal(await code(call('inviteManager', { email: 'b@m.co', role: 'branch', clubId: 'mentor', branchId: 'yafo' })), 'ok');
  assert.equal(await code(call('inviteManager', { email: 'b2@m.co', role: 'branch', clubId: 'other', branchId: 'yafo' })), 'functions/permission-denied');
  assert.equal(await code(call('inviteManager', { email: 'b3@m.co', role: 'branch', clubId: 'mentor', branchId: 'nope' })), 'functions/not-found');
});

test('invites never hand out a password link, or change the role, of an existing account', async () => {
  await aauth.createUser({ uid: 'boss', email: 'boss@m.co' });
  await aauth.setCustomUserClaims('boss', { role: 'super' });
  await aauth.createUser({ uid: 'far', email: 'far@m.co' });
  await aauth.setCustomUserClaims('far', { role: 'owner', club: 'other' });
  const claims = async uid => (await aauth.getUser(uid)).customClaims;

  await signInAs('own', { role: 'owner', club: 'mentor' });
  assert.equal((await call('inviteTournamentManager', { tId: 'sec', email: 'boss@m.co', trole: 'admin' })).link, '');
  assert.equal((await claims('boss')).role, 'super');
  await call('removeTournamentManager', { tId: 'sec', email: 'boss@m.co' });
  assert.deepEqual(await claims('boss'), { role: 'super', tours: {} });
  for (const email of ['boss@m.co', 'far@m.co'])
    assert.equal(await code(call('inviteManager', { email, role: 'branch', clubId: 'mentor', branchId: 'yafo' })), 'functions/permission-denied');
  assert.deepEqual(await claims('far'), { role: 'owner', club: 'other' });

  assert.ok((await call('inviteManager', { email: 'new@m.co', role: 'branch', clubId: 'mentor', branchId: 'yafo' })).link.startsWith('http'));
  assert.equal((await call('inviteManager', { email: 'new@m.co', role: 'branch', clubId: 'mentor', branchId: 'yafo' })).link, '');
  await signOut(auth);
});

test('fixing mistakes: a wrong manager, branch, tournament branch and club', async () => {
  const boss = { role: 'owner', club: 'fix' };
  await adb.doc('clubs/fix').set({ name: 'F' });
  for (const b of ['aa', 'bb']) await adb.doc(`clubs/fix/branches/${b}`).set({ name: b.toUpperCase() });
  await adb.doc('tournaments/fixT').set({ ...T, clubId: 'fix', branchId: 'aa', meta: { ...T.meta, venue: 'AA' } });
  await signInAs('fix-own', boss);
  await call('inviteManager', { email: 'typo@m.co', role: 'branch', clubId: 'fix', branchId: 'aa' });
  const { managers: [m] } = await call('listClubManagers', { clubId: 'fix' });
  assert.equal(m.email, 'typo@m.co');
  assert.equal(await code(call('listClubManagers', { clubId: 'mentor' })), 'functions/permission-denied');

  assert.equal(await code(call('deleteBranch', { clubId: 'fix', branchId: 'aa' })), 'functions/failed-precondition');
  assert.equal(await code(call('moveTournament', { tId: 'sec', branchId: 'aa' })), 'functions/permission-denied');
  await call('moveTournament', { tId: 'fixT', branchId: 'bb' });
  const moved = (await adb.doc('tournaments/fixT').get()).data();
  assert.deepEqual([moved.branchId, moved.meta.venue], ['bb', 'BB']);

  assert.equal(await code(call('deleteBranch', { clubId: 'fix', branchId: 'aa' })), 'functions/failed-precondition');   // its manager
  await call('removeManager', { uid: m.uid });
  assert.equal((await aauth.getUser(m.uid)).customClaims?.role, undefined);
  await call('deleteBranch', { clubId: 'fix', branchId: 'aa' });
  assert.equal((await adb.doc('clubs/fix/branches/aa').get()).exists, false);

  assert.equal(await code(call('deleteClub', { clubId: 'fix' })), 'functions/permission-denied');
  await signInAs('sup', { role: 'super' });
  assert.equal(await code(call('deleteClub', { clubId: 'fix' })), 'functions/failed-precondition');
  await adb.doc('tournaments/fixT').delete();
  await call('deleteClub', { clubId: 'fix' });
  assert.equal((await adb.doc('clubs/fix/branches/bb').get()).exists, false);
  await signOut(auth);
});

test('updateContact: a manager fixes phone and mails; the phone index follows', async () => {
  await adb.doc('tournaments/fixC').set(T);
  await signOut(auth);
  const { id } = await call('registerPair', { ...pair, tId: 'fixC' });
  const fix = { tId: 'fixC', regId: id, category: 'c1', phone: '0520000001', email: 'New@m.co', email2: '' };
  assert.equal(await code(call('updateContact', fix)), 'functions/permission-denied');
  await signInAs('sup', { role: 'super' });
  await call('updateContact', fix);
  const c = (await adb.doc(`tournaments/fixC/registrations/${id}/private/contact`).get()).data();
  assert.deepEqual([c.phone, c.email, c.email2, !!c.key], ['0520000001', 'new@m.co', undefined, true]);
  assert.deepEqual((await adb.doc('tournaments/fixC/private/phones').get()).data(), { '0520000001': [{ id, category: 'c1' }] });
  await call('registerPair', { ...pair, tId: 'fixC' });   // the wrong phone is free again
  assert.equal(await code(call('updateContact', { ...fix, phone: pair.phone })), 'functions/already-exists');
  await signOut(auth);
});

test('login attempts are rate limited', async () => {
  await signOut(auth);
  let last;
  for (let i = 0; i < 12; i++) last = await code(call('tournamentLogin', { tId: 'sec', role: 'master', password: 'wrong' }));
  assert.equal(last, 'functions/resource-exhausted');
});

const mailTo = async (to, kind) => {
  for (let i = 0; i < 50; i++) {
    const q = await adb.collection('mailLog').where('to', '==', to).where('kind', '==', kind).get();
    if (!q.empty) return q.docs[0].data();
    await new Promise(res => setTimeout(res, 200));
  }
  return null;
};

test('emails follow the registration: received, approved with deadline, paid', async () => {
  await signOut(auth);
  const email = 'mail@test.co';
  const { id } = await call('registerPair', { ...pair, tId: 'sec', phone: '0533333333', email });
  const got = await mailTo(email, 'received');
  assert.ok(got && got.subject.includes('קיבלנו') && got.sent === false);
  await adb.doc(`tournaments/sec/registrations/${id}`).update({ status: 'approved', payDeadline: Date.now() + 864e5 });
  assert.ok(await mailTo(email, 'approved'));
  await adb.doc(`tournaments/sec/registrations/${id}`).update({ paid: true });
  assert.ok(await mailTo(email, 'paid'));
});

test('a new pending secure tournament emails the super-admin', async () => {
  await adb.doc('tournaments/newone').set({ ...T, approval: 'pending' });
  assert.ok(await mailTo('super@test.co', 'pendingTournament'));
});

test('a signed-in manager of a secure tournament lists its waivers without a password', async () => {
  await signOut(auth);
  assert.equal(await code(call('listWaivers', { tId: 'sec' })), 'functions/invalid-argument');
  await signInAs('own', { role: 'owner', club: 'mentor' });
  assert.deepEqual((await call('listWaivers', { tId: 'sec' })).waivers, []);
  await signInAs('other', { role: 'owner', club: 'other' });
  assert.equal(await code(call('listWaivers', { tId: 'sec' })), 'functions/invalid-argument');
});

test('tournament managers by email: full managers add and remove them, access is per tournament', async () => {
  await signOut(auth);
  const add = (email, trole, tId = 'sec') => call('inviteTournamentManager', { tId, email, trole });
  assert.equal(await code(add('t1@m.co', 'admin')), 'functions/permission-denied');
  await signInAs('own', { role: 'owner', club: 'mentor' });
  assert.ok((await add('t1@m.co', 'admin')).link.startsWith('http'));
  const u = await aauth.getUserByEmail('t1@m.co');
  assert.deepEqual(u.customClaims, { tours: { sec: 'admin' } });
  assert.deepEqual((await call('listTournamentManagers', { tId: 'sec' })).managers, [{ email: 't1@m.co', trole: 'admin' }]);

  await signInAs(u.uid, u.customClaims);
  assert.equal(await code(updateDoc(doc(db, 'tournaments/sec'), { 'meta.name': 'ok' })), 'ok');
  assert.equal(await code(updateDoc(doc(db, 'tournaments/closed'), { 'meta.name': 'no' })), 'permission-denied');
  assert.equal(await code(add('t2@m.co', 'master')), 'functions/permission-denied');

  await signInAs('own', { role: 'owner', club: 'mentor' });
  await call('removeTournamentManager', { tId: 'sec', email: 't1@m.co' });
  assert.deepEqual((await aauth.getUserByEmail('t1@m.co')).customClaims, { tours: {} });
  assert.deepEqual((await call('listTournamentManagers', { tId: 'sec' })).managers, []);
});

test('deleteTournament: super only, removed tournaments only, wipes registrations', async () => {
  const ref = adb.doc('tournaments/gone');
  await ref.set({ secure: true, clubId: 'mentor', approval: 'approved', meta: { name: 'x' } });
  await ref.collection('registrations').doc('r1').set({ p1: 'a' });
  await ref.collection('registrations').doc('r1').collection('private').doc('contact').set({ phone: '1' });
  await signInAs('own', { role: 'owner', club: 'mentor' });
  assert.equal(await code(call('deleteTournament', { tId: 'gone' })), 'functions/permission-denied');
  await signInAs('sup', { role: 'super' });
  assert.equal(await code(call('deleteTournament', { tId: 'gone' })), 'functions/failed-precondition');
  await ref.update({ approval: 'archived' });
  assert.deepEqual(await call('deleteTournament', { tId: 'gone' }), { ok: true });
  assert.equal((await ref.get()).exists, false);
  assert.equal((await ref.collection('registrations').doc('r1').collection('private').doc('contact').get()).exists, false);
  await signOut(auth);
});

test('push: managers save a device; a new registration notifies the club owner and super, not another branch', async () => {
  const { createECDH, randomBytes } = await import('node:crypto');
  const sub = n => ({ endpoint: `https://push.invalid/${n}`, keys: {
    p256dh: createECDH('prime256v1').generateKeys().toString('base64url'), auth: randomBytes(16).toString('base64url') } });
  await signInAs('p-own', { role: 'owner', club: 'mentor' });
  assert.ok((await call('pushKey', {})).key.length > 20);
  await call('savePushSub', { sub: sub('own') });
  await signInAs('p-br', { role: 'branch', club: 'mentor', branch: 'other' });
  await call('savePushSub', { sub: sub('br') });
  await signInAs('p-anon', {});
  assert.equal(await code(call('savePushSub', { sub: sub('x') })), 'functions/permission-denied');
  await signOut(auth);
  const tRef = adb.doc('tournaments/pushT');
  await tRef.set({ ...T, meta: { ...T.meta, name: 'P' } });
  await tRef.collection('registrations').add({ p1: 'א', p2: 'ב', category: 'c1', status: 'pending' });
  const end = Date.now() + 10000;
  let uids = [];
  while (Date.now() < end && !uids.includes('p-own')) {
    uids = (await adb.collection('pushLog').where('tId', '==', 'pushT').get()).docs.map(d => d.data().uid);
    await new Promise(r => setTimeout(r, 200));
  }
  assert.ok(uids.includes('p-own'));
  assert.ok(!uids.includes('p-br'));
});

test('managersStatus: only the super-admin sees who installed the app and has notifications', async () => {
  await aauth.createUser({ uid: 'p-own' }).catch(() => {});
  await signInAs('p-own', { role: 'owner', club: 'mentor' });
  await call('appSeen', { standalone: true });
  assert.equal(await code(call('managersStatus', {})), 'functions/permission-denied');
  await signInAs('sup', { role: 'super' });
  const { managers } = await call('managersStatus', {});
  const own = managers.find(m => m.installed && m.push);
  assert.ok(own, JSON.stringify(managers));
  await signOut(auth);
});

test('push: a club tournament waiting for approval notifies the super-admin only', async () => {
  const { createECDH, randomBytes } = await import('node:crypto');
  await signInAs('p-sup', { role: 'super' });
  await call('savePushSub', { sub: { endpoint: 'https://push.invalid/sup', keys: {
    p256dh: createECDH('prime256v1').generateKeys().toString('base64url'), auth: randomBytes(16).toString('base64url') } } });
  await signOut(auth);
  await adb.doc('tournaments/pendT').set({ ...T, approval: 'pending', meta: { ...T.meta, name: 'חדש' } });
  const end = Date.now() + 10000;
  let uids = [];
  while (Date.now() < end && !uids.includes('p-sup')) {
    uids = (await adb.collection('pushLog').where('tId', '==', 'pendT').get()).docs.map(d => d.data().uid);
    await new Promise(r => setTimeout(r, 200));
  }
  assert.deepEqual([...new Set(uids)], ['p-sup']);
});

test('setAccent: super sets a personal color on one manager; others cannot', async () => {
  await signInAs('p-own', { role: 'owner', club: 'mentor' });
  assert.equal(await code(call('setAccent', { uid: 'p-own', color: '#e30613' })), 'functions/permission-denied');
  await signInAs('sup', { role: 'super' });
  await call('setAccent', { uid: 'p-own', color: '#e30613' });
  assert.equal((await adb.doc('users/p-own').get()).data().accent, '#e30613');
  assert.equal((await call('managersStatus', {})).managers.find(m => m.uid === 'p-own').accent, '#e30613');
  assert.equal(await code(call('setAccent', { uid: 'p-own', color: 'red; x' })), 'functions/invalid-argument');
  await call('setAccent', { uid: 'p-own', color: '' });
  assert.equal((await adb.doc('users/p-own').get()).data().accent, undefined);
  await signOut(auth);
});

test('a manager adds a pair by hand: approved at once, phone and mail optional', async () => {
  const add = { tId: 'sec', p1: 'גל', p2: 'נועה', category: 'c2' };
  await signOut(auth);
  assert.equal(await code(call('addPairByManager', add)), 'functions/permission-denied');
  await signInAs('other', { role: 'owner', club: 'other' });
  assert.equal(await code(call('addPairByManager', add)), 'functions/permission-denied');
  await signInAs('own', { role: 'owner', club: 'mentor' });
  const { id } = await call('addPairByManager', add);
  const r = (await adb.doc(`tournaments/sec/registrations/${id}`).get()).data();
  assert.equal(r.status, 'approved');
  assert.equal(r.byManager, true);
  const withPhone = { ...add, p1: 'עדי', phone: '052-111-2222', email: 'adi@mail.com' };
  const { id: id2 } = await call('addPairByManager', withPhone);
  const { key, ...c } = (await adb.doc(`tournaments/sec/registrations/${id2}/private/contact`).get()).data();
  assert.deepEqual(c, { phone: '0521112222', email: 'adi@mail.com' });
  assert.equal(await code(call('addPairByManager', withPhone)), 'functions/already-exists');
  assert.equal(await code(call('addPairByManager', { ...add, phone: '12' })), 'functions/invalid-argument');
  assert.ok(await mailTo('adi@mail.com', 'approved'));   // the added pair hears it is in, with the pay link
  await signOut(auth);
});

test('pay reminder: X hours before the deadline, once, only to players who have not paid', async () => {
  process.env.SMTP_URL = 'none';
  const { sendPayReminders } = await import('../mail.js');
  const now = Date.now(), H = 3600e3;
  await adb.doc('tournaments/remind').set({ ...T, meta: { ...T.meta, payRemindHours: 6 } });
  const reg = (id, over, mails) => Promise.all([
    adb.doc(`tournaments/remind/registrations/${id}`).set({ p1: 'א', p2: 'ב', category: 'c1', status: 'approved', approvedAt: now - 20 * H, paid: false, paid1: false, paid2: false, ...over }),
    adb.doc(`tournaments/remind/registrations/${id}/private/contact`).set(mails)]);
  await reg('due', { payDeadline: now + 3 * H, paid1: true }, { email: 'r1@x.co', email2: 'r2@x.co', key: 'k' });
  await reg('early', { payDeadline: now + 10 * H }, { email: 'e1@x.co', key: 'k' });
  await reg('late', { payDeadline: now - H }, { email: 'l1@x.co', key: 'k' });
  assert.equal(await sendPayReminders(now), 1);          // only player 2 of 'due'
  assert.ok(await mailTo('r2@x.co', 'payReminder'));
  assert.equal(await sendPayReminders(now), 0);          // not twice
  const log = await adb.collection('mailLog').where('kind', '==', 'payReminder').get();
  assert.deepEqual(log.docs.map(d => d.data().to), ['r2@x.co']);
});

test('the WhatsApp group link goes out once, when the tournament is built', async () => {
  const link = 'https://chat.whatsapp.com/Grp123';
  await adb.doc('tournaments/wa').set({ ...T, meta: { ...T.meta, waGroup: link } });
  await adb.doc('tournaments/wa/registrations/a').set({ p1: 'א', p2: 'ב', category: 'c1', status: 'approved' });
  await adb.doc('tournaments/wa/registrations/a/private/contact').set({ email: 'wa1@x.co', email2: 'wa2@x.co', key: 'k' });
  await adb.doc('tournaments/wa/registrations/b').set({ p1: 'ג', p2: 'ד', category: 'c1', status: 'pending' });
  await adb.doc('tournaments/wa/registrations/b/private/contact').set({ email: 'wa3@x.co', key: 'k' });
  await adb.doc('tournaments/wa').update({ 'meta.phase': 'built' });
  assert.ok(await mailTo('wa1@x.co', 'waGroup'));
  assert.ok(await mailTo('wa2@x.co', 'waGroup'));
  await adb.doc('tournaments/wa').update({ 'meta.phase': 'tournament' });
  await new Promise(r => setTimeout(r, 2000));
  const all = await adb.collection('mailLog').where('kind', '==', 'waGroup').get();
  assert.deepEqual(all.docs.map(d => d.data().to).sort(), ['wa1@x.co', 'wa2@x.co']);   // once, approved pairs only
});

test('my games: an email finds its approved registrations only', async () => {
  await adb.doc('tournaments/mine').set({ ...T, meta: { ...T.meta, phase: 'tournament' } });
  await adb.doc('tournaments/mine/registrations/a').set({ p1: 'א', p2: 'ב', category: 'c1', status: 'approved' });
  await adb.doc('tournaments/mine/registrations/a/private/contact').set({ email: 'me1@x.co', email2: 'me2@x.co', key: 'k' });
  await adb.doc('tournaments/mine/registrations/b').set({ p1: 'ג', p2: 'ד', category: 'c1', status: 'pending' });
  await adb.doc('tournaments/mine/registrations/b/private/contact').set({ email: 'me2@x.co', key: 'k' });
  await signOut(auth);
  assert.deepEqual((await call('findMyRegs', { tId: 'mine', email: 'ME2@x.co' })).ids, ['a']);
  assert.deepEqual((await call('findMyRegs', { tId: 'mine', email: 'nobody@x.co' })).ids, []);
  assert.equal(await code(call('findMyRegs', { tId: 'legacy', email: 'me1@x.co' })), 'functions/not-found');
  // Personal link: the registration and the player's own address; a wrong key gets nothing.
  assert.deepEqual(await call('findMyRegs', { tId: 'mine', rId: 'a', key: 'k', p: 2 }), { ids: ['a'], email: 'me2@x.co' });
  assert.equal(await code(call('findMyRegs', { tId: 'mine', rId: 'a', key: 'x' })), 'functions/permission-denied');
});

test('morning summary: a tournament with pending pairs gets one', async () => {
  const { sendMorningSummary } = await import('../push.js');
  await adb.doc('tournaments/morning').set({ ...T });
  await adb.doc('tournaments/morning/registrations/p').set({ p1: 'א', p2: 'ב', category: 'c1', status: 'pending' });
  assert.ok(await sendMorningSummary(Date.now()) >= 1);
});
