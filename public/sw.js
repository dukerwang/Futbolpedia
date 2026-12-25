// Futbolpedia PWA Service Worker.
// Conservative by design: network-first for page navigations (so deploys and server-rendered
// /p/ and /c/ share tags stay fresh), cache-first for immutable hashed Vite bundles and icons,
// never caches HTML under static asset paths, evicts old hashed bundles beyond MAX_ASSET_ENTRIES,
// and never intercepts API, proxy, or OG image traffic.

const CACHE_NAME = 'futbolpedia-pwa-v1';
const MAX_ASSET_ENTRIES = 60;
const PRECACHE_URLS = [
  '/offline.html',
  '/manifest.webmanifest',
  '/favicon.svg',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) => cache.addAll(PRECACHE_URLS))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

function shouldBypass(url) {
  if (url.origin !== self.location.origin) return true;
  const p = url.pathname;
  return (
    p === '/sw.js' ||
    p.startsWith('/api/') ||
    p.startsWith('/gemini-api-proxy') ||
    p.startsWith('/og/') ||
    p.startsWith('/dev/')
  );
}

function isImmutableAsset(pathname) {
  return pathname.startsWith('/assets/');
}

function isMutableStaticAsset(pathname) {
  return (
    pathname.startsWith('/icons/') ||
    pathname === '/favicon.svg' ||
    pathname === '/manifest.webmanifest'
  );
}

function isHtmlResponse(response) {
  const ct = (response && response.headers && typeof response.headers.get === 'function'
    ? response.headers.get('content-type')
    : '') || '';
  return ct.toLowerCase().includes('text/html');
}

function isCacheableAssetResponse(response) {
  return Boolean(response && response.ok && response.type === 'basic' && !isHtmlResponse(response));
}

async function trimAssetCache(cache) {
  const keys = await cache.keys();
  const assetKeys = keys.filter((req) => {
    try {
      return isImmutableAsset(new URL(req.url).pathname);
    } catch {
      return false;
    }
  });
  const excess = assetKeys.length - MAX_ASSET_ENTRIES;
  if (excess <= 0) return;
  await Promise.all(assetKeys.slice(0, excess).map((req) => cache.delete(req)));
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  if (shouldBypass(url)) return;

  if (request.mode === 'navigate') {
    event.respondWith(
      fetch(request).catch(async () => {
        const fallback = await caches.match('/offline.html');
        return fallback || new Response('Offline', { status: 503, headers: { 'Content-Type': 'text/plain' } });
      }),
    );
    return;
  }

  if (isImmutableAsset(url.pathname)) {
    event.respondWith(
      caches.match(request).then(async (cached) => {
        if (cached) return cached;
        const response = await fetch(request);
        if (isCacheableAssetResponse(response)) {
          const cache = await caches.open(CACHE_NAME);
          await cache.put(request, response.clone()).catch(() => {});
          await trimAssetCache(cache).catch(() => {});
        }
        return response;
      }),
    );
    return;
  }

  if (isMutableStaticAsset(url.pathname)) {
    // Stale-while-revalidate so manifest and icon updates propagate without waiting for a cache bump.
    event.respondWith(
      caches.match(request).then((cached) => {
        const networkFetch = fetch(request)
          .then(async (response) => {
            if (isCacheableAssetResponse(response)) {
              const cache = await caches.open(CACHE_NAME);
              await cache.put(request, response.clone()).catch(() => {});
            }
            return response;
          })
          .catch(() => cached);
        return cached || networkFetch;
      }),
    );
  }
});
