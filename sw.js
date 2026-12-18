// Burton Fitness offline copy: fresh files when online, the saved copy when not. Supabase traffic is left alone.
const C = 'bf-v164';
const CORE = ['./', 'index.html', 'p87-supabase.js', 'vendor/supabase-2.120.0.js', 'manifest.webmanifest', 'icons/icon-192.png', 'icons/icon-512.png', 'data/exlib.json', 'data/afcd.json'];
self.addEventListener('install', e => { e.waitUntil(caches.open(C).then(c => Promise.all(CORE.map(u => c.add(u).catch(() => {}))))); self.skipWaiting(); });
self.addEventListener('activate', e => { e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== C && k.startsWith('bf-')).map(k => caches.delete(k))))); self.clients.claim(); });
self.addEventListener('fetch', e => {
  if (e.request.method !== 'GET') return;
  const u = new URL(e.request.url);
  if (u.hostname.endsWith('.supabase.co') || u.pathname.endsWith('version.json')) return;
  e.respondWith(fetch(e.request).then(r => { if (r.ok || r.type === 'opaque') { const cp = r.clone(); caches.open(C).then(c => c.put(e.request, cp)); } return r; })
    .catch(() => caches.match(e.request, { ignoreSearch: true })));
});
