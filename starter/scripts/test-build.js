// General build test suite — works for any valid county-data build.
// Validates BASE_VERSION, config.json, validation-overrides.json, data.json (when present),
// site assembly, and workflow safety. Runs offline, without keys or Chrome.

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readBaseVersion, resolveBaseDir } from './run-base.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BUILD_DIR = path.join(REPO_ROOT, 'build');
const { baseDir } = resolveBaseDir({ autoFetch: false });

const { loadConfig, validateConfig } = await import(pathToFileURL(path.join(baseDir, 'base', 'core', 'config.js')).href);
const { sanityCheck } = await import(pathToFileURL(path.join(baseDir, 'base', 'core', 'validate.js')).href);
const { buildSite } = await import(pathToFileURL(path.join(baseDir, 'base', 'core', 'build.js')).href);

function validateOverridesFile(filePath) {
  const cfg = JSON.parse(readFileSync(filePath, 'utf8'));
  assert.ok(cfg && typeof cfg === 'object' && !Array.isArray(cfg), 'validation-overrides.json must be a JSON object');
  assert.ok(Array.isArray(cfg.overrides), 'validation-overrides.json must have an overrides array');
  for (const [i, o] of cfg.overrides.entries()) {
    assert.ok(o && typeof o === 'object' && !Array.isArray(o), `override[${i}] must be an object`);
    assert.ok(typeof o.metric === 'string' && o.metric.trim().length > 0, `override[${i}] missing metric`);
    assert.ok(typeof o.period === 'string' && o.period.trim().length > 0, `override[${i}] missing period`);
    assert.ok(typeof o.value === 'number' && Number.isFinite(o.value), `override[${i}] value must be a finite number`);
    assert.ok(typeof o.reason === 'string' && o.reason.trim().length > 0, `override[${i}] missing reason`);
    assert.ok(
      typeof o.expires === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(o.expires) && !Number.isNaN(Date.parse(`${o.expires}T00:00:00Z`)),
      `override[${i}] expires must be YYYY-MM-DD`,
    );
  }
}

function validateLiveData(doc, config) {
  assert.ok(doc && typeof doc === 'object' && !Array.isArray(doc), 'data.json must be a JSON object');
  assert.equal(typeof doc.generated, 'string', 'data.json must have a generated timestamp');
  assert.ok(!Number.isNaN(Date.parse(doc.generated)), `Invalid generated timestamp: ${doc.generated}`);
  if (doc.last_checked !== undefined) {
    assert.equal(typeof doc.last_checked, 'string', 'last_checked must be an ISO string');
    assert.ok(!Number.isNaN(Date.parse(doc.last_checked)), `Invalid last_checked timestamp: ${doc.last_checked}`);
  }
  assert.ok(doc.metrics && typeof doc.metrics === 'object' && !Array.isArray(doc.metrics), 'data.json must have a metrics object');
  const entries = Object.entries(doc.metrics);
  assert.ok(entries.length > 0, 'data.json metrics must not be empty');
  for (const [k, m] of entries) {
    assert.ok(m && typeof m === 'object' && !Array.isArray(m), `${k}: metric must be an object`);
    if (m.disclosed === false) {
      assert.equal(m.value, null, `${k}: undisclosed value must be null`);
    } else {
      assert.equal(typeof m.value, 'number', `${k}: value must be a number`);
      assert.ok(Number.isFinite(m.value), `${k}: value must be finite`);
    }
    assert.ok(typeof m.unit === 'string' && m.unit.length > 0, `${k}: missing unit`);
    assert.ok(typeof m.period === 'string' && m.period.length > 0, `${k}: missing period`);
    assert.ok(typeof m.source === 'string' && m.source.length > 0, `${k}: missing source`);
    assert.ok(typeof m.source_url === 'string' && m.source_url.length > 0, `${k}: missing source_url`);
    assert.ok(typeof m.dataset === 'string' && m.dataset.length > 0, `${k}: missing dataset`);
    assert.equal(typeof m.stale, 'boolean', `${k}: stale must be a boolean`);
  }
  const countyKeys = config.counties.map((c) => c.key);
  assert.deepEqual(sanityCheck(doc.metrics, {}, { countyKeys, limits: config.validation }), []);
}

test('BASE_VERSION is a valid 40-char commit hash and repo contains no copy of base/', () => {
  const hash = readBaseVersion(REPO_ROOT);
  assert.match(hash, /^[0-9a-f]{40}$/);
  assert.equal(existsSync(path.join(REPO_ROOT, 'base')), false, 'Build repo must never contain a copy of base/');
});

test('build/config.json and validation-overrides.json are valid', () => {
  const raw = JSON.parse(readFileSync(path.join(BUILD_DIR, 'config.json'), 'utf8'));
  assert.deepEqual(validateConfig(raw, { buildDir: BUILD_DIR }), []);
  const { config } = loadConfig(BUILD_DIR);
  const overridesPath = path.join(BUILD_DIR, config.files.overrides);
  if (existsSync(overridesPath)) {
    validateOverridesFile(overridesPath);
  }
});

test('build/data/data.json (when present) passes full structure and sanity checks, and site builds cleanly', () => {
  const { config } = loadConfig(BUILD_DIR);
  const dataPath = path.join(BUILD_DIR, config.files.data);
  const hasData = existsSync(dataPath);
  if (hasData) {
    const doc = JSON.parse(readFileSync(dataPath, 'utf8'));
    validateLiveData(doc, config);
  }

  const tmp = mkdtempSync(path.join(os.tmpdir(), 'county-data-build-test-'));
  try {
    const outDir = path.join(tmp, '_site');
    const res = buildSite({ buildDir: BUILD_DIR, outDir, allowEmptyData: !hasData });
    assert.ok(res.files.includes('index.html'));
    assert.ok(res.files.includes('embed/v1/index.html'));
    assert.ok(res.files.includes('embed/v1/embed.js'));
    assert.ok(res.files.includes('sw.js'));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('workflows pin actions by 40-char SHA, read BASE_VERSION, run npm test before fetching, never force-push, and set GH_REPO on alerts', () => {
  const refreshYml = readFileSync(path.join(REPO_ROOT, '.github/workflows/refresh.yml'), 'utf8');
  const pagesYml = readFileSync(path.join(REPO_ROOT, '.github/workflows/pages.yml'), 'utf8');
  for (const [name, yml] of [['refresh.yml', refreshYml], ['pages.yml', pagesYml]]) {
    assert.match(yml, /^permissions:\s*\{\}/m, `${name}: must lock top-level permissions`);
    assert.match(yml, /BASE_VERSION/, `${name}: must read pinned BASE_VERSION`);
    const uses = [...yml.matchAll(/uses:\s*([^\s#]+)/g)].map((m) => m[1]).filter((u) => !u.startsWith('./'));
    assert.ok(uses.length > 0);
    for (const u of uses) {
      assert.match(u, /@[0-9a-f]{40}$/, `${name}: action ${u} must be pinned to 40-char commit SHA`);
    }
  }
  assert.match(refreshYml, /npm test/);
  assert.ok(refreshYml.indexOf('npm test') < refreshYml.indexOf('npm run refresh'), 'refresh.yml must run npm test before fetching');
  assert.match(refreshYml, /\[\s*"\$code"\s*-eq\s*0\s*\]\s*\|\|\s*\[\s*"\$code"\s*-eq\s*2\s*\]/);
  assert.doesNotMatch(refreshYml, /--force\b|push\s+-f\b/);
  assert.match(refreshYml, /GH_REPO:\s*\$\{\{\s*github\.repository\s*\}\}/);
  assert.doesNotMatch(pagesYml, /--allow-empty-data/, 'pages.yml must never publish an empty build when data.json is missing');
});
