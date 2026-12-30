// club.html — club / branch managers and the super-admin, for SECURE tournaments only.
// Sign-in is Firebase Auth (email + password); every write is checked by firestore.rules
// against the custom claims set by the inviteManager Cloud Function.
import { mountNav } from './nav.js?v=5';
import { fbApp, db, EMU, escH as esc, doc, getDoc, setDoc, updateDoc, serverTimestamp, applyTheme, applyBrandFonts } from './common.js?v=79';
import { collection, getDocs, query, where, getCountFromServer, arrayUnion } from 'https://www.gstatic.com/firebasejs/10.12.5/firebase-firestore.js';
import { initializeAuth, connectAuthEmulator, onAuthStateChanged, signInWithEmailAndPassword, sendPasswordResetEmail, signOut, indexedDBLocalPersistence, browserLocalPersistence }
  from 'https://www.gstatic.com/firebasejs/10.12.5/firebase-auth.js';
import { setAppIcon, canInstall, install } from './appicon.js?v=1';
import { getFunctions, httpsCallable, connectFunctionsEmulator } from 'https://www.gstatic.com/firebasejs/10.12.5/firebase-functions.js';

// Stays signed in on this device until יציאה. Set at creation: setPersistence() at click time took ~10s in Safari.
const auth = initializeAuth(fbApp, { persistence: [indexedDBLocalPersistence, browserLocalPersistence] });
if (EMU) connectAuthEmulator(auth, 'http://localhost:9099', { disableWarnings: true });
const fns = getFunctions(fbApp, 'europe-west1');
if (EMU) connectFunctionsEmulator(fns, 'localhost', 5001);
const inviteManager = httpsCallable(fns, 'inviteManager');
const deleteTournamentFn = httpsCallable(fns, 'deleteTournament');
const fnCall = (name, data) => httpsCallable(fns, name)(data);

// ── Phone notifications: the panel installed on the home screen gets a push on each new registration
// and each payment screenshot. iPhone allows it only from the home-screen app (iOS 16.4+).
const isIOS = /iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const standalone = matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
const pushReady = 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
async function renderPush() {
  const box = $('push-card');
  if (!box) return;
  let on = false;
  if (pushReady) try { on = !!(await (await navigator.serviceWorker.getRegistration('/'))?.pushManager.getSubscription()); } catch (_) {}
  box.innerHTML = on
    ? `<div><b>התראות פעילות במכשיר הזה</b><div class="muted">תקבלו התראה על כל הרשמה חדשה ועל כל אישור תשלום שמועלה.</div></div>
       <button class="mini" onclick="pushOff()">כיבוי</button>`
    : isIOS && !standalone
      ? `<div><b>התראות לאייפון</b><div class="muted">כדי לקבל התראות: לחצו על כפתור השיתוף (הריבוע עם החץ) ← "הוספה למסך הבית", ופתחו את הפאנל מהאייקון החדש.</div></div>`
      : pushReady
        ? `<div><b>התראות לטלפון</b><div class="muted">התראה על כל הרשמה חדשה ועל כל אישור תשלום שמועלה.</div></div>
           <button class="submit-btn" style="width:auto;padding:10px 18px" onclick="pushOn()">הפעלת התראות</button>`
        : `<div class="muted">הדפדפן הזה לא תומך בהתראות.</div>`;
  box.innerHTML += `<div style="display:flex;gap:8px;flex-wrap:wrap">
    ${canInstall() && !standalone ? '<button class="mini" onclick="installApp()">התקנה</button>' : ''}
    <button class="mini" onclick="shareApp()">שיתוף האפליקציה</button></div>`;
}
addEventListener('installable', () => renderPush());
// Super-admin: who installed the app, has notifications on, last seen.
async function loadMgrStatus() {
  const box = $('mgr-status');
  try {
    const { managers } = (await httpsCallable(fns, 'managersStatus')()).data;
    const when = ms => !ms ? 'לא נכנס/ה' : new Intl.DateTimeFormat('he-IL', { day: 'numeric', month: 'numeric', hour: '2-digit', minute: '2-digit' }).format(ms);
    const cName = id => clubs.find(c => c.id === id)?.name || id;
    const role = m => m.role === 'super' ? 'מנהל מערכת' : m.role === 'owner' ? `בעל מועדון · ${cName(m.club)}` : m.role === 'branch' ? `מנהל סניף · ${cName(m.club)} · ${m.club !== clubId ? `סניף ${m.branch}` : branches.find(b => b.id === m.branch) ? `סניף ${branches.find(b => b.id === m.branch).name}` : `⚠️ סניף לא מזוהה (${m.branch})`}` : 'מנהל טורניר';
    managers.sort((a, b) => b.lastSeen - a.lastSeen);
    box.innerHTML = managers.length ? managers.map(m => `<div class="mgr-row">
      <div><b dir="ltr">${esc(m.email)}</b><div class="muted">${esc(role(m))}</div></div>
      <div class="mgr-flags">
        <span class="flag${m.installed ? ' on' : ''}">${m.installed ? 'התקין' : 'לא התקין'}</span>
        <span class="flag${m.push ? ' on' : ''}">${m.push ? `התראות${m.push > 1 ? ` (${m.push} מכשירים)` : ''}` : 'בלי התראות'}</span>
        <span class="muted">כניסה אחרונה: ${when(m.lastSeen)}</span>
        <label class="flag" title="צבע אישי (רק הוא/היא רואה)" style="display:inline-flex;gap:4px;align-items:center;cursor:pointer">צבע
          <input type="color" value="${esc(m.accent || '#e5ce0d')}" style="width:22px;height:18px;border:0;padding:0;background:none" onchange="setAccent('${esc(m.uid)}',this.value)"/></label>
        ${m.accent ? `<button class="mini" style="min-height:26px;padding:0 8px" onclick="setAccent('${esc(m.uid)}','')">צבע רגיל</button>` : ''}
      </div></div>`).join('') : '<p class="muted">אין עדיין מנהלים.</p>';
  } catch (e) { box.innerHTML = '<p class="muted">לא הצלחנו לטעון.</p>'; }
}
async function setAccent(uid, color) {
  try { await httpsCallable(fns, 'setAccent')({ uid, color }); toast(color ? 'הצבע האישי נשמר' : 'חזר לצבע הרגיל'); loadMgrStatus(); }
  catch (_) { toast('השמירה נכשלה'); }
}
async function installApp() { if (await install()) toast('האפליקציה הותקנה'); renderPush(); }
// A link that walks another manager through installing (logo of this club on the page and the icon).
async function shareApp() {
  const url = `${location.origin}/install.html${clubId ? `?club=${encodeURIComponent(clubId)}` : ''}`;
  try {
    if (navigator.share) await navigator.share({ title: 'אפליקציית הטורנירים', text: 'להתקנת אפליקציית ניהול הטורנירים:', url });
    else { await navigator.clipboard.writeText(url); toast('הקישור להתקנה הועתק'); }
  } catch (_) {}
}
async function pushOn() {
  try {
    if (await Notification.requestPermission() !== 'granted') return toast('ההתראות נחסמו. אפשר לאשר אותן בהגדרות הטלפון.');
    const reg = await navigator.serviceWorker.register('/sw.js');
    await navigator.serviceWorker.ready;
    const { key } = (await httpsCallable(fns, 'pushKey')()).data;
    if (!key) return toast('ההתראות עוד לא הוגדרו בשרת.');
    const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
    await httpsCallable(fns, 'savePushSub')({ sub: sub.toJSON() });
    toast('ההתראות הופעלו ');
  } catch (e) { toast('לא הצלחנו להפעיל התראות'); }
  renderPush();
}
async function pushOff() {
  try {
    const sub = await (await navigator.serviceWorker.getRegistration('/'))?.pushManager.getSubscription();
    if (sub) { await httpsCallable(fns, 'deletePushSub')({ endpoint: sub.endpoint }).catch(() => {}); await sub.unsubscribe(); }
  } catch (_) {}
  renderPush();
}
const $ = id => document.getElementById(id);
// club.html?debug: show how long each loading step takes.
const DEBUG = new URLSearchParams(location.search).has('debug');
let t0 = performance.now();
const mark = label => {
  if (!DEBUG) return;
  let box = $('dbg');
  if (!box) { box = Object.assign(document.createElement('pre'), { id: 'dbg' }); box.style.cssText = 'position:fixed;bottom:8px;left:8px;z-index:9999;background:#000;color:#0f0;padding:8px;font:12px monospace;direction:ltr;text-align:left'; document.body.appendChild(box); }
  box.textContent += `${((performance.now() - t0) / 1000).toFixed(2)}s  ${label}\n`;
};
let claims = {}, clubId = '', clubs = [], branches = [], brand = {}, club = {}, pastCats = [];
const logoData = {};   // form prefix → uploaded logo (data URL)

// Club look: brand = { primary, secondary, logo, fonts } on clubs/{id}. New tournaments copy it.
// A personal accent the super-admin set for this manager only (users/{uid}.accent); replaces the club's main color for them.
let myAccent = '';
try { myAccent = localStorage.getItem('myAccent') || ''; } catch (_) {}   // no yellow flash before sign-in resolves
if (myAccent) applyTheme(myAccent, '#000000', {});
function applyBrand(b = {}) {
  brand = b;
  if (b.primary || myAccent) applyTheme(myAccent || b.primary, b.secondary, { hasLogo: !!b.logo, neutralText: b.neutralText });
  for (const id of ['lg-logo', 'top-logo']) {
    $(id).classList.toggle('h', !b.logo);
    if (b.logo) $(id).src = b.logo;
  }
  applyBrandFonts(b.fonts);
  if (b.logo) setAppIcon(b.logo);
}

// Home-screen icon and install button: appicon.js
const brandParam = new URLSearchParams(location.search).get('club');
if (brandParam) getDoc(doc(db, 'clubs', brandParam)).then(s => applyBrand(s.data()?.brand), () => {});

const KO_STAGES = ['pool', 'r16', 'qf', 'sf', 'third', 'final'];
const DEF_CAT_CFG = {
  courts: 4, numGroups: 4, advPerGroup: 2, gameDur: 25, breakDur: 0, startTime: '07:00',
  pointsToWin: 21, sets: 1, pointsThirdSet: 15,
  koRules: Object.fromEntries(KO_STAGES.map(k => [k, { pts: 21, change: 7, dur: 25 }]))
};
const STATUS = { pending: 'ממתין לאישור', approved: 'מאושר', rejected: 'נדחה', archived: 'הוסר' };
const ROLE = { super: 'מנהל מערכת', owner: 'בעל מועדון', branch: 'מנהל סניף' };

function toast(msg) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.remove('h');
  clearTimeout(toast.t);
  toast.t = setTimeout(() => el.classList.add('h'), 3500);
}
const showErr = (id, msg) => { $(id).textContent = msg; $(id).classList.toggle('h', !msg); };
// Ids are made from the Hebrew name (transliterated), so nobody has to type one.
const HE = { א: 'a', ב: 'b', ג: 'g', ד: 'd', ה: 'h', ו: 'v', ז: 'z', ח: 'h', ט: 't', י: 'y', כ: 'k', ך: 'k', ל: 'l', מ: 'm', ם: 'm',
  נ: 'n', ן: 'n', ס: 's', ע: 'a', פ: 'p', ף: 'p', צ: 'tz', ץ: 'tz', ק: 'k', ר: 'r', ש: 'sh', ת: 't' };
const slug = s => [...s.toLowerCase().trim()].map(c => HE[c] ?? c).join('').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40);
const freeId = (base, taken) => { base = base || 'x' + Math.random().toString(36).slice(2, 6); let id = base, n = 2; while (taken(id)) id = `${base}-${n++}`; return id; };
const SPORTS = { footvolley: 'פוצ\'יוולי', volleyball: 'כדורעף חופים' };
const tLink = id => new URL(`index.html?t=${encodeURIComponent(id)}`, location.href).href;

// ── Auth ─────────────────────────────────────────────────────
async function login() {
  showErr('lg-err', '');
  const btn = $('lg-btn');
  btn.disabled = true; btn.textContent = 'נכנסים…';
  t0 = performance.now(); mark('click');
  try {
    await signInWithEmailAndPassword(auth, $('lg-email').value.trim(), $('lg-pw').value);
    mark('signed in');
  }
  catch (e) { showErr('lg-err', e.code === 'auth/too-many-requests' ? 'יותר מדי ניסיונות. נסו שוב מאוחר יותר.'
    : ['auth/invalid-credential', 'auth/wrong-password', 'auth/user-not-found', 'auth/invalid-email', 'auth/invalid-login-credentials'].includes(e.code) ? 'מייל או סיסמה שגויים.' : 'הכניסה לא הצליחה. בדקו את החיבור לאינטרנט ונסו שוב.'); }
  finally { btn.disabled = false; btn.textContent = 'כניסה'; }
}
async function resetPw() {
  const email = $('lg-email').value.trim();
  if (!email) return showErr('lg-err', 'הזינו מייל ואז לחצו שוב.');
  await sendPasswordResetEmail(auth, email).catch(() => {});
  showErr('lg-err', 'אם המייל רשום, נשלח אליו קישור לאיפוס סיסמה.');
}
const logout = () => { clearTimeout(pendingTimer); return signOut(auth); };
// Back to the app after a while: refresh the club's tournament list.
document.addEventListener('visibilitychange', () => {
  if (document.hidden || !auth.currentUser) return;
  if (clubId) loadTournaments();
  if (claims.role === 'super') loadPending().catch(() => {});
});

onAuthStateChanged(auth, async u => {
  mark('auth state');
  claims = u ? (await u.getIdTokenResult()).claims : {};
  if (u && !claims.role) claims = (await u.getIdTokenResult(true)).claims;
  mark('claims');
  const staff = !!ROLE[claims.role];
  try { staff ? localStorage.setItem('panelSignedIn', '1') : localStorage.removeItem('panelSignedIn'); } catch (_) {}
  $('screen-boot').classList.add('h');
  $('screen-login').classList.toggle('h', staff);
  $('screen-app').classList.toggle('h', !staff);
  if (u && !staff) showErr('lg-err', 'לחשבון הזה אין הרשאת ניהול. בקשו הזמנה ממנהל המועדון.');
  if (!staff) { try { localStorage.removeItem('myAccent'); } catch (_) {} return; }
  $('who').textContent = `${u.email} · ${ROLE[claims.role]}`;
  try { myAccent = (await getDoc(doc(db, 'users', u.uid))).data()?.accent || ''; } catch (_) { myAccent = ''; }
  try { myAccent ? localStorage.setItem('myAccent', myAccent) : localStorage.removeItem('myAccent'); } catch (_) {}
  applyBrand(brand);   // personal accent on, or back to the club color
  renderPush();
  const seen = httpsCallable(fns, 'appSeen')({ standalone }).catch(() => {});
  if (claims.role === 'super') seen.then(loadMgrStatus);   // after this visit is recorded
  const sup = claims.role === 'super';
  $('tabs').classList.toggle('h', !sup);
  $('club-pick-box').classList.toggle('h', !sup);
  $('edit-club-btn').classList.toggle('h', !sup);
  if (!sup) return openClub(claims.club);
  $('nc-form').innerHTML = clubForm('nc');
  await loadSuper();
});

// Two separate areas for the super-admin: the club being managed, and the system (approvals, new clubs).
function showTab(tab) {
  for (const k of ['club', 'system']) {
    $('tab-' + k).classList.toggle('on', k === tab);
    $('tab-' + k).setAttribute('aria-selected', k === tab);
    $('sec-' + k).classList.toggle('h', k !== tab);
  }
}

// ── Club look form (new club / edit club) ────────────────────
function clubForm(p, c = {}) {
  const b = c.brand || {};
  logoData[p] = b.logo || '';
  return `<div class="grid">
    <div><label for="${p}-name">שם המועדון</label><input class="form-input" id="${p}-name" value="${esc(c.name || '')}"/></div>
    <div><label for="${p}-sport">ענף</label><select class="form-input" id="${p}-sport">
      ${Object.entries(SPORTS).map(([k, v]) => `<option value="${k}" ${(c.sport || 'footvolley') === k ? 'selected' : ''}>${v}</option>`).join('')}</select></div>
    <div><label for="${p}-primary">צבע ראשי</label><input class="form-input" id="${p}-primary" type="color" value="${esc(b.primary || '#e5ce0d')}"/></div>
    <div><label for="${p}-secondary">צבע משני</label><input class="form-input" id="${p}-secondary" type="color" value="${esc(b.secondary || '#000000')}"/></div>
    <div><label>לוגו</label><div class="logo-row">
      <img id="${p}-logo-prev" class="logo-prev${b.logo ? '' : ' h'}" src="${esc(b.logo || '')}" alt=""/>
      <label class="mini" style="margin:0;font-weight:400">${b.logo ? 'החלפת לוגו' : 'העלאת לוגו'}
        <input class="h" id="${p}-logo" type="file" accept="image/png,image/jpeg,image/svg+xml,image/webp" onchange="pickLogo('${p}',this.files[0])"/></label></div></div>
    <div><label for="${p}-fonts">פונטים (Google Fonts)</label><input class="form-input" id="${p}-fonts" dir="ltr" placeholder="Poppins, Heebo" value="${esc((b.fonts || []).join(', '))}"/></div>
  </div>`;
}

// A logo file becomes a small data URL stored on the club (no file hosting needed).
async function pickLogo(p, file) {
  if (!file) return;
  let url;
  if (file.type === 'image/svg+xml') {
    if (file.size > 75000) return toast('קובץ ה-SVG גדול מדי. נסו PNG.');
    url = await new Promise(r => { const fr = new FileReader(); fr.onload = () => r(fr.result); fr.readAsDataURL(file); });
  } else {
    const img = await createImageBitmap(file).catch(() => null);
    if (!img) return toast('לא הצלחנו לקרוא את התמונה');
    const k = Math.min(1, 320 / Math.max(img.width, img.height));
    const cv = Object.assign(document.createElement('canvas'), { width: Math.round(img.width * k), height: Math.round(img.height * k) });
    cv.getContext('2d').drawImage(img, 0, 0, cv.width, cv.height);
    url = cv.toDataURL('image/png');
    if (url.length > 100000) url = cv.toDataURL('image/webp', 0.85);
    if (url.length > 100000) return toast('התמונה גדולה מדי');
  }
  logoData[p] = url;
  $(p + '-logo-prev').src = url;
  $(p + '-logo-prev').classList.remove('h');
}

function readClubForm(p) {
  const secondary = $(p + '-secondary').value;
  return {
    name: $(p + '-name').value.trim(), sport: $(p + '-sport').value,
    brand: { primary: $(p + '-primary').value, secondary, logo: logoData[p] || '',
      fonts: $(p + '-fonts').value.split(',').map(f => f.trim()).filter(Boolean),
      neutralText: /^#[0-3][0-9a-f][0-3][0-9a-f][0-3][0-9a-f]$/i.test(secondary) }
  };
}

// ── Super: approvals + clubs ─────────────────────────────────
async function loadSuper() {
  clubs = (await getDocs(collection(db, 'clubs'))).docs.map(d => ({ id: d.id, ...d.data() }));
  mark('clubs');
  $('club-pick').innerHTML = clubs.map(c => `<option value="${esc(c.id)}">${esc(c.name)}</option>`).join('');
  loadPending().catch(() => {});
  let last = ''; try { last = localStorage.getItem('club') || ''; } catch (_) {}
  const has = id => clubs.some(c => c.id === id);
  const want = [clubId, brandParam, last, 'mentor'].find(has) || clubs[0]?.id;
  // Pick the tab before the club loads, so a tap on another tab meanwhile isn't undone.
  showTab(clubs.length ? 'club' : 'system');
  if (want) await openClub(want);
}

// Fresh on sign-in, whenever the app comes back to the foreground, and every minute while open.
// (Not a live listener: with long polling the Firestore SDK hit an internal assertion.)
let pendingTimer = null;
async function loadPending() {
  const snap = await getDocs(query(collection(db, 'tournaments'), where('approval', '==', 'pending')));
  renderPending(snap.docs.map(d => ({ id: d.id, ...d.data() })).filter(t => t.secure === true));
  clearTimeout(pendingTimer);
  pendingTimer = setTimeout(() => { if (!document.hidden && claims.role === 'super') loadPending().catch(() => {}); }, 60000);
}
function renderPending(rows) {
  const cName = id => clubs.find(c => c.id === id)?.name || id;
  $('pending-count').textContent = rows.length;
  $('pending-count').classList.toggle('h', !rows.length);
  $('pending-list').innerHTML = rows.length ? rows.map(t => `<div class="card">
      <div><strong>${esc(t.meta?.name)}</strong> <span class="muted">${esc(cName(t.clubId))} · ${esc(t.meta?.venue || t.branchId)} · ${esc(t.meta?.eventDate || '')}</span></div>
      <div class="btns">
        <a class="mini" href="${esc(tLink(t.id))}" target="_blank" rel="noopener">צפייה</a>
        <button class="mini ok" onclick="setApproval('${esc(t.id)}','approved')">אישור</button>
        <button class="mini" onclick="setApproval('${esc(t.id)}','rejected')">דחייה</button>
      </div></div>`).join('')
    : '<p class="muted">אין טורנירים שממתינים לאישור.</p>';
}

// Hidden from players and closed to registration; can be brought back (החזרה).
async function removeTournament(id) {
  const name = tRows.find(t => t.id === id).meta?.name || '';
  if (!confirm(`להסיר את "${name}"? הוא ייעלם מדף השחקנים וההרשמה אליו תיסגר. אפשר להחזיר אותו אחר כך.`)) return;
  await setApproval(id, 'archived');
}

async function setApproval(id, approval) {
  try {
    await updateDoc(doc(db, 'tournaments', id), { approval, reviewedAt: serverTimestamp() });
    toast({ approved: 'הטורניר פורסם', rejected: 'הטורניר נדחה', archived: 'הטורניר הוסר' }[approval]);
    if (claims.role === 'super') loadPending().catch(() => {});
    if (clubId) await loadTournaments();
  } catch (e) { toast('הפעולה נכשלה'); }
}

async function createClub() {
  const c = readClubForm('nc');
  if (!c.name) return showErr('nc-err', 'נדרש שם למועדון.');
  const id = freeId(slug(c.name), x => clubs.some(k => k.id === x));
  try {
    await setDoc(doc(db, 'clubs', id), c);
    showErr('nc-err', '');
    $('nc-form').innerHTML = clubForm('nc');
    clubId = id;
    await loadSuper();
    toast('המועדון נוצר');
  } catch (e) { showErr('nc-err', 'יצירת המועדון נכשלה.'); }
}

function toggleEditClub() {
  const open = $('ec-wrap').classList.toggle('h') === false;
  if (open) $('ec-form').innerHTML = clubForm('ec', club);
}

async function saveClub() {
  const c = readClubForm('ec');
  if (!c.name) return showErr('ec-err', 'נדרש שם למועדון.');
  try {
    await setDoc(doc(db, 'clubs', clubId), c, { merge: true });
    showErr('ec-err', '');
    $('ec-wrap').classList.add('h');
    await loadSuper();
    toast('נשמר');
  } catch (e) { showErr('ec-err', 'השמירה נכשלה.'); }
}

// ── Club: branches, tournaments, managers ───────────────────
// Only the latest openClub may draw: an earlier one still loading would mix two clubs on screen.
let openSeq = 0;
async function openClub(id) {
  const seq = ++openSeq;
  clubId = id;
  mountNav({ active: 'admin', club: id });
  if (claims.role === 'super') try { localStorage.setItem('club', id); } catch (_) {}
  // The club's shape while its data arrives.
  $('club-name').innerHTML = '<span class="sk" style="display:inline-block;width:150px;height:20px;vertical-align:middle"></span>';
  $('branch-list').innerHTML = '<div class="sk" style="height:32px;width:60%;margin-bottom:10px"></div>';
  $('t-list').innerHTML = '<div class="sk sk-card"></div><div class="sk sk-card"></div>';
  const [cs, bsnap] = await Promise.all([getDoc(doc(db, 'clubs', id)), getDocs(collection(db, 'clubs', id, 'branches'))]);
  const data = cs.data() || {};
  mark('club + branches');
  if (seq !== openSeq) return;
  club = data;
  $('club-pick').value = id;
  $('club-name').textContent = club.name || id;
  // Say which club an invite is for: the manager gets access to THIS club only.
  $('invite-box').querySelector('h2').textContent = `${claims.role === 'branch' ? 'הזמנת מנהל לסניף' : 'הזמנת מנהל למועדון'} ${club.name || id}`;
  $('ec-wrap').classList.add('h');
  $('hub-link').href = new URL(`tournaments.html?club=${encodeURIComponent(id)}`, location.href).href;
  applyBrand(club.brand);
  branches = bsnap.docs.map(d => ({ id: d.id, ...d.data() }));
  const mine = claims.role === 'branch' ? branches.filter(b => b.id === claims.branch) : branches;
  const opts = mine.map(b => `<option value="${esc(b.id)}">${esc(b.name)}</option>`).join('');
  $('nt-branch').innerHTML = opts;
  $('inv-branch').innerHTML = opts;
  renderBranches();
  $('branch-add').classList.toggle('h', claims.role === 'branch');
  $('inv-role-wrap').classList.toggle('h', claims.role !== 'super');
  $('nt-note').classList.toggle('h', claims.role === 'super');
  $('sec-club').classList.remove('h');
  loadClubManagers();
  await loadTournaments();
  if (!$('nt-cats').children.length) addCatRow();
}

async function addBranch() {
  const name = $('nb-name').value.trim();
  if (!name) return toast('כתבו שם לסניף');
  if (branches.some(b => b.name === name)) return toast('כבר יש סניף בשם הזה');
  const id = freeId(slug(name), x => branches.some(b => b.id === x));
  try {
    await setDoc(doc(db, 'clubs', clubId, 'branches', id), { name });
    $('nb-name').value = '';
    await openClub(clubId);
  } catch (e) { toast('הוספת הסניף נכשלה'); }
}

const isBoss = () => ['super', 'owner'].includes(claims.role);
function renderBranches(editId) {
  $('branch-list').innerHTML = !branches.length ? '<span class="muted">אין עדיין סניפים.</span>'
    : !isBoss() ? branches.map(b => `<span class="chip">${esc(b.name)}</span>`).join('')
    : branches.map(b => `<div class="line-row">${b.id === editId
      ? `<input class="form-input" id="br-name" aria-label="שם הסניף" value="${esc(b.name)}" onkeydown="if(event.key==='Enter')renameBranch('${esc(b.id)}');if(event.key==='Escape')renderBranches()"/>
         <div class="btns"><button class="mini ok" onclick="renameBranch('${esc(b.id)}')">שמירה</button><button class="mini" onclick="renderBranches()">ביטול</button></div>`
      : `<span>${esc(b.name)}</span>
         <div class="btns"><button class="mini" onclick="renderBranches('${esc(b.id)}')">עריכה</button><button class="mini danger" onclick="deleteBranch('${esc(b.id)}')">מחיקה</button></div>`}</div>`).join('');
  if (editId) $('br-name').select();
}
async function renameBranch(id) {
  const old = branches.find(b => b.id === id).name, name = $('br-name').value.trim();
  if (!name) return toast('כתבו שם לסניף');
  if (name === old) return renderBranches();
  if (branches.some(b => b.id !== id && b.name === name)) return toast('כבר יש סניף בשם הזה');
  try {
    // Tournaments copied the branch name as their venue: fix it there too.
    const ts = (await getDocs(query(collection(db, 'tournaments'), where('clubId', '==', clubId), where('branchId', '==', id)))).docs;
    await updateDoc(doc(db, 'clubs', clubId, 'branches', id), { name });
    await Promise.all(ts.filter(d => d.data().meta?.venue === old).map(d => updateDoc(d.ref, { 'meta.venue': name })));
    toast('שם הסניף עודכן');
  } catch (e) { toast('השמירה נכשלה'); }
  await openClub(clubId);
}
const blocked = (e, what) => toast(e.message === 'has-tournaments' ? `יש טורנירים ב${what}, גם אם הוסרו. קודם מעבירים או מוחקים אותם.`
  : e.message === 'has-managers' ? `יש מנהלים ב${what}. קודם מסירים אותם ברשימת המנהלים.` : 'המחיקה נכשלה');
async function deleteBranch(id) {
  if (!confirm(`למחוק את הסניף "${branches.find(b => b.id === id).name}"?`)) return;
  try { await fnCall('deleteBranch', { clubId, branchId: id }); } catch (e) { return blocked(e, 'סניף'); }
  toast('הסניף נמחק');
  await openClub(clubId);
}
async function deleteClub() {
  if (!confirm(`למחוק את המועדון "${club.name}" עם כל הסניפים שלו? אי אפשר לשחזר.`)) return;
  try { await fnCall('deleteClub', { clubId }); } catch (e) { return blocked(e, 'מועדון'); }
  toast('המועדון נמחק');
  clubId = '';
  await loadSuper();
}

async function loadClubManagers() {
  const box = $('club-mgrs'), forClub = clubId;
  box.classList.toggle('h', !isBoss());
  if (!isBoss()) return;
  try {
    const { managers } = (await fnCall('listClubManagers', { clubId })).data;
    if (forClub !== clubId) return;
    mgrs = managers;
    box.innerHTML = managers.length ? '<h3 class="sub">מנהלים קיימים</h3>' + managers.map(m => `<div class="line-row">
      <div><b dir="ltr">${esc(m.email)}</b><div class="muted">${m.role === 'owner' ? 'בעל מועדון' : `מנהל סניף · ${esc(branches.find(b => b.id === m.branch)?.name || 'סניף לא מזוהה')}`}</div></div>
      ${claims.role === 'super' || m.role === 'branch' ? `<button class="mini danger" onclick="removeManager('${esc(m.uid)}')">הסרה</button>` : ''}</div>`).join('')
      + '<p class="muted">לשינוי תפקיד או סניף: שולחים הזמנה חדשה לאותו מייל.</p>' : '';
  } catch (e) { box.innerHTML = '<p class="muted">לא הצלחנו לטעון את המנהלים.</p>'; }
}
async function removeManager(uid) {
  const { email } = mgrs.find(m => m.uid === uid);
  if (!confirm(`להסיר את ${email}? לא תהיה לו יותר גישה לניהול המועדון.`)) return;
  try { await fnCall('removeManager', { uid }); toast('המנהל הוסר'); } catch (e) { toast('ההסרה נכשלה'); }
  loadClubManagers();
  if (claims.role === 'super') loadMgrStatus();
}

function pickBranch(tId, now) {
  $('mv-' + tId).innerHTML = `<select class="form-input" aria-label="סניף">${branches.map(b => `<option value="${esc(b.id)}"${b.id === now ? ' selected' : ''}>${esc(b.name)}</option>`).join('')}</select>
    <button class="mini ok" onclick="moveTournament('${esc(tId)}',this.previousElementSibling.value)">שמירה</button><button class="mini" onclick="loadTournaments()">ביטול</button>`;
}
async function moveTournament(tId, branchId) {
  try { await fnCall('moveTournament', { tId, branchId }); toast('הסניף עודכן'); } catch (e) { toast('השמירה נכשלה'); }
  await loadTournaments();
}

let tRows = [], mgrs = [];   // buttons carry ids only; names are looked up here
async function loadTournaments() {
  const forClub = clubId;
  const filters = [where('clubId', '==', forClub), ...(claims.role === 'branch' ? [where('branchId', '==', claims.branch)] : [])];
  const rows = (await getDocs(query(collection(db, 'tournaments'), ...filters))).docs
    .map(d => ({ id: d.id, ...d.data() })).filter(t => t.secure === true)
    .sort((a, b) => (b.meta?.eventDate || '').localeCompare(a.meta?.eventDate || ''));
  if (forClub !== clubId) return;
  tRows = rows;
  mark('tournaments');
  const hidden = new Set(club.hiddenCats || []);
  pastCats = [...new Set(rows.flatMap(t => (t.categories || []).map(c => c.name?.trim()).filter(Boolean)))].filter(n => !hidden.has(n));
  $('cat-suggest').innerHTML = pastCats.map(n => `<option value="${esc(n)}"></option>`).join('');
  renderQuickCats();
  const bName = id => branches.find(b => b.id === id)?.name || id;
  const card = t => `<div class="card">
      <div><strong>${esc(t.meta?.name)}</strong>
        <span class="badge ${esc(t.approval)}">${STATUS[t.approval] || ''}</span>
        <div class="muted">${esc(bName(t.branchId))} · ${esc(t.meta?.eventDate || 'ללא תאריך')} · <span data-count="${esc(t.id)}">…</span> הרשמות</div></div>
      <div class="btns">
        <a class="mini ok" href="${esc(tLink(t.id))}" target="_blank" rel="noopener">ניהול</a>
        <button class="mini" onclick="copyText('${esc(tLink(t.id))}')">העתקת קישור</button>
        ${claims.role !== 'super' ? '' : t.approval === 'archived'
          ? `<button class="mini" onclick="setApproval('${esc(t.id)}','approved')">החזרה</button>
             <button class="mini danger" onclick="purgeTournament('${esc(t.id)}')">מחיקה לצמיתות</button>`
          : `<button class="mini" onclick="removeTournament('${esc(t.id)}')">הסרה</button>`}
        ${isBoss() && branches.length > 1 ? `<button class="mini" onclick="pickBranch('${esc(t.id)}','${esc(t.branchId)}')">שינוי סניף</button>` : ''}
      </div><div class="inline mv" id="mv-${esc(t.id)}"></div></div>`;
  // Removed tournaments stay out of the way, folded at the bottom.
  const live = rows.filter(t => t.approval !== 'archived'), gone = rows.filter(t => t.approval === 'archived');
  $('t-list').innerHTML = (live.map(card).join('') || '<p class="muted">אין עדיין טורנירים.</p>')
    + (gone.length ? `<details style="margin-top:12px"><summary class="muted" style="cursor:pointer">טורנירים שהוסרו (${gone.length})</summary>${gone.map(card).join('')}</details>` : '');
  // Counts fill in after the list is already on screen.
  rows.forEach(t => getCountFromServer(collection(db, 'tournaments', t.id, 'registrations'))
    .then(c => c.data().count, () => '?')
    .then(n => { const el = document.querySelector(`[data-count="${CSS.escape(t.id)}"]`); if (el) el.textContent = n; }));
}

// ── New tournament: one row per category (name + max pairs) ──
function addCatRow(name = '') {
  const row = document.createElement('div');
  row.className = 'cat-row';
  row.innerHTML = `<input class="form-input cat-name" list="cat-suggest" placeholder="שם הקטגוריה" aria-label="שם הקטגוריה" value="${esc(name)}" oninput="renderQuickCats()"/>
    <input class="form-input cat-max" type="number" inputmode="numeric" min="0" placeholder="ללא הגבלה" aria-label="מקסימום זוגות"/>
    <button class="mini" aria-label="הסרה" onclick="this.parentElement.remove();renderQuickCats()">✕</button>`;
  $('nt-cats').appendChild(row);
  if (!name) row.querySelector('.cat-name').focus();
  renderQuickCats();
}
const catRows = () => [...$('nt-cats').querySelectorAll('.cat-row')];
function renderQuickCats() {
  const used = new Set(catRows().map(r => r.querySelector('.cat-name').value.trim()));
  const left = pastCats.filter(n => !used.has(n));
  $('cat-quick').innerHTML = left.length ? '<span class="muted">מטורנירים קודמים: </span>' +
    left.map(n => `<span class="chip"><button type="button" class="chip-txt" onclick="quickCat(this.textContent)">${esc(n)}</button><button type="button" class="chip-x" title="הסרה מההיסטוריה" aria-label="הסרת ${esc(n)} מההיסטוריה" onclick="hideCat(this.previousElementSibling.textContent)">×</button></span>`).join('') : '';
}
// A past category name the club no longer wants suggested.
async function hideCat(name) {
  try {
    await updateDoc(doc(db, 'clubs', clubId), { hiddenCats: arrayUnion(name) });
    club.hiddenCats = [...(club.hiddenCats || []), name];
    pastCats = pastCats.filter(n => n !== name);
    $('cat-suggest').innerHTML = pastCats.map(n => `<option value="${esc(n)}"></option>`).join('');
    renderQuickCats();
  } catch (e) { toast('ההסרה נכשלה'); }
}
async function purgeTournament(id) {
  const name = tRows.find(t => t.id === id).meta?.name || '';
  if (!confirm(`למחוק לצמיתות את "${name}" עם כל ההרשמות שלו? אי אפשר לשחזר.`)) return;
  try { await deleteTournamentFn({ tId: id }); toast('נמחק'); await loadTournaments(); }
  catch (e) { toast('המחיקה נכשלה'); }
}
function quickCat(name) {
  const empty = catRows().find(r => !r.querySelector('.cat-name').value.trim());
  if (empty) { empty.querySelector('.cat-name').value = name; renderQuickCats(); } else addCatRow(name);
}

async function createTournament() {
  const name = $('nt-name').value.trim(), branchId = $('nt-branch').value, date = $('nt-date').value;
  const cats = catRows().map(r => ({ name: r.querySelector('.cat-name').value.trim(), max: Math.max(0, parseInt(r.querySelector('.cat-max').value) || 0) }))
    .filter(c => c.name);
  if (!name || !branchId || !date || !cats.length) return showErr('nt-err', 'נדרשים שם, סניף, תאריך ולפחות קטגוריה אחת.');
  const id = `${clubId}-${date}-${Math.random().toString(36).slice(2, 6)}`;
  const approval = claims.role === 'super' ? 'approved' : 'pending';
  try {
    await setDoc(doc(db, 'tournaments', id), {
      secure: true, clubId, branchId, approval, createdBy: auth.currentUser.uid,
      meta: {
        name, eventDate: date, venue: branches.find(b => b.id === branchId)?.name || '',
        price: $('nt-price').value.trim(), paymentLink: $('nt-pay').value.trim(), paymentLinkLabel: '',
        payDeadlineHours: Math.max(1, parseInt($('nt-hours').value) || 24),
        payRemindHours: Math.max(0, Number.isNaN(parseInt($('nt-remind').value)) ? 6 : parseInt($('nt-remind').value)),
        sport: club.sport || 'footvolley', lang: 'he', phase: 'registration', regOpen: true, showRegistered: true,
        coordinated: true, parallelCategories: true, catOrder: 'parallel',
        primaryColor: brand.primary || '#e5ce0d', secondaryColor: brand.secondary || '#000000', bgColor: '',
        logoUrl: brand.logo || '', fonts: brand.fonts || [], neutralText: !!brand.neutralText,
        groupColors: [], sponsorLogos: [], regNote: '', paymentLink2: '', paymentLink2Label: ''
      },
      categories: cats.map((c, i) => ({ id: 'c' + (i + 1), name: c.name, cfg: { ...structuredClone(DEF_CAT_CFG), maxPairs: c.max } })),
      state: {},
      updatedAt: serverTimestamp()
    });
    for (const f of ['nt-name', 'nt-date', 'nt-price', 'nt-pay']) $(f).value = '';
    $('nt-cats').innerHTML = '';
    addCatRow();
    showErr('nt-err', '');
    toast(approval === 'approved' ? 'הטורניר נוצר ופורסם' : 'הטורניר נוצר ונשלח לאישור');
    await loadTournaments();
  } catch (e) { showErr('nt-err', 'יצירת הטורניר נכשלה.'); }
}

async function invite() {
  const email = $('inv-email').value.trim();
  const role = claims.role === 'super' ? $('inv-role').value : 'branch';
  const branchId = role === 'branch' ? $('inv-branch').value : undefined;
  showErr('inv-err', '');
  $('inv-out').classList.add('h');
  try {
    const { data } = await inviteManager({ email, role, clubId, branchId });
    const msg = `הוזמנת לנהל טורנירים. ${data.link ? `לקביעת סיסמה: ${data.link}\nאחר כך נכנסים כאן:` : 'נכנסים עם המייל והסיסמה שלך (אם אין או שכחת: "שכחתי סיסמה"):'} ${new URL(`club.html?club=${encodeURIComponent(clubId)}`, location.href).href}`;
    $('inv-link').value = msg;
    $('inv-wa').href = 'https://wa.me/?text=' + encodeURIComponent(msg);
    $('inv-out').classList.remove('h');
    $('inv-email').value = '';
    loadClubManagers();
  } catch (e) {
    showErr('inv-err', e.message === 'has-role' ? 'למייל הזה כבר יש תפקיד אחר במערכת. פנו למנהל המערכת.' : e.code === 'functions/permission-denied' ? 'אין לך הרשאה להזמין את המנהל הזה.'
      : e.code === 'functions/invalid-argument' ? 'בדקו את כתובת המייל.' : 'ההזמנה נכשלה.');
  }
}

function copyText(text) {
  navigator.clipboard.writeText(text).then(() => toast('הועתק'), () => toast('ההעתקה נכשלה'));
}

Object.assign(window, { login, resetPw, logout, showTab, openClub, pickLogo, createClub, toggleEditClub, setApproval, removeTournament, purgeTournament, hideCat, pushOn, pushOff, installApp, shareApp, setAccent, saveClub,
  addBranch, renderBranches, renameBranch, deleteBranch, deleteClub, removeManager, pickBranch, moveTournament, loadTournaments, addCatRow, renderQuickCats, quickCat, createTournament, invite, copyText });
