// Service worker: cache-first for the app shell, stale-while-revalidate for
// data.json. VERSION is computed automatically at build time from the published
// shell files and build config (excluding data.json).
const VERSION = '__SW_VERSION__';
const PROJECT_ID = '__SW_PROJECT_ID__';
const LEGACY_PROJECT_ID = __SW_LEGACY_PROJECT_ID__;
const SHELL = __SW_SHELL__;

// Scope key uses a '::' separator that cannot appear in encoded path segments,
// so similar paths such as /a/ and /a-test/ can never collide or delete each other's caches (O2).
const SCOPE_PATH = new URL(self.registration.scope).pathname.replace(/^\/|\/$/g, '');
const SCOPE_KEY = SCOPE_PATH ? encodeURIComponent(SCOPE_PATH).replace(/:/g, '_') : 'root';
const SHELL_PREFIX = `${PROJECT_ID}::${SCOPE_KEY}::shell::`;
const SHELL_CACHE = `${SHELL_PREFIX}${VERSION}`;
const DATA_CACHE = `${PROJECT_ID}::${SCOPE_KEY}::data`;

// Exact legacy v2/v3 cache names for this exact scope (if configured on the build).
const LEGACY_SCOPE = SCOPE_PATH.replace(/[^a-z0-9_-]+/gi, '_') || 'root';
const LEGACY_DATA_CACHE = LEGACY_PROJECT_ID ? `${LEGACY_PROJECT_ID}-${LEGACY_SCOPE}-data` : null;
const LEGACY_EXACT = LEGACY_PROJECT_ID ? new Set([
  `${LEGACY_PROJECT_ID}-${LEGACY_SCOPE}-shell-v2`,
  `${LEGACY_PROJECT_ID}-${LEGACY_SCOPE}-shell-v3`,
  LEGACY_DATA_CACHE,
]) : new Set();

const scoped = (p) => new URL(p, self.registration.scope).href;
const DATA_URL = scoped('data/data.json');

function isValidDataJson(text) {
  try {
    const parsed = JSON.parse(text);
    return Boolean(parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      && parsed.metrics && typeof parsed.metrics === 'object' && !Array.isArray(parsed.metrics)
      && Object.keys(parsed.metrics).length > 0);
  } catch {
    return false;
  }
}

self.addEventListener('install', (e) => {
  e.waitUntil(
    Promise.all([
      caches.open(SHELL_CACHE).then((c) => c.addAll(SHELL.map((p) => new Request(scoped(p), { cache: 'reload' })))),
      caches.open(DATA_CACHE).then((c) =>
        fetch(DATA_URL, { cache: 'no-cache' })
          .then(async (res) => {
            if (!res.ok) return;
            const text = await res.clone().text();
            if (isValidDataJson(text)) await c.put(DATA_URL, res);
          })
          .catch(() => {})),
    ]).then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    (async () => {
      // If upgrading from v2/v3 while offline, carry forward cached data.json before deleting legacy data cache.
      if (LEGACY_DATA_CACHE) {
        const dataCache = await caches.open(DATA_CACHE);
        if (!(await dataCache.match(DATA_URL))) {
          const oldCache = await caches.open(LEGACY_DATA_CACHE);
          const oldData = await oldCache.match(DATA_URL);
          if (oldData) await dataCache.put(DATA_URL, oldData.clone());
        }
      }
      const keys = await caches.keys();
      await Promise.all(
        keys
          .filter((k) => (k.startsWith(SHELL_PREFIX) && k !== SHELL_CACHE) || LEGACY_EXACT.has(k))
          .map((k) => caches.delete(k)),
      );
      await self.clients.claim();
    })(),
  );
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  if (url.href.split('?')[0] === DATA_URL) {
    e.respondWith(staleWhileRevalidate(e));
    return;
  }

  e.respondWith(
    caches.open(SHELL_CACHE).then((cache) =>
      cache.match(req, { ignoreSearch: true }).then((hit) => {
        if (hit) return hit;
        return fetch(req).catch(() => {
          if (req.mode !== 'navigate') return Response.error();
          const embedPrefix = new URL('embed/v1/', self.registration.scope).pathname;
          return cache.match(url.pathname.startsWith(embedPrefix) ? scoped('embed/v1/') : scoped('index.html'));
        });
      })),
  );
});

async function staleWhileRevalidate(e) {
  const cache = await caches.open(DATA_CACHE);
  const cached = await cache.match(DATA_URL);
  const old = cached ? await cached.clone().text() : null;

  const network = fetch(DATA_URL, { cache: 'no-cache' }).then(async (res) => {
    if (!res.ok) return res;
    const fresh = await res.clone().text();
    if (!isValidDataJson(fresh)) return res;
    await cache.put(DATA_URL, res.clone());
    if (cached && fresh !== old) {
      for (const client of await self.clients.matchAll()) client.postMessage({ type: 'data-updated' });
    }
    return res;
  });

  if (cached) {
    e.waitUntil(network.catch(() => {}));
    return cached;
  }
  return network;
}
