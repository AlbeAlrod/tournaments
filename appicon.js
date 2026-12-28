// The installed app (panel on the home screen): icon from the club's logo, Android install prompt.
// Home-screen icon = the club's logo on white (iPhone reads apple-touch-icon when "Add to Home Screen" is tapped).
// Kept in localStorage so it's in place on the next load even before sign-in.
export function useAppIcon(png) {
  document.querySelector('link[rel="apple-touch-icon"]')?.setAttribute('href', png);
  const m = { name: 'ניהול טורנירים', short_name: 'טורנירים', start_url: `${location.origin}/club.html`, scope: `${location.origin}/`,
    display: 'standalone', dir: 'rtl', lang: 'he', background_color: '#ffffff', theme_color: '#ffffff',
    icons: [{ src: png, sizes: '512x512', type: 'image/png', purpose: 'any' }] };
  document.querySelector('link[rel="manifest"]')?.setAttribute('href', URL.createObjectURL(new Blob([JSON.stringify(m)], { type: 'application/manifest+json' })));
}
export function setAppIcon(logo) {
  const img = new Image();
  img.onload = () => {
    const S = 512, c = Object.assign(document.createElement('canvas'), { width: S, height: S }), x = c.getContext('2d');
    x.fillStyle = '#fff'; x.fillRect(0, 0, S, S);
    const w = img.width || 300, h = img.height || 150, k = Math.min(S * 0.78 / w, S * 0.78 / h);
    x.drawImage(img, (S - w * k) / 2, (S - h * k) / 2, w * k, h * k);
    const png = c.toDataURL('image/png');
    try { localStorage.setItem('appIcon', png); } catch (_) {}
    useAppIcon(png);
  };
  img.src = logo;
}
try { const p = localStorage.getItem('appIcon'); if (p) useAppIcon(p); } catch (_) {}

// Android/Chrome: hold the install prompt so a button can show it.
let deferred = null;
addEventListener('beforeinstallprompt', e => { e.preventDefault(); deferred = e; dispatchEvent(new Event('installable')); });
export const canInstall = () => !!deferred;
export async function install() {
  if (!deferred) return false;
  deferred.prompt();
  const { outcome } = await deferred.userChoice;
  deferred = null;
  return outcome === 'accepted';
}
