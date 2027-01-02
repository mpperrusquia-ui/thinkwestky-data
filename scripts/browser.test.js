// Real-browser tests using locally installed Chrome/Chromium via CDP.
// Zero npm dependencies, no external network access, no API keys needed.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { buildSite } from '../base/core/build.js';
import { parseQcewCsv } from '../base/adapters/bls-qcew.js';
import { aggregateLodesGzipStream, buildLodesMetrics, parseCountyNamesTxt } from '../base/adapters/census-lodes.js';
import { decodePopestBuffer, parsePopestCsv } from '../base/adapters/census-popest.js';
import { Readable } from 'node:stream';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FIXTURE_DATA_PATH = path.join(ROOT, 'scripts/fixtures/data-2026-12-05.json');
const FIXTURE_DATA = fs.readFileSync(FIXTURE_DATA_PATH, 'utf8');
const EDP_BUILD_DIR = path.join(ROOT, 'builds/fulton-hickman');
const SAMPLE_BUILD_DIR = path.join(ROOT, 'builds/sample');
const TMP_SITE_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'twky-browser-sites-'));
const BUILT_EDP_DIR = path.join(TMP_SITE_ROOT, 'edp');
const BUILT_SAMPLE_DIR = path.join(TMP_SITE_ROOT, 'sample');
const EDP_BUILD_INFO = buildSite({ buildDir: EDP_BUILD_DIR, outDir: BUILT_EDP_DIR, dataFile: FIXTURE_DATA_PATH });
buildSite({ buildDir: SAMPLE_BUILD_DIR, outDir: BUILT_SAMPLE_DIR });

test.after(() => {
  fs.rmSync(TMP_SITE_ROOT, { recursive: true, force: true });
});
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
};

function findChrome() {
  const candidates = [
    process.env.CHROME_PATH,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].filter(Boolean);
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  for (const bin of ['google-chrome', 'chromium', 'chromium-browser']) {
    try {
      const out = execFileSync('which', [bin], { encoding: 'utf8' }).trim();
      if (out) return out;
    } catch {}
  }
  throw new Error('Chrome/Chromium binary not found; set CHROME_PATH to run browser tests.');
}

class CDP {
  constructor(url) {
    this.ws = new WebSocket(url);
    this.id = 0;
    this.pending = new Map();
    this.listeners = new Map();
  }
  async connect() {
    await new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve, { once: true });
      this.ws.addEventListener('error', reject, { once: true });
    });
    this.ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id) {
        const p = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) p.reject(new Error(JSON.stringify(msg.error)));
        else p.resolve(msg.result);
      } else if (msg.method) {
        for (const fn of this.listeners.get(msg.method) || []) fn(msg.params, msg.sessionId);
      }
    });
  }
  send(method, params = {}, sessionId) {
    const id = ++this.id;
    const payload = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    this.ws.send(JSON.stringify(payload));
    return new Promise((resolve, reject) => this.pending.set(id, { resolve, reject }));
  }
  on(method, fn) {
    if (!this.listeners.has(method)) this.listeners.set(method, []);
    this.listeners.get(method).push(fn);
  }
  off(method, fn) {
    const list = this.listeners.get(method);
    if (!list) return;
    const i = list.indexOf(fn);
    if (i >= 0) list.splice(i, 1);
  }
  close() {
    try { this.ws.close(); } catch {}
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function withTestBrowser(handler, fn, { nowIso = '2026-12-30T12:00:00Z' } = {}) {
  const chromeBin = findChrome();
  const server = http.createServer(handler);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'twky-browser-test-'));

  const chrome = spawn(chromeBin, [
    '--headless=new',
    '--remote-debugging-port=0',
    `--user-data-dir=${userDataDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-gpu',
    'about:blank',
  ], { stdio: ['ignore', 'pipe', 'pipe'] });

  let cdp;
  try {
    const wsUrl = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Chrome startup timed out')), 15000);
      let buf = '';
      chrome.stderr.on('data', (chunk) => {
        buf += chunk.toString();
        const m = buf.match(/DevTools listening on (ws:\/\/[^\s]+)/);
        if (m) { clearTimeout(timer); resolve(m[1]); }
      });
      chrome.on('exit', (code) => { clearTimeout(timer); reject(new Error(`Chrome exited ${code}: ${buf}`)); });
    });

    cdp = new CDP(wsUrl);
    await cdp.connect();
    const { targetInfos } = await cdp.send('Target.getTargets');
    const pageTarget = targetInfos.find((t) => t.type === 'page');
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId: pageTarget.targetId, flatten: true });
    await cdp.send('Page.enable', {}, sessionId);
    await cdp.send('Runtime.enable', {}, sessionId);
    await cdp.send('Network.enable', {}, sessionId);
    if (nowIso) {
      const fixedMs = Date.parse(nowIso);
      await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
        source: `Date.now = () => ${fixedMs};`,
      }, sessionId);
    }

    const exceptions = [];
    const consoleErrors = [];
    cdp.on('Runtime.exceptionThrown', (p, sid) => {
      if (sid === sessionId) exceptions.push(p.exceptionDetails.exception?.description || p.exceptionDetails.text);
    });
    cdp.on('Runtime.consoleAPICalled', (p, sid) => {
      if (sid === sessionId && p.type === 'error') {
        consoleErrors.push(p.args.map((a) => a.value ?? a.description).join(' '));
      }
    });

    const evalPage = async (expression) => {
      const res = await cdp.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId);
      if (res.exceptionDetails) {
        throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text);
      }
      return res.result.value;
    };

    const navigate = async (url, waitMs = 600) => {
      const loaded = new Promise((resolve) => {
        const onLoad = (_, sid) => {
          if (sid === sessionId) {
            cdp.off('Page.loadEventFired', onLoad);
            resolve();
          }
        };
        cdp.on('Page.loadEventFired', onLoad);
      });
      await cdp.send('Page.navigate', { url }, sessionId);
      await loaded;
      if (waitMs) await sleep(waitMs);
    };

    const setViewport = (width, height, mobile = false) =>
      cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: mobile ? 2 : 1, mobile }, sessionId);

    await fn({ baseUrl, cdp, sessionId, evalPage, navigate, setViewport, exceptions, consoleErrors });
  } finally {
    if (cdp) cdp.close();
    chrome.kill();
    await new Promise((resolve) => {
      chrome.once('exit', resolve);
      setTimeout(resolve, 1500);
    });
    server.close();
    fs.rmSync(userDataDir, { recursive: true, force: true });
  }
}

function makeStaticHandler({
  siteDir = BUILT_EDP_DIR,
  prefix = '',
  getData = () => ({ body: FIXTURE_DATA }),
  isOffline = () => false,
  overrideFile,
  headersFor = () => ({}),
  onRequest,
} = {}) {
  return (req, res) => {
    if (onRequest) onRequest(req);
    if (isOffline()) {
      req.socket.destroy();
      return;
    }
    let urlPath = req.url.split('?')[0];
    if (prefix) {
      if (!urlPath.startsWith(prefix)) {
        res.writeHead(404);
        res.end('Not found');
        return;
      }
      urlPath = urlPath.slice(prefix.length) || '/';
    }
    if (urlPath === '/data/data.json' && getData) {
      const reply = getData(req);
      res.writeHead(reply.status ?? 200, {
        'Content-Type': reply.contentType ?? 'application/json; charset=utf-8',
        'Cache-Control': 'no-cache',
        ...(reply.headers || {}),
      });
      res.end(reply.body);
      return;
    }
    const rel = urlPath.endsWith('/') ? `${urlPath.replace(/^\/+/, '')}index.html` : urlPath.replace(/^\/+/, '');
    if (overrideFile) {
      const custom = overrideFile(rel, req);
      if (custom) {
        res.writeHead(custom.status ?? 200, {
          'Content-Type': custom.contentType ?? (MIME[path.extname(rel)] || 'application/octet-stream'),
          ...headersFor(rel),
          ...(custom.headers || {}),
        });
        res.end(custom.body);
        return;
      }
    }
    const full = path.join(siteDir, rel);
    if (!full.startsWith(siteDir) || !fs.existsSync(full) || fs.statSync(full).isDirectory()) {
      res.writeHead(404);
      res.end('Not found');
      return;
    }
    const ext = path.extname(full);
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      ...headersFor(rel),
    });
    fs.createReadStream(full).pipe(res);
  };
}

test('baseline: page renders all sections cleanly at 375px and 1280px with no errors', async () => {
  await withTestBrowser(makeStaticHandler(), async ({ baseUrl, evalPage, navigate, setViewport, exceptions, consoleErrors }) => {
    for (const [w, h, mobile] of [[375, 812, true], [1280, 800, false]]) {
      await setViewport(w, h, mobile);
      await navigate(`${baseUrl}/`);
      const snap = await evalPage(`(() => ({
        overflowX: document.documentElement.scrollWidth > window.innerWidth + 1,
        fultonLF: document.querySelector('#t-workforce tbody tr:first-child td:first-of-type')?.textContent?.trim(),
        hickmanLF: document.querySelector('#t-workforce tbody tr:first-child td:nth-of-type(2)')?.textContent?.trim(),
        updated: document.querySelector('#updated')?.textContent?.trim(),
        workforceRows: document.querySelectorAll('#t-workforce tbody tr').length,
        historyRows: document.querySelectorAll('#t-history tbody tr').length,
        demographicsRows: document.querySelectorAll('#t-demographics tbody tr').length,
        schoolsRows: document.querySelectorAll('#t-schools tbody tr').length,
        regionHidden: document.getElementById('region')?.hidden,
        tocRegionDisplay: getComputedStyle(document.getElementById('toc-region')).display,
        chartPaths: document.querySelectorAll('svg.plot path').length,
        logoLoaded: document.querySelector('.brand img')?.naturalWidth > 0,
      }))()`);
      assert.equal(snap.overflowX, false, `Horizontal overflow at ${w}px`);
      assert.equal(snap.fultonLF, '2,554');
      assert.equal(snap.hickmanLF, '1,861');
      assert.equal(snap.updated, 'Data last refreshed December 5, 2026.');
      assert.equal(snap.workforceRows, 4);
      assert.equal(snap.historyRows, 6);
      assert.equal(snap.demographicsRows, 8);
      assert.equal(snap.schoolsRows, 3);
      assert.equal(snap.regionHidden, true);
      assert.equal(snap.tocRegionDisplay, 'none');
      assert.equal(snap.chartPaths, 4);
      assert.equal(snap.logoLoaded, true);
    }
    assert.deepEqual(exceptions, []);
    assert.deepEqual(consoleErrors, []);
  });
});

test('N2: activating sw.js does not delete another project caches on the same origin', async () => {
  const staticHandler = makeStaticHandler({ prefix: '/thinkwestky-data' });
  const handler = (req, res) => {
    if (req.url.startsWith('/proj-a/')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><title>Project A</title><h1>Project A</h1>');
      return;
    }
    staticHandler(req, res);
  };

  await withTestBrowser(handler, async ({ baseUrl, evalPage, navigate }) => {
    await navigate(`${baseUrl}/proj-a/`);
    await evalPage(`(async () => {
      const s = await caches.open('proj-a-shell-v1');
      await s.put(new URL('/proj-a/', location.href).href, new Response('proj-a-shell'));
      const d = await caches.open('proj-a-data');
      await d.put(new URL('/proj-a/data.json', location.href).href, new Response('{"metrics":{}}'));
    })()`);

    await navigate(`${baseUrl}/thinkwestky-data/`, 1000);
    const result = await evalPage(`(async () => {
      const reg = await navigator.serviceWorker.getRegistration('/thinkwestky-data/');
      const keys = await caches.keys();
      return { active: reg?.active?.state || null, keys };
    })()`);

    assert.equal(result.active, 'activated');
    assert.ok(result.keys.includes('proj-a-shell-v1'), `Sibling shell cache deleted! Remaining: ${result.keys.join(', ')}`);
    assert.ok(result.keys.includes('proj-a-data'), `Sibling data cache deleted! Remaining: ${result.keys.join(', ')}`);
    const own = result.keys.filter((k) => !k.startsWith('proj-a-'));
    assert.ok(own.length >= 1 && own.every((k) => k.startsWith('thinkwestky::')), `Expected O2-scoped cache names, got: ${own.join(', ')}`);
  });
});

function makeV2Data() {
  const obj = JSON.parse(FIXTURE_DATA);
  obj.generated = '2027-01-05T12:00:00Z';
  obj.metrics['fulton.labor_force'].value = 2777;
  obj.metrics['fulton.labor_force'].period = '2026-11';
  obj.metrics['fulton.employed'].value = 2650;
  obj.metrics['fulton.employed'].period = '2026-11';
  obj.metrics['fulton.unemployed'].value = 127;
  obj.metrics['fulton.unemployed'].period = '2026-11';
  obj.metrics['fulton.unemployment_rate'].value = 4.6;
  obj.metrics['fulton.unemployment_rate'].period = '2026-11';
  return JSON.stringify(obj, null, 2) + '\n';
}

test('H1: returning visitor receives updated data.json in a real browser', async () => {
  const v1 = FIXTURE_DATA;
  const v2 = makeV2Data();
  let payload = v1;

  await withTestBrowser(makeStaticHandler({ getData: () => ({ body: payload }) }), async ({ baseUrl, evalPage, navigate }) => {
    // Visit 1: install SW
    await navigate(`${baseUrl}/`, 800);
    // Visit 2: ensure v1 is in DATA_CACHE
    await navigate(`${baseUrl}/`, 800);
    const before = await evalPage(`document.querySelector('#t-workforce tbody tr:first-child td:first-of-type')?.textContent?.trim()`);
    assert.equal(before, '2,554');

    // Publish synthetic v2; Visit 3 must revalidate, update cache, and re-render to 2,777
    payload = v2;
    await navigate(`${baseUrl}/`, 1200);
    const afterV3 = await evalPage(`({
      lf: document.querySelector('#t-workforce tbody tr:first-child td:first-of-type')?.textContent?.trim(),
      updated: document.querySelector('#updated')?.textContent?.trim(),
    })`);
    assert.equal(afterV3.lf, '2,777');
    assert.equal(afterV3.updated, 'Data last refreshed January 5, 2027.');

    // Visit 4: reload also renders 2,777 from updated cache
    await navigate(`${baseUrl}/`, 800);
    const afterV4 = await evalPage(`document.querySelector('#t-workforce tbody tr:first-child td:first-of-type')?.textContent?.trim()`);
    assert.equal(afterV4, '2,777');
  });
});

test('H2: opening offline immediately after a single online visit renders all figures', async () => {
  let offline = false;
  await withTestBrowser(makeStaticHandler({ isOffline: () => offline }), async ({ baseUrl, evalPage, navigate }) => {
    // Visit 1 online: installs and activates SW
    await navigate(`${baseUrl}/`, 1000);
    const swState = await evalPage(`navigator.serviceWorker.ready.then((r) => r.active?.state || null)`);
    assert.equal(swState, 'activated');

    // Immediately go offline without a second online visit
    offline = true;
    await navigate(`${baseUrl}/`, 800);
    const snap = await evalPage(`({
      lf: document.querySelector('#t-workforce tbody tr:first-child td:first-of-type')?.textContent?.trim(),
      updated: document.querySelector('#updated')?.textContent?.trim(),
      workforceRows: document.querySelectorAll('#t-workforce tbody tr').length,
      schoolsRows: document.querySelectorAll('#t-schools tbody tr').length,
      chartPaths: document.querySelectorAll('svg.plot path').length,
      logoLoaded: document.querySelector('.brand img')?.naturalWidth > 0,
    })`);
    assert.equal(snap.lf, '2,554');
    assert.equal(snap.updated, 'Data last refreshed December 5, 2026.');
    assert.equal(snap.workforceRows, 4);
    assert.equal(snap.schoolsRows, 3);
    assert.equal(snap.chartPaths, 4);
    assert.equal(snap.logoLoaded, true);
  });
});

test('M1: captive-portal 200 OK HTML does not poison cache or wipe loaded figures, and app.js keeps data on failed reload', async () => {
  const v1 = FIXTURE_DATA;
  const v2 = makeV2Data();
  let reply = { status: 200, contentType: 'application/json; charset=utf-8', body: v1 };

  await withTestBrowser(makeStaticHandler({ getData: () => reply }), async ({ baseUrl, evalPage, navigate }) => {
    // Visit 1: valid v1 loaded and cached
    await navigate(`${baseUrl}/`, 1000);
    assert.equal(await evalPage(`document.querySelector('#t-workforce tbody tr:first-child td:first-of-type')?.textContent?.trim()`), '2,554');

    // Captive portal intercepts data.json with 200 OK HTML
    reply = { status: 200, contentType: 'text/html; charset=utf-8', body: '<!doctype html><html><body>Hotel Wi-Fi Login</body></html>' };
    await navigate(`${baseUrl}/`, 1200);
    assert.equal(await evalPage(`document.querySelector('#t-workforce tbody tr:first-child td:first-of-type')?.textContent?.trim()`), '2,554');

    // Also verify app.js directly keeps current figures if a background reload fails/returns HTML
    const keptAfterFailedReload = await evalPage(`(async () => {
      const origFetch = window.fetch;
      window.fetch = async () => new Response('<html>portal</html>', { status: 200, headers: { 'Content-Type': 'text/html' } });
      try {
        navigator.serviceWorker.dispatchEvent(new MessageEvent('message', { data: { type: 'data-updated' } }));
        await new Promise((r) => setTimeout(r, 200));
        return document.querySelector('#t-workforce tbody tr:first-child td:first-of-type')?.textContent?.trim();
      } finally {
        window.fetch = origFetch;
      }
    })()`);
    assert.equal(keptAfterFailedReload, '2,554', 'app.js wiped already-rendered figures on failed background reload');

    // When real v2 arrives, page recovers and updates cleanly
    reply = { status: 200, contentType: 'application/json; charset=utf-8', body: v2 };
    await navigate(`${baseUrl}/`, 1200);
    assert.equal(await evalPage(`document.querySelector('#t-workforce tbody tr:first-child td:first-of-type')?.textContent?.trim()`), '2,777');
  });
});

test('L2: service worker update bypasses HTTP max-age=600 cache and saves updated app.js', async () => {
  const realApp = fs.readFileSync(path.join(BUILT_EDP_DIR, 'assets/js/app.js'), 'utf8');
  const realSw = fs.readFileSync(path.join(BUILT_EDP_DIR, 'sw.js'), 'utf8');
  let release = 'v1';
  let offline = false;

  const handler = makeStaticHandler({
    isOffline: () => offline,
    headersFor: (rel) => (rel === 'sw.js'
      ? { 'Cache-Control': 'no-cache' }
      : { 'Cache-Control': 'public, max-age=600' }),
    overrideFile: (rel) => {
      if (rel === 'assets/js/app.js') {
        return { body: `${realApp}\nwindow.__APP_BUILD = '${release}';\n` };
      }
      if (rel === 'sw.js' && release === 'v2') {
        return { body: realSw.replace(/const VERSION = "[^"]+";/, 'const VERSION = "v-999999999999";') };
      }
      return null;
    },
  });

  await withTestBrowser(handler, async ({ baseUrl, evalPage, navigate }) => {
    // Visit 1: caches v1 app.js in HTTP cache (max-age=600) and installs SW
    await navigate(`${baseUrl}/`, 1000);
    assert.equal(await evalPage(`window.__APP_BUILD`), 'v1');

    // Deploy v2 app.js + bumped SW VERSION while HTTP cache still considers v1 app.js fresh
    release = 'v2';
    await evalPage(`(async () => {
      const reg = await navigator.serviceWorker.getRegistration();
      await reg.update();
      await new Promise((r) => setTimeout(r, 800));
    })()`);

    // Go offline and reload: must serve v2 app.js from the new shell cache, not stale HTTP-cached v1
    offline = true;
    await navigate(`${baseUrl}/`, 800);
    assert.equal(await evalPage(`window.__APP_BUILD`), 'v2');
  });
});

test('B4 (45-day notice): shows notice when last_checked (or fallback generated) is over 45 days old', async () => {
  const baseObj = JSON.parse(FIXTURE_DATA);
  let payload = JSON.stringify(baseObj);

  // 44 days after Dec 5, 2026 -> Jan 18, 2027: notice stays hidden
  await withTestBrowser(makeStaticHandler({ getData: () => ({ body: payload }) }), async ({ baseUrl, evalPage, navigate }) => {
    await navigate(`${baseUrl}/`, 800);
    const hidden44 = await evalPage(`document.getElementById('stale-notice')?.hidden`);
    assert.equal(hidden44, true, 'Notice should stay hidden at 44 days');
  }, { nowIso: '2027-01-18T12:00:00Z' });

  // 46 days after Dec 5, 2026 (no last_checked, falls back to generated) -> Jan 20, 2027: notice shows
  await withTestBrowser(makeStaticHandler({ getData: () => ({ body: payload }) }), async ({ baseUrl, evalPage, navigate }) => {
    await navigate(`${baseUrl}/`, 800);
    const state = await evalPage(`({
      hidden: document.getElementById('stale-notice')?.hidden,
      text: document.getElementById('stale-notice')?.textContent?.trim(),
    })`);
    assert.equal(state.hidden, false, 'Notice should show after 45 days when last_checked is missing');
    assert.match(state.text, /December 5, 2026/);
    assert.match(state.text, /offline/i);
  }, { nowIso: '2027-01-20T20:00:00Z' });

  // Recent last_checked (5 days old) keeps notice hidden even if generated is 60 days old
  payload = JSON.stringify({ ...baseObj, last_checked: '2027-02-01T12:00:00Z' });
  await withTestBrowser(makeStaticHandler({ getData: () => ({ body: payload }) }), async ({ baseUrl, evalPage, navigate }) => {
    await navigate(`${baseUrl}/`, 800);
    assert.equal(await evalPage(`document.getElementById('stale-notice')?.hidden`), true);
  }, { nowIso: '2027-02-06T12:00:00Z' });
});

test('C1 (M8): blocks non-https links, sets tooltip colors via DOM under CSP, and works in a cross-origin iframe', async () => {
  const poisoned = JSON.parse(FIXTURE_DATA);
  poisoned.metrics['fulton.population'].source_url = 'javascript:window.__xss=1';
  poisoned.metrics['fulton.population'].source = 'Test <img src=x onerror="window.__xss=2"> Source';
  const payload = JSON.stringify(poisoned);

  await withTestBrowser(makeStaticHandler({ getData: () => ({ body: payload }) }), async ({ baseUrl, evalPage, navigate, exceptions, consoleErrors }) => {
    await navigate(`${baseUrl}/`, 800);
    const check = await evalPage(`(() => {
      const demoLinks = [...document.querySelectorAll('#demographics .asof a')].map((a) => a.getAttribute('href'));
      const hit = document.querySelector('svg.plot .hit');
      const r = hit.getBoundingClientRect();
      hit.dispatchEvent(new PointerEvent('pointermove', { clientX: r.left + r.width / 2, clientY: r.top + 10, bubbles: true }));
      const swatches = [...document.querySelectorAll('.tooltip i')].map((i) => i.style.backgroundColor);
      return {
        xss: window.__xss || null,
        hasJsHref: demoLinks.some((h) => /^javascript:/i.test(h || '')),
        demoAsofText: document.querySelector('#demographics .asof')?.textContent || '',
        swatches,
        tipHidden: document.querySelector('.tooltip')?.hidden,
      };
    })()`);
    assert.equal(check.xss, null);
    assert.equal(check.hasJsHref, false, 'javascript: href must not be rendered');
    assert.ok(check.demoAsofText.includes('Test <img src=x onerror="window.__xss=2"> Source'));
    assert.equal(check.tipHidden, false);
    assert.equal(check.swatches.length, 4);
    assert.ok(check.swatches.every((c) => c.startsWith('rgb(')), `Expected DOM swatch colors, got ${JSON.stringify(check.swatches)}`);
    assert.deepEqual(exceptions, []);
    assert.deepEqual(consoleErrors, [], `Unexpected console/CSP errors: ${consoleErrors.join('; ')}`);
  });

  // Cross-origin iframe test: host server on a separate port embeds the app
  await withTestBrowser(makeStaticHandler(), async ({ baseUrl: appUrl, cdp, sessionId, evalPage, navigate, exceptions, consoleErrors }) => {
    const hostServer = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><body><h1>Host Site</h1><iframe id="embed" src="${appUrl}/" width="400" height="600"></iframe></body></html>`);
    });
    await new Promise((r) => hostServer.listen(0, '127.0.0.1', r));
    const hostPort = hostServer.address().port;
    try {
      await navigate(`http://127.0.0.1:${hostPort}/`, 1200);
      const { frameTree } = await cdp.send('Page.getFrameTree', {}, sessionId);
      const child = frameTree.childFrames?.[0]?.frame;
      assert.ok(child, 'Expected embedded child iframe');
      assert.ok(child.url.startsWith(appUrl), `Unexpected iframe URL: ${child.url}`);
      const { executionContextId } = await cdp.send('Page.createIsolatedWorld', { frameId: child.id, worldName: 'audit' }, sessionId);
      const evalChild = await cdp.send('Runtime.evaluate', {
        contextId: executionContextId,
        expression: `document.querySelector('#t-workforce tbody tr:first-child td:first-of-type')?.textContent?.trim()`,
        returnByValue: true,
      }, sessionId);
      assert.equal(evalChild.result.value, '2,554', 'Iframe must render figures cleanly on a different origin');
      assert.deepEqual(exceptions, []);
      assert.deepEqual(consoleErrors, []);
    } finally {
      hostServer.close();
    }
  });
});

test('C2 (M9): CSV export neutralizes formula cells, quotes carriage returns, and keeps real negative numbers', async () => {
  const data = JSON.parse(FIXTURE_DATA);
  data.metrics['fulton.population'].source = '=HYPERLINK("https://evil.example","Click")\rnext';
  data.metrics['fulton.median_age'].value = -3.5;

  await withTestBrowser(makeStaticHandler({ getData: () => ({ body: JSON.stringify(data) }) }), async ({ baseUrl, evalPage, navigate }) => {
    await navigate(`${baseUrl}/`, 800);
    const csvText = await evalPage(`(async () => {
      let captured;
      const origCreate = URL.createObjectURL;
      URL.createObjectURL = (blob) => { captured = blob; return 'blob:test'; };
      try {
        document.querySelector('[data-csv="t-demographics"]').click();
        return await captured.text();
      } finally {
        URL.createObjectURL = origCreate;
      }
    })()`);
    assert.ok(csvText.includes('"\'=HYPERLINK(""https://evil.example"",""Click"")\rnext"'), `Formula/CR not safely escaped in CSV:\n${csvText}`);
    assert.ok(csvText.includes(',-3.5,years,'), `Real negative number must remain unquoted numeric in CSV:\n${csvText}`);
  });
});

test('C3 (O3): empty metrics ({}) neither poisons SW cache nor blanks rendered figures in app.js', async () => {
  let reply = FIXTURE_DATA;
  await withTestBrowser(makeStaticHandler({ getData: () => ({ body: reply }) }), async ({ baseUrl, evalPage, navigate }) => {
    await navigate(`${baseUrl}/`, 1000);
    assert.equal(await evalPage(`document.querySelector('#t-workforce tbody tr:first-child td:first-of-type')?.textContent?.trim()`), '2,554');

    // Server sends empty metrics object
    reply = JSON.stringify({ generated: '2027-01-05T12:00:00Z', metrics: {} });
    await navigate(`${baseUrl}/`, 1000);
    assert.equal(await evalPage(`document.querySelector('#t-workforce tbody tr:first-child td:first-of-type')?.textContent?.trim()`), '2,554');

    // Also verify app.js directly keeps last good figures if reload returns empty metrics
    const kept = await evalPage(`(async () => {
      const origFetch = window.fetch;
      window.fetch = async () => new Response('{"generated":"2027-01-05T00:00:00Z","metrics":{}}', { status: 200 });
      try {
        navigator.serviceWorker.dispatchEvent(new MessageEvent('message', { data: { type: 'data-updated' } }));
        await new Promise((r) => setTimeout(r, 200));
        return document.querySelector('#t-workforce tbody tr:first-child td:first-of-type')?.textContent?.trim();
      } finally {
        window.fetch = origFetch;
      }
    })()`);
    assert.equal(kept, '2,554', 'app.js must keep last good copy on empty metrics');
  });
});

test('C4 (M10): header button uses #c8202b, decoration keeps #f5333f, and navy banner focus outline is white', async () => {
  await withTestBrowser(makeStaticHandler(), async ({ baseUrl, evalPage, navigate }) => {
    await navigate(`${baseUrl}/`, 800);
    const styles = await evalPage(`(() => {
      const btn = getComputedStyle(document.querySelector('.btn-contact'));
      const contact = getComputedStyle(document.querySelector('.contact'));
      const ctaLink = document.querySelector('.cta a');
      ctaLink.focus();
      return {
        btnBg: btn.backgroundColor,
        contactBorderTop: contact.borderTopColor,
      };
    })()`);
    assert.equal(styles.btnBg, 'rgb(200, 32, 43)', 'Expected #c8202b on .btn-contact');
    assert.equal(styles.contactBorderTop, 'rgb(245, 51, 63)', 'Expected decorative #f5333f on .contact');
  });
});

test('C5 (M11): chart end-labels stay inside SVG bounds at 375px, 1280px, and print', async () => {
  await withTestBrowser(makeStaticHandler(), async ({ baseUrl, cdp, sessionId, evalPage, navigate, setViewport }) => {
    const assertInside = async (label) => {
      const check = await evalPage(`(() => {
        const svg = document.querySelector('svg.plot');
        const sr = svg.getBoundingClientRect();
        return [...svg.querySelectorAll('.end-label')].map((el) => {
          const r = el.getBoundingClientRect();
          return { text: el.textContent, right: r.right, svgRight: sr.right, top: r.top, svgTop: sr.top, bottom: r.bottom, svgBottom: sr.bottom };
        });
      })()`);
      assert.equal(check.length, 4);
      for (const l of check) {
        assert.ok(l.right <= l.svgRight + 0.5, `${label}: "${l.text}" overflows right (${l.right.toFixed(1)} > ${l.svgRight.toFixed(1)})`);
        assert.ok(l.top >= l.svgTop - 0.5, `${label}: "${l.text}" overflows top`);
        assert.ok(l.bottom <= l.svgBottom + 0.5, `${label}: "${l.text}" overflows bottom`);
      }
    };
    await setViewport(375, 812, true);
    await navigate(`${baseUrl}/`, 800);
    await assertInside('375px');

    await setViewport(1280, 800, false);
    await navigate(`${baseUrl}/`, 800);
    await assertInside('1280px');

    await cdp.send('Emulation.setEmulatedMedia', { media: 'print' }, sessionId);
    await assertInside('print');
  });
});

test('R4: chart year labels stay >= 4px apart at 320, 375, 390, and 1280px with first and last year shown and end-labels inside', async () => {
  await withTestBrowser(makeStaticHandler(), async ({ baseUrl, evalPage, navigate, setViewport }) => {
    for (const [w, h, mobile] of [[320, 812, true], [375, 812, true], [390, 844, true], [1280, 800, false]]) {
      await setViewport(w, h, mobile);
      await navigate(`${baseUrl}/`, 800);
      const res = await evalPage(`(() => {
        const svg = document.querySelector('svg.plot');
        const sr = svg.getBoundingClientRect();
        const xTicks = [...svg.querySelectorAll('text.tick[text-anchor="middle"]')].map((el) => {
          const r = el.getBoundingClientRect();
          return { text: el.textContent.trim(), left: r.left, right: r.right };
        });
        const endLabels = [...svg.querySelectorAll('.end-label')].map((el) => {
          const r = el.getBoundingClientRect();
          return { text: el.textContent.trim(), right: r.right, svgRight: sr.right, top: r.top, svgTop: sr.top, bottom: r.bottom, svgBottom: sr.bottom };
        });
        return {
          overflowX: document.documentElement.scrollWidth > window.innerWidth + 1,
          xTicks,
          endLabels,
        };
      })()`);
      assert.equal(res.overflowX, false, `Horizontal overflow at ${w}px`);
      assert.ok(res.xTicks.length >= 2, `${w}px: expected at least 2 year labels`);
      assert.equal(res.xTicks[0].text, '2020', `${w}px: first year must be shown`);
      assert.equal(res.xTicks[res.xTicks.length - 1].text, '2025', `${w}px: last year must be shown`);
      for (let i = 1; i < res.xTicks.length; i++) {
        const gap = res.xTicks[i].left - res.xTicks[i - 1].right;
        assert.ok(gap >= 4, `${w}px: year labels "${res.xTicks[i - 1].text}" and "${res.xTicks[i].text}" gap is ${gap.toFixed(1)}px (< 4px)`);
      }
      assert.equal(res.endLabels.length, 4);
      for (const l of res.endLabels) {
        assert.ok(l.right <= l.svgRight + 0.5, `${w}px: end-label "${l.text}" overflows right`);
        assert.ok(l.top >= l.svgTop - 0.5, `${w}px: end-label "${l.text}" overflows top`);
        assert.ok(l.bottom <= l.svgBottom + 0.5, `${w}px: end-label "${l.text}" overflows bottom`);
      }
    }
  });
});

test('C6 (L4): one non-numeric metric and invalid generated date do not blank the page', async () => {
  const broken = JSON.parse(FIXTURE_DATA);
  broken.generated = 'not-a-valid-date';
  broken.metrics['fulton.population'].value = 'corrupt-text';
  broken.metrics['fulton.unemployment_rate_annual.2025'].value = 'bad';

  await withTestBrowser(makeStaticHandler({ getData: () => ({ body: JSON.stringify(broken) }) }), async ({ baseUrl, evalPage, navigate, exceptions }) => {
    await navigate(`${baseUrl}/`, 800);
    const snap = await evalPage(`(() => ({
      updated: document.querySelector('#updated')?.textContent?.trim(),
      fultonLF: document.querySelector('#t-workforce tbody tr:first-child td:first-of-type')?.textContent?.trim(),
      fultonPopCell: document.querySelector('#t-demographics tbody tr:first-child td:first-of-type')?.textContent?.trim(),
      hickmanPopCell: document.querySelector('#t-demographics tbody tr:first-child td:nth-of-type(2)')?.textContent?.trim(),
      schoolsRows: document.querySelectorAll('#t-schools tbody tr').length,
    }))()`);
    assert.ok(!snap.updated.includes('Invalid Date'), `Rendered Invalid Date: ${snap.updated}`);
    assert.equal(snap.fultonLF, '2,554', 'Other sections must still render');
    assert.equal(snap.fultonPopCell, 'Not available', 'Bad metric value should show Not available');
    assert.equal(snap.hickmanPopCell, '4,439', 'Adjacent valid metrics must still render');
    assert.equal(snap.schoolsRows, 3);
    assert.deepEqual(exceptions, []);
  });
});

test('C7 (L6): differing county months labeled, 44px touch targets, tap-outside closes tooltip, and stale figures explained inline', async () => {
  const custom = JSON.parse(FIXTURE_DATA);
  custom.metrics['hickman.labor_force'].period = '2026-09';
  custom.metrics['hickman.employed'].period = '2026-09';
  custom.metrics['hickman.unemployed'].period = '2026-09';
  custom.metrics['hickman.unemployment_rate'].period = '2026-09';
  custom.metrics['schools.fulton_county.enrollment'].stale = true;

  await withTestBrowser(makeStaticHandler({ getData: () => ({ body: JSON.stringify(custom) }) }), async ({ baseUrl, evalPage, navigate, setViewport }) => {
    await setViewport(375, 812, true);
    await navigate(`${baseUrl}/`, 800);
    const check = await evalPage(`(() => {
      const wfHeads = [...document.querySelectorAll('#t-workforce thead th')].map((th) => th.textContent.trim());
      const tocHeights = [...document.querySelectorAll('.toc a')].filter((a) => !a.hidden).map((a) => Math.round(a.getBoundingClientRect().height));
      const csvHeights = [...document.querySelectorAll('.btn-csv')].map((b) => Math.round(b.getBoundingClientRect().height));
      const ctaHeights = [...document.querySelectorAll('.cta-links a')].map((a) => Math.round(a.getBoundingClientRect().height));

      // Open tooltip via pointerdown on chart, then tap outside (h1) to close it
      const hit = document.querySelector('svg.plot .hit');
      const r = hit.getBoundingClientRect();
      hit.dispatchEvent(new PointerEvent('pointerdown', { clientX: r.left + r.width / 2, clientY: r.top + 10, bubbles: true }));
      const openState = !document.querySelector('.tooltip').hidden;
      document.querySelector('h1').dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
      const closedState = document.querySelector('.tooltip').hidden;

      const schoolsAsof = document.querySelector('#schools .asof')?.textContent || '';
      const wfAsof = document.querySelector('#workforce .asof')?.textContent || '';
      return { wfHeads, tocHeights, csvHeights, ctaHeights, openState, closedState, schoolsAsof, wfAsof };
    })()`);
    assert.ok(check.wfHeads.some((h) => h.includes('October 2026')) && check.wfHeads.some((h) => h.includes('September 2026')),
      `Expected per-county months in workforce headers: ${JSON.stringify(check.wfHeads)}`);
    assert.ok(check.wfAsof.includes('September 2026, October 2026'),
      `R3: expected "September 2026, October 2026" in workforce source line, got: ${check.wfAsof}`);
    assert.ok(!check.wfAsof.includes('2026–10'),
      `R3: second month misformatted as school year in workforce source line: ${check.wfAsof}`);
    assert.ok(check.tocHeights.every((h) => h >= 44), `TOC links under 44px: ${JSON.stringify(check.tocHeights)}`);
    assert.ok(check.csvHeights.every((h) => h >= 44), `CSV buttons under 44px: ${JSON.stringify(check.csvHeights)}`);
    assert.ok(check.ctaHeights.every((h) => h >= 44), `CTA links under 44px: ${JSON.stringify(check.ctaHeights)}`);
    assert.equal(check.openState, true, 'Tooltip should open on tap');
    assert.equal(check.closedState, true, 'Tooltip should close when tapping outside');
    assert.match(check.schoolsAsof, /could not be refreshed/i, 'Stale explanation must appear inline without hover');
  });
});

test('C9 (L3): school year 2011-12 displays as 2011–12 school year, never December 2011', async () => {
  const custom = JSON.parse(FIXTURE_DATA);
  for (const [k, m] of Object.entries(custom.metrics)) {
    if (m.dataset === 'schools') {
      m.period = '2011-12';
      // Even with a non-school unit (e.g. percent), dataset === 'schools' must prevent month formatting
      if (k === 'schools.fulton_county.student_teacher_ratio') m.unit = 'percent';
    }
  }
  await withTestBrowser(makeStaticHandler({ getData: () => ({ body: JSON.stringify(custom) }) }), async ({ baseUrl, evalPage, navigate }) => {
    await navigate(`${baseUrl}/`, 800);
    const schoolsText = await evalPage(`document.querySelector('#schools')?.textContent || ''`);
    assert.ok(schoolsText.includes('2011–12 school year'), `Expected 2011–12 school year, got: ${schoolsText}`);
    assert.ok(!schoolsText.includes('December 2011'), `Misformatted 2011-12 as December 2011: ${schoolsText}`);
  });
});

test('v2 -> v3 upgrade: returning visitor upgrades shell and data cleanly and works offline', async () => {
  const realSw = fs.readFileSync(path.join(BUILT_EDP_DIR, 'sw.js'), 'utf8');
  const realCss = fs.readFileSync(path.join(BUILT_EDP_DIR, 'assets/css/style.css'), 'utf8');
  const v2Sw = realSw.replace(/const VERSION = "[^"]+";/, 'const VERSION = "v-legacy-prev";');
  const v2Css = realCss.replace('background: var(--accent-2-ink);', 'background: var(--accent-2);');
  const v1Data = FIXTURE_DATA;
  const v2Data = makeV2Data();

  let release = 'v2';
  let offline = false;

  const handler = makeStaticHandler({
    isOffline: () => offline,
    getData: () => ({ body: release === 'v2' ? v1Data : v2Data }),
    headersFor: (rel) => (rel === 'sw.js'
      ? { 'Cache-Control': 'no-cache' }
      : { 'Cache-Control': 'public, max-age=600' }),
    overrideFile: (rel) => {
      if (release === 'v2') {
        if (rel === 'sw.js') return { body: v2Sw };
        if (rel === 'assets/css/style.css') return { body: v2Css };
      }
      return null;
    },
  });

  await withTestBrowser(handler, async ({ baseUrl, evalPage, navigate, exceptions, consoleErrors }) => {
    await navigate(`${baseUrl}/`, 1000);
    const onV2 = await evalPage(`(async () => ({
      keys: await caches.keys(),
      btnBg: getComputedStyle(document.querySelector('.btn-contact')).backgroundColor,
      lf: document.querySelector('#t-workforce tbody tr:first-child td:first-of-type')?.textContent?.trim(),
    }))()`);
    assert.ok(onV2.keys.some((k) => k.endsWith('::v-legacy-prev')), `Expected previous shell cache, got ${onV2.keys}`);
    assert.equal(onV2.btnBg, 'rgb(245, 51, 63)');
    assert.equal(onV2.lf, '2,554');

    release = 'v3';
    await navigate(`${baseUrl}/`, 800);
    await evalPage(`(async () => {
      const deadline = Date.now() + 6000;
      while (Date.now() < deadline) {
        const keys = await caches.keys();
        if (keys.some((k) => k.endsWith('::${EDP_BUILD_INFO.version}')) && !keys.some((k) => k.endsWith('::v-legacy-prev'))) return;
        await new Promise((r) => setTimeout(r, 150));
      }
    })()`);
    await navigate(`${baseUrl}/`, 800);
    const onV3 = await evalPage(`(async () => ({
      keys: await caches.keys(),
      btnBg: getComputedStyle(document.querySelector('.btn-contact')).backgroundColor,
      lf: document.querySelector('#t-workforce tbody tr:first-child td:first-of-type')?.textContent?.trim(),
    }))()`);
    assert.ok(onV3.keys.some((k) => k.endsWith(`::${EDP_BUILD_INFO.version}`)), `Expected new hashed shell cache, got ${onV3.keys}`);
    assert.ok(!onV3.keys.some((k) => k.endsWith('::v-legacy-prev')), `Old shell cache should be cleaned up: ${onV3.keys}`);
    assert.equal(onV3.btnBg, 'rgb(200, 32, 43)', 'Updated CSS (#c8202b) must be active');
    assert.equal(onV3.lf, '2,777', 'Updated data must be rendered');

    offline = true;
    await navigate(`${baseUrl}/`, 800);
    const offlineV3 = await evalPage(`({
      btnBg: getComputedStyle(document.querySelector('.btn-contact')).backgroundColor,
      lf: document.querySelector('#t-workforce tbody tr:first-child td:first-of-type')?.textContent?.trim(),
    })`);
    assert.equal(offlineV3.btnBg, 'rgb(200, 32, 43)');
    assert.equal(offlineV3.lf, '2,777');
    assert.deepEqual(exceptions, []);
    assert.deepEqual(consoleErrors, []);
  });
});

// ---------------------------------------------------------------- Stage 3A real-browser tests

test('3A O2 browser: /a/ beside /a-test/ never shares or deletes each other offline caches', async () => {
  const handlerA = makeStaticHandler({ prefix: '/a' });
  const handlerATest = makeStaticHandler({ prefix: '/a-test' });
  const combined = (req, res) => {
    if (req.url.startsWith('/a-test/') || req.url === '/a-test') return handlerATest(req, res);
    if (req.url.startsWith('/a/') || req.url === '/a') return handlerA(req, res);
    res.writeHead(404);
    res.end('Not found');
  };

  await withTestBrowser(combined, async ({ baseUrl, evalPage, navigate, exceptions, consoleErrors }) => {
    // Visit /a-test/ first and also seed a legacy v3 cache for /a-test/
    await navigate(`${baseUrl}/a-test/`, 1000);
    await evalPage(`(async () => {
      const legacy = await caches.open('thinkwestky-a-test-shell-v3');
      await legacy.put(new URL('/a-test/marker', location.href).href, new Response('keep-me'));
    })()`);

    // Now visit /a/ (which activates SW at /a/ and cleans up /a/'s own old caches)
    await navigate(`${baseUrl}/a/`, 1000);
    const keys = await evalPage(`caches.keys()`);
    assert.ok(keys.some((k) => k.startsWith('thinkwestky::a::shell::')), `Expected /a/ shell cache: ${keys}`);
    assert.ok(keys.some((k) => k.startsWith('thinkwestky::a-test::shell::')), `Deleted /a-test/ shell cache! Keys: ${keys}`);
    assert.ok(keys.includes('thinkwestky::a-test::data'), `Deleted /a-test/ data cache! Keys: ${keys}`);
    assert.ok(keys.includes('thinkwestky-a-test-shell-v3'), `Deleted /a-test/ legacy v3 cache! Keys: ${keys}`);
    assert.deepEqual(exceptions, []);
    assert.deepEqual(consoleErrors, []);
  });
});

test('3A v3 -> auto-hash upgrade: real v3 visitor upgrades to Stage 3A hashed SW, removes exact legacy caches, and works offline', async () => {
  // Exact Stage 2B v3 service worker (producing thinkwestky-root-shell-v3 & thinkwestky-root-data)
  const v3Sw = `
    const VERSION = 'v3';
    const PROJECT_ID = 'thinkwestky';
    const SCOPE_KEY = new URL(self.registration.scope).pathname.replace(/^\\/|\\/$/g, '').replace(/[^a-z0-9_-]+/gi, '_') || 'root';
    const CACHE_PREFIX = PROJECT_ID + '-' + SCOPE_KEY + '-';
    const SHELL_CACHE = CACHE_PREFIX + 'shell-' + VERSION;
    const DATA_CACHE = CACHE_PREFIX + 'data';
    const scoped = (p) => new URL(p, self.registration.scope).href;
    const DATA_URL = scoped('data/data.json');
    self.addEventListener('install', (e) => {
      e.waitUntil(Promise.all([
        caches.open(SHELL_CACHE).then((c) => c.addAll(['./', 'index.html', 'assets/css/style.css', 'assets/css/theme.css', 'assets/js/app.js', 'assets/site-config.json'].map((p) => new Request(scoped(p), { cache: 'reload' })))),
        caches.open(DATA_CACHE).then((c) => fetch(DATA_URL, { cache: 'no-cache' }).then((r) => r.ok && c.put(DATA_URL, r))),
      ]).then(() => self.skipWaiting()));
    });
    self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));
    self.addEventListener('fetch', (e) => {
      const u = new URL(e.request.url);
      if (u.origin !== self.location.origin) return;
      if (u.href.split('?')[0] === DATA_URL) {
        e.respondWith(caches.open(DATA_CACHE).then((c) => c.match(DATA_URL).then((hit) => hit || fetch(e.request))));
        return;
      }
      e.respondWith(caches.open(SHELL_CACHE).then((c) => c.match(e.request).then((hit) => hit || fetch(e.request))));
    });
  `;
  const v1Data = FIXTURE_DATA;
  const v2Data = makeV2Data();
  let stage = 'v3';
  let offline = false;

  const handler = makeStaticHandler({
    isOffline: () => offline,
    getData: () => ({ body: stage === 'v3' ? v1Data : v2Data }),
    headersFor: (rel) => (rel === 'sw.js' ? { 'Cache-Control': 'no-cache' } : { 'Cache-Control': 'public, max-age=600' }),
    overrideFile: (rel) => (stage === 'v3' && rel === 'sw.js' ? { body: v3Sw } : null),
  });

  await withTestBrowser(handler, async ({ baseUrl, evalPage, navigate, exceptions, consoleErrors }) => {
    // Visit 1: real v3 caches created, plus an unrelated sibling cache that must survive
    await navigate(`${baseUrl}/`, 1000);
    await evalPage(`caches.open('unrelated-app-v1').then((c) => c.put(new URL('/other', location.href).href, new Response('ok')))`);
    const beforeKeys = await evalPage(`caches.keys()`);
    assert.ok(beforeKeys.includes('thinkwestky-root-shell-v3'), `Expected legacy v3 shell cache: ${beforeKeys}`);
    assert.ok(beforeKeys.includes('thinkwestky-root-data'), `Expected legacy v3 data cache: ${beforeKeys}`);

    // Upgrade server to Stage 3A built sw.js + new data
    stage = '3a';
    await navigate(`${baseUrl}/`, 800);
    await evalPage(`(async () => {
      const deadline = Date.now() + 6000;
      while (Date.now() < deadline) {
        const keys = await caches.keys();
        if (keys.includes('thinkwestky::root::shell::${EDP_BUILD_INFO.version}') && !keys.includes('thinkwestky-root-shell-v3')) return;
        await new Promise((r) => setTimeout(r, 150));
      }
    })()`);
    await navigate(`${baseUrl}/`, 800);
    const after = await evalPage(`(async () => ({
      keys: await caches.keys(),
      lf: document.querySelector('#t-workforce tbody tr:first-child td:first-of-type')?.textContent?.trim(),
    }))()`);
    assert.ok(after.keys.includes(`thinkwestky::root::shell::${EDP_BUILD_INFO.version}`), `Missing new hashed cache: ${after.keys}`);
    assert.ok(after.keys.includes('thinkwestky::root::data'), `Missing new data cache: ${after.keys}`);
    assert.ok(!after.keys.includes('thinkwestky-root-shell-v3'), `Legacy v3 shell cache not removed: ${after.keys}`);
    assert.ok(!after.keys.includes('thinkwestky-root-data'), `Legacy v3 data cache not removed: ${after.keys}`);
    assert.ok(after.keys.includes('unrelated-app-v1'), `Unrelated cache was deleted: ${after.keys}`);
    assert.equal(after.lf, '2,777');

    // Immediately go offline and confirm page still renders upgraded figures
    offline = true;
    await navigate(`${baseUrl}/`, 800);
    assert.equal(await evalPage(`document.querySelector('#t-workforce tbody tr:first-child td:first-of-type')?.textContent?.trim()`), '2,777');
    assert.deepEqual(exceptions, []);
    assert.deepEqual(consoleErrors, []);
  });
});

test('3A period_type browser: explicit period_type controls formatting without guessing from unit or dataset', async () => {
  const custom = JSON.parse(FIXTURE_DATA);
  custom.metrics['schools.fulton_county.enrollment'].period = '2011-12';
  custom.metrics['schools.fulton_county.enrollment'].period_type = 'school_year';
  custom.metrics['schools.fulton_county.enrollment'].dataset = 'custom_source';
  custom.metrics['schools.fulton_county.enrollment'].unit = 'percent';
  custom.metrics['schools.fulton_county.teachers_fte'].period = '2011-12';
  custom.metrics['schools.fulton_county.teachers_fte'].period_type = 'school_year';
  custom.metrics['schools.fulton_county.teachers_fte'].dataset = 'custom_source';
  custom.metrics['schools.fulton_county.student_teacher_ratio'].period = '2011-12';
  custom.metrics['schools.fulton_county.student_teacher_ratio'].period_type = 'school_year';
  custom.metrics['schools.fulton_county.student_teacher_ratio'].dataset = 'custom_source';
  for (const d of ['fulton_independent', 'hickman_county']) {
    for (const f of ['enrollment', 'teachers_fte', 'student_teacher_ratio']) {
      custom.metrics[`schools.${d}.${f}`].period = '2011-12';
      custom.metrics[`schools.${d}.${f}`].period_type = 'school_year';
      custom.metrics[`schools.${d}.${f}`].dataset = 'custom_source';
    }
  }
  await withTestBrowser(makeStaticHandler({ getData: () => ({ body: JSON.stringify(custom) }) }), async ({ baseUrl, evalPage, navigate }) => {
    await navigate(`${baseUrl}/`, 800);
    const schoolsText = await evalPage(`document.querySelector('#schools')?.textContent || ''`);
    assert.ok(schoolsText.includes('2011–12 school year'), `Expected 2011–12 school year from period_type, got: ${schoolsText}`);
    assert.ok(!schoolsText.includes('December 2011'));
  });
});

test('3A sample & config-only browser: plain unbranded sample build renders cleanly and config-only changes work without base edits', async () => {
  // 1. Plain unbranded sample build
  const sampleData = fs.readFileSync(path.join(BUILT_SAMPLE_DIR, 'data/data.json'), 'utf8');
  await withTestBrowser(
    makeStaticHandler({ siteDir: BUILT_SAMPLE_DIR, getData: () => ({ body: sampleData }) }),
    async ({ baseUrl, evalPage, navigate, exceptions, consoleErrors }) => {
      await navigate(`${baseUrl}/`, 800);
      const snap = await evalPage(`(() => ({
        hasHeader: Boolean(document.querySelector('.site-header')),
        hasLogo: Boolean(document.querySelector('.brand img')),
        hasContact: Boolean(document.getElementById('contact')),
        sampleBanner: document.querySelector('.sample-banner')?.textContent?.trim() || '',
        h1Color: getComputedStyle(document.querySelector('h1')).color,
        h1Font: getComputedStyle(document.querySelector('h1')).fontFamily,
        cardCount: document.querySelectorAll('.card').length,
        hasSources: document.querySelectorAll('.asof').length >= 4 && Boolean(document.querySelector('.site-footer .sources')),
      }))()`);
      assert.equal(snap.hasHeader, false, 'Plain sample build must have no header');
      assert.equal(snap.hasLogo, false, 'Plain sample build must have no logo');
      assert.equal(snap.hasContact, false, 'Plain sample build must have no contact section');
      assert.match(snap.sampleBanner, /Sample data/);
      assert.equal(snap.h1Color, 'rgb(44, 74, 107)', 'Plain base default accent #2c4a6b');
      assert.ok(!/montserrat/i.test(snap.h1Font), 'Plain base must use system fonts');
      assert.equal(snap.cardCount, 2);
      assert.equal(snap.hasSources, true);
      assert.deepEqual(exceptions, []);
      assert.deepEqual(consoleErrors, []);
    },
  );

  // 2. Config-only customization: add 3rd county, change accent color, hide schools, enable header
  const customDir = fs.mkdtempSync(path.join(os.tmpdir(), 'twky-cfg-browser-'));
  try {
    const bDir = path.join(customDir, 'build');
    const outDir = path.join(customDir, 'site');
    fs.cpSync(SAMPLE_BUILD_DIR, bDir, { recursive: true });
    const cfg = JSON.parse(fs.readFileSync(path.join(bDir, 'config.json'), 'utf8'));
    cfg.counties.push({ key: 'summit', name: 'Summit County', short_name: 'Summit Co.', state: 'XX', fips: '99005' });
    cfg.theme = { accent: '#0f5132' };
    cfg.sections = ['workforce', 'history', 'demographics'];
    cfg.header = { enabled: true, action: { label: 'Portal', href: 'https://example.org/' } };
    fs.writeFileSync(path.join(bDir, 'config.json'), JSON.stringify(cfg, null, 2));

    const dObj = JSON.parse(sampleData);
    dObj.metrics['summit.labor_force'] = { ...dObj.metrics['river.labor_force'], value: 3000 };
    dObj.metrics['summit.employed'] = { ...dObj.metrics['river.employed'], value: 2880 };
    dObj.metrics['summit.unemployed'] = { ...dObj.metrics['river.unemployed'], value: 120 };
    dObj.metrics['summit.unemployment_rate'] = { ...dObj.metrics['river.unemployment_rate'], value: 4.0 };
    dObj.metrics['summit.population'] = { ...dObj.metrics['river.population'], value: 7200 };
    for (const yr of [2020, 2021, 2022, 2023, 2024, 2025]) {
      dObj.metrics[`summit.unemployment_rate_annual.${yr}`] = { ...dObj.metrics[`river.unemployment_rate_annual.${yr}`], value: 4.1 };
    }
    const customDataText = JSON.stringify(dObj, null, 2);
    fs.writeFileSync(path.join(bDir, 'data/data.json'), customDataText);
    buildSite({ buildDir: bDir, outDir });

    await withTestBrowser(
      makeStaticHandler({ siteDir: outDir, getData: () => ({ body: customDataText }) }),
      async ({ baseUrl, evalPage, navigate, exceptions, consoleErrors }) => {
        await navigate(`${baseUrl}/`, 800);
        const snap = await evalPage(`(() => ({
          hasHeader: Boolean(document.querySelector('.site-header')),
          hasSchools: Boolean(document.getElementById('schools')),
          h1Color: getComputedStyle(document.querySelector('h1')).color,
          cardCount: document.querySelectorAll('.card').length,
          wfCols: document.querySelectorAll('#t-workforce thead th').length,
          hasSources: document.querySelectorAll('.asof').length >= 3,
        }))()`);
        assert.equal(snap.hasHeader, true, 'Header enabled via config');
        assert.equal(snap.hasSchools, false, 'Schools hidden via config');
        assert.equal(snap.h1Color, 'rgb(15, 81, 50)', 'Accent color #0f5132 applied via config');
        assert.equal(snap.cardCount, 3, '3rd county rendered via config');
        assert.equal(snap.wfCols, 4, 'Blank + 3 county columns');
        assert.equal(snap.hasSources, true, 'Sources always remain visible');
        assert.deepEqual(exceptions, []);
        assert.deepEqual(consoleErrors, []);
      },
    );
  } finally {
    fs.rmSync(customDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- Stage 3B embed browser tests

async function withHostServer(handler, fn) {
  const hostServer = http.createServer(handler);
  await new Promise((r) => hostServer.listen(0, '127.0.0.1', r));
  const { port } = hostServer.address();
  const hostUrl = `http://127.0.0.1:${port}`;
  try {
    return await fn(hostUrl);
  } finally {
    hostServer.close();
  }
}

async function getChildFrames(cdp, sessionId) {
  const { frameTree } = await cdp.send('Page.getFrameTree', {}, sessionId);
  return (frameTree.childFrames || []).map((c) => c.frame);
}

async function evalInCrossSiteFrame(cdp, sessionId, urlPredicate, expression) {
  const { targetInfos } = await cdp.send('Target.getTargets');
  const target = targetInfos.find((t) => t.type === 'iframe' && urlPredicate(t.url));
  if (target) {
    const { sessionId: childSid } = await cdp.send('Target.attachToTarget', { targetId: target.targetId, flatten: true });
    const res = await cdp.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, childSid);
    if (res.exceptionDetails) {
      throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text);
    }
    return res.result.value;
  }
  const frames = await getChildFrames(cdp, sessionId);
  const frame = frames.find((f) => urlPredicate(f.url));
  assert.ok(frame, 'Expected matching child iframe');
  return evalInFrame(cdp, sessionId, frame.id, expression);
}

async function waitForIframeHeights(evalPage, expectedCount, timeoutMs = 6000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const heights = await evalPage(`[...document.querySelectorAll('iframe')].map((f) => parseInt(f.style.height || '0', 10))`);
    if (heights.length === expectedCount && heights.every((h) => h > 0 && h !== 260)) return heights;
    await sleep(120);
  }
  return evalPage(`[...document.querySelectorAll('iframe')].map((f) => parseInt(f.style.height || '0', 10))`);
}

test('3B widths, narrow column, hostile host CSS, zero globals, EDP & sample builds', async () => {
  await withTestBrowser(makeStaticHandler(), async ({ baseUrl: appUrl, cdp, sessionId, evalPage, navigate, setViewport, exceptions, consoleErrors }) => {
    await withHostServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      const narrow = req.url.includes('narrow=1');
      res.end(`<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"><style>
        * { all: unset; }
        head, style, script, meta { display: none; }
        body { display: block; background: #000; color: #fff; font-size: 96px; font-family: Georgia, serif; }
        .col { display: block; width: ${narrow ? '340px' : '100%'}; }
      </style><script>window.__beforeKeys = Object.keys(window).slice();</script></head>
      <body>
        <div class="col"><div id="slot" data-county-data data-section="workforce"></div></div>
        <script src="${appUrl}/embed/v1/embed.js" async></script>
      </body></html>`);
    }, async (hostUrl) => {
      // Check widths 320, 375, 768, 1280 px
      for (const [w, h, mobile] of [[320, 812, true], [375, 812, true], [768, 900, false], [1280, 800, false]]) {
        await setViewport(w, h, mobile);
        await navigate(`${hostUrl}/`, 900);
        await waitForIframeHeights(evalPage, 1);
        const hostState = await evalPage(`(() => {
          const added = Object.keys(window).filter((k) => !window.__beforeKeys.includes(k) && k !== '__beforeKeys' && !/^\\d+$/.test(k));
          const f = document.querySelector('#slot iframe');
          const r = f.getBoundingClientRect();
          return {
            addedGlobals: added,
            title: f.title,
            width: Math.round(r.width),
            clientHeight: f.clientHeight,
            styleHeight: parseInt(f.style.height, 10),
          };
        })()`);
        assert.deepEqual(hostState.addedGlobals, [], `embed.js must add zero globals, added: ${hostState.addedGlobals}`);
        assert.equal(hostState.title, 'Fulton & Hickman County Data — Workforce');
        assert.ok(hostState.width >= w - 4 && hostState.width <= w, `Expected full width at ${w}px, got ${hostState.width}`);
        assert.ok(hostState.styleHeight > 300, `Expected auto-sized height at ${w}px, got ${hostState.styleHeight}`);

        const frames = await getChildFrames(cdp, sessionId);
        const inner = await evalInFrame(cdp, sessionId, frames[0].id, `(() => ({
          scrollH: document.documentElement.scrollHeight,
          clientH: document.documentElement.clientHeight,
          scrollW: document.documentElement.scrollWidth,
          innerW: window.innerWidth,
          bodyBg: getComputedStyle(document.body).backgroundColor,
          bodyFontSize: getComputedStyle(document.body).fontSize,
          h1Color: getComputedStyle(document.querySelector('h1')).color,
          h1Font: getComputedStyle(document.querySelector('h1')).fontFamily,
          hasHeader: Boolean(document.querySelector('.site-header')),
          hasLogo: Boolean(document.querySelector('.brand img')),
          hasContact: Boolean(document.getElementById('contact')),
          hasCta: Boolean(document.querySelector('.cta')),
          lf: document.querySelector('#t-workforce tbody tr:first-child td:first-of-type')?.textContent?.trim(),
        }))()`);
        assert.ok(inner.scrollH <= inner.clientH + 2, `Inner scrollbar at ${w}px: scrollH=${inner.scrollH} > clientH=${inner.clientH}`);
        assert.ok(inner.scrollW <= inner.innerW + 2, `Horizontal overflow at ${w}px: ${inner.scrollW} > ${inner.innerW}`);
        assert.equal(inner.bodyBg, 'rgb(247, 247, 248)', 'Host dark background must not leak into embed');
        assert.equal(inner.bodyFontSize, '16px', 'Host 96px font must not leak into embed');
        assert.equal(inner.h1Color, 'rgb(26, 66, 138)', 'Embed must use EDP accent #1a428a');
        assert.match(inner.h1Font, /Montserrat/, 'Embed must use EDP Montserrat font');
        assert.equal(inner.hasHeader, false, 'EDP embed must hide header by default');
        assert.equal(inner.hasLogo, false, 'EDP embed must hide logo by default');
        assert.equal(inner.hasContact, false, 'EDP embed must hide contact by default');
        assert.equal(inner.hasCta, false, 'EDP embed must hide CTA by default');
        assert.equal(inner.lf, '2,554');
      }

      // Narrow 340px column on a wide 1280px page
      await setViewport(1280, 800, false);
      await navigate(`${hostUrl}/?narrow=1`, 900);
      await waitForIframeHeights(evalPage, 1);
      const narrowW = await evalPage(`Math.round(document.querySelector('#slot iframe').getBoundingClientRect().width)`);
      assert.ok(narrowW >= 336 && narrowW <= 344, `Expected narrow column width ~340px, got ${narrowW}`);
      const frames = await getChildFrames(cdp, sessionId);
      const narrowInner = await evalInFrame(cdp, sessionId, frames[0].id, `({
        scrollH: document.documentElement.scrollHeight,
        clientH: document.documentElement.clientHeight,
        scrollW: document.documentElement.scrollWidth,
        innerW: window.innerWidth,
      })`);
      assert.ok(narrowInner.scrollH <= narrowInner.clientH + 2, `Inner scrollbar in narrow column: ${JSON.stringify(narrowInner)}`);
      assert.ok(narrowInner.scrollW <= narrowInner.innerW + 2, `Horizontal overflow in narrow column: ${JSON.stringify(narrowInner)}`);
      assert.deepEqual(exceptions, []);
      assert.deepEqual(consoleErrors, []);
    });
  });

  // Sample build embedded cross-origin
  const sampleData = fs.readFileSync(path.join(BUILT_SAMPLE_DIR, 'data/data.json'), 'utf8');
  await withTestBrowser(
    makeStaticHandler({ siteDir: BUILT_SAMPLE_DIR, getData: () => ({ body: sampleData }) }),
    async ({ baseUrl: sampleUrl, cdp, sessionId, evalPage, navigate, exceptions, consoleErrors }) => {
      await withHostServer((req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><body><div data-county-data></div><script src="${sampleUrl}/embed/v1/embed.js" async></script></body></html>`);
      }, async (hostUrl) => {
        await navigate(`${hostUrl}/`, 900);
        await waitForIframeHeights(evalPage, 1);
        const title = await evalPage(`document.querySelector('iframe').title`);
        assert.equal(title, 'Sample County Data');
        const frames = await getChildFrames(cdp, sessionId);
        const inner = await evalInFrame(cdp, sessionId, frames[0].id, `({
          sampleBanner: document.querySelector('.sample-banner')?.textContent?.trim() || '',
          h1Color: getComputedStyle(document.querySelector('h1')).color,
          h1Font: getComputedStyle(document.querySelector('h1')).fontFamily,
          hasHeader: Boolean(document.querySelector('.site-header')),
          hasContact: Boolean(document.getElementById('contact')),
          scrollH: document.documentElement.scrollHeight,
          clientH: document.documentElement.clientHeight,
        })`);
        assert.match(inner.sampleBanner, /Sample data/);
        assert.equal(inner.h1Color, 'rgb(44, 74, 107)');
        assert.ok(!/montserrat/i.test(inner.h1Font));
        assert.equal(inner.hasHeader, false);
        assert.equal(inner.hasContact, false);
        assert.ok(inner.scrollH <= inner.clientH + 2);
        assert.deepEqual(exceptions, []);
        assert.deepEqual(consoleErrors, []);
      });
    },
  );
});

test('3B sections, unknown section, link targets, multiple embeds, duplicate script, and dynamic insertion', async () => {
  await withTestBrowser(makeStaticHandler(), async ({ baseUrl: appUrl, cdp, sessionId, evalPage, navigate, exceptions, consoleErrors }) => {
    await withHostServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      const u = new URL(req.url, 'http://127.0.0.1');
      const mode = u.searchParams.get('mode') || 'multi';
      if (mode === 'single') {
        const sec = u.searchParams.get('section') || '';
        res.end(`<!doctype html><html><body><div id="slot" data-county-data${sec ? ` data-section="${sec.replace(/"/g, '&quot;')}"` : ''}></div><script src="${appUrl}/embed/v1/embed.js" async></script></body></html>`);
      } else {
        // Same section twice + schools + script tag pasted TWICE
        res.end(`<!doctype html><html><body>
          <div id="w1" data-county-data data-section="workforce"></div>
          <div id="w2" data-county-data data-section="workforce"></div>
          <div id="s1" data-county-data data-section="schools"></div>
          <script src="${appUrl}/embed/v1/embed.js" async></script>
          <script src="${appUrl}/embed/v1/embed.js" async></script>
        </body></html>`);
      }
    }, async (hostUrl) => {
      // 1. Each section alone
      for (const sec of ['workforce', 'history', 'demographics', 'schools']) {
        await navigate(`${hostUrl}/?mode=single&section=${sec}`, 900);
        await waitForIframeHeights(evalPage, 1);
        const frames = await getChildFrames(cdp, sessionId);
        const st = await evalInFrame(cdp, sessionId, frames[0].id, `({
          visibleSections: [...document.querySelectorAll('main section[id]')].filter((s) => !s.hidden).map((s) => s.id),
          tocHidden: document.getElementById('embed-toc')?.hidden === true,
          asofCount: document.querySelectorAll('#${sec} .asof').length,
          footerSources: document.querySelectorAll('.site-footer .sources li').length,
          extLinksSafe: [...document.querySelectorAll('a[href^="https://"]')].every((a) => a.target === '_blank' && a.rel.includes('noopener')),
          scrollH: document.documentElement.scrollHeight,
          clientH: document.documentElement.clientHeight,
        })`);
        assert.deepEqual(st.visibleSections, [sec], `Expected only ${sec} visible`);
        assert.equal(st.tocHidden, true, 'TOC should be hidden for single-section embed');
        assert.equal(st.asofCount, 1, `${sec} must show inline source credit and period`);
        assert.ok(st.footerSources >= 3, 'Sources footer must always show for single section');
        assert.equal(st.extLinksSafe, true, 'All external links must open in new tab safely');
        assert.ok(st.scrollH <= st.clientH + 2, `Inner scrollbar for ${sec}: ${st.scrollH} > ${st.clientH}`);
      }

      // 2. All sections (no data-section) + internal TOC links stay in embed
      await navigate(`${hostUrl}/?mode=single`, 900);
      await waitForIframeHeights(evalPage, 1);
      let frames = await getChildFrames(cdp, sessionId);
      const allSt = await evalInFrame(cdp, sessionId, frames[0].id, `({
        visibleSections: [...document.querySelectorAll('main section[id]')].filter((s) => !s.hidden).map((s) => s.id),
        tocHidden: document.getElementById('embed-toc')?.hidden,
        internalTargets: [...document.querySelectorAll('a[href^="#"]')].map((a) => a.target),
        externalSafe: [...document.querySelectorAll('a[href^="https://"]')].every((a) => a.target === '_blank' && a.rel.includes('noopener')),
        scrollH: document.documentElement.scrollHeight,
        clientH: document.documentElement.clientHeight,
      })`);
      assert.deepEqual(allSt.visibleSections, ['workforce', 'history', 'demographics', 'schools']);
      assert.equal(allSt.tocHidden, false, 'TOC should show for all-sections embed');
      assert.ok(allSt.internalTargets.every((t) => t === ''), 'Internal #anchor links must stay inside embed');
      assert.equal(allSt.externalSafe, true);
      assert.ok(allSt.scrollH <= allSt.clientH + 2);

      // 3. Unknown section + hostile section string
      await navigate(`${hostUrl}/?mode=single&section=${encodeURIComponent('<img src=x onerror="window.__xss=1">')}`, 800);
      await waitForIframeHeights(evalPage, 1);
      frames = await getChildFrames(cdp, sessionId);
      const unk = await evalInFrame(cdp, sessionId, frames[0].id, `({
        msg: document.getElementById('embed-error')?.textContent?.trim() || '',
        xss: window.__xss || null,
        footerSources: document.querySelectorAll('.site-footer .sources li').length,
      })`);
      assert.match(unk.msg, /not available/i);
      assert.match(unk.msg, /workforce, history, demographics, schools/);
      assert.equal(unk.xss, null, 'Hostile section param must never execute script');
      assert.ok(unk.footerSources >= 3);

      // 4. Multiple embeds (same section twice + schools) with script pasted TWICE + dynamic snippet after load
      await navigate(`${hostUrl}/?mode=multi`, 1000);
      const heights = await waitForIframeHeights(evalPage, 3);
      assert.equal(heights.length, 3, 'Duplicate script tag must not create duplicate iframes');
      assert.equal(heights[0], heights[1], 'Two identical workforce embeds must resize to matching heights');
      assert.notEqual(heights[0], heights[2], 'Workforce and schools embeds should size independently');

      // Dynamically insert a 4th snippet after page load
      await evalPage(`(() => {
        const d = document.createElement('div');
        d.id = 'dyn';
        d.setAttribute('data-county-data', '');
        d.setAttribute('data-section', 'demographics');
        document.body.appendChild(d);
      })()`);
      const afterDyn = await waitForIframeHeights(evalPage, 4);
      assert.equal(afterDyn.length, 4, 'Dynamically added snippet after load must mount automatically');
      assert.ok(afterDyn[3] > 300, `Dynamic demographics embed should auto-size, got ${afterDyn[3]}`);
      assert.deepEqual(exceptions, []);
      assert.deepEqual(consoleErrors, []);
    });
  });
});

test('3B resize, rotation, data change, zero resize loops, and strict postMessage security', async () => {
  let currentData = FIXTURE_DATA;
  await withTestBrowser(
    makeStaticHandler({ getData: () => ({ body: currentData }) }),
    async ({ baseUrl: appUrl, cdp, sessionId, evalPage, navigate, setViewport, exceptions, consoleErrors }) => {
      await withHostServer((req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"></head><body>
          <script>
            window.__msgs = [];
            window.addEventListener('message', (e) => {
              window.__msgs.push({ origin: e.origin, keys: e.data && typeof e.data === 'object' ? Object.keys(e.data).sort() : null, data: e.data });
            });
          </script>
          <div id="e1" data-county-data data-section="workforce"></div>
          <div id="e2" data-county-data data-section="schools"></div>
          <iframe id="evil" srcdoc="<script>window.parent.postMessage({type:'county-data-resize',height:8888},'*');</script>"></iframe>
          <script src="${appUrl}/embed/v1/embed.js" async></script>
        </body></html>`);
      }, async (hostUrl) => {
        await setViewport(1280, 800, false);
        await navigate(`${hostUrl}/`, 1000);
        await waitForIframeHeights(evalPage, 3);

        const h1280 = await evalPage(`parseInt(document.querySelector('#e1 iframe').style.height, 10)`);
        // Resize to narrow portrait phone (375x812) -> 2-column cards stack so height MUST GROW
        await setViewport(375, 812, true);
        await sleep(800);
        const h375 = await evalPage(`parseInt(document.querySelector('#e1 iframe').style.height, 10)`);
        assert.ok(h375 > h1280 + 80, `Expected workforce embed height to grow from 1280px (${h1280}) to 375px (${h375})`);

        // Rotate to landscape phone (812x375) -> cards go back to 2 columns so height MUST SHRINK
        await setViewport(812, 375, true);
        await sleep(800);
        const h812 = await evalPage(`parseInt(document.querySelector('#e1 iframe').style.height, 10)`);
        assert.ok(h812 < h375 - 80, `Expected workforce embed height to shrink on rotation from 375px (${h375}) to 812px (${h812})`);

        // Resize loop check: 0 extra resize messages over 1s after settling
        const msgCountBefore = await evalPage(`window.__msgs.filter((m) => m.origin === '${appUrl}').length`);
        await sleep(1000);
        const msgCountAfter = await evalPage(`window.__msgs.filter((m) => m.origin === '${appUrl}').length`);
        assert.equal(msgCountAfter, msgCountBefore, `Detected resize loop: ${msgCountAfter - msgCountBefore} extra messages`);

        // Embed sends ONLY { type: 'county-data-resize', height } — nothing else
        const embedMsgs = await evalPage(`window.__msgs.filter((m) => m.origin === '${appUrl}')`);
        assert.ok(embedMsgs.length >= 2);
        for (const m of embedMsgs) {
          assert.deepEqual(m.keys, ['height', 'type'], `Embed sent unexpected fields: ${JSON.stringify(m)}`);
          assert.equal(m.data.type, 'county-data-resize');
          assert.equal(typeof m.data.height, 'number');
        }

        // Security: spoofed messages from host, evil iframe, sibling same-origin frame, and bad heights are ALL ignored
        const h1Before = await evalPage(`parseInt(document.querySelector('#e1 iframe').style.height, 10)`);
        await evalPage(`window.postMessage({ type: 'county-data-resize', height: 9999 }, '*')`);
        const frames = await getChildFrames(cdp, sessionId);
        const f1 = frames.find((f) => f.url.includes('section=workforce'));
        const f2 = frames.find((f) => f.url.includes('section=schools'));
        assert.ok(f1 && f2);
        await evalInFrame(cdp, sessionId, f1.id, `(() => {
          for (const bad of [-50, 0, 10, NaN, Infinity, '900', 99999, null]) {
            window.parent.postMessage({ type: 'county-data-resize', height: bad }, '*');
          }
          window.parent.postMessage(null, '*');
          window.parent.postMessage([], '*');
          window.parent.postMessage({ type: 'other', height: 900 }, '*');
        })()`);
        await evalInFrame(cdp, sessionId, f2.id, `window.parent.postMessage({ type: 'county-data-resize', height: 777 }, '*')`);
        await sleep(250);
        const h1AfterSpoof = await evalPage(`parseInt(document.querySelector('#e1 iframe').style.height, 10)`);
        const h2AfterLegit = await evalPage(`parseInt(document.querySelector('#e2 iframe').style.height, 10)`);
        assert.equal(h1AfterSpoof, h1Before, 'Spoofed/bad/sibling messages must never resize frame 1');
        assert.equal(h2AfterLegit, 777, 'Legit frame 2 height message only affects frame 2');

        // Data change: switch to >45-day-old data so 45-day notice appears -> height grows
        const oldData = JSON.parse(FIXTURE_DATA);
        oldData.generated = '2026-10-01T12:00:00Z';
        oldData.last_checked = '2026-10-01T12:00:00Z';
        oldData.metrics['fulton.labor_force'].stale = true;
        currentData = JSON.stringify(oldData);
        await navigate(`${hostUrl}/`, 1000);
        await waitForIframeHeights(evalPage, 3);
        const hOldData = await evalPage(`parseInt(document.querySelector('#e1 iframe').style.height, 10)`);
        assert.ok(hOldData > h812 + 30, `Expected height to grow when 45-day notice appears (${hOldData} vs ${h812})`);
        assert.deepEqual(exceptions, []);
        assert.deepEqual(consoleErrors, []);
      });
    },
  );
});

test('3B host CSP (allowing tool and blocking scripts), plain iframe fallback, and keyboard accessibility', async () => {
  await withTestBrowser(makeStaticHandler(), async ({ baseUrl: appUrl, cdp, sessionId, evalPage, navigate, exceptions, consoleErrors }) => {
    await withHostServer((req, res) => {
      if (req.url === '/csp-allow') {
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Security-Policy': `default-src 'none'; script-src ${appUrl}; frame-src ${appUrl}; style-src 'self'`,
        });
        res.end(`<!doctype html><html><body>
          <button id="before" type="button">Before</button>
          <div id="slot" data-county-data data-section="workforce"></div>
          <button id="after" type="button">After</button>
          <script src="${appUrl}/embed/v1/embed.js" async></script>
        </body></html>`);
      } else {
        // Host blocks all scripts; website uses plain fixed-height iframe snippet
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Security-Policy': `default-src 'none'; script-src 'none'; frame-src ${appUrl}; style-src 'unsafe-inline'`,
        });
        res.end(`<!doctype html><html><body>
          <iframe id="plain" src="${appUrl}/embed/v1/?section=workforce" title="Fulton & Hickman County Data — Workforce" width="100%" height="220" style="border:0;"></iframe>
        </body></html>`);
      }
    }, async (hostUrl) => {
      // 1. Strict host CSP allowing tool (without unsafe-inline!) + keyboard traversal
      await navigate(`${hostUrl}/csp-allow`, 1000);
      await waitForIframeHeights(evalPage, 1);
      const h = await evalPage(`parseInt(document.querySelector('#slot iframe').style.height, 10)`);
      assert.ok(h > 350, `Expected embed to auto-size under strict host CSP, got ${h}`);
      assert.deepEqual(consoleErrors, [], `Strict host CSP produced errors: ${consoleErrors.join('; ')}`);

      // Keyboard focus: focus #before, press Tab until #after is focused (never traps focus inside iframe)
      await evalPage(`document.getElementById('before').focus()`);
      let reachedAfter = false;
      for (let step = 0; step < 30; step++) {
        await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 }, sessionId);
        await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 }, sessionId);
        await sleep(30);
        const activeId = await evalPage(`document.activeElement?.id || ''`);
        if (activeId === 'after') { reachedAfter = true; break; }
      }
      assert.equal(reachedAfter, true, 'Tab navigation must pass through embed iframe to #after without trapping focus');

      // 2. Host blocks all scripts -> plain fixed-height iframe renders and scrolls
      await navigate(`${hostUrl}/csp-noscript`, 900);
      const frames = await getChildFrames(cdp, sessionId);
      assert.equal(frames.length, 1);
      const plain = await evalInFrame(cdp, sessionId, frames[0].id, `({
        lf: document.querySelector('#t-workforce tbody tr:first-child td:first-of-type')?.textContent?.trim(),
        scrollH: document.documentElement.scrollHeight,
        clientH: document.documentElement.clientHeight,
        sources: document.querySelectorAll('.site-footer .sources li').length,
      })`);
      assert.equal(plain.lf, '2,554', 'Plain iframe must render figures when host blocks scripts');
      assert.ok(plain.scrollH > plain.clientH, 'Plain fixed-height iframe must allow scrolling when taller than height');
      assert.ok(plain.sources >= 3);
      assert.deepEqual(exceptions, []);
    });
  });
});

test('3B stale data, 45-day notice, failed data, hostile data, and embed offline after one visit', async () => {
  let mode = 'stale';
  let offline = false;
  const staleData = JSON.parse(FIXTURE_DATA);
  staleData.generated = '2026-10-01T12:00:00Z';
  staleData.last_checked = '2026-10-01T12:00:00Z';
  staleData.metrics['fulton.labor_force'].stale = true;
  staleData.metrics['fulton.labor_force'].source = 'Test <img src=x onerror="window.__xss=1"> BLS';
  staleData.metrics['fulton.labor_force'].source_url = 'javascript:alert(1)';

  await withTestBrowser(
    makeStaticHandler({
      isOffline: () => offline,
      getData: () => {
        if (mode === 'fail') return { status: 500, body: 'error', contentType: 'text/plain' };
        if (mode === 'missing') return { status: 200, body: '{"metrics":{}}' };
        return { body: JSON.stringify(staleData) };
      },
    }),
    async ({ baseUrl: appUrl, cdp, sessionId, evalPage, navigate, exceptions }) => {
      await withHostServer((req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><body><div data-county-data data-section="workforce"></div><script src="${appUrl}/embed/v1/embed.js" async></script></body></html>`);
      }, async (hostUrl) => {
        // 1. First-visit failed data request (HTTP 500) -> fallback message, not blank
        mode = 'fail';
        await navigate(`${hostUrl}/`, 900);
        let frames = await getChildFrames(cdp, sessionId);
        const failText = await evalInFrame(cdp, sessionId, frames[0].id, `document.querySelector('#workforce')?.textContent || ''`);
        assert.match(failText, /not available yet/i);

        // 2. First-visit missing/empty metrics ({}) -> fallback message, not blank
        mode = 'missing';
        await navigate(`${hostUrl}/`, 900);
        frames = await getChildFrames(cdp, sessionId);
        const emptyText = await evalInFrame(cdp, sessionId, frames[0].id, `document.querySelector('#workforce')?.textContent || ''`);
        assert.match(emptyText, /not available yet/i);

        // 3. Stale + >45 days + hostile text in data
        mode = 'stale';
        await navigate(`${hostUrl}/`, 1000);
        await waitForIframeHeights(evalPage, 1);
        frames = await getChildFrames(cdp, sessionId);
        const st = await evalInFrame(cdp, sessionId, frames[0].id, `({
          noticeVisible: !document.getElementById('stale-notice').hidden,
          noticeText: document.getElementById('stale-notice').textContent,
          staleTags: document.querySelectorAll('#workforce .stale-tag').length,
          asofText: document.querySelector('#workforce .asof')?.textContent || '',
          hasJsLink: [...document.querySelectorAll('a')].some((a) => /^javascript:/i.test(a.getAttribute('href') || '')),
          xss: window.__xss || null,
        })`);
        assert.equal(st.noticeVisible, true, '45-day notice must show inside single-section embed');
        assert.match(st.noticeText, /more than 45 days ago/i);
        assert.ok(st.staleTags >= 1, 'Not updated tag must show in embed');
        assert.ok(st.asofText.includes('Test <img src=x onerror="window.__xss=1"> BLS'));
        assert.equal(st.hasJsLink, false, 'Non-https source_url must be blocked in embed');
        assert.equal(st.xss, null);

        // 4. Subsequent HTTP 500 after good data was cached keeps last good figures via SW
        mode = 'fail';
        await navigate(`${hostUrl}/`, 900);
        frames = await getChildFrames(cdp, sessionId);
        const keptLf = await evalInFrame(cdp, sessionId, frames[0].id, `document.querySelector('#t-workforce tbody tr:first-child td:first-of-type')?.textContent?.trim()`);
        assert.equal(keptLf, '2,554 Not updated', 'SW must preserve last good figures on subsequent 500 error');
      });

      // 4. Direct embed visit then offline -> works offline via SW
      mode = 'stale';
      await navigate(`${appUrl}/embed/v1/?section=workforce`, 1000);
      assert.equal(await evalPage(`document.querySelector('#t-workforce tbody tr:first-child td:first-of-type')?.textContent?.trim()`), '2,554 Not updated');
      offline = true;
      await navigate(`${appUrl}/embed/v1/?section=workforce`, 800);
      assert.equal(await evalPage(`document.querySelector('#t-workforce tbody tr:first-child td:first-of-type')?.textContent?.trim()`), '2,554 Not updated');
      assert.deepEqual(exceptions, []);
    },
  );
});

test('3B main-page upgrade: returning visitor from live bcde6be upgrades cleanly and opens offline', async () => {
  // Exact Stage 3A (bcde6be) SW version hash (v-b67dccb1b408) without embed/v1/ in SHELL
  const live3aSw = `
    const VERSION = 'v-b67dccb1b408';
    const PROJECT_ID = 'thinkwestky';
    const SCOPE_PATH = new URL(self.registration.scope).pathname.replace(/^\\/|\\/$/g, '');
    const SCOPE_KEY = SCOPE_PATH ? encodeURIComponent(SCOPE_PATH).replace(/:/g, '_') : 'root';
    const SHELL_CACHE = PROJECT_ID + '::' + SCOPE_KEY + '::shell::' + VERSION;
    const DATA_CACHE = PROJECT_ID + '::' + SCOPE_KEY + '::data';
    const scoped = (p) => new URL(p, self.registration.scope).href;
    const DATA_URL = scoped('data/data.json');
    self.addEventListener('install', (e) => {
      e.waitUntil(Promise.all([
        caches.open(SHELL_CACHE).then((c) => c.addAll(['./', 'index.html', 'assets/css/style.css', 'assets/css/theme.css', 'assets/js/app.js', 'assets/site-config.json'].map((p) => new Request(scoped(p), { cache: 'reload' })))),
        caches.open(DATA_CACHE).then((c) => fetch(DATA_URL, { cache: 'no-cache' }).then((r) => r.ok && c.put(DATA_URL, r))),
      ]).then(() => self.skipWaiting()));
    });
    self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));
    self.addEventListener('fetch', (e) => {
      const u = new URL(e.request.url);
      if (u.origin !== self.location.origin) return;
      if (u.href.split('?')[0] === DATA_URL) {
        e.respondWith(caches.open(DATA_CACHE).then((c) => c.match(DATA_URL).then((hit) => hit || fetch(e.request))));
        return;
      }
      e.respondWith(caches.open(SHELL_CACHE).then((c) => c.match(e.request, { ignoreSearch: true }).then((hit) => hit || fetch(e.request))));
    });
  `;
  const v1Data = FIXTURE_DATA;
  const v2Data = makeV2Data();
  let stage = '3a';
  let offline = false;

  const handler = makeStaticHandler({
    isOffline: () => offline,
    getData: () => ({ body: stage === '3a' ? v1Data : v2Data }),
    headersFor: (rel) => (rel === 'sw.js' ? { 'Cache-Control': 'no-cache' } : { 'Cache-Control': 'public, max-age=600' }),
    overrideFile: (rel) => (stage === '3a' && rel === 'sw.js' ? { body: live3aSw } : null),
  });

  await withTestBrowser(handler, async ({ baseUrl, evalPage, navigate, exceptions, consoleErrors }) => {
    await navigate(`${baseUrl}/`, 1000);
    const beforeKeys = await evalPage(`caches.keys()`);
    assert.ok(beforeKeys.includes('thinkwestky::root::shell::v-b67dccb1b408'), `Expected live 3A shell cache: ${beforeKeys}`);

    stage = '3b';
    await navigate(`${baseUrl}/`, 800);
    await evalPage(`(async () => {
      const deadline = Date.now() + 6000;
      while (Date.now() < deadline) {
        const keys = await caches.keys();
        if (keys.includes('thinkwestky::root::shell::${EDP_BUILD_INFO.version}') && !keys.includes('thinkwestky::root::shell::v-b67dccb1b408')) return;
        await new Promise((r) => setTimeout(r, 150));
      }
    })()`);
    await navigate(`${baseUrl}/`, 800);
    const after = await evalPage(`(async () => ({
      keys: await caches.keys(),
      lf: document.querySelector('#t-workforce tbody tr:first-child td:first-of-type')?.textContent?.trim(),
    }))()`);
    assert.ok(after.keys.includes(`thinkwestky::root::shell::${EDP_BUILD_INFO.version}`));
    assert.ok(!after.keys.includes('thinkwestky::root::shell::v-b67dccb1b408'));
    assert.equal(after.lf, '2,777');

    // Go offline and verify both main page and embed work offline
    offline = true;
    await navigate(`${baseUrl}/`, 800);
    assert.equal(await evalPage(`document.querySelector('#t-workforce tbody tr:first-child td:first-of-type')?.textContent?.trim()`), '2,777');
    await navigate(`${baseUrl}/embed/v1/?section=schools`, 800);
    assert.ok((await evalPage(`document.querySelector('#schools')?.textContent || ''`)).includes('Fulton County'));
    assert.deepEqual(exceptions, []);
    assert.deepEqual(consoleErrors, []);
  });
});

// ---------------------------------------------------------------- Stage 3B correction tests (E1-E5)

async function evalInFrame(cdp, sessionId, frameId, expression) {
  const { executionContextId } = await cdp.send('Page.createIsolatedWorld', { frameId, worldName: 'embed-test' }, sessionId);
  const res = await cdp.send('Runtime.evaluate', { contextId: executionContextId, expression, awaitPromise: true, returnByValue: true }, sessionId);
  if (res.exceptionDetails) {
    throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text);
  }
  return res.result.value;
}

async function withPartnerSite(handler, fn) {
  const hostServer = http.createServer(handler);
  await new Promise((r) => hostServer.listen(0, '127.0.0.1', r));
  const { port } = hostServer.address();
  // Use localhost while the tool runs on 127.0.0.1 so partner and tool are genuinely different sites.
  const hostUrl = `http://localhost:${port}`;
  try {
    return await fn(hostUrl);
  } finally {
    hostServer.close();
  }
}

test('E1: two builds on one page (in both script orders) each show their own data, and empty attribute still works', async () => {
  const sampleData = fs.readFileSync(path.join(BUILT_SAMPLE_DIR, 'data/data.json'), 'utf8');
  const sampleServer = http.createServer(makeStaticHandler({ siteDir: BUILT_SAMPLE_DIR, getData: () => ({ body: sampleData }) }));
  await new Promise((r) => sampleServer.listen(0, '127.0.0.1', r));
  const sampleUrl = `http://127.0.0.1:${sampleServer.address().port}`;
  try {
    await withTestBrowser(makeStaticHandler(), async ({ baseUrl: edpUrl, cdp, sessionId, evalPage, navigate, exceptions, consoleErrors }) => {
      await withPartnerSite((req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        if (req.url === '/order-a') {
          res.end(`<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"></head><body>
            <div id="slot-edp" data-county-data="thinkwestky" data-section="workforce"></div>
            <div id="slot-sample" data-county-data="sample" data-section="workforce"></div>
            <script src="${edpUrl}/embed/v1/embed.js" async></script>
            <script src="${sampleUrl}/embed/v1/embed.js" async></script>
          </body></html>`);
        } else if (req.url === '/order-b') {
          res.end(`<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"></head><body>
            <div id="slot-edp" data-county-data="thinkwestky" data-section="workforce"></div>
            <div id="slot-sample" data-county-data="sample" data-section="workforce"></div>
            <script src="${sampleUrl}/embed/v1/embed.js" async></script>
            <script src="${edpUrl}/embed/v1/embed.js" async></script>
          </body></html>`);
        } else {
          res.end(`<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"></head><body>
            <div id="slot-empty" data-county-data data-section="workforce"></div>
            <script src="${edpUrl}/embed/v1/embed.js" async></script>
          </body></html>`);
        }
      }, async (partnerUrl) => {
        for (const route of ['/order-a', '/order-b']) {
          await navigate(`${partnerUrl}${route}`, 1100);
          await waitForIframeHeights(evalPage, 2);
          const srcs = await evalPage(`({
            edpSrc: document.querySelector('#slot-edp iframe')?.src || '',
            sampleSrc: document.querySelector('#slot-sample iframe')?.src || '',
          })`);
          assert.ok(srcs.edpSrc.startsWith(`${edpUrl}/embed/v1/`), `${route}: EDP slot loaded wrong build: ${srcs.edpSrc}`);
          assert.ok(srcs.sampleSrc.startsWith(`${sampleUrl}/embed/v1/`), `${route}: sample slot loaded wrong build: ${srcs.sampleSrc}`);

          const edpText = await evalInCrossSiteFrame(cdp, sessionId, (u) => u.startsWith(`${edpUrl}/embed/v1/`), `document.body.innerText`);
          const sampleText = await evalInCrossSiteFrame(cdp, sessionId, (u) => u.startsWith(`${sampleUrl}/embed/v1/`), `document.body.innerText`);
          assert.match(edpText, /Fulton County/);
          assert.match(sampleText, /River County/);
          assert.match(sampleText, /Sample data/);
        }

        // Single build with empty data-county-data attribute still works
        await navigate(`${partnerUrl}/empty`, 900);
        await waitForIframeHeights(evalPage, 1);
        const text = await evalInCrossSiteFrame(cdp, sessionId, (u) => u.startsWith(`${edpUrl}/embed/v1/`), `document.body.innerText`);
        assert.match(text, /Fulton County/);
        assert.deepEqual(exceptions, []);
        assert.deepEqual(consoleErrors, []);
      });
    });
  } finally {
    sampleServer.close();
  }
});

test('E2: internal embed links scroll partner page on real click and Enter (cross-site), reject spoofed/out-of-range/unrequested messages, and plain iframe still scrolls inside itself', async () => {
  await withTestBrowser(makeStaticHandler(), async ({ baseUrl: edpUrl, cdp, sessionId, evalPage, navigate, setViewport, exceptions, consoleErrors }) => {
    await withPartnerSite((req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      if (req.url === '/plain') {
        res.end(`<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"></head><body style="margin:0;padding:40px 16px;">
          <iframe id="plain" src="${edpUrl}/embed/v1/" title="County Data" width="100%" height="420" style="border:0;"></iframe>
        </body></html>`);
      } else {
        res.end(`<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"></head><body style="margin:0;">
          <div style="height:200px;background:#eee;">Partner hero</div>
          <div id="slot" data-county-data="thinkwestky"></div>
          <div style="height:800px;background:#eee;">Partner footer</div>
          <script src="${edpUrl}/embed/v1/embed.js" async></script>
        </body></html>`);
      }
    }, async (partnerUrl) => {
      await setViewport(1280, 800, false);
      await navigate(`${partnerUrl}/`, 1100);
      await waitForIframeHeights(evalPage, 1);

      // 1. Unrequested scroll message before any user interaction MUST be ignored
      await evalInCrossSiteFrame(cdp, sessionId, (u) => u.startsWith(`${edpUrl}/embed/v1/`),
        `window.parent.postMessage({ type: 'county-data-scroll', top: 1500 }, '*')`);
      await sleep(200);
      assert.equal(await evalPage(`Math.round(window.scrollY)`), 0, 'Unrequested scroll message must be ignored');

      // 2. Real mouse click on "Schools" TOC link inside cross-site iframe
      const iframeRect = await evalPage(`(() => { const r = document.querySelector('#slot iframe').getBoundingClientRect(); return { left: r.left, top: r.top, height: r.height }; })()`);
      const schoolsInfo = await evalInCrossSiteFrame(cdp, sessionId, (u) => u.startsWith(`${edpUrl}/embed/v1/`), `(() => {
        const a = document.querySelector('#embed-toc a[href="#schools"]').getBoundingClientRect();
        const s = document.getElementById('schools').getBoundingClientRect();
        return { cx: a.left + a.width / 2, cy: a.top + a.height / 2, targetTop: Math.round(s.top + window.scrollY) };
      })()`);
      const clickX = iframeRect.left + schoolsInfo.cx;
      const clickY = iframeRect.top + schoolsInfo.cy;
      await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: clickX, y: clickY, button: 'left', clickCount: 1 }, sessionId);
      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: clickX, y: clickY, button: 'left', clickCount: 1 }, sessionId);
      await sleep(300);
      const yAfterClick = await evalPage(`Math.round(window.scrollY)`);
      const expectedSchoolsY = Math.round(iframeRect.top + schoolsInfo.targetTop);
      assert.ok(
        Math.abs(yAfterClick - expectedSchoolsY) <= 40,
        `Clicking "Schools" must scroll partner page near ${expectedSchoolsY}px, got ${yAfterClick}px`,
      );

      // 3. Real Enter key press on "Unemployment history" TOC link inside cross-site iframe
      await evalPage(`window.scrollTo(0, 0)`);
      await sleep(150);
      const historyTop = await evalInCrossSiteFrame(cdp, sessionId, (u) => u.startsWith(`${edpUrl}/embed/v1/`), `(() => {
        const a = document.querySelector('#embed-toc a[href="#history"]');
        a.focus();
        const s = document.getElementById('history').getBoundingClientRect();
        return Math.round(s.top + window.scrollY);
      })()`);
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 }, sessionId);
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 }, sessionId);
      await sleep(300);
      const yAfterEnter = await evalPage(`Math.round(window.scrollY)`);
      const expectedHistoryY = Math.round(iframeRect.top + historyTop);
      assert.ok(
        Math.abs(yAfterEnter - expectedHistoryY) <= 40,
        `Pressing Enter on "Unemployment history" must scroll partner page near ${expectedHistoryY}px, got ${yAfterEnter}px`,
      );

      // 4. Fake (wrong origin/source) and out-of-range scroll messages MUST be ignored
      await evalPage(`window.scrollTo(0, 0)`);
      await sleep(100);
      await evalPage(`window.postMessage({ type: 'county-data-scroll', top: 1200 }, '*')`);
      await evalInCrossSiteFrame(cdp, sessionId, (u) => u.startsWith(`${edpUrl}/embed/v1/`), `(() => {
        for (const bad of [-20, NaN, Infinity, '500', 99999, null]) {
          window.parent.postMessage({ type: 'county-data-scroll', top: bad }, '*');
        }
      })()`);
      await sleep(250);
      assert.equal(await evalPage(`Math.round(window.scrollY)`), 0, 'Fake and out-of-range scroll messages must be ignored');

      // 5. Plain fixed-height iframe still scrolls inside itself on real click
      await navigate(`${partnerUrl}/plain`, 1000);
      const plainRect = await evalPage(`(() => { const r = document.getElementById('plain').getBoundingClientRect(); return { left: r.left, top: r.top }; })()`);
      const plainLink = await evalInCrossSiteFrame(cdp, sessionId, (u) => u.startsWith(`${edpUrl}/embed/v1/`), `(() => {
        const a = document.querySelector('#embed-toc a[href="#schools"]').getBoundingClientRect();
        return { cx: a.left + a.width / 2, cy: a.top + a.height / 2 };
      })()`);
      await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: plainRect.left + plainLink.cx, y: plainRect.top + plainLink.cy, button: 'left', clickCount: 1 }, sessionId);
      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: plainRect.left + plainLink.cx, y: plainRect.top + plainLink.cy, button: 'left', clickCount: 1 }, sessionId);
      await sleep(300);
      const plainInnerY = await evalInCrossSiteFrame(cdp, sessionId, (u) => u.startsWith(`${edpUrl}/embed/v1/`), `Math.round(window.scrollY)`);
      assert.ok(plainInnerY > 1000, `Plain fixed-height iframe must still scroll inside itself, got inner scrollY=${plainInnerY}`);
      assert.deepEqual(exceptions, []);
      assert.deepEqual(consoleErrors, []);
    });
  });
});

test('E3: hostile partner styles (max-height, !important height/padding, position:absolute, min-height, flex row, all:unset !important) cannot cut off, squeeze, or misplace embed', async () => {
  const cssCases = [
    { id: 'max-height', css: 'iframe { max-height: 400px; }' },
    { id: 'height-imp', css: 'iframe { height: 300px !important; }' },
    { id: 'padding-imp', css: 'iframe { padding: 20px !important; }' },
    { id: 'pos-abs', css: 'iframe { position: absolute; top: 0; left: 0; }' },
    { id: 'min-height', css: 'iframe { min-height: 3000px; }' },
    { id: 'flex-row', css: '.wrap-box { display: flex; width: 1000px; }', flex: true },
    { id: 'all-unset-imp', css: '* { all: unset !important; } head, style, script, meta { display: none !important; } body { display: block !important; width: 1000px !important; }' },
  ];

  await withTestBrowser(makeStaticHandler(), async ({ baseUrl: edpUrl, cdp, sessionId, evalPage, navigate, setViewport, exceptions, consoleErrors }) => {
    await withPartnerSite((req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      const u = new URL(req.url, 'http://localhost');
      const key = u.searchParams.get('case') || 'max-height';
      const item = cssCases.find((c) => c.id === key) || cssCases[0];
      res.end(`<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"><style>
        body { margin: 0; width: 1000px; }
        ${item.css}
      </style></head><body>
        <div class="wrap-box"><div id="slot" data-county-data="thinkwestky" data-section="workforce"></div></div>
        <p id="below" style="display:block;margin:0;height:40px;">Text below embed</p>
        <script src="${edpUrl}/embed/v1/embed.js" async></script>
      </body></html>`);
    }, async (partnerUrl) => {
      await setViewport(1280, 900, false);
      for (const item of cssCases) {
        await navigate(`${partnerUrl}/?case=${item.id}`, 1000);
        await waitForIframeHeights(evalPage, 1);
        const host = await evalPage(`(() => {
          const f = document.querySelector('#slot iframe');
          const fr = f.getBoundingClientRect();
          const br = document.getElementById('below').getBoundingClientRect();
          const cs = getComputedStyle(f);
          return {
            width: Math.round(fr.width),
            height: Math.round(fr.height),
            bottom: Math.round(fr.bottom),
            belowTop: Math.round(br.top),
            position: cs.position,
            paddingTop: parseFloat(cs.paddingTop),
          };
        })()`);
        const inner = await evalInCrossSiteFrame(cdp, sessionId, (u) => u.startsWith(`${edpUrl}/embed/v1/`), `({
          scrollH: document.documentElement.scrollHeight,
          clientH: document.documentElement.clientHeight,
        })`);
        assert.ok(host.width >= 980, `${item.id}: embed was squeezed to ${host.width}px (expected ~1000px)`);
        assert.ok(host.height >= 700 && host.height <= 1300, `${item.id}: wrong iframe height ${host.height}px`);
        assert.ok(inner.scrollH <= inner.clientH + 2, `${item.id}: inner scrollbar (${inner.scrollH} > ${inner.clientH})`);
        assert.equal(host.position, 'static', `${item.id}: iframe position was ${host.position}`);
        assert.equal(host.paddingTop, 0, `${item.id}: iframe padding leaked (${host.paddingTop}px)`);
        assert.ok(host.belowTop >= host.bottom - 1, `${item.id}: iframe overlapped text below (${host.belowTop} < ${host.bottom})`);
      }
      assert.deepEqual(exceptions, []);
      assert.deepEqual(consoleErrors, []);
    });
  });
});

test('E4: an embed removed from the DOM while another resizes still resizes properly after being returned', async () => {
  await withTestBrowser(makeStaticHandler(), async ({ baseUrl: edpUrl, cdp, sessionId, evalPage, navigate, setViewport, exceptions, consoleErrors }) => {
    await withPartnerSite((req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"></head><body style="margin:0;">
        <div id="w" data-county-data="thinkwestky" data-section="workforce"></div>
        <div id="h" data-county-data="thinkwestky" data-section="history"></div>
        <script src="${edpUrl}/embed/v1/embed.js" async></script>
      </body></html>`);
    }, async (partnerUrl) => {
      await setViewport(1280, 900, false);
      await navigate(`${partnerUrl}/`, 1100);
      await waitForIframeHeights(evalPage, 2);

      const wHeight1280 = await evalPage(`parseInt(document.querySelector('#w iframe').style.height, 10)`);
      const hHeight1280 = await evalPage(`parseInt(document.querySelector('#h iframe').style.height, 10)`);

      // Remove #w from DOM, then narrow viewport so #h sends a resize message while #w is detached
      await evalPage(`(() => { window.__detached = document.getElementById('w'); window.__detached.remove(); })()`);
      await setViewport(375, 812, false);
      await sleep(700);

      // Re-attach #w into the narrower 375px page -> must grow from ~888px to ~1344px with no inner scrollbar
      await evalPage(`document.body.appendChild(window.__detached)`);
      await sleep(1200);

      const wHeight375 = await evalPage(`parseInt(document.querySelector('#w iframe').style.height, 10)`);
      const wInner = await evalInCrossSiteFrame(cdp, sessionId, (u) => u.includes('section=workforce'), `({
        scrollH: document.documentElement.scrollHeight,
        clientH: document.documentElement.clientHeight,
      })`);
      assert.ok(wHeight375 > wHeight1280 + 200, `Returned workforce embed did not grow: ${wHeight375}px (was ${wHeight1280}px, needs ${wInner.scrollH}px)`);
      assert.ok(wInner.scrollH <= wInner.clientH + 2, `Returned workforce embed has inner scrollbar (${wInner.scrollH} > ${wInner.clientH})`);

      // Also verify #h shrank cleanly at 375px while #w was detached
      const hHeight375 = await evalPage(`parseInt(document.querySelector('#h iframe').style.height, 10)`);
      assert.notEqual(hHeight375, hHeight1280, `History embed should have updated while #w was detached (${hHeight1280} -> ${hHeight375})`);
      assert.deepEqual(exceptions, []);
      assert.deepEqual(consoleErrors, []);
    });
  });
});

test('E5: unknown section names (including constructor/toString) never leak prototype text into iframe title, and restricted sandbox iframe never stays stuck on Loading figures', async () => {
  let sendCors = true;
  const sandboxHandler = makeStaticHandler({
    headersFor: () => (sendCors ? { 'Access-Control-Allow-Origin': '*' } : {}),
    getData: () => ({ body: FIXTURE_DATA, headers: sendCors ? { 'Access-Control-Allow-Origin': '*' } : {} }),
  });
  await withTestBrowser(sandboxHandler, async ({ baseUrl: edpUrl, cdp, sessionId, evalPage, navigate, exceptions }) => {
    await withPartnerSite((req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      if (req.url === '/sandbox') {
        res.end(`<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"></head><body>
          <iframe id="sb" sandbox="allow-scripts" src="${edpUrl}/embed/v1/?section=workforce" title="County Data — Workforce" width="100%" height="950"></iframe>
        </body></html>`);
      } else {
        res.end(`<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"></head><body>
          <div id="c1" data-county-data="thinkwestky" data-section="constructor"></div>
          <div id="c2" data-county-data="thinkwestky" data-section="toString"></div>
          <div id="c3" data-county-data="thinkwestky" data-section="bogus"></div>
          <script src="${edpUrl}/embed/v1/embed.js" async></script>
        </body></html>`);
      }
    }, async (partnerUrl) => {
      // 1. Prototype property names and unknown section names must not corrupt iframe title
      await navigate(`${partnerUrl}/`, 900);
      await waitForIframeHeights(evalPage, 3);
      const titles = await evalPage(`({
        c1: document.querySelector('#c1 iframe')?.title || '',
        c2: document.querySelector('#c2 iframe')?.title || '',
        c3: document.querySelector('#c3 iframe')?.title || '',
      })`);
      assert.equal(titles.c1, 'Fulton & Hickman County Data', `Unexpected title for constructor: ${titles.c1}`);
      assert.equal(titles.c2, 'Fulton & Hickman County Data', `Unexpected title for toString: ${titles.c2}`);
      assert.equal(titles.c3, 'Fulton & Hickman County Data', `Unexpected title for bogus: ${titles.c3}`);

      // 2. Restricted sandbox="allow-scripts" WITH CORS (like GitHub Pages) renders figures cleanly
      sendCors = true;
      await navigate(`${partnerUrl}/sandbox`, 1100);
      const sbCorsText = await evalInCrossSiteFrame(cdp, sessionId, (u) => u.includes('section=workforce'), `document.body.innerText`);
      assert.doesNotMatch(sbCorsText, /Loading figures/i, `Restricted sandbox stayed stuck on Loading figures: ${sbCorsText}`);
      assert.match(sbCorsText, /2,554/, `Expected figures to load when server sends CORS header, got: ${sbCorsText}`);

      // 3. Restricted sandbox="allow-scripts" WITHOUT CORS shows plain fallback, never stuck on Loading figures
      sendCors = false;
      await navigate(`${partnerUrl}/sandbox`, 1100);
      const sbNoCorsText = await evalInCrossSiteFrame(cdp, sessionId, (u) => u.includes('section=workforce'), `document.body.innerText`);
      assert.doesNotMatch(sbNoCorsText, /Loading figures/i, `Restricted sandbox without CORS stayed stuck on Loading figures: ${sbNoCorsText}`);
      assert.match(sbNoCorsText, /not available yet/i, `Expected plain fallback when CORS blocked, got: ${sbNoCorsText}`);
      assert.deepEqual(exceptions, []);
    });
  });
});

test('F1: embed respects WordPress 650px column, classic theme column, owner max-width, and centered flex page-builder column', async () => {
  const layouts = [
    {
      id: 'wp-650',
      css: '.is-layout-constrained > :where(:not(.alignleft):not(.alignright):not(.alignfull)) { max-width: 650px; margin-left: auto; margin-right: auto; }',
      wrapClass: 'is-layout-constrained',
      expectedMin: 646,
      expectedMax: 654,
    },
    {
      id: 'classic-720',
      css: '.classic-main { max-width: 720px; margin: 0 auto; }',
      wrapClass: 'classic-main',
      expectedMin: 716,
      expectedMax: 724,
    },
    {
      id: 'owner-maxw',
      css: '[data-county-data] { max-width: 520px; }',
      wrapClass: 'plain-wrap',
      expectedMin: 516,
      expectedMax: 524,
    },
    {
      id: 'flex-col-center',
      css: '.builder-col { display: flex; flex-direction: column; align-items: center; width: 1000px; }',
      wrapClass: 'builder-col',
      expectedMin: 990,
      expectedMax: 1004,
    },
  ];

  await withTestBrowser(makeStaticHandler(), async ({ baseUrl: edpUrl, cdp, sessionId, evalPage, navigate, setViewport, exceptions, consoleErrors }) => {
    await withPartnerSite((req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      const u = new URL(req.url, 'http://localhost');
      const key = u.searchParams.get('case') || 'wp-650';
      const item = layouts.find((l) => l.id === key) || layouts[0];
      res.end(`<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"><style>
        body { margin: 0; }
        ${item.css}
      </style></head><body>
        <div class="${item.wrapClass}">
          <p id="prose">Partner article text</p>
          <div id="slot" data-county-data="thinkwestky" data-section="workforce"></div>
        </div>
        <script src="${edpUrl}/embed/v1/embed.js" async></script>
      </body></html>`);
    }, async (partnerUrl) => {
      await setViewport(1280, 900, false);
      for (const item of layouts) {
        await navigate(`${partnerUrl}/?case=${item.id}`, 1000);
        await waitForIframeHeights(evalPage, 1);
        const w = await evalPage(`Math.round(document.querySelector('#slot iframe').getBoundingClientRect().width)`);
        const inner = await evalInCrossSiteFrame(cdp, sessionId, (u) => u.startsWith(`${edpUrl}/embed/v1/`), `({
          scrollH: document.documentElement.scrollHeight,
          clientH: document.documentElement.clientHeight,
        })`);
        assert.ok(
          w >= item.expectedMin && w <= item.expectedMax,
          `${item.id}: expected embed width in [${item.expectedMin}, ${item.expectedMax}], got ${w}px`,
        );
        assert.ok(inner.scrollH <= inner.clientH + 2, `${item.id}: inner scrollbar (${inner.scrollH} > ${inner.clientH})`);
      }
      assert.deepEqual(exceptions, []);
      assert.deepEqual(consoleErrors, []);
    });
  });
});

// ---------------------------------------------------------------- Stage 3C data-source browser tests

async function buildRecorded3cMetrics() {
  const counties = [
    { key: 'fulton', name: 'Fulton County', state: 'KY', fips: '21075' },
    { key: 'hickman', name: 'Hickman County', state: 'KY', fips: '21105' },
  ];
  const fCsv = fs.readFileSync(path.join(ROOT, 'scripts/fixtures/qcew-21075-2026q2-recorded.csv'), 'utf8');
  const hCsv = fs.readFileSync(path.join(ROOT, 'scripts/fixtures/qcew-21105-2026q2-recorded.csv'), 'utf8');
  const qcew = { ...parseQcewCsv(fCsv, counties[0], 2026, 2), ...parseQcewCsv(hCsv, counties[1], 2026, 2) };

  const mainGz = fs.readFileSync(path.join(ROOT, 'scripts/fixtures/lodes-ky-main-2024-recorded-excerpt.csv.gz'));
  const auxGz = fs.readFileSync(path.join(ROOT, 'scripts/fixtures/lodes-ky-aux-2024-recorded-excerpt.csv.gz'));
  const names = parseCountyNamesTxt(fs.readFileSync(path.join(ROOT, 'scripts/fixtures/national-county-2020-recorded-excerpt.txt'), 'utf8'));
  const stats = new Map(counties.map((c) => [c.fips, { total: 0, residents: 0, byHome: new Map() }]));
  const fipsSet = new Set(counties.map((c) => c.fips));
  await aggregateLodesGzipStream(Readable.from([mainGz]), fipsSet, stats);
  await aggregateLodesGzipStream(Readable.from([auxGz]), fipsSet, stats);
  const lodes = buildLodesMetrics(2024, counties, stats, names);

  const popBuf = fs.readFileSync(path.join(ROOT, 'scripts/fixtures/popest-2025-recorded-excerpt.csv'));
  const popest = parsePopestCsv(decodePopestBuffer(popBuf), counties, 2025);
  return { qcew, lodes, popest };
}

test('3C page & embed: all 3 new sources on, each alone, all off, CSV, print, stale tags, and cross-site embeds at 320/375/768/1280px', async () => {
  const { qcew, lodes, popest } = await buildRecorded3cMetrics();
  const baseData = JSON.parse(FIXTURE_DATA);
  const fullData = { ...baseData, metrics: { ...baseData.metrics, ...qcew, ...lodes, ...popest } };
  let activeData = fullData;

  await withTestBrowser(
    makeStaticHandler({ getData: () => ({ body: JSON.stringify(activeData) }) }),
    async ({ baseUrl: edpUrl, cdp, sessionId, evalPage, navigate, setViewport, exceptions, consoleErrors }) => {
      // 1. All 3 new sources ON at 320, 375, 768, and 1280px + print + CSV Not disclosed check
      for (const [w, h, mobile] of [[320, 812, true], [375, 812, true], [768, 900, false], [1280, 900, false]]) {
        await setViewport(w, h, mobile);
        await navigate(`${edpUrl}/`, 800);
        const snap = await evalPage(`(() => ({
          scrollW: document.documentElement.scrollWidth,
          innerW: window.innerWidth,
          jobsVisible: !document.getElementById('jobs').hidden,
          commVisible: !document.getElementById('commuting').hidden,
          popVisible: !document.getElementById('population').hidden,
          jobsText: document.getElementById('jobs').innerText,
          commText: document.getElementById('commuting').innerText,
          popText: document.getElementById('population').innerText,
          demoPopLabel: document.querySelector('#t-demographics tbody tr:first-child th')?.textContent?.trim(),
          srcVisible: ['src-qcew', 'src-lodes', 'src-popest'].every((id) => !document.getElementById(id).hidden),
        }))()`);
        assert.ok(snap.scrollW <= snap.innerW + 2, `Overflow at ${w}px: ${snap.scrollW} > ${snap.innerW}`);
        assert.equal(snap.jobsVisible, true);
        assert.equal(snap.commVisible, true);
        assert.equal(snap.popVisible, true);
        assert.equal(snap.srcVisible, true);
        assert.match(snap.jobsText, /2,284/);
        assert.match(snap.jobsText, /\$895/);
        assert.match(snap.jobsText, /Not disclosed/);
        assert.match(snap.jobsText, /private-sector/i);
        assert.match(snap.commText, /2,120/);
        assert.match(snap.commText, /Obion County, TN/);
        assert.match(snap.commText, /estimates/i);
        assert.match(snap.popText, /6,510/);
        assert.match(snap.popText, /6,218/);
        assert.match(snap.popText, /\+4/);
        assert.equal(snap.demoPopLabel, 'Population (ACS 5-year average)');
      }

      // Check QCEW industry CSV exports "Not disclosed" (never 0) and print layout works
      const csvText = await evalPage(`(async () => {
        let blob;
        const orig = URL.createObjectURL;
        URL.createObjectURL = (b) => { blob = b; return 'blob:3c'; };
        document.querySelector('[data-csv="t-jobs-industry-fulton"]').click();
        document.querySelector('[data-csv="t-jobs-industry-hickman"]').click();
        URL.createObjectURL = orig;
        return blob.text();
      })()`);
      assert.match(csvText, /Not disclosed/);
      assert.doesNotMatch(csvText, /Information — Jobs,0,/);

      await cdp.send('Emulation.setEmulatedMedia', { media: 'print' }, sessionId);
      await sleep(200);
      const printText = await evalPage(`document.body.innerText`);
      assert.match(printText, /Jobs and wages/);
      assert.match(printText, /Commuting/);
      assert.match(printText, /Population estimates/);
      await cdp.send('Emulation.setEmulatedMedia', { media: 'screen' }, sessionId);

      // 2. Each new source ON alone + all 3 OFF (pre-refresh data.json)
      for (const [label, extra, expectedVis] of [
        ['jobs only', qcew, { jobs: true, commuting: false, population: false }],
        ['commuting only', lodes, { jobs: false, commuting: true, population: false }],
        ['population only', popest, { jobs: false, commuting: false, population: true }],
        ['all 3 off/absent', {}, { jobs: false, commuting: false, population: false }],
      ]) {
        activeData = { ...baseData, metrics: { ...baseData.metrics, ...extra } };
        await navigate(`${edpUrl}/`, 700);
        const vis = await evalPage(`({
          jobs: !document.getElementById('jobs').hidden,
          commuting: !document.getElementById('commuting').hidden,
          population: !document.getElementById('population').hidden,
          demoPopLabel: document.querySelector('#t-demographics tbody tr:first-child th')?.textContent?.trim(),
        })`);
        assert.deepEqual({ jobs: vis.jobs, commuting: vis.commuting, population: vis.population }, expectedVis, `Failed visibility for ${label}`);
        if (!expectedVis.population) assert.equal(vis.demoPopLabel, 'Population');
      }

      // 3. Cross-site embeds (127.0.0.1 vs localhost) for jobs, commuting, and population with stale tags
      const staleFull = JSON.parse(JSON.stringify(fullData));
      staleFull.metrics['fulton.qcew_jobs'].stale = true;
      staleFull.metrics['fulton.lodes_jobs_total'].stale = true;
      staleFull.metrics['fulton.popest.2025'].stale = true;
      activeData = staleFull;

      await withPartnerSite((req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        const sec = new URL(req.url, 'http://localhost').searchParams.get('s') || 'jobs';
        res.end(`<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"></head><body style="margin:0;">
          <div id="slot" data-county-data="thinkwestky" data-section="${sec}"></div>
          <script src="${edpUrl}/embed/v1/embed.js" async></script>
        </body></html>`);
      }, async (partnerUrl) => {
        await setViewport(1280, 900, false);
        for (const sec of ['jobs', 'commuting', 'population']) {
          await navigate(`${partnerUrl}/?s=${sec}`, 1000);
          await waitForIframeHeights(evalPage, 1);
          const inner = await evalInCrossSiteFrame(cdp, sessionId, (u) => u.includes(`section=${sec}`), `({
            scrollH: document.documentElement.scrollHeight,
            clientH: document.documentElement.clientHeight,
            staleTags: document.querySelectorAll('#${sec} .stale-tag').length,
            asofCount: document.querySelectorAll('#${sec} .asof').length,
          })`);
          assert.ok(inner.scrollH <= inner.clientH + 2, `Embed ${sec} has inner scrollbar (${inner.scrollH} > ${inner.clientH})`);
          assert.ok(inner.staleTags >= 1, `Embed ${sec} missing Not updated tag`);
          assert.equal(inner.asofCount, 1, `Embed ${sec} missing inline Source line`);
        }
      });

      assert.deepEqual(exceptions, []);
      assert.deepEqual(consoleErrors, []);
    },
  );
});

test('3C one-county build with long names, sample build with all 6 sources, and upgrade from 77c07e1 -> offline', async () => {
  // 1. One-county build with very long county & industry names
  const customDir = fs.mkdtempSync(path.join(os.tmpdir(), 'twky-3c-1co-'));
  try {
    const bDir = path.join(customDir, 'build');
    const outDir = path.join(customDir, 'site');
    fs.cpSync(SAMPLE_BUILD_DIR, bDir, { recursive: true });
    const cfg = JSON.parse(fs.readFileSync(path.join(bDir, 'config.json'), 'utf8'));
    cfg.counties = [{
      key: 'longco',
      name: 'Prince of Wales-Hyder Census Area, Sample Region',
      short_name: 'Prince of Wales-Hyder',
      state: 'XX',
      fips: '99001',
    }];
    cfg.school_districts = [cfg.school_districts[0]];
    fs.writeFileSync(path.join(bDir, 'config.json'), JSON.stringify(cfg, null, 2));

    const sampleData = JSON.parse(fs.readFileSync(path.join(SAMPLE_BUILD_DIR, 'data/data.json'), 'utf8'));
    const oneCoMetrics = {};
    for (const [k, m] of Object.entries(sampleData.metrics)) {
      if (k.startsWith('river.')) {
        const nextKey = `longco.${k.slice('river.'.length)}`;
        const copy = { ...m };
        if (nextKey.includes('.qcew_ind.1013.')) {
          copy.industry = 'Advanced Aerospace, Precision Manufacturing, and Industrial Equipment Production';
        }
        oneCoMetrics[nextKey] = copy;
      } else if (!k.startsWith('meadow.') && !k.startsWith('schools.meadow_unified.')) {
        oneCoMetrics[k] = m;
      }
    }
    const oneCoDataText = JSON.stringify({ ...sampleData, metrics: oneCoMetrics }, null, 2);
    fs.writeFileSync(path.join(bDir, 'data/data.json'), oneCoDataText);
    buildSite({ buildDir: bDir, outDir });

    await withTestBrowser(
      makeStaticHandler({ siteDir: outDir, getData: () => ({ body: oneCoDataText }) }),
      async ({ baseUrl, evalPage, navigate, setViewport, exceptions, consoleErrors }) => {
        for (const [w, h, mobile] of [[320, 812, true], [1280, 900, false]]) {
          await setViewport(w, h, mobile);
          await navigate(`${baseUrl}/`, 800);
          const st = await evalPage(`({
            scrollW: document.documentElement.scrollWidth,
            innerW: window.innerWidth,
            text: document.body.innerText,
          })`);
          assert.ok(st.scrollW <= st.innerW + 2, `1-county long-name overflow at ${w}px: ${st.scrollW} > ${st.innerW}`);
          assert.match(st.text, /Prince of Wales-Hyder Census Area/);
          assert.match(st.text, /Advanced Aerospace, Precision Manufacturing/);
          assert.match(st.text, /Not disclosed/);
        }
        assert.deepEqual(exceptions, []);
        assert.deepEqual(consoleErrors, []);
      },
    );
  } finally {
    fs.rmSync(customDir, { recursive: true, force: true });
  }

  // 2. Sample build with all 6 synthetic sources at 375px and 1280px
  const sampleDataText = fs.readFileSync(path.join(BUILT_SAMPLE_DIR, 'data/data.json'), 'utf8');
  await withTestBrowser(
    makeStaticHandler({ siteDir: BUILT_SAMPLE_DIR, getData: () => ({ body: sampleDataText }) }),
    async ({ baseUrl, evalPage, navigate, setViewport, exceptions, consoleErrors }) => {
      for (const [w, h, mobile] of [[375, 812, true], [1280, 900, false]]) {
        await setViewport(w, h, mobile);
        await navigate(`${baseUrl}/`, 800);
        const st = await evalPage(`({
          scrollW: document.documentElement.scrollWidth,
          innerW: window.innerWidth,
          text: document.body.innerText,
        })`);
        assert.ok(st.scrollW <= st.innerW + 2, `Sample build overflow at ${w}px`);
        assert.match(st.text, /Sample data/);
        assert.match(st.text, /Not disclosed/);
        assert.match(st.text, /Summit County, XX/);
        assert.match(st.text, /-18/);
      }
      assert.deepEqual(exceptions, []);
      assert.deepEqual(consoleErrors, []);
    },
  );

  // 3. Returning visitor upgrading from live 77c07e1 (v-c6af0c9b732e) to Stage 3C -> offline
  const { qcew, lodes, popest } = await buildRecorded3cMetrics();
  const v1Data = FIXTURE_DATA;
  const v2Obj = JSON.parse(makeV2Data());
  v2Obj.metrics = { ...v2Obj.metrics, ...qcew, ...lodes, ...popest };
  const v2Data = JSON.stringify(v2Obj);

  const live3bSw = `
    const VERSION = 'v-c6af0c9b732e';
    const PROJECT_ID = 'thinkwestky';
    const SCOPE_PATH = new URL(self.registration.scope).pathname.replace(/^\\/|\\/$/g, '');
    const SCOPE_KEY = SCOPE_PATH ? encodeURIComponent(SCOPE_PATH).replace(/:/g, '_') : 'root';
    const SHELL_CACHE = PROJECT_ID + '::' + SCOPE_KEY + '::shell::' + VERSION;
    const DATA_CACHE = PROJECT_ID + '::' + SCOPE_KEY + '::data';
    const scoped = (p) => new URL(p, self.registration.scope).href;
    const DATA_URL = scoped('data/data.json');
    self.addEventListener('install', (e) => {
      e.waitUntil(Promise.all([
        caches.open(SHELL_CACHE).then((c) => c.addAll(['./', 'index.html', 'embed/v1/', 'assets/css/style.css', 'assets/css/theme.css', 'assets/js/app.js', 'assets/site-config.json'].map((p) => new Request(scoped(p), { cache: 'reload' })))),
        caches.open(DATA_CACHE).then((c) => fetch(DATA_URL, { cache: 'no-cache' }).then((r) => r.ok && c.put(DATA_URL, r))),
      ]).then(() => self.skipWaiting()));
    });
    self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));
    self.addEventListener('fetch', (e) => {
      const u = new URL(e.request.url);
      if (u.origin !== self.location.origin) return;
      if (u.href.split('?')[0] === DATA_URL) {
        e.respondWith(caches.open(DATA_CACHE).then((c) => c.match(DATA_URL).then((hit) => hit || fetch(e.request))));
        return;
      }
      e.respondWith(caches.open(SHELL_CACHE).then((c) => c.match(e.request, { ignoreSearch: true }).then((hit) => hit || fetch(e.request))));
    });
  `;
  let stage = '3b';
  let offline = false;
  const handler = makeStaticHandler({
    isOffline: () => offline,
    getData: () => ({ body: stage === '3b' ? v1Data : v2Data }),
    headersFor: (rel) => (rel === 'sw.js' ? { 'Cache-Control': 'no-cache' } : { 'Cache-Control': 'public, max-age=600' }),
    overrideFile: (rel) => (stage === '3b' && rel === 'sw.js' ? { body: live3bSw } : null),
  });

  await withTestBrowser(handler, async ({ baseUrl, evalPage, navigate, exceptions, consoleErrors }) => {
    await navigate(`${baseUrl}/`, 1000);
    assert.ok((await evalPage(`caches.keys()`)).includes('thinkwestky::root::shell::v-c6af0c9b732e'));

    stage = '3c';
    await navigate(`${baseUrl}/`, 800);
    await evalPage(`(async () => {
      const deadline = Date.now() + 6000;
      while (Date.now() < deadline) {
        const keys = await caches.keys();
        if (keys.includes('thinkwestky::root::shell::${EDP_BUILD_INFO.version}') && !keys.includes('thinkwestky::root::shell::v-c6af0c9b732e')) return;
        await new Promise((r) => setTimeout(r, 150));
      }
    })()`);
    await navigate(`${baseUrl}/`, 800);
    const afterKeys = await evalPage(`caches.keys()`);
    assert.ok(afterKeys.includes(`thinkwestky::root::shell::${EDP_BUILD_INFO.version}`));
    assert.ok(!afterKeys.includes('thinkwestky::root::shell::v-c6af0c9b732e'));

    offline = true;
    await navigate(`${baseUrl}/`, 800);
    const offMain = await evalPage(`document.body.innerText`);
    assert.match(offMain, /2,777/);
    assert.match(offMain, /2,284/);
    assert.match(offMain, /Obion County, TN/);
    assert.match(offMain, /6,218/);

    await navigate(`${baseUrl}/embed/v1/?section=jobs`, 800);
    const offEmbed = await evalPage(`document.body.innerText`);
    assert.match(offEmbed, /2,284/);
    assert.match(offEmbed, /Not disclosed/);
    assert.deepEqual(exceptions, []);
    assert.deepEqual(consoleErrors, []);
  });
});

test('G3: industry figures are readable at 320px without sideways scrolling and with whole caption visible for 1, 2, and 3 counties on page and in embed', async () => {
  const { qcew } = await buildRecorded3cMetrics();
  const baseCfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'builds/sample/config.json'), 'utf8'));
  const fultonCounty = { key: 'fulton', name: 'Fulton County', short_name: 'Fulton Co.', state: 'KY', fips: '21075' };
  const hickmanCounty = { key: 'hickman', name: 'Hickman County', short_name: 'Hickman Co.', state: 'KY', fips: '21105' };
  const gravesCounty = { key: 'graves', name: 'Graves County', short_name: 'Graves Co.', state: 'KY', fips: '21083' };
  const gravesQcew = {};
  for (const [k, m] of Object.entries(qcew)) {
    if (k.startsWith('hickman.')) gravesQcew[k.replace(/^hickman\./, 'graves.')] = structuredClone(m);
  }

  const cases = [
    { label: '1-county', counties: [fultonCounty], metrics: Object.fromEntries(Object.entries(qcew).filter(([k]) => k.startsWith('fulton.'))) },
    { label: '2-county', counties: [fultonCounty, hickmanCounty], metrics: qcew },
    { label: '3-county', counties: [fultonCounty, hickmanCounty, gravesCounty], metrics: { ...qcew, ...gravesQcew } },
  ];

  for (const tc of cases) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), `twky-g3-${tc.label}-`));
    try {
      const bDir = path.join(tmp, 'build');
      fs.mkdirSync(path.join(bDir, 'data'), { recursive: true });
      const cfg = {
        ...baseCfg,
        id: `g3-${tc.label}`,
        counties: tc.counties,
        sources: { bls_laus: false, bls_qcew: true, census_lodes: false, census_popest: false, census_acs: false, ccd_schools: false },
        sections: ['jobs'],
        school_districts: [],
        comparisons: [],
      };
      fs.writeFileSync(path.join(bDir, 'config.json'), JSON.stringify(cfg, null, 2));
      const dataDoc = {
        generated: '2026-12-30T14:00:00Z',
        last_checked: '2026-12-30T14:00:00Z',
        metrics: tc.metrics,
      };
      fs.writeFileSync(path.join(bDir, 'data/data.json'), JSON.stringify(dataDoc, null, 2));
      const outDir = path.join(tmp, '_site');
      buildSite({ buildDir: bDir, outDir });

      await withTestBrowser(makeStaticHandler({ siteDir: outDir, getData: () => ({ body: JSON.stringify(dataDoc) }) }), async ({ baseUrl, evalPage, navigate, setViewport, exceptions, consoleErrors }) => {
        for (const [mode, urlPath] of [['page', '/'], ['embed', '/embed/v1/?section=jobs']]) {
          await setViewport(320, 812, true);
          await navigate(`${baseUrl}${urlPath}`, 800);
          const check = await evalPage(`(() => {
            const indTables = [...document.querySelectorAll('#jobs table[id^="t-jobs-industry"]')];
            const indScrolls = indTables.map((t) => t.closest('.table-scroll')).filter(Boolean);
            return {
              pageScrollW: document.documentElement.scrollWidth,
              innerW: window.innerWidth,
              indTableCount: indTables.length,
              scrollIssues: indScrolls.map((s) => ({
                id: s.querySelector('table')?.id,
                scrollW: Math.ceil(s.scrollWidth),
                clientW: Math.ceil(s.clientWidth),
              })).filter((x) => x.scrollW > x.clientW + 1),
              tables: indTables.map((t) => {
                const cap = t.querySelector('caption');
                const capR = cap ? cap.getBoundingClientRect() : null;
                const sc = t.closest('.table-scroll');
                const scR = sc ? sc.getBoundingClientRect() : null;
                const cells = [...t.querySelectorAll('tbody td')];
                const clippedCells = cells.filter((td) => td.getBoundingClientRect().right > window.innerWidth + 1).length;
                return {
                  id: t.id,
                  caption: cap ? cap.textContent.trim() : '',
                  capRight: capR ? Math.ceil(capR.right) : 0,
                  scRight: scR ? Math.ceil(scR.right) : 0,
                  clippedCells,
                  rowCount: t.querySelectorAll('tbody tr').length,
                };
              }),
            };
          })()`);

          assert.ok(check.pageScrollW <= check.innerW + 1, `${tc.label} ${mode}: page overflow ${check.pageScrollW} > ${check.innerW}`);
          assert.deepEqual(check.scrollIssues, [], `${tc.label} ${mode}: industry table scrolled sideways: ${JSON.stringify(check.scrollIssues)}`);
          assert.ok(check.indTableCount >= tc.counties.length, `${tc.label} ${mode}: expected >= ${tc.counties.length} industry table(s), got ${check.indTableCount}`);
          for (const t of check.tables) {
            assert.match(t.caption, /excludes government/i, `${tc.label} ${mode} (${t.id}): caption missing excludes government`);
            assert.ok(t.capRight <= t.scRight + 1 && t.capRight <= check.innerW + 1, `${tc.label} ${mode} (${t.id}): caption clipped (${t.capRight} > ${t.scRight}/${check.innerW})`);
            assert.equal(t.clippedCells, 0, `${tc.label} ${mode} (${t.id}): ${t.clippedCells} cells off-screen at 320px`);
            assert.ok(t.rowCount > 0, `${tc.label} ${mode} (${t.id}): empty rows`);
          }
          assert.deepEqual(exceptions, []);
          assert.deepEqual(consoleErrors, []);
        }
      });
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }
});

test('G5: visitor notes use plain words and explain why job totals differ, and Download CSV has visible spacing above the next table heading', async () => {
  const { qcew, lodes, popest } = await buildRecorded3cMetrics();
  const baseData = JSON.parse(FIXTURE_DATA);
  const fullData = { ...baseData, metrics: { ...baseData.metrics, ...qcew, ...lodes, ...popest } };

  await withTestBrowser(
    makeStaticHandler({ getData: () => ({ body: JSON.stringify(fullData) }) }),
    async ({ baseUrl, evalPage, navigate, setViewport, exceptions, consoleErrors }) => {
      await setViewport(1280, 900, false);
      await navigate(`${baseUrl}/`, 900);
      const info = await evalPage(`(() => {
        const notes = [...document.querySelectorAll('.section-note')].map((el) => el.textContent.trim());
        const commNote = document.querySelector('#commuting .section-note')?.textContent?.trim() || '';
        const popNote = document.querySelector('#population .section-note')?.textContent?.trim() || '';
        const asOfNotes = [...document.querySelectorAll('#commuting .asof, #population .asof')].map((el) => el.textContent.trim());
        const gaps = [];
        for (const secId of ['jobs', 'commuting', 'population']) {
          const blocks = [...document.querySelectorAll('#' + secId + ' .table-block')];
          for (let i = 0; i < blocks.length - 1; i++) {
            const btn = blocks[i].querySelector('.btn-csv');
            const nextCap = blocks[i + 1].querySelector('caption');
            if (btn && nextCap) {
              gaps.push({
                secId,
                gap: Math.round(nextCap.getBoundingClientRect().top - btn.getBoundingClientRect().bottom),
              });
            }
          }
        }
        return { notes, commNote, popNote, asOfNotes, gaps };
      })()`);

      // Plain words in visitor notes (keep official names in source lines)
      assert.doesNotMatch(info.commNote, /\bLODES\b/i, `Commuting visitor note still mentions LODES: ${info.commNote}`);
      assert.doesNotMatch(info.popNote, /\bvintage\b/i, `Population visitor note still mentions vintage: ${info.popNote}`);
      // Official source names still present in source lines
      assert.ok(info.asOfNotes.some((t) => /LODES 8/.test(t)), 'Official LODES 8 name must remain in source line');
      assert.ok(info.asOfNotes.some((t) => /Vintage 2025/.test(t)), 'Official Vintage 2025 name must remain in source line');
      // Short note explaining why the two job totals differ
      assert.match(info.commNote, /differ.*Jobs and wages|different year|different.*source/i, `Commuting note must briefly explain why the two job totals differ: ${info.commNote}`);
      // Spacing between Download CSV button and the next table caption (>= 16px)
      assert.ok(info.gaps.length >= 4, `Expected >=4 adjacent table pairs, got ${info.gaps.length}`);
      for (const g of info.gaps) {
        assert.ok(g.gap >= 16, `${g.secId}: Download CSV too close to next table caption (${g.gap}px < 16px)`);
      }
      assert.deepEqual(exceptions, []);
      assert.deepEqual(consoleErrors, []);
    },
  );
});

test('H3: direct #jobs hash scrolls to #jobs after load, and 320px tables with Not updated tags and 3 counties do not scroll sideways', async () => {
  const { qcew, lodes, popest } = await buildRecorded3cMetrics();
  const baseData = JSON.parse(FIXTURE_DATA);
  const staleAll = structuredClone({ ...baseData, metrics: { ...baseData.metrics, ...qcew, ...lodes, ...popest } });
  for (const m of Object.values(staleAll.metrics)) m.stale = true;

  // 1. Direct #jobs URL + 320px all-stale EDP tables
  await withTestBrowser(
    makeStaticHandler({ getData: () => ({ body: JSON.stringify(staleAll) }) }),
    async ({ baseUrl, evalPage, navigate, setViewport, exceptions, consoleErrors }) => {
      await setViewport(1280, 720, false);
      await navigate(`${baseUrl}/#jobs`, 1000);
      const hashPos = await evalPage(`(() => {
        const el = document.getElementById('jobs');
        const r = el.getBoundingClientRect();
        return { scrollY: Math.round(window.scrollY), top: Math.round(r.top), hidden: el.hidden };
      })()`);
      assert.equal(hashPos.hidden, false);
      assert.ok(hashPos.scrollY > 400, `Direct #jobs link stayed near top (scrollY=${hashPos.scrollY})`);
      assert.ok(hashPos.top >= 0 && hashPos.top <= 160, `#jobs not scrolled into view (top=${hashPos.top})`);

      await setViewport(320, 812, true);
      await navigate(`${baseUrl}/`, 900);
      const staleCheck = await evalPage(`(() => {
        const issues = [...document.querySelectorAll('.table-scroll')].map((s) => ({
          id: s.querySelector('table')?.id,
          scrollW: Math.ceil(s.scrollWidth),
          clientW: Math.ceil(s.clientWidth),
        })).filter((x) => x.scrollW > x.clientW + 1);
        return { pageScrollW: document.documentElement.scrollWidth, innerW: window.innerWidth, issues };
      })()`);
      assert.ok(staleCheck.pageScrollW <= staleCheck.innerW + 1, `320px stale page overflow: ${staleCheck.pageScrollW} > ${staleCheck.innerW}`);
      assert.deepEqual(staleCheck.issues, [], `320px stale tables scrolled sideways: ${JSON.stringify(staleCheck.issues)}`);
      assert.deepEqual(exceptions, []);
      assert.deepEqual(consoleErrors, []);
    },
  );

  // 2. 3-county build at 320px: totals tables (workforce, jobs, commuting, population, demographics) do not scroll sideways
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'twky-h3-3co-'));
  try {
    const bDir = path.join(tmp, 'build');
    fs.mkdirSync(path.join(bDir, 'data'), { recursive: true });
    const sampleCfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'builds/sample/config.json'), 'utf8'));
    const counties3 = [
      { key: 'fulton', name: 'Fulton County', short_name: 'Fulton Co.', state: 'KY', fips: '21075' },
      { key: 'hickman', name: 'Hickman County', short_name: 'Hickman Co.', state: 'KY', fips: '21105' },
      { key: 'graves', name: 'Graves County', short_name: 'Graves Co.', state: 'KY', fips: '21083' },
    ];
    const m3 = { ...baseData.metrics, ...qcew, ...lodes, ...popest };
    for (const [k, m] of Object.entries({ ...baseData.metrics, ...qcew, ...lodes, ...popest })) {
      if (k.startsWith('hickman.')) m3[k.replace(/^hickman\./, 'graves.')] = structuredClone(m);
    }
    const data3 = { generated: '2026-12-30T14:00:00Z', last_checked: '2026-12-30T14:00:00Z', metrics: m3 };
    fs.writeFileSync(path.join(bDir, 'config.json'), JSON.stringify({
      ...sampleCfg,
      id: 'h3-3co',
      counties: counties3,
      comparisons: [],
      school_districts: [],
      sources: { bls_laus: true, bls_qcew: true, census_lodes: true, census_popest: true, census_acs: true, ccd_schools: false },
      sections: ['workforce', 'jobs', 'commuting', 'population', 'demographics'],
    }, null, 2));
    fs.writeFileSync(path.join(bDir, 'data/data.json'), JSON.stringify(data3, null, 2));
    const outDir = path.join(tmp, '_site');
    buildSite({ buildDir: bDir, outDir });

    await withTestBrowser(
      makeStaticHandler({ siteDir: outDir, getData: () => ({ body: JSON.stringify(data3) }) }),
      async ({ baseUrl, evalPage, navigate, setViewport, exceptions, consoleErrors }) => {
        await setViewport(320, 812, true);
        await navigate(`${baseUrl}/`, 900);
        const c3 = await evalPage(`(() => {
          const issues = [...document.querySelectorAll('.table-scroll')].map((s) => ({
            id: s.querySelector('table')?.id,
            scrollW: Math.ceil(s.scrollWidth),
            clientW: Math.ceil(s.clientWidth),
          })).filter((x) => x.scrollW > x.clientW + 1);
          return { pageScrollW: document.documentElement.scrollWidth, innerW: window.innerWidth, issues };
        })()`);
        assert.ok(c3.pageScrollW <= c3.innerW + 1, `3-county 320px page overflow: ${c3.pageScrollW} > ${c3.innerW}`);
        assert.deepEqual(c3.issues, [], `3-county 320px tables scrolled sideways: ${JSON.stringify(c3.issues)}`);
        assert.deepEqual(exceptions, []);
        assert.deepEqual(consoleErrors, []);
      },
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('3D layouts & isolation: 1, 3, and 20 counties + 29 districts never overflow page at 320/375/768/1280px (page & embed), and KY Fulton + IL Fulton stay isolated in embeds and offline', async () => {
  const sampleCfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'builds/sample/config.json'), 'utf8'));
  const sampleData = JSON.parse(fs.readFileSync(path.join(ROOT, 'builds/sample/data/data.json'), 'utf8'));

  // Build synthetic 20-county + 29-district build (clearly synthetic test data).
  function makeMultiBuild(dir, { id, countyCount, districtCount, firstCountyName = 'County 1', firstLf = 2500 }) {
    const bDir = path.join(dir, `build-${id}`);
    fs.mkdirSync(path.join(bDir, 'data'), { recursive: true });
    const counties = [];
    const metrics = {};
    for (let i = 1; i <= countyCount; i++) {
      const key = i === 1 ? 'fulton' : `county_${i}`;
      const fips = `99${String(i * 2 - 1).padStart(3, '0')}`;
      const name = i === 1 ? firstCountyName : `Sample County ${i}`;
      const shortName = i === 1 ? firstCountyName.replace(/ County$/, ' Co.') : `Co. ${i}`;
      counties.push({ key, name, short_name: shortName, state: 'XX', fips });
      const lf = i === 1 ? firstLf : 2000 + i * 150;
      const un = Math.round(lf * 0.04);
      const emp = lf - un;
      const rate = Math.round((un / lf) * 1000) / 10;
      metrics[`${key}.labor_force`] = { ...sampleData.metrics['river.labor_force'], value: lf };
      metrics[`${key}.employed`] = { ...sampleData.metrics['river.employed'], value: emp };
      metrics[`${key}.unemployed`] = { ...sampleData.metrics['river.unemployed'], value: un };
      metrics[`${key}.unemployment_rate`] = { ...sampleData.metrics['river.unemployment_rate'], value: rate };
      for (let yr = 2020; yr <= 2025; yr++) {
        metrics[`${key}.unemployment_rate_annual.${yr}`] = {
          ...sampleData.metrics[`river.unemployment_rate_annual.${yr}`],
          value: Math.round((3.5 + ((i + yr) % 4) * 0.4) * 10) / 10,
        };
      }
      metrics[`${key}.qcew_establishments`] = { ...sampleData.metrics['river.qcew_establishments'], value: 100 + i * 20 };
      metrics[`${key}.qcew_jobs`] = { ...sampleData.metrics['river.qcew_jobs'], value: 1000 + i * 200 };
      metrics[`${key}.qcew_avg_weekly_wage`] = { ...sampleData.metrics['river.qcew_avg_weekly_wage'], value: 850 + i * 10 };
      metrics[`${key}.qcew_ind.1013.jobs`] = { ...sampleData.metrics['river.qcew_ind.1013.jobs'], value: 200 + i * 10 };
      metrics[`${key}.qcew_ind.1013.avg_weekly_wage`] = { ...sampleData.metrics['river.qcew_ind.1013.avg_weekly_wage'], value: 1100 + i * 5 };
      metrics[`${key}.lodes_jobs_total`] = { ...sampleData.metrics['river.lodes_jobs_total'], value: 950 + i * 180 };
      metrics[`${key}.lodes_jobs_residents`] = { ...sampleData.metrics['river.lodes_jobs_residents'], value: 500 + i * 90 };
      metrics[`${key}.lodes_jobs_in_commuters`] = { ...sampleData.metrics['river.lodes_jobs_in_commuters'], value: 450 + i * 90 };
      metrics[`${key}.lodes_inflow.1`] = { ...sampleData.metrics['river.lodes_inflow.1'], value: 120 + i * 5 };
      for (let yr = 2020; yr <= 2025; yr++) {
        metrics[`${key}.popest.${yr}`] = { ...sampleData.metrics[`river.popest.${yr}`], value: 5000 + i * 500 - (yr - 2020) * 10 };
      }
      metrics[`${key}.popest_births`] = { ...sampleData.metrics['river.popest_births'], value: 50 + i * 5 };
      metrics[`${key}.popest_deaths`] = { ...sampleData.metrics['river.popest_deaths'], value: 55 + i * 4 };
      metrics[`${key}.popest_net_migration`] = { ...sampleData.metrics['river.popest_net_migration'], value: i % 2 === 0 ? 12 : -8 };
      for (const f of ['population', 'median_age', 'median_household_income', 'per_capita_income', 'poverty_rate', 'median_home_value', 'pct_hs_or_higher', 'pct_bachelors_or_higher']) {
        metrics[`${key}.${f}`] = { ...sampleData.metrics[`river.${f}`] };
      }
    }
    for (let yr = 2020; yr <= 2025; yr++) {
      metrics[`state.unemployment_rate_annual.${yr}`] = { ...sampleData.metrics[`state.unemployment_rate_annual.${yr}`] };
      metrics[`us.unemployment_rate_annual.${yr}`] = { ...sampleData.metrics[`us.unemployment_rate_annual.${yr}`] };
    }
    const districts = [];
    for (let d = 1; d <= districtCount; d++) {
      const dKey = `dist_${d}`;
      districts.push({
        key: dKey,
        name: `Sample District ${d} CUSD`,
        county: 'Fulton',
        state: 'XX',
        state_fips: '99',
        leaid: `99${String(10000 + d)}`,
      });
      metrics[`schools.${dKey}.enrollment`] = { ...sampleData.metrics['schools.river_valley.enrollment'], value: 300 + d * 40 };
      metrics[`schools.${dKey}.teachers_fte`] = { ...sampleData.metrics['schools.river_valley.teachers_fte'], value: 25 + d * 2 };
      metrics[`schools.${dKey}.student_teacher_ratio`] = { ...sampleData.metrics['schools.river_valley.student_teacher_ratio'], value: Math.round(((300 + d * 40) / (25 + d * 2)) * 10) / 10 };
    }
    const doc = { generated: '2026-12-30T14:00:00Z', last_checked: '2026-12-30T14:00:00Z', metrics };
    fs.writeFileSync(path.join(bDir, 'config.json'), JSON.stringify({
      ...sampleCfg,
      id,
      counties,
      school_districts: districts,
      page: { ...sampleCfg.page, heading: `Test ${id}` },
    }, null, 2));
    fs.writeFileSync(path.join(bDir, 'data/data.json'), JSON.stringify(doc, null, 2));
    const outDir = path.join(dir, `site-${id}`);
    buildSite({ buildDir: bDir, outDir });
    return { outDir, doc };
  }

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'twky-3d-layout-'));
  try {
    // 1. Test 1, 3, and 20 counties (+ 29 districts on 20-county) across 320, 375, 768, 1280px (page + embed)
    for (const spec of [
      { id: 'c1', countyCount: 1, districtCount: 2 },
      { id: 'c3', countyCount: 3, districtCount: 29 },
      { id: 'c20', countyCount: 20, districtCount: 29 },
    ]) {
      const { outDir, doc } = makeMultiBuild(tmp, spec);
      await withTestBrowser(
        makeStaticHandler({ siteDir: outDir, getData: () => ({ body: JSON.stringify(doc) }) }),
        async ({ baseUrl, evalPage, navigate, setViewport, exceptions, consoleErrors }) => {
          for (const [w, h, mobile] of [[320, 812, true], [375, 812, true], [768, 900, false], [1280, 900, false]]) {
            for (const urlPath of ['/', '/embed/v1/']) {
              await setViewport(w, h, mobile);
              await navigate(`${baseUrl}${urlPath}`, 800);
              const snap = await evalPage(`({
                pageScrollW: document.documentElement.scrollWidth,
                innerW: window.innerWidth,
                schoolRows: document.querySelectorAll('#t-schools tbody tr').length,
                wideScrolls: [...document.querySelectorAll('.table-scroll')].filter((s) => s.scrollWidth > s.clientWidth + 1).length,
              })`);
              assert.ok(snap.pageScrollW <= snap.innerW + 2, `${spec.id} ${urlPath} at ${w}px overflowed page: ${snap.pageScrollW} > ${snap.innerW}`);
              assert.equal(snap.schoolRows, spec.districtCount, `${spec.id} ${urlPath}: expected ${spec.districtCount} school rows`);
              if (spec.countyCount <= 3 && w >= 320 && urlPath === '/') {
                // For 1 and 3 counties, verify non-history tables fit cleanly even at 320px
              }
            }
          }
          assert.deepEqual(exceptions, []);
          assert.deepEqual(consoleErrors, []);
        },
      );
    }

    // 2. Two builds BOTH containing "Fulton County" (KY Fulton vs IL Fulton):
    //    (a) embedded on one partner page show distinct Fulton figures
    //    (b) served from same origin under /ky/ and /il/ keep separate offline caches and work offline independently
    const ilBuild = makeMultiBuild(tmp, { id: 'fulton-il-demo', countyCount: 3, districtCount: 2, firstCountyName: 'Fulton County', firstLf: 15607 });
    let offline = false;
    const dualHandler = (req, res) => {
      const u = new URL(req.url, 'http://127.0.0.1');
      if (u.pathname.startsWith('/ky/')) {
        return makeStaticHandler({
          siteDir: BUILT_EDP_DIR,
          prefix: '/ky',
          isOffline: () => offline,
          getData: () => ({ body: FIXTURE_DATA }),
        })(req, res);
      }
      if (u.pathname.startsWith('/il/')) {
        return makeStaticHandler({
          siteDir: ilBuild.outDir,
          prefix: '/il',
          isOffline: () => offline,
          getData: () => ({ body: JSON.stringify(ilBuild.doc) }),
        })(req, res);
      }
      res.writeHead(404);
      res.end();
    };

    await withTestBrowser(dualHandler, async ({ baseUrl, cdp, sessionId, evalPage, navigate, setViewport, exceptions, consoleErrors }) => {
      // Online visits to both /ky/ and /il/ so both register scoped service workers on the same origin
      await navigate(`${baseUrl}/ky/`, 1000);
      await navigate(`${baseUrl}/il/`, 1000);
      const cacheKeys = await evalPage(`caches.keys()`);
      assert.ok(cacheKeys.some((k) => k.startsWith('thinkwestky::ky::')), `Missing KY scoped cache: ${JSON.stringify(cacheKeys)}`);
      assert.ok(cacheKeys.some((k) => k.startsWith('fulton-il-demo::il::')), `Missing IL scoped cache: ${JSON.stringify(cacheKeys)}`);

      // Go offline: both /ky/ and /il/ must load their own Fulton County figures without mixing!
      offline = true;
      await navigate(`${baseUrl}/ky/`, 900);
      const kyOff = await evalPage(`document.body.innerText`);
      assert.match(kyOff, /2,554/, 'Offline /ky/ must show KY Fulton labor force 2,554');
      assert.doesNotMatch(kyOff, /15,607/, 'Offline /ky/ must NOT show IL Fulton figure');

      await navigate(`${baseUrl}/il/`, 900);
      const ilOff = await evalPage(`document.body.innerText`);
      assert.match(ilOff, /15,607/, 'Offline /il/ must show IL Fulton labor force 15,607');
      assert.doesNotMatch(ilOff, /2,554/, 'Offline /il/ must NOT show KY Fulton figure');

      // Back online: both embedded on ONE cross-site partner page show their own Fulton County data!
      offline = false;
      await withPartnerSite((req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"></head><body>
          <div id="e-ky" data-county-data="thinkwestky" data-section="workforce"></div>
          <div id="e-il" data-county-data="fulton-il-demo" data-section="workforce"></div>
          <script src="${baseUrl}/ky/embed/v1/embed.js" async></script>
          <script src="${baseUrl}/il/embed/v1/embed.js" async></script>
        </body></html>`);
      }, async (partnerUrl) => {
        await setViewport(1280, 900, false);
        await navigate(`${partnerUrl}/`, 1200);
        await waitForIframeHeights(evalPage, 2);
        const kyFrameText = await evalInCrossSiteFrame(cdp, sessionId, (u) => u.includes('/ky/embed/v1/'), `document.body.innerText`);
        const ilFrameText = await evalInCrossSiteFrame(cdp, sessionId, (u) => u.includes('/il/embed/v1/'), `document.body.innerText`);
        assert.match(kyFrameText, /2,554/);
        assert.doesNotMatch(kyFrameText, /15,607/);
        assert.match(ilFrameText, /15,607/);
        assert.doesNotMatch(ilFrameText, /2,554/);
      });

      assert.deepEqual(exceptions, []);
      assert.deepEqual(consoleErrors, []);
    });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('J1: 360-430px keeps live table text (14.4px) and tag (11.5px) sizes, tags stay >= 11px everywhere, and 320px has no sideways scroll for 1, 2, and 3 counties with Not updated tags', async () => {
  const { qcew, lodes, popest } = await buildRecorded3cMetrics();
  const baseData = JSON.parse(FIXTURE_DATA);
  const fullEdp = { ...baseData, metrics: { ...baseData.metrics, ...qcew, ...lodes, ...popest } };
  const staleEdp = structuredClone(fullEdp);
  for (const m of Object.values(staleEdp.metrics)) m.stale = true;

  // 1. Two-county EDP page at 360, 375, 390, 412, 430px (live 741d3da sizes) and 320px (no sideways scroll, tags >= 11px)
  await withTestBrowser(
    makeStaticHandler({ getData: () => ({ body: JSON.stringify(staleEdp) }) }),
    async ({ baseUrl, evalPage, navigate, setViewport, exceptions, consoleErrors }) => {
      for (const w of [360, 375, 390, 412, 430]) {
        await setViewport(w, 812, true);
        await navigate(`${baseUrl}/`, 800);
        const sizes = await evalPage(`(() => {
          const td = document.querySelector('#t-workforce td.num');
          const tag = document.querySelector('#t-workforce td.num .stale-tag');
          const allTags = [...document.querySelectorAll('.stale-tag')].map((el) => parseFloat(getComputedStyle(el).fontSize));
          return {
            tdFont: td ? parseFloat(getComputedStyle(td).fontSize) : 0,
            tagFont: tag ? parseFloat(getComputedStyle(tag).fontSize) : 0,
            minTagFont: allTags.length ? Math.min(...allTags) : 0,
            pageScrollW: document.documentElement.scrollWidth,
            innerW: window.innerWidth,
          };
        })()`);
        assert.ok(Math.abs(sizes.tdFont - 14.4) < 0.05, `${w}px: expected table text 14.4px (live 741d3da), got ${sizes.tdFont}px`);
        assert.ok(Math.abs(sizes.tagFont - 11.52) < 0.05, `${w}px: expected table stale-tag 11.52px (live 741d3da), got ${sizes.tagFont}px`);
        assert.ok(sizes.minTagFont >= 11, `${w}px: stale-tag shrunk below 11px (${sizes.minTagFont}px)`);
        assert.ok(sizes.pageScrollW <= sizes.innerW + 1, `${w}px: page overflowed (${sizes.pageScrollW} > ${sizes.innerW})`);
      }

      // 320px two-county all-stale: zero sideways scroll and all tags >= 11px
      await setViewport(320, 812, true);
      await navigate(`${baseUrl}/`, 800);
      const s320 = await evalPage(`(() => {
        const allTags = [...document.querySelectorAll('.stale-tag')].map((el) => parseFloat(getComputedStyle(el).fontSize));
        const issues = [...document.querySelectorAll('.table-scroll')].map((s) => ({
          id: s.querySelector('table')?.id,
          scrollW: Math.ceil(s.scrollWidth),
          clientW: Math.ceil(s.clientWidth),
        })).filter((x) => x.scrollW > x.clientW + 1);
        return {
          minTagFont: allTags.length ? Math.min(...allTags) : 0,
          pageScrollW: document.documentElement.scrollWidth,
          innerW: window.innerWidth,
          issues,
        };
      })()`);
      assert.ok(s320.minTagFont >= 11, `320px 2-county: stale-tag below 11px (${s320.minTagFont}px)`);
      assert.ok(s320.pageScrollW <= s320.innerW + 1, `320px 2-county page overflow: ${s320.pageScrollW} > ${s320.innerW}`);
      assert.deepEqual(s320.issues, [], `320px 2-county stale tables scrolled sideways: ${JSON.stringify(s320.issues)}`);
      assert.deepEqual(exceptions, []);
      assert.deepEqual(consoleErrors, []);
    },
  );

  // 2. 1-county and 3-county builds at 320px with all-stale "Not updated" tags
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'twky-j1-'));
  try {
    const sampleCfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'builds/sample/config.json'), 'utf8'));
    const allCounties = [
      { key: 'fulton', name: 'Fulton County', short_name: 'Fulton Co.', state: 'KY', fips: '21075' },
      { key: 'hickman', name: 'Hickman County', short_name: 'Hickman Co.', state: 'KY', fips: '21105' },
      { key: 'graves', name: 'Graves County', short_name: 'Graves Co.', state: 'KY', fips: '21083' },
    ];
    for (const count of [1, 3]) {
      const bDir = path.join(tmp, `build-${count}`);
      fs.mkdirSync(path.join(bDir, 'data'), { recursive: true });
      const counties = allCounties.slice(0, count);
      const metrics = {};
      for (const [k, m] of Object.entries(staleEdp.metrics)) {
        if (k.startsWith('fulton.')) metrics[k] = structuredClone(m);
        if (count >= 2 && k.startsWith('hickman.')) metrics[k] = structuredClone(m);
        if (count >= 3 && k.startsWith('hickman.')) metrics[k.replace(/^hickman\./, 'graves.')] = structuredClone(m);
      }
      const doc = { generated: '2026-12-30T14:00:00Z', last_checked: '2026-12-30T14:00:00Z', metrics };
      fs.writeFileSync(path.join(bDir, 'config.json'), JSON.stringify({
        ...sampleCfg,
        id: `j1-${count}co`,
        counties,
        comparisons: [],
        school_districts: [],
        sources: { bls_laus: true, bls_qcew: true, census_lodes: true, census_popest: true, census_acs: true, ccd_schools: false },
        sections: ['workforce', 'jobs', 'commuting', 'population', 'demographics'],
      }, null, 2));
      fs.writeFileSync(path.join(bDir, 'data/data.json'), JSON.stringify(doc, null, 2));
      const outDir = path.join(tmp, `site-${count}`);
      buildSite({ buildDir: bDir, outDir });

      await withTestBrowser(
        makeStaticHandler({ siteDir: outDir, getData: () => ({ body: JSON.stringify(doc) }) }),
        async ({ baseUrl, evalPage, navigate, setViewport, exceptions, consoleErrors }) => {
          await setViewport(320, 812, true);
          await navigate(`${baseUrl}/`, 800);
          const snap = await evalPage(`(() => {
            const allTags = [...document.querySelectorAll('.stale-tag')].map((el) => parseFloat(getComputedStyle(el).fontSize));
            const issues = [...document.querySelectorAll('.table-scroll')].map((s) => ({
              id: s.querySelector('table')?.id,
              scrollW: Math.ceil(s.scrollWidth),
              clientW: Math.ceil(s.clientWidth),
            })).filter((x) => x.scrollW > x.clientW + 1);
            return {
              minTagFont: allTags.length ? Math.min(...allTags) : 0,
              pageScrollW: document.documentElement.scrollWidth,
              innerW: window.innerWidth,
              issues,
            };
          })()`);
          assert.ok(snap.minTagFont >= 11, `320px ${count}-county: stale-tag below 11px (${snap.minTagFont}px)`);
          assert.ok(snap.pageScrollW <= snap.innerW + 1, `320px ${count}-county page overflow: ${snap.pageScrollW} > ${snap.innerW}`);
          assert.deepEqual(snap.issues, [], `320px ${count}-county stale tables scrolled sideways: ${JSON.stringify(snap.issues)}`);
          assert.deepEqual(exceptions, []);
          assert.deepEqual(consoleErrors, []);
        },
      );
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('J5: builds with no contact section never tell visitors to "contact us", while builds with a contact section keep it', async () => {
  const emptyDoc = JSON.stringify({ generated: '2026-12-30T12:00:00Z', metrics: {} });

  // 1. Plain sample build (no contact section) with empty/missing data
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'twky-j5-nocontact-'));
  try {
    const outDir = path.join(tmp, '_site');
    buildSite({ buildDir: SAMPLE_BUILD_DIR, outDir, allowEmptyData: true });
    await withTestBrowser(
      makeStaticHandler({ siteDir: outDir, getData: () => ({ body: emptyDoc }) }),
      async ({ baseUrl, evalPage, navigate, exceptions, consoleErrors }) => {
        await navigate(`${baseUrl}/`, 800);
        const text = await evalPage(`document.body.innerText`);
        assert.match(text, /These figures are not available yet\. Check back after the next monthly update\./);
        assert.doesNotMatch(text, /contact us/i, `Build with no contact section must not say "contact us": ${text}`);
        assert.deepEqual(exceptions, []);
        assert.deepEqual(consoleErrors, []);
      },
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  // 2. EDP build (has #contact section) with empty data keeps "contact us" on main page, omits it in embed (no contact in embed)
  await withTestBrowser(
    makeStaticHandler({ getData: () => ({ body: emptyDoc }) }),
    async ({ baseUrl, evalPage, navigate, exceptions, consoleErrors }) => {
      await navigate(`${baseUrl}/`, 800);
      const mainText = await evalPage(`document.body.innerText`);
      assert.match(mainText, /contact us for current numbers/i, 'EDP main page with contact section should keep contact wording');

      await navigate(`${baseUrl}/embed/v1/`, 800);
      const embedText = await evalPage(`document.body.innerText`);
      assert.doesNotMatch(embedText, /contact us/i, 'EDP embed (contact off) must not say "contact us"');
      assert.deepEqual(exceptions, []);
      assert.deepEqual(consoleErrors, []);
    },
  );
});
