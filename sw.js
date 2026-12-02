/**
 * StoreIntel Service Worker
 * Version: v66
 * Date:    2026-12-02
 * v66:     cache storeintel-v66; renderer_opp_pwa v1.5 (Today section removed, fixes kept).
 * v65:     cache storeintel-v65; ingestion_opp v1.3, analysis_opp v1.2, renderer_opp_pwa v1.4 (Today section).
 * v64:     cache storeintel-v64.
 *          FIX: every path in FILES_TO_CACHE was origin-absolute
 *          ('/index.html', '/app.js' …). The app is served from
 *          /storeintel/, so those resolved to sada0212.github.io/index.html
 *          etc. — 404s. cache.addAll() rejects if ANY file 404s, so the
 *          service worker never finished installing and offline mode has
 *          not actually worked. Paths are now relative to this file
 *          ('./index.html'), which always resolves inside /storeintel/.
 */
const CACHE_NAME = 'storeintel-v66';
const FILES_TO_CACHE = [
  './',
  './index.html',
  './app.js',
  './style.css',
  './manifest.json',
  './libs/xlsx.full.min.js',
  // POS engine
  './engine/ingestion.js',
  './engine/analysis.js',
  './engine/renderer.js',
  './engine/date_filter.js',
  // Opportunity Report engine
  './engine/ingestion_opp_v1.3.js',
  './engine/analysis_opp_v1.2.js',
  './engine/renderer_opp_pwa_v1.5.js',
  './engine/app_opp_v56.js',
  // Icons
  './icons/icon-192.png',
  './icons/icon-256.png',
  './icons/icon-512.png',
];

// ── Install: cache all files ──────────────────────────────────────
self.addEventListener('install', event => {
  event.waitUntil(
    caches.open(CACHE_NAME).then(cache => {
      console.log('[SW v66] Caching app shell and engine files');
      return cache.addAll(FILES_TO_CACHE);
    })
  );
  self.skipWaiting();
});

// ── Activate: delete old caches ───────────────────────────────────
self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys().then(names => Promise.all(
      names.filter(n => n !== CACHE_NAME).map(n => {
        console.log('[SW v66] Deleting old cache:', n);
        return caches.delete(n);
      })
    ))
  );
  self.clients.claim();
});

// ── Fetch: cache-first, network fallback ─────────────────────────
self.addEventListener('fetch', event => {
  if (event.request.method !== 'GET') return;
  if (!event.request.url.startsWith(self.location.origin)) return;
  event.respondWith(
    caches.match(event.request).then(cached => {
      if (cached) return cached;
      return fetch(event.request).then(response => {
        if (response && response.status === 200 && response.type === 'basic') {
          const clone = response.clone();
          caches.open(CACHE_NAME).then(cache => cache.put(event.request, clone));
        }
        return response;
      }).catch(() => {
        if (event.request.mode === 'navigate') {
          return caches.match('./index.html');
        }
      });
    })
  );
});
