// Card saved at registration (Max / Hyp: J2 = card check, no charge) and charged with its
// token when the pair is approved. No hold, so no time limit between the two.
// HYP (secret): "masof|key|passp". "none" (or anything else) = no card step: the old flow.
// A club turns it on with clubs/{id}.cardHold = true; it applies to tournaments with a price.
//
// 1. registerPair → hypPage(): a signed Hyp page that checks the card (J2), nothing charged.
// 2. Hyp sends the player to paid.html (the terminal's success and error page) with the result → hypReturn verifies it,
//    keeps the card token server-side and marks the registration (holdAt = card saved).
// 3. The pair is approved → captureOnApprove charges the token and marks it paid.
import { onCall, HttpsError } from 'firebase-functions/v2/https';
import { onDocumentUpdated } from 'firebase-functions/v2/firestore';
import { defineSecret, defineString } from 'firebase-functions/params';
import { getFirestore, FieldValue } from 'firebase-admin/firestore';

export const HYP = defineSecret('HYP');
const HYP_URL = defineString('HYP_URL', { default: 'https://pay.hyp.co.il/p/' });

const fail = (code, msg) => { throw new HttpsError(code, msg); };
const creds = () => {
  const [Masof, KEY, PassP] = String(HYP.value() || '').split('|');
  return Masof && KEY && PassP ? { Masof, KEY, PassP } : null;
};
export const priceOf = t => Math.round((parseFloat(String(t?.meta?.price ?? '').replace(/[^\d.]/g, '')) || 0) * 100) / 100;

async function hyp(params) {
  const r = await fetch(HYP_URL.value() + '?' + new URLSearchParams(params));
  return r.text();
}
const parse = s => Object.fromEntries(new URLSearchParams(s.trim()));

// Card step needed for this tournament? (club switched it on, credentials set, a price)
export async function cardHoldFor(t) {
  if (!creds() || !(priceOf(t) > 0)) return false;
  return (await getFirestore().doc(`clubs/${t.clubId}`).get()).data()?.cardHold === true;
}

// Signed Hyp page that holds the amount on the card (J5) for one registration.
export async function hypPage(t, tId, regId, { p1, p2, phone, email }) {
  const c = creds();
  await getFirestore().doc(`payments/${regId}`).set({ tId, amount: priceOf(t), createdAt: FieldValue.serverTimestamp() }, { merge: true });
  const signed = await hyp({
    action: 'APISign', What: 'SIGN', Sign: 'True', ...c,
    Amount: priceOf(t), Coin: '1', Tash: '1', Order: regId, J5: 'J2', MoreData: 'True', PageLang: 'HEB',
    Info: `${t.meta?.name || ''} · ${p1} ו${p2}`.slice(0, 100), ClientName: p1, ClientLName: p2, cell: phone, email,
  });
  if (!/signature=/.test(signed)) fail('unavailable', 'payment-page');
  return HYP_URL.value() + '?' + signed.trim();
}

// The player comes back from Hyp (paid.html passes the query string as it arrived).
// region here: index.js's setGlobalOptions runs after this module is loaded.
export const hypReturn = onCall({ secrets: [HYP], region: 'europe-west1' }, async req => {
  const query = String(req.data?.query || '').replace(/^\?/, '').slice(0, 4000);
  const q = parse(query);
  const regId = String(q.Order || '');
  const db = getFirestore();
  const payRef = db.doc(`payments/${regId}`);
  const pay = regId && (await payRef.get()).data();
  if (!pay) fail('not-found', 'order');
  const c = creds();
  if (!c) fail('failed-precondition', 'no-terminal');
  if (q.CCode !== '700' && q.CCode !== '0') return { tId: pay.tId, ok: false, code: q.CCode || '' };
  const ver = parse(await hyp(`action=APISign&What=VERIFY&Masof=${encodeURIComponent(c.Masof)}&KEY=${encodeURIComponent(c.KEY)}&PassP=${encodeURIComponent(c.PassP)}&${query}`));
  if (ver.CCode !== '0') fail('permission-denied', 'not-verified');
  const tok = parse(await hyp({ action: 'getToken', Masof: c.Masof, PassP: c.PassP, TransId: q.Id }));
  if (tok.CCode !== '0' || !tok.Token) fail('unavailable', 'token');
  await payRef.set({ id: q.Id, userId: q.UserId || '', token: tok.Token, tokef: tok.Tokef, savedAt: Date.now() }, { merge: true });
  const regRef = db.doc(`tournaments/${pay.tId}/registrations/${regId}`);
  const reg = (await regRef.get()).data() || {};
  // Already approved (e.g. a seat freed up): charge right away.
  const upd = reg.status === 'approved' && !reg.paid ? await capture(regId, reg) : null;
  await regRef.update({ holdAt: Date.now(), ...upd });
  return { tId: pay.tId, ok: true, paid: !!upd?.paid };
});

// A registration with a saved card that gets approved is charged; a failure is shown to the manager.
export async function capture(regId, reg) {
  const db = getFirestore(), c = creds();
  const pay = (await db.doc(`payments/${regId}`).get()).data();
  if (!c || !pay?.token || pay.capturedAt) return null;
  const r = parse(await hyp({
    action: 'soft', Masof: c.Masof, PassP: c.PassP, Amount: pay.amount, Coin: '1', Tash: '1', Token: 'True', CC: pay.token,
    Tmonth: String(pay.tokef || '').slice(2, 4), Tyear: '20' + String(pay.tokef || '').slice(0, 2),
    UserId: pay.userId, ClientName: reg.p1 || '', Info: `${reg.p1 || ''} ו${reg.p2 || ''}`.slice(0, 100),
  }));
  if (r.CCode === '0') {
    await db.doc(`payments/${regId}`).update({ capturedAt: Date.now(), captureId: r.Id || '' });
    return { paid: true, payError: FieldValue.delete() };
  }
  return { payError: `CCode ${r.CCode || '?'}` };
}

export const captureOnApprove = onDocumentUpdated({ document: 'tournaments/{tId}/registrations/{rId}', secrets: [HYP], region: 'europe-west1' }, async ev => {
  const before = ev.data?.before.data(), after = ev.data?.after.data();
  if (!after || before?.status === 'approved' || after.status !== 'approved' || after.paid || !after.holdAt) return;
  const upd = await capture(ev.params.rId, after);
  if (upd) await ev.data.after.ref.update(upd);
});
