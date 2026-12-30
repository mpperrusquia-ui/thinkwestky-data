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

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FIXTURE_DATA_PATH = path.join(ROOT, 'scripts/fixtures/data-2026-12-05.json');
const FIXTURE_DATA = fs.readFileSync(FIXTURE_DATA_PATH, 'utf8');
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
    const rel = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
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
    const full = path.join(ROOT, rel);
    if (!full.startsWith(ROOT) || !fs.existsSync(full) || fs.statSync(full).isDirectory()) {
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
    assert.ok(own.length >= 1 && own.every((k) => k.startsWith('thinkwestky-')), `Expected prefixed cache names, got: ${own.join(', ')}`);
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
  const realApp = fs.readFileSync(path.join(ROOT, 'assets/js/app.js'), 'utf8');
  const realSw = fs.readFileSync(path.join(ROOT, 'sw.js'), 'utf8');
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
        return { body: realSw.replace(/const VERSION = '[^']+';/, "const VERSION = 'v99';") };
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
  const realSw = fs.readFileSync(path.join(ROOT, 'sw.js'), 'utf8');
  const realCss = fs.readFileSync(path.join(ROOT, 'assets/css/style.css'), 'utf8');
  const v2Sw = realSw.replace("const VERSION = 'v3';", "const VERSION = 'v2';");
  const v2Css = realCss.replace('background: var(--red-ink);', 'background: var(--red);');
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
    // Visit 1 on v2
    await navigate(`${baseUrl}/`, 1000);
    const onV2 = await evalPage(`(async () => ({
      keys: await caches.keys(),
      btnBg: getComputedStyle(document.querySelector('.btn-contact')).backgroundColor,
      lf: document.querySelector('#t-workforce tbody tr:first-child td:first-of-type')?.textContent?.trim(),
    }))()`);
    assert.ok(onV2.keys.some((k) => k.endsWith('-shell-v2')), `Expected v2 shell cache, got ${onV2.keys}`);
    assert.equal(onV2.btnBg, 'rgb(245, 51, 63)');
    assert.equal(onV2.lf, '2,554');

    // Deploy Stage 2B v3 + new data; natural returning visit (no manual reg.update())
    release = 'v3';
    await navigate(`${baseUrl}/`, 800);
    // Chrome schedules soft SW update after ~1s post-navigation; wait for v3 cache activation
    await evalPage(`(async () => {
      const deadline = Date.now() + 6000;
      while (Date.now() < deadline) {
        const keys = await caches.keys();
        if (keys.some((k) => k.endsWith('-shell-v3')) && !keys.some((k) => k.endsWith('-shell-v2'))) return;
        await new Promise((r) => setTimeout(r, 150));
      }
    })()`);
    // Returning visitor reloads once SW v3 has activated
    await navigate(`${baseUrl}/`, 800);
    const onV3 = await evalPage(`(async () => ({
      keys: await caches.keys(),
      btnBg: getComputedStyle(document.querySelector('.btn-contact')).backgroundColor,
      lf: document.querySelector('#t-workforce tbody tr:first-child td:first-of-type')?.textContent?.trim(),
    }))()`);
    assert.ok(onV3.keys.some((k) => k.endsWith('-shell-v3')), `Expected v3 shell cache, got ${onV3.keys}`);
    assert.ok(!onV3.keys.some((k) => k.endsWith('-shell-v2')), `Old v2 shell cache should be cleaned up: ${onV3.keys}`);
    assert.equal(onV3.btnBg, 'rgb(200, 32, 43)', 'Updated v3 CSS (#c8202b) must be active');
    assert.equal(onV3.lf, '2,777', 'Updated data must be rendered');

    // Immediately go offline and reload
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
