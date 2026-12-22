// Service Worker: macht die App offline nutzbar.
// App-Dateien: erst Netz (damit Updates ankommen), sonst Cache.
// KI-Laufzeit, Modelle, Schriften, Icons: aus dem Cache (ändern sich nur mit neuer Version).
const VERSION = 'v1';
const APP = `app-${VERSION}`, ASSETS = `assets-${VERSION}`;
const APP_FILES = ['/', '/index.html', '/app.js', '/style.css', '/manifest.webmanifest'];
const ASSET_FILES = [
  '/vendor/mediapipe/vision_bundle.mjs', '/vendor/mediapipe/wasm/vision_wasm_internal.js', '/vendor/mediapipe/wasm/vision_wasm_internal.wasm',
  '/models/pose_landmarker_lite.task', '/models/pose_landmarker_full.task',
  '/fonts/fonts.css', '/fonts/lato-400.woff2', '/fonts/lato-700.woff2', '/fonts/michroma-400.woff2',
  '/icons/icon-192.png', '/icons/apple-touch-icon.png', '/icons/favicon.png',
];
// Das große „Heavy“-Modell (30 MB) wird erst beim ersten Benutzen gespeichert.

self.addEventListener('install', (e) => {
  e.waitUntil((async () => {
    await (await caches.open(APP)).addAll(APP_FILES);
    await (await caches.open(ASSETS)).addAll(ASSET_FILES);
    self.skipWaiting();
  })());
});
self.addEventListener('activate', (e) => {
  e.waitUntil((async () => {
    for (const k of await caches.keys()) if (![APP, ASSETS].includes(k)) await caches.delete(k);
    await self.clients.claim();
  })());
});
self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  // MediaPipe schickt Nutzungs-Statistiken an Google; die werden hier unterdrückt
  if (url.hostname === 'odml.pa.googleapis.com') { e.respondWith(new Response(null, { status: 204 })); return; }
  if (e.request.method !== 'GET' || url.origin !== location.origin) return;
  const isAsset = /^\/(vendor|models|fonts|icons)\//.test(url.pathname);
  if (isAsset) {
    e.respondWith((async () => {
      const hit = await caches.match(e.request, { ignoreSearch: true });
      if (hit) return hit;
      const res = await fetch(e.request);
      if (res.ok) (await caches.open(ASSETS)).put(e.request, res.clone());
      return res;
    })());
  } else {
    e.respondWith((async () => {
      try {
        const res = await fetch(e.request);
        if (res.ok) (await caches.open(APP)).put(e.request, res.clone());
        return res;
      } catch (_) {
        return (await caches.match(e.request, { ignoreSearch: true })) || (await caches.match('/index.html'));
      }
    })());
  }
});
