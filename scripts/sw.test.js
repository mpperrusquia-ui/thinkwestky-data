// Service worker, site builder, and unbranded base unit tests (no browser, no network, no API keys).
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { buildSite } from '../base/core/build.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EDP_BUILD_DIR = path.join(ROOT, 'builds', 'fulton-hickman');
const SAMPLE_BUILD_DIR = path.join(ROOT, 'builds', 'sample');
const FIXTURE_DATA = path.join(ROOT, 'scripts', 'fixtures', 'data-2026-12-05.json');
const FIXTURE_CONFIG_PATH = path.join(ROOT, 'scripts', 'fixtures', 'config-2026-12-30.json');

const TMP_ROOT = mkdtempSync(path.join(os.tmpdir(), 'twky-sw-test-'));
// Build a fixed fixture site decoupled from live builds/fulton-hickman/config.json (S3).
const FIXTURE_BUILD_DIR = path.join(TMP_ROOT, 'fixture-build');
cpSync(path.join(EDP_BUILD_DIR, 'assets'), path.join(FIXTURE_BUILD_DIR, 'assets'), { recursive: true });
writeFileSync(path.join(FIXTURE_BUILD_DIR, 'config.json'), readFileSync(FIXTURE_CONFIG_PATH, 'utf8'));
const BUILT_EDP_DIR = path.join(TMP_ROOT, 'fixture-site');
const BUILT_REAL_EDP_DIR = path.join(TMP_ROOT, 'real-edp-site');
const BUILT_SAMPLE_DIR = path.join(TMP_ROOT, 'sample-site');
const edpBuild = buildSite({ buildDir: FIXTURE_BUILD_DIR, outDir: BUILT_EDP_DIR, dataFile: FIXTURE_DATA });
const realEdpBuild = buildSite({ buildDir: EDP_BUILD_DIR, outDir: BUILT_REAL_EDP_DIR });
const sampleBuild = buildSite({ buildDir: SAMPLE_BUILD_DIR, outDir: BUILT_SAMPLE_DIR });
const SW_PATH = path.join(BUILT_EDP_DIR, 'sw.js');

test.after(() => {
  rmSync(TMP_ROOT, { recursive: true, force: true });
});

export function createSwHarness({
  swPath = SW_PATH,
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
    encodeURIComponent,
    Set,
  });
  const code = readFileSync(swPath, 'utf8');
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
    const bodyText = response ? await response.text() : null;
    await Promise.all(waits);
    return { response, bodyText };
  }

  return { store, caches, fetchCalls, dispatchLifecycle, dispatchFetch };
}

test('baseline: every file in sw.js SHELL and manifest.webmanifest exists on disk', () => {
  const swSource = readFileSync(SW_PATH, 'utf8');
  const m = swSource.match(/const SHELL = (\[[\s\S]*?\]);/);
  assert.ok(m, 'SHELL array not found in sw.js');
  const shellPaths = JSON.parse(m[1]);
  assert.ok(shellPaths.length >= 9);
  for (const rel of shellPaths) {
    const full = rel === './' ? path.join(BUILT_EDP_DIR, 'index.html') : path.join(BUILT_EDP_DIR, rel);
    assert.ok(existsSync(full), `Missing SHELL asset: ${rel}`);
  }
  const manifest = JSON.parse(readFileSync(path.join(BUILT_EDP_DIR, 'manifest.webmanifest'), 'utf8'));
  for (const icon of manifest.icons) {
    assert.ok(existsSync(path.join(BUILT_EDP_DIR, icon.src)), `Missing manifest icon: ${icon.src}`);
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
      'thinkwestky::thinkwestky-data::shell::v-old000000000': {
        [`${scope}index.html`]: new Response('old-shell'),
      },
      'thinkwestky-thinkwestky-data-shell-v3': {
        [`${scope}index.html`]: new Response('legacy-v3-shell'),
      },
    },
    fetchImpl: async (req) => {
      if (req.url.endsWith('data/data.json')) {
        return new Response(JSON.stringify({ generated: '2026-12-05T19:54:44Z', metrics: { 'fulton.labor_force': { value: 2554 } } }), { status: 200 });
      }
      return new Response(`fresh:${req.url}`, { status: 200 });
    },
  });

  await sw.dispatchLifecycle('install');
  await sw.dispatchLifecycle('activate');

  const keys = await sw.caches.keys();
  assert.ok(keys.includes('other-project-shell-v1'), `Deleted sibling cache! Keys: ${keys.join(', ')}`);
  assert.ok(keys.includes('other-project-data'), `Deleted sibling data cache! Keys: ${keys.join(', ')}`);
  assert.ok(!keys.includes('thinkwestky::thinkwestky-data::shell::v-old000000000'), 'Failed to clean up own stale shell cache');
  assert.ok(!keys.includes('thinkwestky-thinkwestky-data-shell-v3'), 'Failed to clean up own legacy v3 cache');
  const ownKeys = keys.filter((k) => !k.startsWith('other-project-'));
  assert.ok(ownKeys.length >= 1 && ownKeys.every((k) => k.startsWith('thinkwestky::thinkwestky-data::')), `Expected scoped caches, got: ${ownKeys.join(', ')}`);

  const { bodyText } = await sw.dispatchFetch(`${scope}assets/js/app.js`);
  assert.equal(bodyText, `fresh:${scope}assets/js/app.js`, 'Lookup leaked across unrelated cache');
});

test('3A O2: /a/ service worker never shares or deletes /a-test/ caches (new or legacy)', async () => {
  const scopeA = 'https://example.org/a/';
  const sw = createSwHarness({
    scope: scopeA,
    initialCaches: {
      // Another deployment at /a-test/ using both new :: and legacy v3 naming
      'thinkwestky::a-test::shell::v-abc123456789': {
        'https://example.org/a-test/index.html': new Response('a-test-shell'),
      },
      'thinkwestky::a-test::data': {
        'https://example.org/a-test/data/data.json': new Response('{"metrics":{"x":{"value":1}}}'),
      },
      'thinkwestky-a-test-shell-v3': {
        'https://example.org/a-test/index.html': new Response('a-test-legacy-v3'),
      },
      'thinkwestky-a-test-data': {
        'https://example.org/a-test/data/data.json': new Response('{"metrics":{"x":{"value":2}}}'),
      },
      // Own old caches at /a/ that SHOULD be cleaned up by exact name / scoped prefix
      'thinkwestky::a::shell::v-000000000000': {
        [`${scopeA}index.html`]: new Response('a-old-shell'),
      },
      'thinkwestky-a-shell-v3': {
        [`${scopeA}index.html`]: new Response('a-legacy-v3'),
      },
      'thinkwestky-a-data': {
        [`${scopeA}data/data.json`]: new Response('{"metrics":{"fulton.labor_force":{"value":2554}}}'),
      },
    },
    fetchImpl: async (req) => {
      if (req.url.endsWith('data/data.json')) {
        return new Response(JSON.stringify({ generated: '2026-12-05T19:54:44Z', metrics: { 'fulton.labor_force': { value: 2554 } } }), { status: 200 });
      }
      return new Response(`fresh:${req.url}`, { status: 200 });
    },
  });

  await sw.dispatchLifecycle('install');
  await sw.dispatchLifecycle('activate');

  const keys = await sw.caches.keys();
  assert.ok(keys.includes('thinkwestky::a-test::shell::v-abc123456789'), 'Deleted /a-test/ new shell cache!');
  assert.ok(keys.includes('thinkwestky::a-test::data'), 'Deleted /a-test/ new data cache!');
  assert.ok(keys.includes('thinkwestky-a-test-shell-v3'), 'Deleted /a-test/ legacy v3 shell cache!');
  assert.ok(keys.includes('thinkwestky-a-test-data'), 'Deleted /a-test/ legacy v3 data cache!');
  assert.ok(!keys.includes('thinkwestky::a::shell::v-000000000000'), 'Did not delete own old shell cache');
  assert.ok(!keys.includes('thinkwestky-a-shell-v3'), 'Did not delete own exact legacy v3 shell cache');
  assert.ok(!keys.includes('thinkwestky-a-data'), 'Did not delete own exact legacy data cache');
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

  const r1 = await sw.dispatchFetch(`${scope}data/data.json`);
  assert.equal(JSON.parse(r1.bodyText).metrics['fulton.labor_force'].value, 2554);

  currentData = v2;
  const r2 = await sw.dispatchFetch(`${scope}data/data.json`);
  assert.equal(JSON.parse(r2.bodyText).metrics['fulton.labor_force'].value, 2554);
  assert.deepEqual(messages.map((m) => m.type), ['data-updated']);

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

  replyBody = '<html><body>Sign in to Airport Wi-Fi</body></html>';
  replyType = 'text/html';
  const r1 = await sw.dispatchFetch(`${scope}data/data.json`);
  assert.equal(JSON.parse(r1.bodyText).metrics['fulton.labor_force'].value, 2554);
  assert.equal(messages.length, 0, 'Must not broadcast data-updated for HTML response');

  replyBody = '{"status":"maintenance"}';
  replyType = 'application/json';
  await sw.dispatchFetch(`${scope}data/data.json`);
  assert.equal(messages.length, 0, 'Must not broadcast data-updated for JSON without metrics');

  const r2 = await sw.dispatchFetch(`${scope}data/data.json`);
  assert.equal(JSON.parse(r2.bodyText).metrics['fulton.labor_force'].value, 2554);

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
  const dataCache = await swBadInstall.caches.open('thinkwestky::thinkwestky-data::data');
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
  assert.ok(urls.includes(`${scope}assets/site-config.json`), 'Missing assets/site-config.json in SHELL');
  for (const call of shellCalls) {
    assert.equal(call.cache, 'reload', `Expected cache: 'reload' for ${call.url}, got ${call.cache}`);
  }
});

test('B4 (45-day notice): built index.html includes stale-notice element and app.js checks last_checked || generated', () => {
  const html = readFileSync(path.join(BUILT_EDP_DIR, 'index.html'), 'utf8');
  const js = readFileSync(path.join(BUILT_EDP_DIR, 'assets/js/app.js'), 'utf8');
  assert.match(html, /id="stale-notice"/);
  assert.match(js, /last_checked\s*\|\|\s*data\.generated/);
});

test('C1 (M8): built index.html has strict CSP without frame-ancestors and app.js validates https URLs without inline style attributes', () => {
  const html = readFileSync(path.join(BUILT_EDP_DIR, 'index.html'), 'utf8');
  const js = readFileSync(path.join(BUILT_EDP_DIR, 'assets/js/app.js'), 'utf8');
  assert.match(html, /http-equiv="Content-Security-Policy"/i, 'Missing CSP meta tag');
  assert.match(html, /style-src 'self'/, 'CSP must restrict style-src to self');
  assert.doesNotMatch(html, /unsafe-inline/, 'CSP must not allow unsafe-inline');
  assert.doesNotMatch(html, /frame-ancestors/i, 'CSP must allow iframe embedding');
  assert.doesNotMatch(js, /style="background:/, 'Tooltip must set colors via DOM, not inline style attribute');
  assert.match(js, /protocol\s*===\s*'https:'/, 'app.js must allow only https: source URLs');
});

test('C2 (M9): app.js neutralizes CSV formulas, quotes carriage returns, and keeps real negative numbers', () => {
  const js = readFileSync(path.join(BUILT_EDP_DIR, 'assets/js/app.js'), 'utf8');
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

test('C3 (O3): sw.js rejects empty metrics ({}) in install and staleWhileRevalidate and sets automatic hashed VERSION', async () => {
  const swSource = readFileSync(SW_PATH, 'utf8');
  assert.match(swSource, /const VERSION = "v-[0-9a-f]{12}";/, 'Expected automatic deterministic hashed VERSION in built sw.js');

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

  reply = JSON.stringify({ generated: '2027-01-05T12:00:00Z', metrics: {} });
  await sw.dispatchFetch(`${scope}data/data.json`);
  assert.equal(messages.length, 0, 'Must not broadcast data-updated for empty metrics');

  const r2 = await sw.dispatchFetch(`${scope}data/data.json`);
  assert.equal(JSON.parse(r2.bodyText).metrics['fulton.labor_force'].value, 2554, 'Must keep last good cached copy');

  const swEmptyInstall = createSwHarness({
    scope,
    fetchImpl: async (req) => {
      if (req.url.endsWith('data/data.json')) return new Response('{"generated":"2027-01-05T00:00:00Z","metrics":{}}', { status: 200 });
      return new Response('ok', { status: 200 });
    },
  });
  await swEmptyInstall.dispatchLifecycle('install');
  const dataCache = await swEmptyInstall.caches.open('thinkwestky::thinkwestky-data::data');
  assert.equal(await dataCache.match(`${scope}data/data.json`), undefined, 'Install must not cache empty metrics');
});

test('C4 (M10): EDP theme.css uses darker red for .btn-contact, keeps brand red for decoration, and base style.css uses white focus outline in .cta', () => {
  const baseCss = readFileSync(path.join(BUILT_EDP_DIR, 'assets/css/style.css'), 'utf8');
  const themeCss = readFileSync(path.join(BUILT_EDP_DIR, 'assets/css/theme.css'), 'utf8');
  assert.match(themeCss, /--accent-2:\s*#f5333f;/, 'Must keep #f5333f for decoration in EDP theme');
  assert.match(themeCss, /--accent-2-ink:\s*#c8202b;/, 'Must keep #c8202b token in EDP theme');
  assert.match(baseCss, /\.btn-contact\s*\{[^}]*background:\s*var\(--accent-2-ink\)/, '.btn-contact must use var(--accent-2-ink)');
  assert.match(baseCss, /\.cta\s+:focus-visible\s*\{[^}]*outline-color:\s*#fff/, '.cta focus-visible must use white outline');
});

test('C5 (M11): chart computes right padding wide enough to keep end-labels inside viewBox', () => {
  const js = readFileSync(path.join(BUILT_EDP_DIR, 'assets/js/app.js'), 'utf8');
  assert.doesNotMatch(js, /const pad = \{ t: 16, r: 108,/, 'pad.r must not stay hardcoded at 108px');
  assert.match(js, /minTickPx/, 'R4: chart must thin interior x-axis year ticks on narrow screens');
});

test('C6 (L4): app.js removes dead SVGNS, guards getScreenCTM, and validates numeric values/dates', () => {
  const js = readFileSync(path.join(BUILT_EDP_DIR, 'assets/js/app.js'), 'utf8');
  assert.doesNotMatch(js, /\bSVGNS\b/, 'Unused SVGNS constant should be removed');
  assert.match(js, /if\s*\(!ctm\)\s*return/, 'wireChart must guard null getScreenCTM()');
  assert.match(js, /Number\.isNaN\(d\.getTime\(\)\)/, 'render must guard Invalid Date for generated');
});

test('C9 (L3): app.js uses period_type and recognizes schools without misformatting 2011-12 as December 2011', () => {
  const js = readFileSync(path.join(BUILT_EDP_DIR, 'assets/js/app.js'), 'utf8');
  assert.match(js, /period_type/, 'app.js must use explicit period_type');
  assert.match(js, /m\?\.dataset\s*===\s*'schools'/, 'fallback must still recognize pre-3A school dataset');
  assert.doesNotMatch(js, /\.map\(fmtPeriod\)/, 'R3: fmtPeriod must not be passed directly to .map()');
});

// ---------------------------------------------------------------- Stage 3A tests

function walkFiles(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(full));
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

test('3A brand-leak: base/ and built sample site contain zero EDP names, places, colors, contact details, logo, or font', () => {
  const forbidden = [
    /\bfulton\b/i,
    /\bhickman\b/i,
    /\bkentucky\b/i,
    /thinkwestky/i,
    /\bedp\b/i,
    /270-970-2170/,
    /director@/i,
    /montserrat/i,
    /#1a428a/i,
    /#12306a/i,
    /#f5333f/i,
    /#c8202b/i,
    /#a11822/i,
    /#eef2f9/i,
    /logo\.svg/i,
    /\b21075\b/,
    /\b21105\b/,
    /\b2102100\b/,
    /\b2102070\b/,
    /\b2102790\b/,
    /builds\//,
  ];
  const targets = [
    ...walkFiles(path.join(ROOT, 'base')),
    ...walkFiles(BUILT_SAMPLE_DIR),
  ];
  assert.ok(targets.length >= 15, 'Expected base/ and built sample files to scan');
  const hits = [];
  for (const file of targets) {
    const text = readFileSync(file, 'utf8');
    for (const re of forbidden) {
      if (re.test(text)) hits.push(`${path.relative(ROOT, file)} matched ${re}`);
    }
  }
  assert.deepEqual(hits, [], `EDP branding leaked into base/ or sample site:\n  - ${hits.join('\n  - ')}`);
});

test('3A auto-hash: SW version is deterministic, ignores data.json changes, and changes on config or page edits', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'twky-hash-'));
  try {
    const bCopy = path.join(dir, 'build');
    cpSync(SAMPLE_BUILD_DIR, bCopy, { recursive: true });

    const out1 = path.join(dir, 'out1');
    const out2 = path.join(dir, 'out2');
    const r1 = buildSite({ buildDir: bCopy, outDir: out1 });
    const r2 = buildSite({ buildDir: bCopy, outDir: out2 });
    assert.equal(r1.version, r2.version, 'Same input must produce identical SW version');

    // Change data/data.json only -> SW version MUST stay identical
    const dataPath = path.join(bCopy, 'data', 'data.json');
    const dataObj = JSON.parse(readFileSync(dataPath, 'utf8'));
    dataObj.metrics['river.labor_force'].value = 6100;
    dataObj.metrics['river.employed'].value = 5830;
    writeFileSync(dataPath, JSON.stringify(dataObj, null, 2));
    const rDataChanged = buildSite({ buildDir: bCopy, outDir: path.join(dir, 'out3') });
    assert.equal(rDataChanged.version, r1.version, 'data.json change must NOT change SW version');

    // Change config.json (e.g. accent color) -> SW version MUST change
    const cfgPath = path.join(bCopy, 'config.json');
    const cfgObj = JSON.parse(readFileSync(cfgPath, 'utf8'));
    cfgObj.theme = { accent: '#115533' };
    writeFileSync(cfgPath, JSON.stringify(cfgObj, null, 2));
    const rCfgChanged = buildSite({ buildDir: bCopy, outDir: path.join(dir, 'out4') });
    assert.notEqual(rCfgChanged.version, r1.version, 'config.json change MUST change SW version');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('3A config-only: adding a county, changing colors, hiding a section, and toggling header work via config.json alone', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'twky-cfgonly-'));
  try {
    // Plain sample default: no header, no logo, no contact, Sample data label, sources footer present
    const sampleHtml = readFileSync(path.join(BUILT_SAMPLE_DIR, 'index.html'), 'utf8');
    assert.doesNotMatch(sampleHtml, /<header class="site-header">/, 'Plain sample build must have no header');
    assert.doesNotMatch(sampleHtml, /id="contact"/, 'Plain sample build must have no contact section');
    assert.match(sampleHtml, /Sample data/, 'Sample build must be clearly labeled Sample data');
    assert.match(sampleHtml, /<h2>Sources<\/h2>/, 'Sources footer must always show');

    const bCopy = path.join(dir, 'build');
    cpSync(SAMPLE_BUILD_DIR, bCopy, { recursive: true });
    const cfgPath = path.join(bCopy, 'config.json');
    const cfg = JSON.parse(readFileSync(cfgPath, 'utf8'));
    // Add 3rd county, change accent color, hide schools section, turn header ON
    cfg.counties.push({ key: 'summit', name: 'Summit County', short_name: 'Summit Co.', state: 'XX', fips: '99005' });
    cfg.theme = { accent: '#0f5132' };
    cfg.sections = ['workforce', 'history', 'demographics'];
    cfg.header = { enabled: true, action: { label: 'Get help', href: 'https://example.org/help' } };
    writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));

    const out = path.join(dir, 'out');
    buildSite({ buildDir: bCopy, outDir: out });
    const html = readFileSync(path.join(out, 'index.html'), 'utf8');
    const theme = readFileSync(path.join(out, 'assets/css/theme.css'), 'utf8');
    const runtime = JSON.parse(readFileSync(path.join(out, 'assets/site-config.json'), 'utf8'));

    assert.equal(runtime.counties.length, 3, 'Adding a county via config must propagate to runtime site-config');
    assert.match(theme, /--accent:\s*#0f5132;/, 'Color change must propagate to theme.css');
    assert.doesNotMatch(html, /id="schools"/, 'Hiding schools section must remove it from HTML');
    assert.match(html, /<header class="site-header">/, 'Enabling header via config must render header');
    assert.match(html, /<h2>Sources<\/h2>/, 'Sources footer must still always show');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('3A sample build sanity: sample and live EDP builds assemble cleanly without sites.json', () => {
  assert.ok(sampleBuild.files.includes('index.html'));
  assert.ok(sampleBuild.files.includes('sw.js'));
  assert.ok(sampleBuild.files.includes('data/data.json'));
  assert.ok(edpBuild.files.includes('data/data.json'));
  assert.ok(realEdpBuild.files.includes('index.html'));
  assert.ok(realEdpBuild.files.includes('sw.js'));
  assert.ok(realEdpBuild.files.includes('data/data.json'));
  assert.ok(!realEdpBuild.files.some((f) => f.includes('sites.json')), 'sites.json must never be published');
});

test("S5: buildSite preserves literal $&, $', $$, and {{SECTIONS}} in page wording and sw.js placeholders", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'twky-s5-'));
  try {
    const bCopy = path.join(dir, 'build');
    cpSync(SAMPLE_BUILD_DIR, bCopy, { recursive: true });
    mkdirSync(path.join(bCopy, 'assets'), { recursive: true });
    writeFileSync(path.join(bCopy, 'assets', 'price$$tag.txt'), 'ok');

    const cfgPath = path.join(bCopy, 'config.json');
    const cfg = JSON.parse(readFileSync(cfgPath, 'utf8'));
    cfg.page.title = 'Title $& $$ {{HEADING}}';
    cfg.page.description = "Desc $& $' $$ {{SOURCES_ITEMS}}";
    cfg.page.heading = "Heading $' $$ {{LEDE}}";
    cfg.page.lede = "Exact text: $& and $' and $$ and {{SECTIONS}} stay literal.";
    writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));

    const out = path.join(dir, 'out');
    buildSite({ buildDir: bCopy, outDir: out });
    const html = readFileSync(path.join(out, 'index.html'), 'utf8');
    const sw = readFileSync(path.join(out, 'sw.js'), 'utf8');

    assert.ok(
      html.includes('<title>Title $&amp; $$ {{HEADING}}</title>'),
      `Title was corrupted: ${html.match(/<title>[\s\S]*?<\/title>/)?.[0]}`,
    );
    assert.ok(
      html.includes('<meta name="description" content="Desc $&amp; $&#39; $$ {{SOURCES_ITEMS}}">'),
      `Description was corrupted: ${html.match(/<meta name="description"[^>]*>/)?.[0]}`,
    );
    assert.ok(
      html.includes('<h1>Heading $&#39; $$ {{LEDE}}</h1>'),
      `Heading was corrupted: ${html.match(/<h1>[\s\S]*?<\/h1>/)?.[0]}`,
    );
    assert.ok(
      html.includes('<p class="lede">Exact text: $&amp; and $&#39; and $$ and {{SECTIONS}} stay literal.</p>'),
      `Lede was corrupted: ${html.match(/<p class="lede">[\s\S]*?<\/p>/)?.[0]}`,
    );
    assert.equal(
      (html.match(/id="workforce"/g) || []).length,
      1,
      'Real workforce section must still appear exactly once',
    );
    assert.ok(
      sw.includes('"assets/price$$tag.txt"'),
      `sw.js SHELL corrupted $$ in filename: ${sw.match(/const SHELL = \[[\s\S]*?\];/)?.[0]}`,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('3B embed build: embed/v1/ reuses base renderer/styles, keeps strict CSP, hides chrome by default, and supports config opt-in', () => {
  assert.ok(edpBuild.files.includes('embed/v1/index.html'), 'EDP build missing embed/v1/index.html');
  assert.ok(edpBuild.files.includes('embed/v1/embed.js'), 'EDP build missing embed/v1/embed.js');
  assert.ok(sampleBuild.files.includes('embed/v1/index.html'), 'Sample build missing embed/v1/index.html');
  assert.ok(sampleBuild.files.includes('embed/v1/embed.js'), 'Sample build missing embed/v1/embed.js');

  const mainHtml = readFileSync(path.join(BUILT_EDP_DIR, 'index.html'), 'utf8');
  const embedHtml = readFileSync(path.join(BUILT_EDP_DIR, 'embed/v1/index.html'), 'utf8');
  const embedJs = readFileSync(path.join(BUILT_EDP_DIR, 'embed/v1/embed.js'), 'utf8');

  // Strict CSP matches main page exactly, with no unsafe-inline and no frame-ancestors
  const mainCsp = mainHtml.match(/http-equiv="Content-Security-Policy"\s+content="([^"]+)"/i)?.[1];
  const embedCsp = embedHtml.match(/http-equiv="Content-Security-Policy"\s+content="([^"]+)"/i)?.[1];
  assert.ok(mainCsp && embedCsp, 'Both main and embed HTML must define CSP');
  assert.equal(embedCsp, mainCsp, 'Embed CSP must be just as strict as main page CSP');
  assert.doesNotMatch(embedCsp, /unsafe-inline|frame-ancestors/i);

  // Reuses existing CSS/JS/data without copying them under embed/v1/
  assert.match(embedHtml, /href="\.\.\/\.\.\/assets\/css\/style\.css"/);
  assert.match(embedHtml, /href="\.\.\/\.\.\/assets\/css\/theme\.css"/);
  assert.match(embedHtml, /src="\.\.\/\.\.\/assets\/js\/app\.js"/);
  assert.ok(!edpBuild.files.some((f) => f.startsWith('embed/v1/') && !['embed/v1/index.html', 'embed/v1/embed.js'].includes(f)));

  // EDP embed hides header, logo, contact, and CTA by default, while keeping sources & font
  assert.doesNotMatch(embedHtml, /<header class="site-header">/);
  assert.doesNotMatch(embedHtml, /logo\.svg/);
  assert.doesNotMatch(embedHtml, /id="contact"/);
  assert.doesNotMatch(embedHtml, /class="cta"/);
  assert.match(embedHtml, /<h2>Sources<\/h2>/);
  assert.match(embedHtml, /href="https:\/\/www\.bls\.gov\/lau\/"\s+target="_blank"\s+rel="noopener noreferrer"/);
  assert.match(embedHtml, /href="\.\.\/\.\.\/assets\/fonts\/montserrat-latin-wght\.woff2"/);
  assert.match(embedHtml, /id="stale-notice"/);

  // embed.js uses CSSOM styles (CSP-safe) and no global assignments
  assert.doesNotMatch(embedJs, /setAttribute\(\s*['"]style['"]/);
  assert.doesNotMatch(embedJs, /\bwindow\.\w+\s*=/);
  assert.match(embedJs, /Fulton & Hickman County Data/);

  // Config-only opt-in: embed: { header: true, contact: true } turns on header/logo and contact + preserves $&/$$ in heading
  const dir = mkdtempSync(path.join(os.tmpdir(), 'twky-embed-optin-'));
  try {
    const bCopy = path.join(dir, 'build');
    cpSync(EDP_BUILD_DIR, bCopy, { recursive: true });
    const cfgPath = path.join(bCopy, 'config.json');
    const cfg = JSON.parse(readFileSync(cfgPath, 'utf8'));
    cfg.embed = { header: true, contact: true };
    cfg.page.heading = "Data $& $' $$ Heading";
    writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));
    const out = path.join(dir, 'out');
    buildSite({ buildDir: bCopy, outDir: out, dataFile: FIXTURE_DATA });

    const optHtml = readFileSync(path.join(out, 'embed/v1/index.html'), 'utf8');
    const optJs = readFileSync(path.join(out, 'embed/v1/embed.js'), 'utf8');
    assert.match(optHtml, /<header class="site-header">/);
    assert.match(optHtml, /src="\.\.\/\.\.\/assets\/logo\.svg"/);
    assert.match(optHtml, /id="contact"/);
    assert.match(optHtml, /href="https:\/\/thinkwestky\.org\/"\s+target="_blank"\s+rel="noopener noreferrer"/);
    assert.ok(optJs.includes(JSON.stringify("Data $& $' $$ Heading")), 'embed.js must preserve literal $&, $\', $$');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('3B embed offline SW: sw.js caches embed/v1/, serves ?section= offline, and keeps main page offline copy intact', async () => {
  const scope = 'https://example.org/thinkwestky-data/';
  const v1 = JSON.stringify({ generated: '2026-12-05T19:54:44Z', metrics: { 'fulton.labor_force': { value: 2554 } } });
  let online = true;
  const sw = createSwHarness({
    scope,
    fetchImpl: async (req) => {
      if (!online) throw new Error('offline');
      if (req.url.endsWith('data/data.json')) return new Response(v1, { status: 200 });
      if (req.url.endsWith('/embed/v1/') || req.url.endsWith('/embed/v1/index.html')) {
        return new Response('<html data-embed="1">embed-shell</html>', { status: 200 });
      }
      return new Response('<html>main-shell</html>', { status: 200 });
    },
  });

  await sw.dispatchLifecycle('install');
  await sw.dispatchLifecycle('activate');

  const urls = sw.fetchCalls.map((c) => c.url);
  assert.ok(urls.includes(`${scope}embed/v1/`), 'SW install must precache embed/v1/');
  assert.ok(urls.includes(`${scope}embed/v1/embed.js`), 'SW install must precache embed/v1/embed.js');

  online = false;
  // Query-string embed navigation works offline via ignoreSearch and returns embed shell (not main shell)
  const embedHit = await sw.dispatchFetch(`${scope}embed/v1/?section=workforce`, { mode: 'navigate' });
  assert.equal(embedHit.response.status, 200);
  assert.match(embedHit.bodyText, /data-embed="1"/);

  // Unknown subpath under embed/v1/ falls back to embed/v1/, not main index.html
  const embedFallback = await sw.dispatchFetch(`${scope}embed/v1/unknown`, { mode: 'navigate' });
  assert.match(embedFallback.bodyText, /data-embed="1"/);

  // Main page and data.json remain completely intact offline
  const mainHit = await sw.dispatchFetch(`${scope}`, { mode: 'navigate' });
  assert.match(mainHit.bodyText, /main-shell/);
  const dataHit = await sw.dispatchFetch(`${scope}data/data.json`);
  assert.equal(JSON.parse(dataHit.bodyText).metrics['fulton.labor_force'].value, 2554);
});
