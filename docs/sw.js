/* PAPIER·STUDIO — service worker.
   Stratégie : précache intégral de la coquille (l'app n'a aucune ressource distante),
   cache-first pour le même origine, révision atomique par nom de cache versionné.
   Une nouvelle version s'installe en arrière-plan puis s'active sur demande (message SKIP_WAITING)
   pour ne jamais changer le code sous un utilisateur en train d'animer. */
const VERSION = 'papier-studio-v1.0.2';
const SHELL = [
  './',
  './index.html',
  './manifest.json',
  './css/theme.css',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-maskable-512.png',
  './icons/icon.svg',
  './src/core/db.js',
  './src/core/math2d.js',
  './src/core/project.js',
  './src/engine/image-processor.js',
  './src/engine/image-worker.js',
  './src/engine/rig-engine.js',
  './src/engine/timeline-app.js',
  './src/engine/webgl-renderer.js',
  './src/io/exporter.js',
  './src/io/gif-encoder.js',
  './src/io/mp4-muxer.js',
  './src/io/webm-muxer.js',
  './src/io/zip.js',
  './src/main.js',
  './src/ui/dom.js',
  './src/ui/export-view.js',
  './src/ui/rig-view.js',
  './src/ui/scan-view.js',
  './src/ui/stage-view.js'
];

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(VERSION);
    // cache: 'reload' contourne le cache HTTP pour garantir la cohérence de la révision.
    await cache.addAll(SHELL.map((u) => new Request(u, { cache: 'reload' })));
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter((k) => k.startsWith('papier-studio-') && k !== VERSION).map((k) => caches.delete(k)));
    await self.clients.claim();
  })());
});

self.addEventListener('message', (event) => {
  if (event.data === 'SKIP_WAITING') self.skipWaiting();
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  event.respondWith((async () => {
    const cache = await caches.open(VERSION);
    if (req.mode === 'navigate') {
      const hit = await cache.match('./index.html');
      if (hit) return hit;
    }
    const hit = await cache.match(req, { ignoreSearch: true });
    if (hit) return hit;
    try {
      const res = await fetch(req);
      if (res.ok && res.type === 'basic') cache.put(req, res.clone());
      return res;
    } catch (err) {
      if (req.mode === 'navigate') {
        const shell = await cache.match('./index.html');
        if (shell) return shell;
      }
      return new Response('Hors ligne : ressource absente du cache.', { status: 503, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
    }
  })());
});
