import { onCall, HttpsError } from 'firebase-functions/v2/https';
import { onDocumentDeleted } from 'firebase-functions/v2/firestore';
import { setGlobalOptions } from 'firebase-functions/v2';
import { initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { getFirestore, FieldValue } from 'firebase-admin/firestore';
import { scryptSync, randomBytes, timingSafeEqual } from 'node:crypto';
import { HYP, cardHoldFor, hypPage } from './pay.js';

setGlobalOptions({ region: 'europe-west1', maxInstances: 10 });
initializeApp();
const db = getFirestore();
const auth = getAuth();

const fail = (code, msg) => { throw new HttpsError(code, msg); };
const str = (v, max) => (typeof v === 'string' ? v.trim() : '').slice(0, max);

export function normPhone(raw) {
  let d = String(raw || '').replace(/[^\d+]/g, '').replace(/^00/, '+');
  if (/^\+?9725\d{8}$/.test(d)) d = '0' + d.replace(/^\+?972/, '');
  if (/^05\d{8}$/.test(d)) return d;
  return /^\+\d{8,15}$/.test(d) ? d : '';
}

export function hashPassword(pw) {
  const salt = randomBytes(16);
  return salt.toString('hex') + ':' + scryptSync(pw, salt, 32).toString('hex');
}

export function verifyPassword(pw, stored) {
  const [salt, hash] = String(stored || '').split(':');
  if (!salt || !hash) return false;
  const a = scryptSync(pw, Buffer.from(salt, 'hex'), 32);
  const b = Buffer.from(hash, 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
}

export const canManage = (tk, t, tId) => !!tk && (
  tk.role === 'super' ||
  (!!tk.club && tk.club === t.clubId && (tk.role === 'owner' || (tk.role === 'branch' && tk.branch === t.branchId))) ||
  tk.tid === tId || !!tk.tours?.[tId]);
// Full manager of one tournament (not the "registrations and results" access).
const fullManager = (tk, t, tId) => canManage(tk, t, tId) && tk.trole !== 'admin' && tk.tours?.[tId] !== 'admin';

// At most `max` calls per `windowSec` for one key; counters live in a collection no client can read.
async function rateLimit(key, max, windowSec) {
  const ref = db.collection('rateLimits').doc(key.replace(/\//g, '_'));
  const now = Date.now();
  const ok = await db.runTransaction(async tx => {
    const d = (await tx.get(ref)).data();
    if (!d || now - d.start > windowSec * 1000) { tx.set(ref, { start: now, n: 1 }); return true; }
    if (d.n >= max) return false;
    tx.update(ref, { n: d.n + 1 });
    return true;
  });
  if (!ok) fail('resource-exhausted', 'too-many-attempts');
}

async function secureTournament(tId) {
  if (!str(tId, 100)) fail('invalid-argument', 'tId');
  const snap = await db.doc(`tournaments/${tId}`).get();
  const t = snap.data();
  if (!t || t.secure !== true) fail('not-found', 'tournament');
  return t;
}

const ROLES = ['admin', 'master'];

export const tournamentLogin = onCall(async req => {
  const { tId, role, password } = req.data || {};
  if (!ROLES.includes(role) || !str(password, 200)) fail('invalid-argument', 'input');
  await rateLimit(`login:${tId}:${req.rawRequest.ip}`, 10, 900);
  await secureTournament(tId);
  const secrets = (await db.doc(`tournaments/${tId}/private/secrets`).get()).data() || {};
  if (!verifyPassword(password, secrets[role])) fail('permission-denied', 'wrong-password');
  return { token: await auth.createCustomToken(`t_${tId}_${role}`, { tid: tId, trole: role }) };
});

export const setTournamentPassword = onCall(async req => {
  const { tId, role, password } = req.data || {};
  if (!ROLES.includes(role) || str(password, 200).length < 6) fail('invalid-argument', 'input');
  const t = await secureTournament(tId);
  const tk = req.auth?.token;
  if (!canManage(tk, t, tId) || tk.trole === 'admin') fail('permission-denied', 'not-manager');
  await db.doc(`tournaments/${tId}/private/secrets`).set({ [role]: hashPassword(password) }, { merge: true });
  return { ok: true };
});

// A password link goes to the inviter only for an account opened right now. Anyone who already has an
// account signs in as usual, or resets the password from their own mailbox.
async function inviteUser(email) {
  const old = await auth.getUserByEmail(email).catch(e => { if (e.code !== 'auth/user-not-found') throw e; });
  return { user: old || await auth.createUser({ email }), link: () => old ? '' : auth.generatePasswordResetLink(email) };
}

// super → anyone; owner → branch managers of his club; branch manager → his own branch.
export const inviteManager = onCall(async req => {
  const tk = req.auth?.token;
  const email = str(req.data?.email, 200).toLowerCase();
  const { role, clubId, branchId } = req.data || {};
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) || !['owner', 'branch'].includes(role) || !str(clubId, 100)) fail('invalid-argument', 'input');
  if (role === 'branch' && !str(branchId, 100)) fail('invalid-argument', 'branchId');
  const allowed = tk?.role === 'super' ||
    (role === 'branch' && tk?.club === clubId && (tk.role === 'owner' || (tk.role === 'branch' && tk.branch === branchId)));
  if (!allowed) fail('permission-denied', 'not-allowed');
  if (!(await db.doc(`clubs/${clubId}`).get()).exists) fail('not-found', 'club');
  if (role === 'branch' && !(await db.doc(`clubs/${clubId}/branches/${branchId}`).get()).exists) fail('not-found', 'branch');

  const { user, link } = await inviteUser(email);
  // An invite may change the role of someone the inviter is in charge of, never of anyone else.
  const now = user.customClaims || {};
  if (now.role === 'super' || (now.role && tk.role !== 'super' &&
    !(now.role === 'branch' && now.club === clubId && (tk.role === 'owner' || now.branch === tk.branch)))) fail('permission-denied', 'has-role');
  const claims = role === 'owner' ? { role, club: clubId } : { role, club: clubId, branch: branchId };
  const tours = user.customClaims?.tours;   // keep any single-tournament access
  await auth.setCustomUserClaims(user.uid, tours ? { ...claims, tours } : claims);
  await db.doc(`users/${user.uid}`).set({ email, ...claims, invitedBy: req.auth.uid, invitedAt: FieldValue.serverTimestamp() });
  return { link: await link() };
});

// Fixing mistakes: super → any club, owner → his own club.
const clubBoss = (tk, clubId) => tk?.role === 'super' || (tk?.role === 'owner' && !!clubId && tk.club === clubId);
const inBranch = (clubId, branchId) => db.collection('tournaments').where('clubId', '==', clubId).where('branchId', '==', branchId);

export const listClubManagers = onCall(async req => {
  const clubId = str(req.data?.clubId, 100);
  if (!clubId || !clubBoss(req.auth?.token, clubId)) fail('permission-denied', 'not-allowed');
  const users = await db.collection('users').where('club', '==', clubId).get();
  return { managers: users.docs.map(d => ({ uid: d.id, email: d.data().email || '', role: d.data().role || '', branch: d.data().branch || '' })) };
});

// Takes away the club / branch role; access to single tournaments (claims.tours) stays.
export const removeManager = onCall(async req => {
  const tk = req.auth?.token;
  const uid = str(req.data?.uid, 128);
  if (!uid) fail('invalid-argument', 'uid');
  const user = await auth.getUser(uid).catch(() => null);
  const { role, club, tours } = user?.customClaims || {};
  if (!['owner', 'branch'].includes(role)) fail('not-found', 'manager');
  if (!(tk?.role === 'super' || (role === 'branch' && clubBoss(tk, club)))) fail('permission-denied', 'not-allowed');
  await auth.setCustomUserClaims(uid, tours ? { tours } : null);
  await auth.revokeRefreshTokens(uid);
  const subs = await db.collection('pushSubs').where('uid', '==', uid).get();
  await Promise.all([db.doc(`users/${uid}`).delete(), ...subs.docs.map(d => d.ref.delete())]);
  return { ok: true };
});

// Only an empty branch: its tournaments must be moved and its managers removed first.
export const deleteBranch = onCall(async req => {
  const clubId = str(req.data?.clubId, 100), branchId = str(req.data?.branchId, 100);
  if (!clubId || !branchId) fail('invalid-argument', 'input');
  if (!clubBoss(req.auth?.token, clubId)) fail('permission-denied', 'not-allowed');
  if (!(await inBranch(clubId, branchId).limit(1).get()).empty) fail('failed-precondition', 'has-tournaments');
  const users = await db.collection('users').where('club', '==', clubId).get();
  if (users.docs.some(d => d.data().branch === branchId)) fail('failed-precondition', 'has-managers');
  await db.doc(`clubs/${clubId}/branches/${branchId}`).delete();
  return { ok: true };
});

export const deleteClub = onCall(async req => {
  if (req.auth?.token?.role !== 'super') fail('permission-denied', 'super-only');
  const clubId = str(req.data?.clubId, 100) || fail('invalid-argument', 'clubId');
  if (!(await db.collection('tournaments').where('clubId', '==', clubId).limit(1).get()).empty) fail('failed-precondition', 'has-tournaments');
  if (!(await db.collection('users').where('club', '==', clubId).limit(1).get()).empty) fail('failed-precondition', 'has-managers');
  await db.recursiveDelete(db.doc(`clubs/${clubId}`));
  return { ok: true };
});

// A tournament opened under the wrong branch.
export const moveTournament = onCall(async req => {
  const { tId } = req.data || {}, branchId = str(req.data?.branchId, 100);
  const t = await secureTournament(tId);
  if (!clubBoss(req.auth?.token, t.clubId)) fail('permission-denied', 'not-allowed');
  if (!branchId) fail('invalid-argument', 'branchId');
  const [from, to] = await db.getAll(...[t.branchId, branchId].map(b => db.doc(`clubs/${t.clubId}/branches/${b}`)));
  if (!to.exists) fail('not-found', 'branch');
  // The venue starts as the branch name; one typed by hand stays.
  await db.doc(`tournaments/${tId}`).update({ branchId,
    ...((!t.meta?.venue || t.meta.venue === from.data()?.name) && { 'meta.venue': to.data().name }) });
  return { ok: true };
});

// Managers of ONE tournament, by email: claims.tours = { [tId]: 'master' | 'admin' }.
// The list lives in tournaments/{tId}/private/staff (server only, read through listTournamentManagers).
const TROLES = ['master', 'admin'];
const staffRef = tId => db.doc(`tournaments/${tId}/private/staff`);
const keyOf = email => email.replace(/\./g, ',');

export const inviteTournamentManager = onCall(async req => {
  const { tId, trole } = req.data || {};
  const email = str(req.data?.email, 200).toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) || !TROLES.includes(trole)) fail('invalid-argument', 'input');
  const t = await secureTournament(tId);
  if (!fullManager(req.auth?.token, t, tId)) fail('permission-denied', 'not-manager');
  const { user, link } = await inviteUser(email);
  const claims = user.customClaims || {};
  const tours = Object.fromEntries(Object.entries({ ...claims.tours, [tId]: trole }).slice(-20));
  await auth.setCustomUserClaims(user.uid, { ...claims, tours });
  await staffRef(tId).set({ [keyOf(email)]: { email, trole, uid: user.uid } }, { merge: true });
  return { link: await link() };
});

export const listTournamentManagers = onCall(async req => {
  const { tId } = req.data || {};
  const t = await secureTournament(tId);
  if (!canManage(req.auth?.token, t, tId)) fail('permission-denied', 'not-manager');
  const staff = (await staffRef(tId).get()).data() || {};
  return { managers: Object.values(staff).map(({ email, trole }) => ({ email, trole })) };
});

// Super-admin wipes a removed (archived) tournament for good: the doc, its registrations and their private docs, its waivers.
export const deleteTournament = onCall(async req => {
  if (req.auth?.token?.role !== 'super') fail('permission-denied', 'super-only');
  const ref = db.doc(`tournaments/${str(req.data?.tId, 200) || fail('invalid-argument', 'tId')}`);
  const t = (await ref.get()).data();
  if (!t) fail('not-found', 'tournament');
  if (t.approval !== 'archived') fail('failed-precondition', 'remove-first');
  const waivers = await db.collection('waivers').where('tId', '==', ref.id).get();
  await Promise.all(waivers.docs.map(d => d.ref.delete()));
  await db.recursiveDelete(ref);
  return { ok: true };
});

export const removeTournamentManager = onCall(async req => {
  const { tId } = req.data || {};
  const email = str(req.data?.email, 200).toLowerCase();
  const t = await secureTournament(tId);
  if (!fullManager(req.auth?.token, t, tId)) fail('permission-denied', 'not-manager');
  const user = await auth.getUserByEmail(email).catch(() => null);
  if (user?.customClaims?.tours?.[tId]) {
    const claims = user.customClaims || {};
    const { [tId]: _, ...tours } = claims.tours || {};
    await auth.setCustomUserClaims(user.uid, { ...claims, tours });
    await auth.revokeRefreshTokens(user.uid);
  }
  await staffRef(tId).set({ [keyOf(email)]: FieldValue.delete() }, { merge: true });
  return { ok: true };
});

export const registerPair = onCall({ secrets: [HYP] }, async req => {
  const { tId, category } = req.data || {};
  const p1 = str(req.data?.p1, 30), p2 = str(req.data?.p2, 30);
  const phone = normPhone(req.data?.phone);
  const email = str(req.data?.email, 200).toLowerCase();
  const email2 = str(req.data?.email2, 200).toLowerCase();   // each player pays for themself: both get the link
  const isMail = e => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e);
  if (!p1 || !p2 || !phone || !isMail(email) || (email2 && !isMail(email2))) fail('invalid-argument', 'input');
  // Where each player trains and at what level (optional for older clients).
  const about = Array.isArray(req.data?.about) && req.data.about.length === 2
    ? req.data.about.map(a => ({ w: ['club', 'other', 'none'].includes(a?.w) ? a.w : 'none', level: str(a?.level, 30),
        ...(a?.w === 'other' && { club: str(a?.club, 40) }), ...(a?.w === 'none' && { why: str(a?.why, 300) }) }))
    : null;
  await rateLimit(`reg:${req.rawRequest.ip}`, 20, 3600);
  const t = await secureTournament(tId);
  if (t.approval !== 'approved' || !t.meta?.regOpen || t.meta?.phase !== 'registration') fail('failed-precondition', 'closed');
  const cat = (t.categories || []).find(c => c.id === category);
  if (!cat) fail('invalid-argument', 'category');
  const cap = Number(cat.cfg?.maxPairs) || 0;

  const tRef = db.doc(`tournaments/${tId}`);
  const idxRef = tRef.collection('private').doc('phones');
  const regRef = tRef.collection('registrations').doc();
  // A full category (approved pairs hold the seats) takes new pairs onto the waitlist: no payment until approved.
  const status = await db.runTransaction(async tx => {
    const idx = (await tx.get(idxRef)).data() || {};
    const mine = idx[phone] || [];
    if (mine.some(r => r.category === category)) fail('already-exists', 'duplicate');
    const taken = cap ? (await tx.get(tRef.collection('registrations')
      .where('category', '==', category).where('status', '==', 'approved'))).size : 0;
    const status = cap && taken >= cap ? 'waitlist' : 'pending';
    tx.create(regRef, { p1, p2, category, status, paid: false, paid1: false, paid2: false, createdAt: FieldValue.serverTimestamp(),
      ...(status === 'waitlist' && { waitAt: Date.now() }) });
    tx.create(regRef.collection('private').doc('contact'), { phone, email, ...(email2 && { email2 }), ...(about && { about }), key: randomBytes(12).toString('base64url') });
    tx.set(idxRef, { [phone]: [...mine, { id: regRef.id, category }] }, { merge: true });
    return status;
  });
  // Club with card hold: the pair goes on to the card page (waitlisted pairs only once a seat frees up).
  const payUrl = status !== 'waitlist' && await cardHoldFor(t) ? await hypPage(t, tId, regRef.id, { p1, p2, phone, email }) : '';
  return { id: regRef.id, status, ...(payUrl && { payUrl }) };
});

// A manager adds a pair by hand (paid at the club, a phone call): approved at once; phone and mail optional.
export const addPairByManager = onCall(async req => {
  const { tId, category } = req.data || {};
  const p1 = str(req.data?.p1, 30), p2 = str(req.data?.p2, 30);
  const phoneRaw = str(req.data?.phone, 30), phone = phoneRaw ? normPhone(phoneRaw) : '';
  const email = str(req.data?.email, 200).toLowerCase();
  if (!p1 || !p2 || (phoneRaw && !phone) || (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email))) fail('invalid-argument', 'input');
  const t = await secureTournament(tId);
  if (!canManage(req.auth?.token, t, tId)) fail('permission-denied', 'not-manager');
  if (!(t.categories || []).some(c => c.id === category)) fail('invalid-argument', 'category');
  const tRef = db.doc(`tournaments/${tId}`), idxRef = tRef.collection('private').doc('phones');
  const regRef = tRef.collection('registrations').doc();
  await db.runTransaction(async tx => {
    const mine = phone ? (await tx.get(idxRef)).data()?.[phone] || [] : [];
    if (mine.some(r => r.category === category)) fail('already-exists', 'duplicate');
    tx.create(regRef, { p1, p2, category, status: 'approved', approvedAt: Date.now(), byManager: true,
      paid: false, paid1: false, paid2: false, createdAt: FieldValue.serverTimestamp() });
    tx.create(regRef.collection('private').doc('contact'), { ...(phone && { phone }), ...(email && { email }), key: randomBytes(12).toString('base64url') });
    if (phone) tx.set(idxRef, { [phone]: [...mine, { id: regRef.id, category }] }, { merge: true });
  });
  return { id: regRef.id };
});

// A manager fixes a pair's phone / mails (kept where clients cannot write). The phone index follows, category included.
export const updateContact = onCall(async req => {
  const { tId, category } = req.data || {}, regId = str(req.data?.regId, 100);
  const phoneRaw = str(req.data?.phone, 30), phone = phoneRaw ? normPhone(phoneRaw) : '';
  const [email, email2] = ['email', 'email2'].map(k => str(req.data?.[k], 200).toLowerCase());
  if (!regId || (phoneRaw && !phone) || [email, email2].some(e => e && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e))) fail('invalid-argument', 'input');
  const t = await secureTournament(tId);
  if (!canManage(req.auth?.token, t, tId)) fail('permission-denied', 'not-manager');
  if (!(t.categories || []).some(c => c.id === category)) fail('invalid-argument', 'category');
  const tRef = db.doc(`tournaments/${tId}`), idxRef = tRef.collection('private').doc('phones');
  const regRef = tRef.collection('registrations').doc(regId), cRef = regRef.collection('private').doc('contact');
  await db.runTransaction(async tx => {
    const [reg, contact, index] = await tx.getAll(regRef, cRef, idxRef);
    if (!reg.exists) fail('not-found', 'registration');
    const idx = index.data() || {}, old = contact.data()?.phone;
    const mine = (idx[phone] || []).filter(r => r.id !== regId);
    if (phone && mine.some(r => r.category === category)) fail('already-exists', 'duplicate');
    const left = (idx[old] || []).filter(r => r.id !== regId);
    tx.set(cRef, Object.fromEntries(Object.entries({ phone, email, email2 }).map(([k, v]) => [k, v || FieldValue.delete()])), { merge: true });
    tx.set(idxRef, { ...(old && { [old]: left.length ? left : FieldValue.delete() }),
      ...(phone && { [phone]: [...mine, { id: regId, category }] }) }, { merge: true });
  });
  return { ok: true };
});

// "My games": the approved registrations of a tournament that this email registered (ids only; names and games are public).
// With the personal mail link (rId + key) instead: that registration, and the player's own address, so the device
// can find this player in the next tournaments too.
export const findMyRegs = onCall(async req => {
  await rateLimit(`mine:${req.rawRequest.ip}`, 30, 3600);
  const tRef = db.doc(`tournaments/${str(req.data?.tId, 100)}`);
  await secureTournament(tRef.id);
  const rId = str(req.data?.rId, 100);
  if (rId) {
    const c = (await tRef.collection('registrations').doc(rId).collection('private').doc('contact').get()).data();
    if (!c?.key || c.key !== str(req.data?.key, 100)) fail('permission-denied', 'key');
    return { ids: [rId], email: (Number(req.data?.p) === 2 ? c.email2 : c.email) || c.email || '' };
  }
  const email = str(req.data?.email, 200).toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) fail('invalid-argument', 'email');
  const regs = (await tRef.collection('registrations').where('status', '==', 'approved').get()).docs;
  if (!regs.length) return { ids: [] };
  const contacts = await db.getAll(...regs.map(d => d.ref.collection('private').doc('contact')));
  return { ids: contacts.filter(c => [c.data()?.email, c.data()?.email2].includes(email)).map(c => c.ref.parent.parent.id) };
});

// The card page again, for a pair that left it or got a seat from the waitlist.
export const hypPayLink = onCall({ secrets: [HYP] }, async req => {
  const { tId, regId } = req.data || {};
  const phone = normPhone(req.data?.phone);
  if (!phone || !str(regId, 100)) fail('invalid-argument', 'input');
  await rateLimit(`paylink:${req.rawRequest.ip}`, 20, 3600);
  const t = await secureTournament(tId);
  const mine = (await db.doc(`tournaments/${tId}/private/phones`).get()).data()?.[phone] || [];
  if (!mine.some(r => r.id === regId)) fail('permission-denied', 'not-yours');
  const reg = (await db.doc(`tournaments/${tId}/registrations/${regId}`).get()).data();
  if (!reg || reg.paid || !['pending', 'approved'].includes(reg.status) || !await cardHoldFor(t)) fail('failed-precondition', 'no-card-step');
  const email = (await db.doc(`tournaments/${tId}/registrations/${regId}/private/contact`).get()).data()?.email || '';
  return { payUrl: await hypPage(t, tId, regId, { p1: reg.p1, p2: reg.p2, phone, email }) };
});

// A player sends a screenshot of their own payment; the manager checks it and marks that player paid.
export const uploadReceipt = onCall(async req => {
  const { tId, regId, image } = req.data || {};
  const n = req.data?.player === 2 ? 2 : 1;
  const key = str(req.data?.key, 40);   // from the personal link in the mail, instead of the phone
  const phone = normPhone(req.data?.phone);
  if ((!phone && !key) || !str(regId, 100)) fail('invalid-argument', 'input');
  if (typeof image !== 'string' || image.length > 900000 || !/^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(image)) fail('invalid-argument', 'image');
  await rateLimit(`receipt:${req.rawRequest.ip}`, 20, 3600);
  await secureTournament(tId);
  if (key) {
    const k = (await db.doc(`tournaments/${tId}/registrations/${str(regId, 100)}/private/contact`).get()).data()?.key || '';
    if (k.length !== key.length || !timingSafeEqual(Buffer.from(k), Buffer.from(key))) fail('permission-denied', 'not-yours');
  } else {
    const mine = (await db.doc(`tournaments/${tId}/private/phones`).get()).data()?.[phone] || [];
    if (!mine.some(r => r.id === regId)) fail('permission-denied', 'not-yours');
  }
  const ref = db.doc(`tournaments/${tId}/registrations/${regId}`);
  const reg = (await ref.get()).data();
  if (!reg || reg.paid || reg[`paid${n}`] || !['pending', 'approved'].includes(reg.status)) fail('failed-precondition', 'no-pay-step');
  await ref.collection('private').doc(`receipt${n}`).set({ image, at: Date.now() });
  await ref.update({ [`receiptAt${n}`]: Date.now() });
  return { ok: true };
});

export const checkRegistration = onCall(async req => {
  const { tId } = req.data || {};
  const phone = normPhone(req.data?.phone);
  if (!phone) fail('invalid-argument', 'phone');
  await rateLimit(`check:${req.rawRequest.ip}`, 30, 3600);
  await secureTournament(tId);
  const refs = ((await db.doc(`tournaments/${tId}/private/phones`).get()).data()?.[phone] || [])
    .map(r => db.doc(`tournaments/${tId}/registrations/${r.id}`));
  const snaps = refs.length ? await db.getAll(...refs) : [];
  return { registrations: snaps.filter(s => s.exists).map(s => {
    const { p1, p2, category, status, paid, payDeadline } = s.data();
    return { id: s.id, p1, p2, category, status, paid, payDeadline: payDeadline || null };
  }) };
});

// A removed registration frees its phone for that category and takes its contact details with it.
export const onRegistrationDeleted = onDocumentDeleted('tournaments/{tId}/registrations/{rId}', async ev => {
  const { tId, rId } = ev.params;
  const tRef = db.doc(`tournaments/${tId}`);
  const contact = tRef.collection('registrations').doc(rId).collection('private').doc('contact');
  const phone = (await contact.get()).data()?.phone;
  await contact.delete();
  if (!phone) return;
  const idxRef = tRef.collection('private').doc('phones');
  await db.runTransaction(async tx => {
    const left = ((await tx.get(idxRef)).data()?.[phone] || []).filter(r => r.id !== rId);
    tx.update(idxRef, { [phone]: left.length ? left : FieldValue.delete() });
  });
});
// ── Waivers (כתב ויתור), legacy tournaments ──────────────────────────────────
// The super-admin gives a tournament's managers a password for reading its waivers.
export const setWaiverPassword = onCall(async req => {
  const { tId, password } = req.data || {};
  if (typeof tId !== 'string' || !tId || typeof password !== 'string' || password.length < 6) fail('invalid-argument', 'input');
  if (req.auth?.token?.role !== 'super') fail('permission-denied', 'super-only');
  await db.doc(`tournaments/${tId}/private/secrets`).set({ waivers: hashPassword(password) }, { merge: true });
  return { ok: true };
});

// Signed waivers of one tournament: waiver password, or a signed-in manager of it.
export const listWaivers = onCall(async req => {
  const { tId, password } = req.data || {};
  if (typeof tId !== 'string' || !tId) fail('invalid-argument', 'input');
  const t = (await db.doc(`tournaments/${tId}`).get()).data();
  const tk = req.auth?.token;
  if (!(tk?.role === 'super' || (t?.secure && canManage(tk, t, tId)))) {
    if (typeof password !== 'string' || !password) fail('invalid-argument', 'input');
    await rateLimit(`wls:${tId}:${req.rawRequest.ip}`, 10, 900);
    const secret = (await db.doc(`tournaments/${tId}/private/secrets`).get()).data()?.waivers;
    if (!verifyPassword(password, secret)) fail('permission-denied', 'wrong-password');
  }
  const snap = await db.collection('waivers').where('tId', '==', tId).get();
  return { waivers: snap.docs.map(d => {
    const w = d.data();
    return { id: d.id, regId: w.regId, player: w.player, fullName: w.fullName, idNum: w.idNum, phone: w.phone,
      consentPhotos: w.consentPhotos, signature: w.signature, version: w.version,
      signedAt: w.signedAt?.toDate?.().toISOString() || null };
  }) };
});

export { mailOnRegistrationCreated, mailOnRegistrationUpdated, mailOnTournamentCreated, payReminders, mailWaGroupOnBuild } from './mail.js';
export { pushKey, savePushSub, deletePushSub, pushOnRegistration, pushOnReceipt, pushOnTournamentCreated, appSeen, managersStatus, setAccent, morningSummary } from './push.js';
export { hypReturn, captureOnApprove } from './pay.js';
