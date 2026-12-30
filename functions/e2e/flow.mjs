// End-to-end walk through the real pages against the emulators, in Chromium and WebKit (Safari).
// Run from functions/: npm run e2e
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright';
import { initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { getFirestore } from 'firebase-admin/firestore';

const ROOT = new URL('../../', import.meta.url).pathname;
const BASE = 'http://localhost:5050';
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml', '.json': 'application/json' };
const server = http.createServer(async (req, res) => {
  const path = normalize(decodeURIComponent(new URL(req.url, BASE).pathname)).replace(/^\/+/, '') || 'index.html';
  try { res.writeHead(200, { 'content-type': TYPES[extname(path)] || 'application/octet-stream' }).end(await readFile(join(ROOT, path))); }
  catch { res.writeHead(404).end(); }
}).listen(5050, 'localhost');

initializeApp({ projectId: process.env.GCLOUD_PROJECT });
const adb = getFirestore(), aauth = getAuth();
const SUPER = { email: 'super@test.co', password: 'secret123' };
await aauth.createUser({ uid: 'sup', ...SUPER });
await aauth.setCustomUserClaims('sup', { role: 'super' });
await adb.doc('clubs/mentor').set({ name: 'מנטור', brand: { primary: '#e2cf45', secondary: '#000000' } });
await adb.doc('clubs/mentor/branches/tlv').set({ name: 'תל אביב' });

const until = async (fn, what, ms = 15000) => {
  const end = Date.now() + ms;
  for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) throw new Error('timed out: ' + what); await new Promise(r => setTimeout(r, 250)); }
};
const mailKinds = async tId => (await adb.collection('mailLog').where('tId', '==', tId).get()).docs.map(d => d.data().kind);
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

async function flow(type) {
  const ctx = { pages: [] };
  try { return await steps(type, ctx); }
  catch (e) {
    await import('node:fs').then(fs => fs.mkdirSync('e2e-shots', { recursive: true }));
    for (const [i, p] of ctx.pages.entries()) await p.screenshot({ path: `e2e-shots/${type.name()}-${i}.png`, fullPage: true }).catch(() => {});
    for (const [i, p] of ctx.pages.entries()) console.log(`--- page ${i} ${p.url()}\n`, (await p.evaluate(() => document.body.innerText + '\nLS=' + JSON.stringify(localStorage)).catch(e => String(e))).slice(0, 2500));
    throw e;
  }
}

async function steps(type, ctx) {
  const name = `QA ${type.name()}`;
  const browser = await type.launch();
  const errors = [], pages = ctx.pages;
  const open = async () => {
    const ctx = await browser.newContext();
    const p = await ctx.newPage();
    p.on('pageerror', e => errors.push(`${type.name()}: ${e.message}`));
    p.on('dialog', d => d.accept());
    p.on('console', m => m.type() === 'error' && console.log(`[${type.name()} console]`, m.text()));
    pages.push(p);
    return p;
  };
  const log = (...a) => console.log(`[${type.name()}]`, ...a);

  // ── Panel: sign in, create a tournament ──
  const panel = await open();
  await panel.goto(`${BASE}/club.html`);
  await panel.fill('#lg-email', SUPER.email);
  await panel.fill('#lg-pw', SUPER.password);
  let t0 = Date.now();
  await panel.click('#lg-btn');
  await panel.waitForSelector('#screen-app:not(.h)');
  await panel.waitForFunction(() => document.getElementById('club-name')?.textContent === 'מנטור');
  log('panel sign-in', Date.now() - t0, 'ms');
  await panel.waitForSelector('#push-card :text("התראות")');
  await panel.click('#tab-system');
  await panel.waitForSelector('#mgr-status .mgr-row :text("super@test.co")');
  await panel.click('#tab-club');
  await panel.fill('#nt-name', name);
  await panel.selectOption('#nt-branch', 'tlv');
  await panel.fill('#nt-date', '2027-03-01');
  await panel.fill('#nt-cats .cat-name >> nth=0', 'A');
  await panel.fill('#nt-cats .cat-max >> nth=0', '8');
  await panel.click('button:has-text("יצירה")');
  await panel.waitForSelector(`#t-list :text("${name}")`);
  const tId = (await until(async () => (await adb.collection('tournaments').where('meta.name', '==', name).get()).docs[0], 'tournament doc')).id;
  await adb.doc(`tournaments/${tId}`).update({ 'meta.price': '100', 'meta.paymentLink': 'https://pay.example/x',
    'meta.rules': '- ההגעה עד 8:30\n- ביטול עד 48 שעות', 'meta.regNote': 'נתראה בחוף' });
  log('created', tId);

  // ── Public list: no ?club= opens the only club; / goes to the list ──
  const pub = await open();
  await pub.goto(`${BASE}/`);
  await pub.waitForURL(/tournaments\.html\?club=mentor/);
  await pub.waitForSelector(`#list :text("${name}")`);

  // ── Player registers ──
  const player = await open();
  await player.goto(`${BASE}/index.html?t=${tId}`);
  await player.fill('#frm-p1', 'דנה');
  await player.fill('#frm-p2', 'רון');
  await player.fill('#frm-phone', '0541112222');
  await player.fill('#frm-email', 'p@test.co');
  await player.fill('#frm-email2', 'q@test.co');
  // About each player's level
  await player.click('#frm-level .lv-card >> nth=0 >> .lv-chip >> nth=0');
  await player.selectOption('#frm-level .lv-card >> nth=0 >> select', 'C');
  await player.click('#frm-level .lv-card >> nth=1 >> .lv-chip >> nth=2');
  await player.selectOption('#frm-level .lv-card >> nth=1 >> select', 'D');
  await player.fill('#frm-level .lv-card >> nth=1 >> textarea', 'משחק שנה בחוף');
  if (await player.locator('#frm-cat-wrap .cat-pill >> nth=0').isVisible()) await player.click('#frm-cat-wrap .cat-pill >> nth=0');
  // Rules exist → must be accepted; the old club note is no longer shown.
  await player.waitForSelector('#reg-rules summary:has-text("תקנון")');
  if (await player.locator('#reg-note').isVisible()) throw new Error('club note still shown');
  await player.click('#frm-submit');
  await player.waitForSelector('#frm-rules-err:not(.h)');
  await player.check('#frm-rules');
  await player.click('#frm-submit');
  await player.waitForSelector('#reg-receipt :text("ספאם")');
  const regId = (await until(async () => (await adb.collection(`tournaments/${tId}/registrations`).get()).docs[0], 'registration')).id;
  await until(async () => (await mailKinds(tId)).includes('received'), 'received mail');

  // ── Manager on the tournament page: sign in, approve ──
  const mgr = await open();
  await mgr.goto(`${BASE}/index.html?t=${tId}`);
  await mgr.click('#abtn');
  await mgr.fill('#pw-email', SUPER.email);
  await mgr.fill('#pw-inp', SUPER.password);
  t0 = Date.now();
  await mgr.click('#pw-ok');
  await mgr.waitForSelector('#tab-registrations:not(.h), #pw-err:not(.h)');
  if (await mgr.locator('#pw-err:not(.h)').count()) {   // a hiccup: say what it was, try once more
    log('sign-in error:', await mgr.textContent('#pw-err'));
    await mgr.fill('#pw-inp', SUPER.password);
    await mgr.click('#pw-ok');
  }
  await mgr.waitForSelector('#tab-registrations:not(.h)');
  log('tournament sign-in', Date.now() - t0, 'ms');
  await mgr.click('#tab-registrations');
  await mgr.waitForSelector('#page-registrations .lv-line:has-text("משחק שנה בחוף")');
  await mgr.click('#page-registrations button.approve');
  await until(async () => (await adb.doc(`tournaments/${tId}/registrations/${regId}`).get()).data().status === 'approved', 'approved');
  await until(async () => (await mailKinds(tId)).includes('approved'), 'approved mail');

  // ── Player uploads the payment screenshot ──
  await player.reload();
  await player.setInputFiles('input[type=file][onchange^="uploadReceipt"]', { name: 'pay.png', mimeType: 'image/png', buffer: PNG });
  await until(async () => (await adb.doc(`tournaments/${tId}/registrations/${regId}`).get()).data().receiptAt1, 'receiptAt1');

  // ── Player 2 opens the personal mail link on another device and uploads their own ──
  const key = (await adb.doc(`tournaments/${tId}/registrations/${regId}/private/contact`).get()).data().key;
  const p2 = await open();
  await p2.goto(`${BASE}/index.html?t=${tId}&my=${regId}&k=${key}&p=2#register`);
  await p2.waitForSelector('.d-pay-player.me');
  await p2.setInputFiles('.d-pay-player.me input[type=file]', { name: 'pay2.png', mimeType: 'image/png', buffer: PNG });
  await until(async () => (await adb.doc(`tournaments/${tId}/registrations/${regId}`).get()).data().receiptAt2, 'receiptAt2');

  // ── Manager views it in-page and marks paid ──
  await mgr.click('button:has-text("צפייה") >> nth=0');
  await mgr.waitForSelector('body > div img[src^="data:image/jpeg"]');
  await mgr.click('body > div img[src^="data:image/jpeg"]');
  // Each player pays for themself: one tick tells that player; both make the pair paid.
  await mgr.check('.d-pay-players .d-paid-toggle input >> nth=0');
  await until(async () => (await mailKinds(tId)).includes('paidOne'), 'paidOne mail');
  assert.equal((await adb.doc(`tournaments/${tId}/registrations/${regId}`).get()).data().paid, false);
  await mgr.check('.d-pay-players .d-paid-toggle input >> nth=1');
  await until(async () => (await adb.doc(`tournaments/${tId}/registrations/${regId}`).get()).data().paid === true, 'paid');
  await until(async () => (await mailKinds(tId)).filter(k => k === 'paid').length === 2, 'paid mail to both');

  // ── A full category: the next pair goes to the waitlist; the manager can reject ──
  const tRef0 = adb.doc(`tournaments/${tId}`);
  const cats0 = (await tRef0.get()).data().categories;
  await tRef0.update({ categories: cats0.map((c, i) => i ? c : { ...c, cfg: { ...c.cfg, maxPairs: 1 } }) });
  const p3 = await open();
  await p3.goto(`${BASE}/index.html?t=${tId}`);
  for (const [f, v] of [['#frm-p1', 'עוז'], ['#frm-p2', 'טל'], ['#frm-phone', '0541113333'], ['#frm-email', 'o@test.co'], ['#frm-email2', 't@test.co']]) await p3.fill(f, v);
  for (const n of [0, 1]) { await p3.click(`#frm-level .lv-card >> nth=${n} >> .lv-chip >> nth=0`); await p3.selectOption(`#frm-level .lv-card >> nth=${n} >> select`, 'B'); }
  await p3.check('#frm-rules');
  await p3.click('#frm-submit');
  const wl = await until(async () => (await tRef0.collection('registrations').where('p1', '==', 'עוז').get()).docs[0], 'waitlist reg');
  assert.equal(wl.data().status, 'waitlist');
  await mgr.click('#page-registrations .reg-row:has-text("עוז") button[onclick*="\'rejected\'"]');
  await until(async () => (await wl.ref.get()).data().status === 'rejected', 'rejected');
  await until(async () => (await mailKinds(tId)).includes('rejected'), 'rejected mail');
  await tRef0.update({ categories: cats0 });

  // ── Settings: a usual points target fills switches and minutes ──
  await mgr.click('#tab-settings');
  const pts = mgr.locator('#page-settings input[list="score-presets"] >> nth=0');
  await pts.fill('15');
  await pts.dispatchEvent('change');
  await until(async () => /"change":5/.test(JSON.stringify((await tRef0.get()).data().categories)) && /"dur":15/.test(JSON.stringify((await tRef0.get()).data().categories)), 'preset 15 → 5 / 15');

  // ── Tournament day: build pools from approved pairs, start, enter a score ──
  const tRef = adb.doc(`tournaments/${tId}`);
  const catId = (await tRef.get()).data().categories[0].id;
  for (const [a, b] of [['אבי', 'בני'], ['גיל', 'דן'], ['הדר', 'ורד']])
    await tRef.collection('registrations').add({ p1: a, p2: b, category: catId, status: 'approved', paid: true, createdAt: new Date() });
  await mgr.click('#tab-build');
  await mgr.waitForSelector('#page-build :text("ורד")');
  await mgr.click('#page-build .build-btn >> nth=0');
  if (await mgr.locator('#confirm-modal:not(.h)').count()) await mgr.click('#confirm-ok');
  await until(async () => (await tRef.get()).data().meta.phase === 'built', 'built');
  await mgr.waitForSelector('#page-standings.on');   // the app jumps here once the build is saved
  await mgr.click('#tab-build');
  await mgr.click('#page-build button:has-text("התחלת הטורניר")');
  await mgr.click('#start-modal button[onclick="confirmStartTournament()"]');
  await until(async () => (await tRef.get()).data().meta.phase === 'tournament', 'tournament phase');
  await mgr.click('#tab-schedule');
  await mgr.fill('#page-schedule input.si >> nth=0', '15');   // the preset above made games to 15
  await mgr.fill('#page-schedule input.si >> nth=1', '10');
  await mgr.locator('#page-schedule input.si >> nth=1').dispatchEvent('change');
  await until(async () => /"sa":"?15"?/.test(JSON.stringify((await tRef.get()).data().state)), 'score saved');
  await mgr.click('#tab-standings');


  // ── Panel: hide a past category, remove and purge the tournament ──
  await panel.reload();
  await panel.waitForSelector('#screen-app:not(.h)');
  await panel.click('#tab-club');
  await panel.waitForSelector('#cat-quick .chip-x');
  await panel.click('#cat-quick .chip-x');
  await until(async () => (await adb.doc('clubs/mentor').get()).data().hiddenCats?.includes('A'), 'hiddenCats');
  await panel.click(`#t-list .card:has-text("${name}") button:has-text("הסרה")`);
  await panel.waitForSelector('#t-list details summary');
  await panel.click('#t-list details summary');
  await panel.click(`#t-list details .card:has-text("${name}") button:has-text("מחיקה לצמיתות")`);
  await until(async () => !(await adb.doc(`tournaments/${tId}`).get()).exists, 'purged');
  await adb.doc('clubs/mentor').update({ hiddenCats: [] });

  await browser.close();
  return errors;
}

let failed = false;
for (const type of [chromium, webkit]) {
  try {
    const errors = await flow(type);
    assert.deepEqual(errors, [], 'page errors');
    console.log(`✔ ${type.name()} flow passed`);
  } catch (e) { failed = true; console.error(`✖ ${type.name()} flow failed:`, e); }
}
server.close();
process.exit(failed ? 1 : 0);
