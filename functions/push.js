// Phone notifications for managers (the panel installed on the home screen, Web Push).
// VAPID secret: "publicKey|privateKey", or "none" to switch pushes off.
import { onCall, HttpsError } from 'firebase-functions/v2/https';
import { onDocumentCreated, onDocumentUpdated } from 'firebase-functions/v2/firestore';
import { onSchedule } from 'firebase-functions/v2/scheduler';
import { defineSecret } from 'firebase-functions/params';
import { getFirestore, FieldValue } from 'firebase-admin/firestore';
import { getAuth } from 'firebase-admin/auth';
import { createHash } from 'node:crypto';
import webpush from 'web-push';
import { SITE_URL } from './mail.js';

export const VAPID = defineSecret('VAPID');
const keys = () => { const [publicKey, privateKey] = VAPID.value().split('|'); return privateKey ? { publicKey, privateKey } : null; };
const fail = (code, msg) => { throw new HttpsError(code, msg); };
const region = 'europe-west1';

export const pushKey = onCall({ secrets: [VAPID], region }, req => {
  if (!req.auth) fail('unauthenticated', 'sign-in');
  return { key: keys()?.publicKey || '' };
});

// Remembers this device for the signed-in manager, with the reach their claims give them.
export const savePushSub = onCall({ region }, async req => {
  const tok = req.auth?.token;
  if (!['super', 'owner', 'branch'].includes(tok?.role)) fail('permission-denied', 'managers-only');
  const s = req.data?.sub;
  if (typeof s?.endpoint !== 'string' || !s.endpoint.startsWith('https://') || s.endpoint.length > 1000
      || typeof s.keys?.p256dh !== 'string' || typeof s.keys?.auth !== 'string') fail('invalid-argument', 'sub');
  const id = createHash('sha256').update(s.endpoint).digest('hex').slice(0, 40);
  await getFirestore().doc(`pushSubs/${id}`).set({
    uid: req.auth.uid, role: tok.role, club: tok.club || '', branch: tok.branch || '',
    endpoint: s.endpoint, keys: { p256dh: s.keys.p256dh.slice(0, 200), auth: s.keys.auth.slice(0, 100) }, at: FieldValue.serverTimestamp(),
  });
  return { ok: true };
});

export const deletePushSub = onCall({ region }, async req => {
  if (!req.auth || typeof req.data?.endpoint !== 'string') fail('invalid-argument', 'endpoint');
  const ref = getFirestore().doc(`pushSubs/${createHash('sha256').update(req.data.endpoint).digest('hex').slice(0, 40)}`);
  if ((await ref.get()).data()?.uid === req.auth.uid) await ref.delete();
  return { ok: true };
});

// Everyone who manages this tournament's club / branch, plus the super-admins (onlySuper: just them).
async function notify(t, tId, title, body, { onlySuper = false, url } = {}) {
  const db = getFirestore();
  const [club, sup] = await Promise.all([
    onlySuper ? { docs: [] } : db.collection('pushSubs').where('club', '==', t.clubId || '-').get(),
    db.collection('pushSubs').where('role', '==', 'super').get(),
  ]);
  const subs = new Map([...club.docs, ...sup.docs]
    .filter(d => d.data().role !== 'branch' || d.data().branch === t.branchId).map(d => [d.id, d]));
  const k = keys();
  const payload = JSON.stringify({ title, body, url: url || `${SITE_URL.value().replace(/\/$/, '')}/index.html?t=${encodeURIComponent(tId)}#registrations` });
  await Promise.all([...subs.values()].map(async d => {
    let ok = false;
    if (k) {
      try {
        await webpush.sendNotification({ endpoint: d.data().endpoint, keys: d.data().keys }, payload,
          { vapidDetails: { subject: 'mailto:turnirim.isr@gmail.com', ...k }, TTL: 86400 });
        ok = true;
      } catch (e) { if ([404, 410].includes(e.statusCode)) await d.ref.delete(); }
    }
    await db.collection('pushLog').add({ uid: d.data().uid, tId, title, ok, at: FieldValue.serverTimestamp() });
  }));
}

const opts = { document: 'tournaments/{tId}/registrations/{rId}', secrets: [VAPID], region };
const secureT = async tId => { const t = (await getFirestore().doc(`tournaments/${tId}`).get()).data(); return t?.secure === true ? t : null; };
const catName = (t, r) => (t.categories || []).find(c => c.id === r.category)?.name || '';

export const pushOnRegistration = onDocumentCreated(opts, async ev => {
  const r = ev.data?.data(), t = r && await secureT(ev.params.tId);
  if (!t || r.byManager) return;
  await notify(t, ev.params.tId, `${r.status === 'waitlist' ? 'נרשמו להמתנה' : 'הרשמה חדשה'} · ${t.meta?.name || ''}`,
    `${r.p1} ו${r.p2} · ${catName(t, r)}`);
});

export const pushOnReceipt = onDocumentUpdated(opts, async ev => {
  const b = ev.data?.before.data(), a = ev.data?.after.data();
  const who = [1, 2].filter(n => a?.[`receiptAt${n}`] && a[`receiptAt${n}`] !== b?.[`receiptAt${n}`]);
  const t = who.length && await secureT(ev.params.tId);
  if (!t) return;
  await notify(t, ev.params.tId, `אישור תשלום הועלה · ${t.meta?.name || ''}`,
    `${who.map(n => a[`p${n}`]).join(' ו')} (${a.p1} ו${a.p2}) · ${catName(t, a)}`);
});

// Each panel open: last seen, and whether it was opened from the home-screen app.
// Morning summary for managers: one push per tournament still in registration that needs something.
export async function sendMorningSummary(now = Date.now()) {
  const db = getFirestore();
  const tours = await db.collection('tournaments').where('approval', '==', 'approved').get();
  let sent = 0;
  for (const d of tours.docs) {
    const t = d.data();
    if (t.secure !== true || t.meta?.phase !== 'registration') continue;
    const regs = (await d.ref.collection('registrations').get()).docs.map(x => x.data());
    const pending = regs.filter(r => r.status === 'pending').length;
    const unpaid = regs.filter(r => r.status === 'approved' && !r.paid);
    const late = unpaid.filter(r => r.payDeadline && r.payDeadline < now && !r.receiptAt && [1, 2].some(n => !r[`paid${n}`] && !r[`receiptAt${n}`])).length;
    const parts = [pending && `${pending} ממתינים לאישור`, unpaid.length && `${unpaid.length} לא שילמו`, late && `${late} עבר להם הזמן`].filter(Boolean);
    if (!parts.length) continue;
    await notify(t, d.id, `סיכום בוקר · ${t.meta?.name || ''}`, parts.join(' · '));
    sent++;
  }
  return sent;
}
export const morningSummary = onSchedule({ schedule: 'every day 08:00', timeZone: 'Asia/Jerusalem', region, secrets: [VAPID] },
  () => sendMorningSummary().then(() => {}));

export const appSeen = onCall({ region }, async req => {
  const tok = req.auth?.token;
  if (!['super', 'owner', 'branch'].includes(tok?.role)) return { ok: false };
  await getFirestore().doc(`users/${req.auth.uid}`).set({
    email: tok.email || '', lastSeen: FieldValue.serverTimestamp(),
    ...(req.data?.standalone === true && { installedAt: FieldValue.serverTimestamp() }),
  }, { merge: true });
  return { ok: true };
});

// Super-admin only: every manager, whether they installed the app, have notifications on, and last sign-in.
export const managersStatus = onCall({ region }, async req => {
  if (req.auth?.token?.role !== 'super') fail('permission-denied', 'super-only');
  const db = getFirestore();
  const [users, subs] = await Promise.all([db.collection('users').get(), db.collection('pushSubs').get()]);
  const pushes = {};
  subs.docs.forEach(d => { pushes[d.data().uid] = (pushes[d.data().uid] || 0) + 1; });
  const auth = users.size ? (await getAuth().getUsers(users.docs.map(d => ({ uid: d.id })))).users : [];
  const signIn = Object.fromEntries(auth.map(u => [u.uid, Date.parse(u.metadata.lastSignInTime || '') || 0]));
  const ms = v => v?.toMillis?.() || 0;
  return { managers: users.docs.map(d => { const u = d.data(); return {
    uid: d.id, accent: u.accent || '', email: u.email || '', role: u.role || '', club: u.club || '', branch: u.branch || '',
    installed: ms(u.installedAt), lastSeen: Math.max(ms(u.lastSeen), signIn[d.id] || 0), push: pushes[d.id] || 0 }; }) };
});

// A club opened a tournament that waits for approval: tell the super-admins.
export const pushOnTournamentCreated = onDocumentCreated({ document: 'tournaments/{tId}', secrets: [VAPID], region }, async ev => {
  const t = ev.data?.data();
  if (t?.secure !== true || t.approval !== 'pending') return;
  const club = (await getFirestore().doc(`clubs/${t.clubId}`).get()).data();
  await notify(t, ev.params.tId, 'טורניר חדש ממתין לאישור', `${t.meta?.name || ''} · ${club?.name || t.clubId}`,
    { onlySuper: true, url: `${SITE_URL.value().replace(/\/$/, '')}/club.html` });
});

// Super-admin: a personal accent color for one manager (shown only to them), '' to clear.
export const setAccent = onCall({ region }, async req => {
  if (req.auth?.token?.role !== 'super') fail('permission-denied', 'super-only');
  const { uid, color } = req.data || {};
  if (typeof uid !== 'string' || !uid || (color && !/^#[0-9a-f]{6}$/i.test(color))) fail('invalid-argument', 'input');
  await getFirestore().doc(`users/${uid}`).set({ accent: color || FieldValue.delete() }, { merge: true });
  return { ok: true };
});
