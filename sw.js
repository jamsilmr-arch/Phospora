const CACHE = 'phospora-v9';
const MODEL_CACHE = 'phospora-models';
const ASSETS = ['./', 'index.html', 'styles.css?v=9', 'core.js?v=9', 'models.js?v=9', 'app.js?v=9', 'manifest.webmanifest', 'icon.svg?v=9'];
// pinned model/runtime CDNs: cache-first so the ~11MB first download happens once
const MODEL_HOSTS = ['cdn.jsdelivr.net', 'storage.googleapis.com', 'huggingface.co', 'cdn-lfs.huggingface.co', 'cas-bridge.xethub.hf.co'];
self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(ASSETS)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(keys => Promise.all(
    keys.filter(k => k !== CACHE && k !== MODEL_CACHE).map(k => caches.delete(k))
  )).then(() => self.clients.claim()));
});
self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  if (url.pathname.endsWith('version.json')) return; // always network
  if (e.request.method === 'GET' && MODEL_HOSTS.includes(url.hostname)) {
    e.respondWith(
      caches.open(MODEL_CACHE).then(cache => cache.match(e.request).then(hit => hit ||
        fetch(e.request).then(res => {
          if (res.ok) cache.put(e.request, res.clone());
          return res;
        })))
    );
    return;
  }
  e.respondWith(
    caches.match(e.request, { ignoreSearch: false }).then(hit => hit || fetch(e.request).then(res => {
      const copy = res.clone();
      caches.open(CACHE).then(c => c.put(e.request, copy));
      return res;
    }).catch(() => caches.match('index.html')))
  );
});
