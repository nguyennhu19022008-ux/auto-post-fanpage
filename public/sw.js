const CACHE_NAME = 'vg-laptop-app-v26';
const MEDIA_CACHE = 'vg-public-media-v1';
const MEDIA_CACHE_LIMIT = 150;
const STATIC_ASSETS = [
  '/',
  '/css/style.css?v=20261125_v23_clean_daylight',
  '/js/app.js?v=20261231_v26_egress_opt',
  '/manifest.json',
  '/icons/icon.svg'
];

function isPublicSupabaseImage(request, url) {
  return request.method === 'GET' &&
    url.hostname.endsWith('.supabase.co') &&
    url.pathname.startsWith('/storage/v1/object/public/');
}

async function trimMediaCache(cache) {
  const keys = await cache.keys();
  const excess = keys.length - MEDIA_CACHE_LIMIT;
  if (excess > 0) {
    await Promise.all(keys.slice(0, excess).map(key => cache.delete(key)));
  }
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => {
      console.log('[ServiceWorker] Caching fresh App Shell assets');
      return cache.addAll(STATIC_ASSETS);
    })
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keyList) => {
      return Promise.all(
        keyList.map((key) => {
          if (key.startsWith('vg-laptop-app-') && key !== CACHE_NAME) {
            console.log('[ServiceWorker] Deleting obsolete cache:', key);
            return caches.delete(key);
          }
        })
      );
    })
  );
  self.clients.claim();
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);

  // 0. Public Supabase images: Cache First (max 150 entries, never cache videos)
  if (isPublicSupabaseImage(event.request, url)) {
    event.respondWith(
      caches.open(MEDIA_CACHE).then(async (cache) => {
        const cached = await cache.match(event.request);
        if (cached) return cached;

        const response = await fetch(event.request);
        const contentType = response.headers.get('content-type') || '';
        if (response.status === 200 && contentType.startsWith('image/')) {
          await cache.put(event.request, response.clone());
          await trimMediaCache(cache);
        }
        return response;
      })
    );
    return;
  }

  // 1. API & Extension downloads: Always Network Only
  if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/downloads/')) {
    event.respondWith(
      fetch(event.request).catch(() => {
        return new Response(JSON.stringify({ error: 'Mất kết nối mạng' }), {
          status: url.pathname.startsWith('/api/') ? 503 : 200,
          headers: { 'Content-Type': 'application/json' }
        });
      })
    );
    return;
  }

  // 2. HTML Navigation & Scripts/Styles: NETWORK FIRST (Zero Stale UI)
  const isHtml = event.request.mode === 'navigate' || url.pathname === '/' || url.pathname.endsWith('.html');
  const isCode = url.pathname.startsWith('/js/') || url.pathname.startsWith('/css/');

  if (isHtml || isCode) {
    event.respondWith(
      fetch(event.request)
        .then((networkResponse) => {
          if (networkResponse && networkResponse.status === 200 && networkResponse.type === 'basic') {
            const responseToCache = networkResponse.clone();
            caches.open(CACHE_NAME).then((cache) => {
              cache.put(event.request, responseToCache);
            });
          }
          return networkResponse;
        })
        .catch(() => caches.match(event.request))
    );
    return;
  }

  // 3. Static assets (images, icons, fonts): Cache First with background revalidation
  event.respondWith(
    caches.match(event.request).then((cachedResponse) => {
      if (cachedResponse) {
        return cachedResponse;
      }
      return fetch(event.request).then((networkResponse) => {
        if (networkResponse && networkResponse.status === 200 && networkResponse.type === 'basic') {
          const responseToCache = networkResponse.clone();
          caches.open(CACHE_NAME).then((cache) => {
            cache.put(event.request, responseToCache);
          });
        }
        return networkResponse;
      });
    })
  );
});
