// Service worker unit tests (no browser, no network, no API keys needed).
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SW_PATH = path.join(ROOT, 'sw.js');

export function createSwHarness({
  scope = 'https://example.org/thinkwestky-data/',
  initialCaches = {},
  fetchImpl,
  clients = [],
} = {}) {
  const store = new Map();
  for (const [name, entries] of Object.entries(initialCaches)) {
    const m = new Map();
    for (const [url, resp] of Object.entries(entries)) m.set(url, resp);
    store.set(name, m);
  }

  const keyFor = (req) => (typeof req === 'string' ? req : req.url);
  const stripSearch = (u) => u.split('?')[0];

  const makeCache = (name) => {
    if (!store.has(name)) store.set(name, new Map());
    const map = store.get(name);
    return {
      async addAll(reqs) {
        for (const r of reqs) {
          const req = r instanceof Request ? r : new Request(r);
          const res = await fetchFn(req);
          if (!res.ok) throw new Error(`addAll failed: ${res.status} for ${req.url}`);
          map.set(req.url, res.clone());
        }
      },
      async match(req, opts = {}) {
        const target = keyFor(req);
        for (const [k, v] of map.entries()) {
          if (opts.ignoreSearch ? stripSearch(k) === stripSearch(target) : k === target) {
            return v.clone();
          }
        }
        return undefined;
      },
      async put(req, res) {
        map.set(keyFor(req), res.clone());
      },
    };
  };

  const caches = {
    async open(name) { return makeCache(name); },
    async keys() { return [...store.keys()]; },
    async delete(name) { return store.delete(name); },
    async match(req, opts = {}) {
      for (const name of store.keys()) {
        const hit = await makeCache(name).match(req, opts);
        if (hit) return hit;
      }
      return undefined;
    },
  };

  const fetchCalls = [];
  const fetchFn = async (input, init) => {
    const req = input instanceof Request ? input : new Request(input, init);
    fetchCalls.push({ url: req.url, cache: req.cache });
    if (fetchImpl) return fetchImpl(req, init);
    return new Response('ok', { status: 200 });
  };

  const listeners = new Map();
  const selfObj = {
    location: new URL(scope),
    registration: { scope },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    async skipWaiting() {},
    clients: {
      async claim() {},
      async matchAll() { return clients; },
    },
  };

  const context = vm.createContext({
    self: selfObj,
    caches,
    fetch: fetchFn,
    Request,
    Response,
    URL,
    Promise,
    console,
  });
  const code = readFileSync(SW_PATH, 'utf8');
  vm.runInContext(code, context, { filename: 'sw.js' });

  async function dispatchLifecycle(type) {
    const waits = [];
    for (const fn of listeners.get(type) || []) {
      fn({ waitUntil(p) { waits.push(p); } });
    }
    await Promise.all(waits);
  }

  async function dispatchFetch(url, { mode = 'cors', method = 'GET' } = {}) {
    let responsePromise;
    const waits = [];
    const req = { url, method, mode };
    const ev = {
      request: req,
      respondWith(p) { responsePromise = Promise.resolve(p); },
      waitUntil(p) { waits.push(p); },
    };
    for (const fn of listeners.get('fetch') || []) fn(ev);
    const response = responsePromise ? await responsePromise : undefined;
    // Simulate browser consuming the response body before background work finishes
    const bodyText = response ? await response.text() : null;
    await Promise.all(waits);
    return { response, bodyText };
  }

  return { store, caches, fetchCalls, dispatchLifecycle, dispatchFetch };
}

test('baseline: every file in sw.js SHELL and manifest.webmanifest exists on disk', () => {
  const swSource = readFileSync(SW_PATH, 'utf8');
  const m = swSource.match(/const SHELL = \[([\s\S]*?)\];/);
  assert.ok(m, 'SHELL array not found in sw.js');
  const shellPaths = [...m[1].matchAll(/'([^']+)'/g)].map((x) => x[1]);
  assert.ok(shellPaths.length >= 9);
  for (const rel of shellPaths) {
    const full = rel === './' ? path.join(ROOT, 'index.html') : path.join(ROOT, rel);
    assert.ok(existsSync(full), `Missing SHELL asset: ${rel}`);
  }
  const manifest = JSON.parse(readFileSync(path.join(ROOT, 'manifest.webmanifest'), 'utf8'));
  for (const icon of manifest.icons) {
    assert.ok(existsSync(path.join(ROOT, icon.src)), `Missing manifest icon: ${icon.src}`);
  }
});

test('baseline: sw.js installs shell files and serves them when offline', async () => {
  const scope = 'https://example.org/thinkwestky-data/';
  let online = true;
  const sw = createSwHarness({
    scope,
    fetchImpl: async (req) => {
      if (!online) throw new Error('offline');
      if (req.url.endsWith('data/data.json')) {
        return new Response(JSON.stringify({ generated: '2026-12-05T19:54:44Z', metrics: {} }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(`body:${req.url}`, { status: 200 });
    },
  });
  await sw.dispatchLifecycle('install');
  await sw.dispatchLifecycle('activate');

  online = false;
  const { response, bodyText } = await sw.dispatchFetch(`${scope}assets/js/app.js`);
  assert.equal(response.status, 200);
  assert.equal(bodyText, `body:${scope}assets/js/app.js`);
});

test('N2: activate preserves other projects caches on the same origin and scopes cache lookups', async () => {
  const scope = 'https://example.org/thinkwestky-data/';
  const sw = createSwHarness({
    scope,
    initialCaches: {
      'other-project-shell-v1': {
        'https://example.org/other-project/index.html': new Response('other-index'),
        [`${scope}assets/js/app.js`]: new Response('wrong-project-app'),
      },
      'other-project-data': {
        'https://example.org/other-project/data/data.json': new Response('{"metrics":{}}'),
      },
      'thinkwestky-thinkwestky-data-shell-v0': {
        [`${scope}index.html`]: new Response('old-shell'),
      },
    },
    fetchImpl: async (req) => {
      if (req.url.endsWith('data/data.json')) {
        return new Response(JSON.stringify({ generated: '2026-12-05T19:54:44Z', metrics: {} }), { status: 200 });
      }
      return new Response(`fresh:${req.url}`, { status: 200 });
    },
  });

  await sw.dispatchLifecycle('install');
  await sw.dispatchLifecycle('activate');

  const keys = await sw.caches.keys();
  assert.ok(keys.includes('other-project-shell-v1'), `Deleted sibling cache! Keys: ${keys.join(', ')}`);
  assert.ok(keys.includes('other-project-data'), `Deleted sibling data cache! Keys: ${keys.join(', ')}`);
  assert.ok(!keys.includes('thinkwestky-thinkwestky-data-shell-v0'), 'Failed to clean up own stale shell cache');
  const ownKeys = keys.filter((k) => !k.startsWith('other-project-'));
  assert.ok(ownKeys.length >= 1 && ownKeys.every((k) => k.startsWith('thinkwestky-')), `Expected thinkwestky- prefixed caches, got: ${ownKeys.join(', ')}`);

  const { bodyText } = await sw.dispatchFetch(`${scope}assets/js/app.js`);
  assert.equal(bodyText, `fresh:${scope}assets/js/app.js`, 'Lookup leaked across unrelated cache');
});

test('H1: staleWhileRevalidate saves new data.json and notifies open clients when cached body is consumed', async () => {
  const scope = 'https://example.org/thinkwestky-data/';
  const v1 = JSON.stringify({ generated: '2026-12-05T19:54:44Z', metrics: { 'fulton.labor_force': { value: 2554 } } });
  const v2 = JSON.stringify({ generated: '2027-01-05T12:00:00Z', metrics: { 'fulton.labor_force': { value: 2777 } } });
  let currentData = v1;
  const messages = [];

  const sw = createSwHarness({
    scope,
    clients: [{ postMessage: (msg) => messages.push(msg) }],
    fetchImpl: async (req) => {
      await new Promise((r) => setTimeout(r, 15));
      if (req.url.endsWith('data/data.json')) {
        return new Response(currentData, { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response('ok', { status: 200 });
    },
  });

  await sw.dispatchLifecycle('install');
  await sw.dispatchLifecycle('activate');

  // Visit 1 under SW: caches v1
  const r1 = await sw.dispatchFetch(`${scope}data/data.json`);
  assert.equal(JSON.parse(r1.bodyText).metrics['fulton.labor_force'].value, 2554);

  // Server updates to v2; Visit 2 returns v1 immediately, then caches v2 and notifies clients
  currentData = v2;
  const r2 = await sw.dispatchFetch(`${scope}data/data.json`);
  assert.equal(JSON.parse(r2.bodyText).metrics['fulton.labor_force'].value, 2554);
  assert.deepEqual(messages.map((m) => m.type), ['data-updated']);

  // Visit 3 immediately receives v2 from cache
  const r3 = await sw.dispatchFetch(`${scope}data/data.json`);
  assert.equal(JSON.parse(r3.bodyText).metrics['fulton.labor_force'].value, 2777);
});

test('H2: install pre-caches data.json so offline fetch succeeds after a single visit', async () => {
  const scope = 'https://example.org/thinkwestky-data/';
  const v1 = JSON.stringify({ generated: '2026-12-05T19:54:44Z', metrics: { 'fulton.labor_force': { value: 2554 } } });
  let online = true;
  const sw = createSwHarness({
    scope,
    fetchImpl: async (req) => {
      if (!online) throw new Error('offline');
      if (req.url.endsWith('data/data.json')) {
        return new Response(v1, { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response('ok', { status: 200 });
    },
  });

  await sw.dispatchLifecycle('install');
  await sw.dispatchLifecycle('activate');

  // Go offline immediately without a second online visit
  online = false;
  const { response, bodyText } = await sw.dispatchFetch(`${scope}data/data.json`);
  assert.equal(response.status, 200);
  assert.equal(JSON.parse(bodyText).metrics['fulton.labor_force'].value, 2554);
});

test('M1: sw.js ignores captive-portal HTML and malformed JSON 200 OK in install and staleWhileRevalidate', async () => {
  const scope = 'https://example.org/thinkwestky-data/';
  const v1 = JSON.stringify({ generated: '2026-12-05T19:54:44Z', metrics: { 'fulton.labor_force': { value: 2554 } } });
  let replyBody = v1;
  let replyType = 'application/json';
  const messages = [];

  const sw = createSwHarness({
    scope,
    clients: [{ postMessage: (msg) => messages.push(msg) }],
    fetchImpl: async (req) => {
      if (req.url.endsWith('data/data.json')) {
        return new Response(replyBody, { status: 200, headers: { 'Content-Type': replyType } });
      }
      return new Response('ok', { status: 200 });
    },
  });

  await sw.dispatchLifecycle('install');
  await sw.dispatchLifecycle('activate');

  // Captive portal returns 200 OK HTML
  replyBody = '<html><body>Sign in to Airport Wi-Fi</body></html>';
  replyType = 'text/html';
  const r1 = await sw.dispatchFetch(`${scope}data/data.json`);
  assert.equal(JSON.parse(r1.bodyText).metrics['fulton.labor_force'].value, 2554);
  assert.equal(messages.length, 0, 'Must not broadcast data-updated for HTML response');

  // Malformed schema JSON (missing metrics object)
  replyBody = '{"status":"maintenance"}';
  replyType = 'application/json';
  await sw.dispatchFetch(`${scope}data/data.json`);
  assert.equal(messages.length, 0, 'Must not broadcast data-updated for JSON without metrics');

  // Subsequent request still serves valid cached v1 (cache was not poisoned)
  const r2 = await sw.dispatchFetch(`${scope}data/data.json`);
  assert.equal(JSON.parse(r2.bodyText).metrics['fulton.labor_force'].value, 2554);

  // Install with captive-portal HTML must not cache it
  const swBadInstall = createSwHarness({
    scope,
    fetchImpl: async (req) => {
      if (req.url.endsWith('data/data.json')) {
        return new Response('<html><body>Portal</body></html>', { status: 200, headers: { 'Content-Type': 'text/html' } });
      }
      return new Response('ok', { status: 200 });
    },
  });
  await swBadInstall.dispatchLifecycle('install');
  const dataCache = await swBadInstall.caches.open('thinkwestky-thinkwestky-data-data');
  assert.equal(await dataCache.match(`${scope}data/data.json`), undefined, 'Install cached HTML portal as data.json');
});

test('L2: install fetches all SHELL files with cache: reload and includes all app icons', async () => {
  const scope = 'https://example.org/thinkwestky-data/';
  const sw = createSwHarness({
    scope,
    fetchImpl: async (req) => {
      if (req.url.endsWith('data/data.json')) {
        return new Response(JSON.stringify({ generated: '2026-12-05T19:54:44Z', metrics: {} }), { status: 200 });
      }
      return new Response('ok', { status: 200 });
    },
  });

  await sw.dispatchLifecycle('install');
  const shellCalls = sw.fetchCalls.filter((c) => !c.url.endsWith('data/data.json'));
  const urls = shellCalls.map((c) => c.url);
  assert.ok(urls.includes(`${scope}assets/icons/apple-touch-icon.png`), 'Missing apple-touch-icon.png in SHELL');
  assert.ok(urls.includes(`${scope}assets/icons/icon-maskable-512.png`), 'Missing icon-maskable-512.png in SHELL');
  for (const call of shellCalls) {
    assert.equal(call.cache, 'reload', `Expected cache: 'reload' for ${call.url}, got ${call.cache}`);
  }
});

test('B4 (45-day notice): index.html includes stale-notice element and app.js checks last_checked || generated', () => {
  const html = readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  const js = readFileSync(path.join(ROOT, 'assets/js/app.js'), 'utf8');
  assert.match(html, /id="stale-notice"/);
  assert.match(js, /last_checked\s*\|\|\s*data\.generated/);
});

test('C1 (M8): index.html has strict CSP without frame-ancestors and app.js validates https URLs without inline style attributes', () => {
  const html = readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  const js = readFileSync(path.join(ROOT, 'assets/js/app.js'), 'utf8');
  assert.match(html, /http-equiv="Content-Security-Policy"/i, 'Missing CSP meta tag');
  assert.match(html, /style-src 'self'/, 'CSP must restrict style-src to self');
  assert.doesNotMatch(html, /unsafe-inline/, 'CSP must not allow unsafe-inline');
  assert.doesNotMatch(js, /style="background:/, 'Tooltip must set colors via DOM, not inline style attribute');
  assert.match(js, /protocol\s*===\s*'https:'/, 'app.js must allow only https: source URLs');
});

test('C2 (M9): app.js neutralizes CSV formulas, quotes carriage returns, and keeps real negative numbers', () => {
  const js = readFileSync(path.join(ROOT, 'assets/js/app.js'), 'utf8');
  const m = js.match(/function csvField\([\s\S]*?\n  \}/);
  assert.ok(m, 'Expected csvField function in app.js');
  const fn = vm.runInNewContext(`(${m[0]})`);
  assert.equal(fn(-4.5), '-4.5', 'Real negative number must stay numeric');
  assert.equal(fn('-12.3'), '-12.3', 'Negative numeric string must stay numeric');
  assert.equal(fn('=SUM(A1:A2)'), "'=SUM(A1:A2)");
  assert.equal(fn('+cmd|calc'), "'+cmd|calc");
  assert.equal(fn('-2+3'), "'-2+3");
  assert.equal(fn('@SUM(1,2)'), '"\'@SUM(1,2)"');
  assert.equal(fn('\t=1+1'), "'\t=1+1");
  assert.equal(fn('line1\rline2'), '"line1\rline2"');
  assert.equal(fn('Fulton County, KY'), '"Fulton County, KY"');
});

test('C3 (O3): sw.js rejects empty metrics ({}) in install and staleWhileRevalidate and bumps VERSION to v3', async () => {
  const swSource = readFileSync(SW_PATH, 'utf8');
  assert.match(swSource, /const VERSION = 'v3';/, 'Expected sw.js VERSION bumped to v3');

  const scope = 'https://example.org/thinkwestky-data/';
  const v1 = JSON.stringify({ generated: '2026-12-05T19:54:44Z', metrics: { 'fulton.labor_force': { value: 2554 } } });
  let reply = v1;
  const messages = [];
  const sw = createSwHarness({
    scope,
    clients: [{ postMessage: (msg) => messages.push(msg) }],
    fetchImpl: async (req) => {
      if (req.url.endsWith('data/data.json')) return new Response(reply, { status: 200 });
      return new Response('ok', { status: 200 });
    },
  });
  await sw.dispatchLifecycle('install');
  await sw.dispatchLifecycle('activate');

  // Empty metrics object must be treated as invalid and never replace cached v1
  reply = JSON.stringify({ generated: '2027-01-05T12:00:00Z', metrics: {} });
  await sw.dispatchFetch(`${scope}data/data.json`);
  assert.equal(messages.length, 0, 'Must not broadcast data-updated for empty metrics');

  const r2 = await sw.dispatchFetch(`${scope}data/data.json`);
  assert.equal(JSON.parse(r2.bodyText).metrics['fulton.labor_force'].value, 2554, 'Must keep last good cached copy');

  // Install with empty metrics must not cache it
  const swEmptyInstall = createSwHarness({
    scope,
    fetchImpl: async (req) => {
      if (req.url.endsWith('data/data.json')) return new Response('{"generated":"2027-01-05T00:00:00Z","metrics":{}}', { status: 200 });
      return new Response('ok', { status: 200 });
    },
  });
  await swEmptyInstall.dispatchLifecycle('install');
  const dataCache = await swEmptyInstall.caches.open('thinkwestky-thinkwestky-data-data');
  assert.equal(await dataCache.match(`${scope}data/data.json`), undefined, 'Install must not cache empty metrics');
});

test('C4 (M10): style.css uses darker red for .btn-contact, keeps brand red for decoration, and uses white focus outline in .cta', () => {
  const css = readFileSync(path.join(ROOT, 'assets/css/style.css'), 'utf8');
  assert.match(css, /--red:\s*#f5333f;/, 'Must keep #f5333f for decoration');
  assert.match(css, /--red-ink:\s*#c8202b;/, 'Must keep #c8202b token');
  assert.match(css, /\.btn-contact\s*\{[^}]*background:\s*var\(--red-ink\)/, '.btn-contact must use var(--red-ink)');
  assert.match(css, /\.cta\s+:focus-visible\s*\{[^}]*outline-color:\s*#fff/, '.cta focus-visible must use white outline');
});

test('C5 (M11): chart computes right padding wide enough to keep end-labels inside viewBox', () => {
  const js = readFileSync(path.join(ROOT, 'assets/js/app.js'), 'utf8');
  assert.doesNotMatch(js, /const pad = \{ t: 16, r: 108,/, 'pad.r must not stay hardcoded at 108px');
  assert.match(js, /minTickPx/, 'R4: chart must thin interior x-axis year ticks on narrow screens');
});

test('C6 (L4): app.js removes dead SVGNS, guards getScreenCTM, and validates numeric values/dates', () => {
  const js = readFileSync(path.join(ROOT, 'assets/js/app.js'), 'utf8');
  assert.doesNotMatch(js, /\bSVGNS\b/, 'Unused SVGNS constant should be removed');
  assert.match(js, /if\s*\(!ctm\)\s*return/, 'wireChart must guard null getScreenCTM()');
  assert.match(js, /Number\.isNaN\(d\.getTime\(\)\)/, 'render must guard Invalid Date for generated');
});

test('C9 (L3): app.js recognizes schools by dataset and formats 2011-12 as school year, not December 2011', () => {
  const js = readFileSync(path.join(ROOT, 'assets/js/app.js'), 'utf8');
  assert.match(js, /m\.dataset\s*===\s*'schools'/, 'asOf must identify school metrics by dataset as well as unit');
  assert.match(js, /function fmtPeriod\(p,\s*isSchool\s*=\s*false\)/, 'fmtPeriod must accept isSchool guard');
  assert.doesNotMatch(js, /\.map\(fmtPeriod\)/, 'R3: fmtPeriod must not be passed directly to .map()');
});
