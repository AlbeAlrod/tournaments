// One-off: move everything of one club into another, then delete the first club.
// Branches are matched by name (missing ones are created), tournaments get the target's
// club, branch and look, managers (Auth claims + users/) move to the target club.
// Without --apply it only prints what it would do.
//   GOOGLE_APPLICATION_CREDENTIALS=key.json node functions/scripts/merge-club.mjs demo mentor [--apply]
import { initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { getFirestore } from 'firebase-admin/firestore';

const [from, to] = process.argv.slice(2);
const apply = process.argv.includes('--apply');
if (!from || !to || from === to) { console.error('usage: node merge-club.mjs <fromClub> <toClub> [--apply]'); process.exit(1); }
initializeApp({ projectId: 'tournaments-33619' });
const db = getFirestore(), auth = getAuth();

for (const c of (await db.collection('clubs').get()).docs) {
  const n = (await c.ref.collection('branches').get()).size;
  const t = (await db.collection('tournaments').where('clubId', '==', c.id).get()).size;
  console.log(`club "${c.id}" (${c.data().name}): ${n} branches, ${t} tournaments`);
}
const src = await db.doc(`clubs/${from}`).get(), dst = await db.doc(`clubs/${to}`).get();
if (!src.exists || !dst.exists) { console.error(`\nclub "${from}" or "${to}" not found`); process.exit(1); }
const brand = dst.data().brand || {};

// Branches: source id → target id, by name.
const dstBranches = (await dst.ref.collection('branches').get()).docs.map(d => ({ id: d.id, ...d.data() }));
const map = {}, create = [];
for (const b of (await src.ref.collection('branches').get()).docs) {
  const hit = dstBranches.find(x => x.name?.trim() === b.data().name?.trim());
  if (hit) map[b.id] = hit.id;
  else { const id = dstBranches.some(x => x.id === b.id) ? `${b.id}-2` : b.id; map[b.id] = id; create.push({ id, ...b.data() }); }
}
console.log(`\nbranches: ${Object.entries(map).map(([a, b]) => `${a}→${b}`).join(', ') || 'none'}`);
create.forEach(b => console.log(`  create branch "${b.id}" (${b.name}) in ${to}`));

const ts = (await db.collection('tournaments').where('clubId', '==', from).get()).docs;
ts.forEach(t => console.log(`tournament ${t.id} "${t.data().meta?.name}" (${t.data().approval}) → ${to}/${map[t.data().branchId] || t.data().branchId}`));

const users = [];
let page;
do {
  page = await auth.listUsers(1000, page?.pageToken);
  page.users.filter(u => u.customClaims?.club === from).forEach(u => users.push(u));
} while (page.pageToken);
users.forEach(u => console.log(`manager ${u.email} (${u.customClaims.role}) → ${to}`));
console.log(`then delete club "${from}" and its branches`);

if (!apply) { console.log('\nnothing changed. Run again with --apply to do it.'); process.exit(0); }

for (const b of create) { const { id, ...data } = b; await dst.ref.collection('branches').doc(id).set(data); }
for (const t of ts) {
  const d = t.data();
  await t.ref.update({
    clubId: to, branchId: map[d.branchId] || d.branchId,
    'meta.primaryColor': brand.primary || d.meta?.primaryColor || '', 'meta.secondaryColor': brand.secondary || d.meta?.secondaryColor || '',
    'meta.logoUrl': brand.logo || '', 'meta.fonts': brand.fonts || [], 'meta.neutralText': !!brand.neutralText,
  });
}
for (const u of users) {
  const c = { ...u.customClaims, club: to, ...(u.customClaims.branch && { branch: map[u.customClaims.branch] || u.customClaims.branch }) };
  await auth.setCustomUserClaims(u.uid, c);
  await db.doc(`users/${u.uid}`).set({ club: c.club, ...(c.branch && { branch: c.branch }) }, { merge: true });
}
await db.recursiveDelete(src.ref);
console.log(`\ndone: ${ts.length} tournaments and ${users.length} managers moved to "${to}", club "${from}" deleted. Managers: sign out and in again.`);
