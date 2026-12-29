// Emails to players (secure tournaments only) and to the super-admin.
// SMTP_URL (secret) is any SMTP URL, e.g. smtps://user:app-password@smtp.gmail.com:465.
// Without a real URL nothing is sent; every mail is still recorded in mailLog (server-only).
import { onDocumentCreated, onDocumentUpdated } from 'firebase-functions/v2/firestore';
import { onSchedule } from 'firebase-functions/v2/scheduler';
import { defineSecret, defineString } from 'firebase-functions/params';
import { getFirestore, FieldValue } from 'firebase-admin/firestore';
import nodemailer from 'nodemailer';

const SMTP_URL = defineSecret('SMTP_URL');
const MAIL_FROM = defineString('MAIL_FROM', { default: 'auto' });
export const SITE_URL = defineString('SITE_URL', { default: 'https://tournaments-33619.web.app' });
const SUPER_EMAIL = defineString('SUPER_EMAIL', { default: 'none' });

let transport;
// Plain-text twin of the HTML: spam filters distrust HTML-only mail.
const toText = html => html.replace(/<a [^>]*href="([^"]*)"[^>]*>([^<]*)<\/a>/g, '$2: $1').replace(/<\/(p|h2|div)>/g, '\n').replace(/<[^>]+>/g, '')
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/\n\s*\n+/g, '\n\n').trim();
export async function sendMail(to, subject, html, meta) {
  const url = SMTP_URL.value();
  const live = /^smtps?:\/\//.test(url);
  if (live) {
    transport ??= nodemailer.createTransport(url);
    await transport.sendMail({ from: MAIL_FROM.value().includes('@') ? MAIL_FROM.value() : undefined, to, subject, html, text: toText(html) });
  }
  await getFirestore().collection('mailLog').add({ to, subject, ...meta, sent: live, at: FieldValue.serverTimestamp() });
}

const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const onColor = hex => {
  const [r, g, b] = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b > 0.5 ? '#000000' : '#FFFFFF';
};
const fmtWhen = ms => new Date(ms).toLocaleString('he-IL', { timeZone: 'Asia/Jerusalem', weekday: 'long', day: 'numeric', month: 'numeric', hour: '2-digit', minute: '2-digit' });
const fmtDay = d => d ? new Date(d + 'T12:00:00Z').toLocaleDateString('he-IL', { timeZone: 'Asia/Jerusalem', weekday: 'long', day: 'numeric', month: 'long' }) : '';

export function mailHtml(t, club, lines, cta) {
  const color = /^#[0-9a-f]{6}$/i.test(club?.brand?.primary || '') ? club.brand.primary : '#652d92';
  return `<div dir="rtl" style="font-family:Arial,Helvetica,sans-serif;max-width:520px;margin:0 auto;color:#111111">
<div style="height:6px;background:${color}"></div>
<h2 style="margin:20px 0 4px;font-size:22px">${esc(t.meta?.name)}</h2>
<p style="color:#555555;margin:0 0 16px">${esc(club?.name || '')}${t.meta?.eventDate ? ' · ' + esc(fmtDay(t.meta.eventDate)) : ''}${t.meta?.venue ? ' · ' + esc(t.meta.venue) : ''}</p>
${lines.map(l => `<p style="font-size:16px;line-height:1.6;margin:0 0 12px">${l}</p>`).join('\n')}
${cta ? `<p style="margin:20px 0"><a href="${esc(cta.url)}" style="display:inline-block;background:${color};color:${onColor(color)};padding:12px 24px;border-radius:10px;text-decoration:none;font-weight:bold">${esc(cta.label)}</a></p>` : ''}
</div>`;
}

const tLink = id => `${SITE_URL.value().replace(/\/$/, '')}/index.html?t=${encodeURIComponent(id)}`;
const payLink = t => /^https?:\/\//i.test(t.meta?.paymentLink || '') ? t.meta.paymentLink
  : t.meta?.paymentLink ? 'https://' + t.meta.paymentLink : '';

// What a registration change means for the pair: [kind, subject, lines, cta] or null.
export function regMessage(kind, t, r, tId, n = 0, my = {}) {
  const pair = `<b>${esc(r.p1)}</b> ו<b>${esc(r.p2)}</b>`;
  const cat = esc((t.categories || []).find(c => c.id === r.category)?.name || '');
  // Personal link: opens the tournament page on this registration, where the screenshot is uploaded (any device).
  const mine = my.rId && my.key ? `${tLink(tId)}&my=${encodeURIComponent(my.rId)}&k=${encodeURIComponent(my.key)}${n ? `&p=${n}` : ''}#register` : tLink(tId);
  const view = { url: mine, label: 'לדף הטורניר' };
  const pay = payLink(t) ? { url: payLink(t), label: 'לתשלום' } : view;
  const by = r.payDeadline ? ` עד <b>${esc(fmtWhen(r.payDeadline))}</b>` : '';
  // Each player pays only their own share, and uploads their own screenshot.
  const me = n === 2 ? r.p2 : n === 1 ? r.p1 : '';
  const price = String(t.meta?.price ?? '').trim().replace(/^\d+([.,]\d+)?$/, '₪$&');
  const share = `כל שחקן משלם על עצמו${me ? `: ${esc(me)}, הסכום שלך` : ', הסכום לשחקן'}${price ? ` הוא <b>${esc(price)}</b>` : ' מופיע בדף התשלום'}.`;
  const shot = `<b>חשוב: אחרי התשלום ${me ? 'שלחו' : 'כל אחד שולח'} לנו צילום מסך של הקבלה / אישור התשלום.</b> בלי צילום המסך לא נוכל לסמן ששילמתם.<br/><a href="${esc(mine)}"><b>להעלאת צילום המסך לחצו כאן</b></a>`;
  const wa = /^https:\/\/chat\.whatsapp\.com\/[\w-]+\/?$/i.test(t.meta?.waGroup || '') ? `<b>הצטרפו לקבוצת הוואטסאפ של הטורניר:</b><br/><a href="${esc(t.meta.waGroup)}" style="display:inline-block;margin-top:8px;background:#25D366;color:#ffffff;padding:10px 20px;border-radius:10px;text-decoration:none;font-weight:bold">כניסה לקבוצת הוואטסאפ</a>` : '';
  switch (kind) {
    case 'received': return ['קיבלנו את ההרשמה', [`ההרשמה של ${pair} לקטגוריה ${cat} התקבלה.`, 'היא ממתינה לאישור המנהל, ונעדכן אתכם כאן במייל. אין צורך לשלם עדיין.'], view];
    case 'waitlist': return ['נרשמתם לרשימת ההמתנה', [`הקטגוריה ${cat} מלאה, ולכן ${pair} ברשימת ההמתנה.`, 'אם יתפנה מקום נעדכן אתכם, ורק אז תתבקשו לשלם.'], view];
    case 'approved': return ['אושרתם לטורניר', [`ההרשמה של ${pair} לקטגוריה ${cat} אושרה.`, `כדי לשמור על המקום יש לשלם${by}. אחרי המועד המקום עשוי לעבור לזוג הבא בתור.`, share, shot], pay];
    case 'promoted': return ['התפנה מקום ואושרתם', [`התפנה מקום בקטגוריה ${cat}, ו${pair} אושרו!`, `כדי לשמור על המקום יש לשלם${by}.`, share, shot], pay];
    case 'backToWait': return ['עברתם לרשימת ההמתנה', [`ההרשמה של ${pair} עברה לרשימת ההמתנה בקטגוריה ${cat}.`, 'אם שילמתם ויש טעות, ענו למייל הזה או פנו למארגנים.'], view];
    case 'rejected': return ['ההרשמה לא אושרה', [`לצערנו ההרשמה של ${pair} לקטגוריה ${cat} לא אושרה.`, 'לשאלות אפשר לפנות למארגנים.'], view];
    case 'payReminder': return [`תזכורת: ${me ? 'התשלום שלך' : 'התשלום'} עוד לא התקבל`, [`${me ? `${esc(me)}, ` : ''}עוד לא קיבלנו ${me ? 'את התשלום שלך' : 'את התשלום'} עבור ${pair} בקטגוריה ${cat}.`,
      `<b>${me ? 'יש לך' : 'יש לכם'} עוד ${my.hoursLeft === 1 ? 'שעה אחת' : `${my.hoursLeft || ''} שעות`} לשלם.</b> אם התשלום לא יתקבל בזמן, ההרשמה תתבטל והמקום יעבור לזוג הבא בתור.`, share, shot], pay];
    case 'waGroup': return ['קבוצת הוואטסאפ של הטורניר', [`הטורניר נבנה, ו${pair} משחקים בקטגוריה ${cat}.`, 'כל העדכונים ביום הטורניר יעברו בקבוצה.', wa], view];
    case 'paidOne': return ['התשלום שלך התקבל', [`התשלום של ${esc(n === 2 ? r.p2 : r.p1)} התקבל. תודה!`, `נשאר רק שגם ${esc(n === 2 ? r.p1 : r.p2)} ישלם/תשלם, ואז אתם רשומים לטורניר.`], view];
    case 'paid': return ['התשלום התקבל, אתם רשומים', [`התשלום של ${pair} התקבל, ואתם רשומים לטורניר בקטגוריה ${cat}.`, 'נתראה במגרש!'], view];
    default: return null;
  }
}

export function regEvent(before, after) {
  if (!before) return after.status === 'approved' ? 'approved' : after.status === 'waitlist' ? 'waitlist' : 'received';
  if (before.status !== after.status) {
    if (after.status === 'approved') return before.status === 'waitlist' ? 'promoted' : 'approved';
    if (after.status === 'waitlist') return 'backToWait';
    if (after.status === 'rejected') return 'rejected';
    return null;
  }
  return !before.paid && after.paid ? 'paid' : null;
}

// Who gets it: [kind, player] pairs. Player 0 = both. Each player pays for themself, so a single player's
// payment is told to that player only; the pair is told once both have paid.
export function regMails(before, after) {
  const kind = regEvent(before, after);
  if (kind) return [[kind, 0]];
  return [1, 2].filter(n => before && !before[`paid${n}`] && after[`paid${n}`]).map(n => ['paidOne', n]);
}

async function mailForRegistration(ev, before, after) {
  const mails = after ? regMails(before, after) : [];
  if (!mails.length) return;
  const { tId, rId } = ev.params;
  const db = getFirestore();
  const t = (await db.doc(`tournaments/${tId}`).get()).data();
  if (t?.secure !== true) return;
  const c = (await db.doc(`tournaments/${tId}/registrations/${rId}/private/contact`).get()).data() || {};
  const club = (await db.doc(`clubs/${t.clubId}`).get()).data();
  for (const [kind, who] of mails) {
    // No second address (older registrations): player 1's address gets player 2's mail too.
    const to = [...new Set((who === 0 ? [[1, c.email], [2, c.email2]] : [[who, who === 2 ? c.email2 || c.email : c.email]])
      .filter(([, e]) => e).map(([n, e]) => JSON.stringify([e, c.email2 ? n : 0])))].map(JSON.parse);
    for (const [email, n] of to) {
      const [subject, lines, cta] = regMessage(kind, t, after, tId, n || who, { rId, key: c.key });
      await sendMail(email, `${subject} · ${t.meta?.name || ''}`, mailHtml(t, club, lines, cta), { kind, tId, rId, player: n || who });
    }
  }
}

// Same region as index.js (its setGlobalOptions runs after this module is loaded).
const opts = { document: 'tournaments/{tId}/registrations/{rId}', secrets: [SMTP_URL], region: 'europe-west1' };
export const mailOnRegistrationCreated = onDocumentCreated(opts, ev => mailForRegistration(ev, null, ev.data?.data()));
export const mailOnRegistrationUpdated = onDocumentUpdated(opts, ev => mailForRegistration(ev, ev.data?.before.data(), ev.data?.after.data()));

// A new secure tournament waits for the super-admin: tell them.
export const mailOnTournamentCreated = onDocumentCreated({ document: 'tournaments/{tId}', secrets: [SMTP_URL], region: 'europe-west1' }, async ev => {
  const t = ev.data?.data();
  if (t?.secure !== true || t.approval !== 'pending' || !SUPER_EMAIL.value().includes('@')) return;
  const club = (await getFirestore().doc(`clubs/${t.clubId}`).get()).data();
  const html = mailHtml(t, club, [`טורניר חדש של ${esc(club?.name || t.clubId)} ממתין לאישור שלך.`],
    { url: `${SITE_URL.value().replace(/\/$/, '')}/club.html`, label: 'לאישור בפאנל' });
  await sendMail(SUPER_EMAIL.value(), `טורניר חדש ממתין לאישור · ${t.meta?.name || ''}`, html, { kind: 'pendingTournament', tId: ev.params.tId });
});

// Reminder before the pay deadline: meta.payRemindHours before it (default 6, 0 = off), once per deadline,
// to each player who has neither paid nor sent a screenshot.
export async function sendPayReminders(now = Date.now()) {
  const db = getFirestore();
  const tours = await db.collection('tournaments').where('approval', '==', 'approved').get();
  let sent = 0;
  for (const tDoc of tours.docs) {
    const t = tDoc.data();
    const hours = Number(t.meta?.payRemindHours ?? 6);
    if (t.secure !== true || t.meta?.phase !== 'registration' || !(hours > 0)) continue;
    const club = (await db.doc(`clubs/${t.clubId}`).get()).data();
    if (club?.cardHold === true) continue;   // the card page takes care of payment
    const regs = await tDoc.ref.collection('registrations').where('status', '==', 'approved').get();
    for (const rDoc of regs.docs) {
      const r = rDoc.data();
      const due = Number(r.payDeadline) || 0;
      if (!due || r.paid || r.receiptAt || r.remindFor === due || now >= due || now < due - hours * 3600e3
        || now - (Number(r.approvedAt) || 0) < 30 * 60e3) continue;
      const owe = [1, 2].filter(n => !r[`paid${n}`] && !r[`receiptAt${n}`]);
      if (!owe.length) continue;
      await rDoc.ref.update({ remindFor: due });
      const c = (await rDoc.ref.collection('private').doc('contact').get()).data() || {};
      const to = c.email2 ? owe.map(n => [n === 2 ? c.email2 : c.email, n]) : c.email ? [[c.email, 0]] : [];
      for (const [email, n] of to) {
        const [subject, lines, cta] = regMessage('payReminder', t, r, tDoc.id, n, { rId: rDoc.id, key: c.key, hoursLeft: Math.max(1, Math.round((due - now) / 3600e3)) });
        await sendMail(email, `${subject} · ${t.meta?.name || ''}`, mailHtml(t, club, lines, cta), { kind: 'payReminder', tId: tDoc.id, rId: rDoc.id, player: n });
        sent++;
      }
    }
  }
  return sent;
}
export const payReminders = onSchedule({ schedule: 'every 15 minutes', timeZone: 'Asia/Jerusalem', region: 'europe-west1', secrets: [SMTP_URL] },
  () => sendPayReminders().then(() => {}));

// When the tournament is built (or the group link is added after that), every approved pair gets the group link once.
export const mailWaGroupOnBuild = onDocumentUpdated({ document: 'tournaments/{tId}', secrets: [SMTP_URL], region: 'europe-west1' }, async ev => {
  const b = ev.data?.before.data(), t = ev.data?.after.data();
  const link = t?.meta?.waGroup || '';
  if (t?.secure !== true || !['built', 'tournament'].includes(t.meta?.phase) || !/^https:\/\/chat\.whatsapp\.com\/[\w-]+\/?$/i.test(link)) return;
  if (b?.meta?.phase === t.meta.phase && b?.meta?.waGroup === link) return;
  const db = getFirestore(), sentRef = ev.data.after.ref.collection('private').doc('waSent');
  if ((await sentRef.get()).data()?.link === link) return;
  await sentRef.set({ link, at: FieldValue.serverTimestamp() });
  const club = (await db.doc(`clubs/${t.clubId}`).get()).data();
  const regs = await ev.data.after.ref.collection('registrations').where('status', '==', 'approved').get();
  for (const rDoc of regs.docs) {
    const c = (await rDoc.ref.collection('private').doc('contact').get()).data() || {};
    for (const [email, n] of [[c.email, c.email2 ? 1 : 0], [c.email2, 2]].filter(([e]) => e)) {
      const [subject, lines, cta] = regMessage('waGroup', t, rDoc.data(), ev.params.tId, n, { rId: rDoc.id, key: c.key });
      await sendMail(email, `${subject} · ${t.meta?.name || ''}`, mailHtml(t, club, lines, cta), { kind: 'waGroup', tId: ev.params.tId, rId: rDoc.id, player: n });
    }
  }
});
