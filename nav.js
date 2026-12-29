// Managers' floating glass bar: all tournaments · this tournament · management. Shown only on a device
// that signed in to the panel; players never see it.
const svg = d => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d.map(p => `<path d="${p}"/>`).join('')}</svg>`;
const ICON = {
  list: svg(['M4 7a2 2 0 0 1 2 -2h12a2 2 0 0 1 2 2v12a2 2 0 0 1 -2 2h-12a2 2 0 0 1 -2 -2l0 -12', 'M16 3l0 4', 'M8 3l0 4', 'M4 11l16 0', 'M8 15h2v2h-2l0 -2']),
  tour: svg(['M3 12a9 9 0 1 0 18 0a9 9 0 1 0 -18 0', 'M12 7l4.76 3.45l-1.76 5.55h-6l-1.76 -5.55l4.76 -3.45', 'M12 7v-4m3 13l2.5 3m-.74 -8.55l3.74 -1.45m-11.44 7.05l-2.56 2.95m.74 -8.55l-3.74 -1.45']),
  admin: svg(['M4 10a2 2 0 1 0 4 0a2 2 0 0 0 -4 0', 'M6 4v4', 'M6 12v8', 'M10 16a2 2 0 1 0 4 0a2 2 0 0 0 -4 0', 'M12 4v10', 'M12 18v2', 'M16 7a2 2 0 1 0 4 0a2 2 0 0 0 -4 0', 'M18 4v1', 'M18 9v11']),
  back: svg(['M9 6l6 6l-6 6']),
};
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
const ls = (k, v) => { try { if (v === undefined) return localStorage.getItem(k); localStorage.setItem(k, v); } catch (_) { return null; } };

export const isManagerDevice = () => ls('panelSignedIn') === '1';

// active: 'list' | 'tour' | 'admin'. club: club id for the public list. tour: { id, name } of the tournament open now.
export function mountNav({ active, club, tour } = {}) {
  if (!isManagerDevice()) return;
  if (club) ls('club', club);
  if (tour?.id) {
    let prev = null; try { prev = JSON.parse(ls('lastTour') || 'null'); } catch (_) {}
    ls('lastTour', JSON.stringify({ id: tour.id, name: tour.name || (prev?.id === tour.id ? prev.name : '') }));
  }
  club = club || ls('club') || '';
  let last = null; try { last = JSON.parse(ls('lastTour') || 'null'); } catch (_) {}
  const items = [
    ['list', 'טורנירים', `tournaments.html${club ? `?club=${encodeURIComponent(club)}` : ''}`],
    ...(last?.id ? [['tour', 'הטורניר', `index.html?t=${encodeURIComponent(last.id)}`]] : []),
    ['admin', 'ניהול', 'club.html'],
  ];
  let bar = document.getElementById('gnav');
  if (!bar) { bar = Object.assign(document.createElement('nav'), { id: 'gnav', className: 'gnav' }); bar.setAttribute('aria-label', 'ניווט'); document.body.append(bar); }
  bar.innerHTML = '<span class="gnav-ind" aria-hidden="true"></span>' + items.map(([k, label, href]) => `<a href="${esc(href)}"${k === active ? ' class="on" aria-current="page"' : ''}${k === 'tour' && last?.name ? ` title="${esc(last.name)}"` : ''}>${ICON[k]}<span>${label}</span></a>`).join('');
  document.body.classList.add('has-gnav');
  // While typing, the iPhone keyboard lifts the page: hide the bar instead of letting it float mid-screen.
  if (!mountNav.kbd) {
    mountNav.kbd = true;
    const field = el => el?.matches?.('input:not([type=checkbox]):not([type=radio]):not([type=file]), textarea, select, [contenteditable]');
    document.addEventListener('focusin', e => { if (field(e.target)) document.body.classList.add('typing'); });
    document.addEventListener('focusout', () => setTimeout(() => { if (!field(document.activeElement)) document.body.classList.remove('typing'); }, 50));
  }
  const ind = bar.querySelector('.gnav-ind');
  const place = a => { if (a) { ind.style.width = a.offsetWidth + 'px'; ind.style.transform = `translateX(${a.offsetLeft}px)`; ind.style.opacity = 1; } };
  requestAnimationFrame(() => { place(bar.querySelector('a.on')); requestAnimationFrame(() => bar.classList.add('ready')); });
  // Tap: the highlight glides to the tab at once, then the page changes (the next pages are already fetched).
  bar.querySelectorAll('a').forEach(a => {
    if (!a.classList.contains('on')) document.head.append(Object.assign(document.createElement('link'), { rel: 'prefetch', href: a.getAttribute('href') }));
    a.onclick = e => {
      if (a.classList.contains('on') || e.metaKey || e.ctrlKey) return;
      e.preventDefault();
      bar.querySelector('a.on')?.classList.remove('on');
      a.classList.add('on'); place(a);
      location.href = a.href;   // at once: the old page stays on screen, gliding, until the new one is ready
    };
  });
  // Inside a tournament: a back button to all of the club's tournaments.
  if (active === 'tour' && !document.getElementById('gback')) {
    const a = Object.assign(document.createElement('a'), { id: 'gback', className: 'gback', href: items[0][2] });
    a.innerHTML = `${ICON.back}<span>כל הטורנירים</span>`;
    document.body.prepend(a);
  }
}
