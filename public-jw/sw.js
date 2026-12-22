const CACHE_NAME = 'folio-jw-studio-v2';

const CORE_ASSETS = [
  './',
  './index.html',
  './manifest.webmanifest',
  './jw-favicon.svg',
  './jw-logo-mark.svg',
  './webicon.png',
  './icon-192.png',
  './icon-512.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then(async (cache) => {
      await cache.addAll(CORE_ASSETS).catch(() => {});
      try {
        const res = await fetch('./index.html', { cache: 'no-cache' });
        if (res && res.ok) {
          const html = await res.clone().text();
          await cache.put('./index.html', res);
          const assetMatches = html.match(/(?:href|src)="(\.\/assets\/[^"]+)"/g) || [];
          const assetUrls = assetMatches
            .map((m) => m.replace(/^(?:href|src)="|"$/g, ''))
            .filter(Boolean);
          if (assetUrls.length > 0) {
            await cache.addAll(assetUrls).catch(() => {});
            for (const assetUrl of assetUrls) {
              if (!assetUrl.endsWith('.css')) continue;
              try {
                const cssRes = await cache.match(assetUrl);
                if (!cssRes) continue;
                const cssText = await cssRes.text();
                const fontMatches = cssText.match(/url\(([^)]+\.woff2[^)]*)\)/g) || [];
                const fontUrls = fontMatches
                  .map((m) => m.replace(/^url\(["']?|["']?\)$/g, ''))
                  .map((u) => new URL(u, new URL(assetUrl, self.location.href)).href);
                if (fontUrls.length > 0) {
                  await cache.addAll(fontUrls).catch(() => {});
                }
              } catch {}
            }
          }
        }
      } catch {
        // Offline during install fallback
      }
    })
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
    )
  );
  self.clients.claim();
});

self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin) return;

  const isHtmlNav =
    event.request.mode === 'navigate' ||
    url.pathname.endsWith('/') ||
    url.pathname.endsWith('.html');

  if (isHtmlNav) {
    event.respondWith(
      fetch(event.request)
        .then((response) => {
          if (response && response.ok && response.type === 'basic') {
            const copy = response.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(event.request, copy));
          }
          return response;
        })
        .catch(() => caches.match(event.request).then((c) => c || caches.match('./index.html')))
    );
    return;
  }

  event.respondWith(
    caches.match(event.request).then((cached) => {
      if (cached) return cached;
      return fetch(event.request).then((response) => {
        if (response && response.ok && response.type === 'basic') {
          const copy = response.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(event.request, copy));
        }
        return response;
      });
    })
  );
});
