// Run with: npm test   (no network, no API keys needed)
import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { loadConfig, normalizeConfig, validateConfig } from '../base/core/config.js';
import { fetchJson, PARTIAL_MISSING } from '../base/core/http.js';
import { figuresChanged, merge } from '../base/core/merge.js';
import { comparePeriods, parsePeriod, sanityCheck } from '../base/core/validate.js';
import { runRefresh } from '../base/core/refresh.js';
import { buildSite } from '../base/core/build.js';
import { buildBlsMetrics as _buildBlsMetrics, buildLmaMetrics, fetchBls, indexSeries, lausSeriesId } from '../base/adapters/bls-laus.js';
import { fetchQcew, parseQcewCsv } from '../base/adapters/bls-qcew.js';
import { aggregateLodesGzipStream, buildLodesMetrics, fetchLodes, parseCountyNamesTxt } from '../base/adapters/census-lodes.js';
import { decodePopestBuffer, fetchPopest, parsePopestCsv } from '../base/adapters/census-popest.js';
import { buildCensusMetrics as _buildCensusMetrics, fetchCensus, groupCountiesByState, resolveCensusVars } from '../base/adapters/census-acs.js';
import { buildSchoolMetrics, fetchSchools as _fetchSchools, groupDistrictsByState } from '../base/adapters/ccd-schools.js';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EDP_BUILD_DIR = path.join(ROOT, 'builds', 'fulton-hickman');
const FIXTURE_CONFIG = normalizeConfig(JSON.parse(readFileSync(new URL('./fixtures/config-2026-12-30.json', import.meta.url), 'utf8')));

const buildBlsMetrics = (raw, cfg = FIXTURE_CONFIG) => _buildBlsMetrics(raw, cfg);
const buildCensusMetrics = (vintage, vars, baseRows, subjRows, counties = FIXTURE_CONFIG.counties) =>
  _buildCensusMetrics(vintage, vars, baseRows, subjRows, counties);
const fetchSchools = (year, opts, districts = FIXTURE_CONFIG.school_districts) =>
  _fetchSchools(districts, year, opts);

const obs = (year, period, value) => ({ year, period, value: String(value), footnotes: [{}] });

// Minimal BLS payload: one month + six annual averages for every series.
function blsFixture({ fultonEmployed = 2353 } = {}) {
  const annual = (vals) => vals.map((v, i) => obs(String(2020 + i), 'M13', v));
  const county = (fips, [rate, un, emp, lf]) => ({
    [lausSeriesId(fips, '03')]: [obs('2026', 'M07', rate), obs('2026', 'M06', rate), ...annual([5, 5, 5, 5, 5, 5])],
    [lausSeriesId(fips, '04')]: [obs('2026', 'M07', un)],
    [lausSeriesId(fips, '05')]: [obs('2026', 'M07', emp)],
    [lausSeriesId(fips, '06')]: [obs('2026', 'M07', lf), obs('2025', 'M10', '-')],
  });
  return {
    ...county('21075', [6.0, 151, fultonEmployed, 2504]),
    ...county('21105', [5.9, 108, 1715, 1823]),
    LAUST210000000000003: annual([6.5, 4.4, 4.0, 4.2, 4.8, 4.6]),
    LNU04000000: annual([8.1, 5.3, 3.6, 3.6, 4.0, 4.3]),
  };
}

test('series IDs match the published BLS format', () => {
  assert.equal(lausSeriesId('21075', '03'), 'LAUCN210750000000003');
  assert.equal(lausSeriesId('21105', '06'), 'LAUCN211050000000006');
});

test('indexSeries skips BLS "-" placeholders', () => {
  assert.deepEqual(Object.keys(indexSeries([obs('2025', 'M10', '-'), obs('2025', 'M09', 5)])), ['2025-09']);
});

test('builds latest month and six annual averages', () => {
  const m = buildBlsMetrics(blsFixture());
  assert.equal(m['fulton.labor_force'].value, 2504);
  assert.equal(m['fulton.labor_force'].period, '2026-07');
  assert.equal(m['us.unemployment_rate_annual.2025'].value, 4.3);
  assert.equal(Object.keys(m).filter((k) => k.includes('_annual.')).length, 24);
  assert.deepEqual(sanityCheck(m), []);
});

test('sanity check rejects employed + unemployed != labor force', () => {
  const problems = sanityCheck(buildBlsMetrics(blsFixture({ fultonEmployed: 2000 })));
  assert.ok(problems.some((p) => p.startsWith('fulton: employed')));
});

test('sanity check rejects employed == unemployed (the live-site bug)', () => {
  const m = buildBlsMetrics(blsFixture());
  m['fulton.employed'].value = 151;
  assert.ok(sanityCheck(m).some((p) => p.includes('employed equals unemployed')));
});

test('sanity check rejects rate out of range and big labor-force swings', () => {
  const m = buildBlsMetrics(blsFixture());
  m['hickman.unemployment_rate'].value = 45;
  const problems = sanityCheck(m, { 'fulton.labor_force': { value: 9000 } });
  assert.ok(problems.some((p) => p.includes('outside 0–30')));
  assert.ok(problems.some((p) => p.includes('more than 50%')));
});

test('failed source keeps previous values, marked stale', () => {
  const previous = {
    'fulton.population': { value: 6000, dataset: 'census', stale: false },
    'fulton.labor_force': { value: 2400, dataset: 'bls', stale: false },
  };
  const fresh = { 'fulton.labor_force': { value: 2504, dataset: 'bls', stale: false } };
  const out = merge(previous, fresh, new Set(['census']));
  assert.equal(out['fulton.population'].stale, true);
  assert.equal(out['fulton.population'].value, 6000);
  assert.equal(out['fulton.labor_force'].value, 2504);
  assert.equal(out['fulton.labor_force'].stale, false);
});

test('labor market area rate comes from summed totals, not averaged rates', () => {
  const raw = {
    [lausSeriesId('21075', '06')]: [obs('2026', 'M07', 1000)],
    [lausSeriesId('21075', '04')]: [obs('2026', 'M07', 100)], // 10%
    [lausSeriesId('47131', '06')]: [obs('2026', 'M07', 9000)],
    [lausSeriesId('47131', '04')]: [obs('2026', 'M07', 180)], // 2%
  };
  const lma = { counties: [{ name: 'Fulton County', state: 'KY', fips: '21075' }, { name: 'Obion County', state: 'TN', fips: '47131' }] };
  const m = buildLmaMetrics(raw, lma);
  assert.equal(m['lma.unemployment_rate'].value, 2.8); // not (10 + 2) / 2 = 6
});

test('Census variables resolve by label and catch renumbering', () => {
  const base = {
    B01003_001E: { label: 'Estimate!!Total', concept: 'Total Population' },
    B01002_001E: { label: 'Estimate!!Median age --!!Total:' },
    B19013_001E: { label: 'Estimate!!Median household income in the past 12 months (in 2024 inflation-adjusted dollars)' },
    B19301_001E: { label: 'Estimate!!Per capita income in the past 12 months (in 2024 inflation-adjusted dollars)' },
    B25077_001E: { label: 'Estimate!!Median value (dollars)' },
    B17001_001E: { label: 'Estimate!!Total:', concept: 'Poverty Status in the Past 12 Months by Sex by Age' },
    B17001_002E: { label: 'Estimate!!Total:!!Income in the past 12 months below poverty level:' },
  };
  const p = 'Estimate!!Percent!!AGE BY EDUCATIONAL ATTAINMENT!!Population 25 years and over!!';
  const subject = {
    S1501_C02_009E: { label: `${p}High school graduate (includes equivalency)` },
    S1501_C02_014E: { label: `${p}High school graduate or higher` },
    S1501_C02_015E: { label: `${p}Bachelor's degree or higher` },
  };
  const vars = resolveCensusVars(base, subject);
  assert.equal(vars.pct_bachelors_or_higher.code, 'S1501_C02_015E');
  assert.equal(vars.pct_hs_or_higher.code, 'S1501_C02_014E');
  assert.throws(() => resolveCensusVars({ ...base, B25077_001E: { label: 'Estimate!!Something else' } }, subject), /no longer means/);
});

test('school year label and ratio', () => {
  const m = buildSchoolMetrics('hickman_county', { year: 2024, enrollment: 759, teachers_total_fte: 55 });
  assert.equal(m['schools.hickman_county.enrollment'].period, '2024-25');
  assert.equal(m['schools.hickman_county.student_teacher_ratio'].value, 13.8);
});

// ---------------------------------------------------------------- baseline lock-in tests

function validateLiveData(doc) {
  assert.ok(doc && typeof doc === 'object' && !Array.isArray(doc), 'data.json must be a JSON object');
  assert.equal(typeof doc.generated, 'string', 'data.json must have a generated timestamp');
  assert.ok(!Number.isNaN(Date.parse(doc.generated)), `Invalid generated timestamp: ${doc.generated}`);
  if (doc.last_checked !== undefined) {
    assert.equal(typeof doc.last_checked, 'string', 'last_checked must be an ISO string when present');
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
  assert.deepEqual(sanityCheck(doc.metrics), []);
}

test('baseline: live data/data.json has valid structure, sources, and passes sanityCheck', () => {
  const current = JSON.parse(readFileSync(new URL('../builds/fulton-hickman/data/data.json', import.meta.url), 'utf8'));
  validateLiveData(current);
});

test('baseline: recorded two-county inputs reproduce all 57 metrics in the 2026-12-05 fixture', () => {
  const fixtureFile = JSON.parse(readFileSync(new URL('./fixtures/data-2026-12-05.json', import.meta.url), 'utf8'));
  const expected = fixtureFile.metrics;
  assert.equal(Object.keys(expected).length, 57);
  assert.equal(Object.values(expected).filter((m) => m.stale).length, 0);
  const prelim = (year, period, value) => ({ year, period, value: String(value), footnotes: [{ text: 'Data are preliminary.' }] });
  const annual = (vals) => vals.map((v, i) => obs(String(2020 + i), 'M13', v));

  // Recorded BLS fixture matching December 5, 2026 snapshot (synthetic wrapper around published figures)
  const blsRaw = {
    [lausSeriesId('21075', '03')]: [prelim('2026', 'M10', 5.0), ...annual([5.6, 4.5, 4.1, 4.5, 5.0, 4.8])],
    [lausSeriesId('21075', '04')]: [prelim('2026', 'M10', 127)],
    [lausSeriesId('21075', '05')]: [prelim('2026', 'M10', 2427)],
    [lausSeriesId('21075', '06')]: [prelim('2026', 'M10', 2554)],
    [lausSeriesId('21105', '03')]: [prelim('2026', 'M10', 4.5), ...annual([5.1, 4.1, 4.1, 4.3, 4.8, 4.5])],
    [lausSeriesId('21105', '04')]: [prelim('2026', 'M10', 84)],
    [lausSeriesId('21105', '05')]: [prelim('2026', 'M10', 1777)],
    [lausSeriesId('21105', '06')]: [prelim('2026', 'M10', 1861)],
    LAUST210000000000003: annual([6.5, 4.4, 4.0, 4.2, 4.8, 4.6]),
    LNU04000000: annual([8.1, 5.3, 3.6, 3.6, 4.0, 4.3]),
  };

  // Recorded Census ACS 5-year (2020-2024) fixture
  const baseMeta = {
    B01003_001E: { label: 'Estimate!!Total', concept: 'Total Population' },
    B01002_001E: { label: 'Estimate!!Median age --!!Total:' },
    B19013_001E: { label: 'Estimate!!Median household income in the past 12 months (in 2024 inflation-adjusted dollars)' },
    B19301_001E: { label: 'Estimate!!Per capita income in the past 12 months (in 2024 inflation-adjusted dollars)' },
    B25077_001E: { label: 'Estimate!!Median value (dollars)' },
    B17001_001E: { label: 'Estimate!!Total:', concept: 'Poverty Status in the Past 12 Months by Sex by Age' },
    B17001_002E: { label: 'Estimate!!Total:!!Income in the past 12 months below poverty level:' },
  };
  const p = 'Estimate!!Percent!!AGE BY EDUCATIONAL ATTAINMENT!!Population 25 years and over!!';
  const subjMeta = {
    S1501_C02_014E: { label: `${p}High school graduate or higher` },
    S1501_C02_015E: { label: `${p}Bachelor's degree or higher` },
  };
  const vars = resolveCensusVars(baseMeta, subjMeta);
  const baseRows = [
    ['NAME', 'B01003_001E', 'B01002_001E', 'B19013_001E', 'B19301_001E', 'B25077_001E', 'B17001_001E', 'B17001_002E', 'state', 'county'],
    ['Fulton County, Kentucky', '6409', '40.9', '38217', '21434', '79100', '1000', '226', '21', '075'],
    ['Hickman County, Kentucky', '4439', '45.2', '60867', '32313', '115700', '1000', '205', '21', '105'],
  ];
  const subjRows = [
    ['NAME', 'S1501_C02_014E', 'S1501_C02_015E', 'state', 'county'],
    ['Fulton County, Kentucky', '85.9', '16.1', '21', '075'],
    ['Hickman County, Kentucky', '85.6', '15.1', '21', '105'],
  ];

  // Recorded NCES CCD (2024-25) fixture
  const schools = {
    ...buildSchoolMetrics('fulton_county', { year: 2024, enrollment: 611, teachers_total_fte: 45 }),
    ...buildSchoolMetrics('fulton_independent', { year: 2024, enrollment: 293, teachers_total_fte: 18 }),
    ...buildSchoolMetrics('hickman_county', { year: 2024, enrollment: 759, teachers_total_fte: 55 }),
  };

  const combined = merge({}, {
    ...buildBlsMetrics(blsRaw),
    ...buildCensusMetrics(2024, vars, baseRows, subjRows),
    ...schools,
  }, new Set());

  // Only expected differences from the 2026-12-05 fixture:
  // 1) C8 (L1): Census source_url points to readable ACS page;
  // 2) Stage 3A: every metric now carries explicit period_type.
  const inferType = (k, m) => {
    if (m.dataset === 'schools') return 'school_year';
    if (m.dataset === 'census') return 'year_range';
    if (k.includes('.unemployment_rate_annual.')) return 'year';
    return 'month';
  };
  const expectedWith3A = Object.fromEntries(
    Object.entries(expected).map(([k, m]) => [
      k,
      {
        ...m,
        period_type: inferType(k, m),
        ...(m.dataset === 'census' ? { source_url: 'https://www.census.gov/programs-surveys/acs' } : {}),
      },
    ]),
  );
  assert.deepEqual(combined, expectedWith3A);
});

// ---------------------------------------------------------------- Stage 2A regression tests

test('N1: fetchBls warns on "No Data Available ... Year" instead of failing the January refresh', async () => {
  const fixture = blsFixture();
  const series = Object.entries(fixture).map(([seriesID, data]) => ({ seriesID, data }));
  const origFetch = globalThis.fetch;
  const origWarn = console.warn;
  const warns = [];
  console.warn = (...a) => warns.push(a.join(' '));
  globalThis.fetch = async () => new Response(JSON.stringify({
    status: 'REQUEST_SUCCEEDED',
    message: [
      'No Data Available for Series LAUCN210750000000003 Year: 2027',
      'No Data Available for Series LAUCN211050000000003 Year: 2027',
    ],
    Results: { series },
  }), { status: 200, headers: { 'Content-Type': 'application/json' } });

  try {
    const raw = await fetchBls(Object.keys(fixture), 'FAKE_KEY', 2019, 2027);
    const metrics = buildBlsMetrics(raw);
    assert.equal(metrics['fulton.labor_force'].value, 2504);
    assert.equal(Object.keys(metrics).length, 32);
    assert.ok(warns.some((w) => w.includes('No Data Available') && w.includes('2027')));
  } finally {
    globalThis.fetch = origFetch;
    console.warn = origWarn;
  }
});

test('N1: fetchBls still rejects "does not exist" and empty series fail buildBlsMetrics', async () => {
  const origFetch = globalThis.fetch;
  const origWarn = console.warn;
  console.warn = () => {};
  try {
    globalThis.fetch = async () => new Response(JSON.stringify({
      status: 'REQUEST_SUCCEEDED',
      message: ['Series does not exist for Series LAUCN999990000000003'],
      Results: { series: [] },
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    await assert.rejects(() => fetchBls(['LAUCN999990000000003'], 'FAKE_KEY', 2019, 2027), /does not exist/i);

    globalThis.fetch = async () => new Response(JSON.stringify({
      status: 'REQUEST_SUCCEEDED',
      message: ['No Data Available for Series LAUCN210750000000003 Year: 2027'],
      Results: { series: [{ seriesID: 'LAUCN210750000000003', data: [] }] },
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    const raw = await fetchBls(['LAUCN210750000000003'], 'FAKE_KEY', 2019, 2027);
    assert.throws(() => buildBlsMetrics(raw), /no complete month/);
  } finally {
    globalThis.fetch = origFetch;
    console.warn = origWarn;
  }
});

test('H3: fetchBls redacts actual API key echoed in BLS error messages ("The key:XXXX")', async () => {
  const secret = 'FAKE_BLS_SECRET_987654321';
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({
    status: 'REQUEST_NOT_PROCESSED',
    message: [
      `Request could not be serviced, as the key:${secret} is not valid.`,
      `The key:${secret}`,
    ],
  }), { status: 200, headers: { 'Content-Type': 'application/json' } });

  try {
    let err;
    try {
      await fetchBls(['LAUCN210750000000003'], secret, 2020, 2026);
    } catch (e) {
      err = e;
    }
    assert.ok(err, 'Expected fetchBls to throw');
    assert.ok(!err.message.includes(secret), `Secret leaked in error: ${err.message}`);
    assert.ok(err.message.includes('***'), `Expected redaction marker in: ${err.message}`);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('H3: fetchJson redacts secrets in redirect Location headers and thrown network errors', async () => {
  const secret = 'FAKE_CENSUS_SECRET_123456';
  const origFetch = globalThis.fetch;
  const origEnv = process.env.CENSUS_API_KEY;
  process.env.CENSUS_API_KEY = secret;
  try {
    globalThis.fetch = async () => new Response('', {
      status: 302,
      headers: { location: `https://api.census.gov/missing?key=${secret}` },
    });
    let err1;
    try {
      await fetchJson(`https://api.census.gov/data?key=${secret}`, { retries: 0 });
    } catch (e) {
      err1 = e;
    }
    assert.ok(err1);
    assert.ok(!err1.message.includes(secret), `Secret leaked in redirect error: ${err1.message}`);

    globalThis.fetch = async () => {
      throw new Error(`connect failed for https://api.census.gov/data?token=${secret}`);
    };
    let err2;
    try {
      await fetchJson(`https://api.census.gov/data?key=${secret}`, { retries: 0 });
    } catch (e) {
      err2 = e;
    }
    assert.ok(err2);
    assert.ok(!err2.message.includes(secret), `Secret leaked in network error: ${err2.message}`);
  } finally {
    globalThis.fetch = origFetch;
    if (origEnv === undefined) delete process.env.CENSUS_API_KEY;
    else process.env.CENSUS_API_KEY = origEnv;
  }
});

test('H3: refresh.yml scrubs API keys from refresh.log before creating a public issue', () => {
  const yml = readFileSync(new URL('../.github/workflows/refresh.yml', import.meta.url), 'utf8');
  const scrubBlock = yml.slice(yml.indexOf('Scrub refresh log'), yml.indexOf('\n  deploy:'));
  assert.ok(scrubBlock.includes('BLS_API_KEY') && scrubBlock.includes('CENSUS_API_KEY'),
    'Scrub refresh log step must pass API keys in env for log scrubbing');
  assert.ok(scrubBlock.includes('replaceAll') && scrubBlock.includes('***'),
    'Scrub refresh log step must scrub secrets from refresh.log before exporting log_tail');
});

test('B1: live data.json validator accepts next-month data and stale-source data, and rejects invalid data', () => {
  const dec = JSON.parse(readFileSync(new URL('./fixtures/data-2026-12-05.json', import.meta.url), 'utf8'));

  // Ordinary next-month refresh (synthetic January 5, 2027 / 2026-11 BLS figures)
  const nextMonth = structuredClone(dec);
  nextMonth.generated = '2027-01-05T18:00:00Z';
  nextMonth.metrics['fulton.labor_force'].value = 2560;
  nextMonth.metrics['fulton.labor_force'].period = '2026-11';
  nextMonth.metrics['fulton.employed'].value = 2437;
  nextMonth.metrics['fulton.employed'].period = '2026-11';
  nextMonth.metrics['fulton.unemployed'].value = 123;
  nextMonth.metrics['fulton.unemployed'].period = '2026-11';
  nextMonth.metrics['fulton.unemployment_rate'].value = 4.8;
  nextMonth.metrics['fulton.unemployment_rate'].period = '2026-11';
  nextMonth.metrics['hickman.labor_force'].value = 1870;
  nextMonth.metrics['hickman.labor_force'].period = '2026-11';
  nextMonth.metrics['hickman.employed'].value = 1788;
  nextMonth.metrics['hickman.employed'].period = '2026-11';
  nextMonth.metrics['hickman.unemployed'].value = 82;
  nextMonth.metrics['hickman.unemployed'].period = '2026-11';
  nextMonth.metrics['hickman.unemployment_rate'].value = 4.4;
  nextMonth.metrics['hickman.unemployment_rate'].period = '2026-11';
  validateLiveData(nextMonth);

  // One source marked stale (e.g. schools outage)
  const withStale = structuredClone(nextMonth);
  for (const m of Object.values(withStale.metrics)) {
    if (m.dataset === 'schools') m.stale = true;
  }
  validateLiveData(withStale);

  // Still rejects broken structure, missing provenance, or sanityCheck failures
  const badMissingSource = structuredClone(dec);
  badMissingSource.metrics['fulton.population'].source = '';
  assert.throws(() => validateLiveData(badMissingSource), /missing source/);

  const badSanity = structuredClone(dec);
  badSanity.metrics['fulton.unemployment_rate'].value = 45;
  assert.throws(() => validateLiveData(badSanity));
});

test('B1: refresh.yml runs npm run test:unit instead of browser tests', () => {
  const yml = readFileSync(new URL('../.github/workflows/refresh.yml', import.meta.url), 'utf8');
  assert.match(yml, /run:\s*npm run test:unit\b/);
  assert.doesNotMatch(yml, /run:\s*npm test\b/);
});

// ---------------------------------------------------------------- Stage 2B tests

test('A1 (M7): rate tolerance scales with published count rounding and still rejects wrong rates', () => {
  const base = (geo, lf, emp, un, rate) => ({
    [`${geo}.labor_force`]: { value: lf, unit: 'persons', period: '2026-10', source: 'BLS', source_url: 'https://www.bls.gov/lau/', stale: false, dataset: 'bls' },
    [`${geo}.employed`]: { value: emp, unit: 'persons', period: '2026-10', source: 'BLS', source_url: 'https://www.bls.gov/lau/', stale: false, dataset: 'bls' },
    [`${geo}.unemployed`]: { value: un, unit: 'persons', period: '2026-10', source: 'BLS', source_url: 'https://www.bls.gov/lau/', stale: false, dataset: 'bls' },
    [`${geo}.unemployment_rate`]: { value: rate, unit: 'percent', period: '2026-10', source: 'BLS', source_url: 'https://www.bls.gov/lau/', stale: false, dataset: 'bls' },
  });

  // Small valid county: unrounded 30.49 / 600.5 = 5.077% -> 5.1%, integer ratio = 4.992% (diff 0.108)
  assert.deepEqual(sanityCheck(base('fulton', 601, 571, 30, 5.1)), []);
  // Hickman-sized boundary rounding: unrounded 84.49 / 1853.51 = 4.558% -> 4.6%, integer ratio = 4.531% (diff 0.069)
  assert.deepEqual(sanityCheck(base('hickman', 1854, 1770, 84, 4.6)), []);

  // Truly wrong rates must still fail
  assert.ok(sanityCheck(base('fulton', 601, 571, 30, 5.5)).some((p) => p.includes('does not match')));
  assert.ok(sanityCheck(base('fulton', 2554, 2427, 127, 5.2)).some((p) => p.includes('does not match')));
});

test('A2 (O1): rejects older periods across BLS, Census, schools, and annual windows while allowing same/newer', () => {
  const prev = JSON.parse(readFileSync(new URL('./fixtures/data-2026-12-05.json', import.meta.url), 'utf8')).metrics;

  // 1. BLS monthly rollback: 2025-11 replacing 2026-10
  const olderBls = structuredClone(prev);
  for (const k of ['fulton.labor_force', 'fulton.employed', 'fulton.unemployed', 'fulton.unemployment_rate']) {
    olderBls[k].period = '2025-11';
  }
  assert.ok(sanityCheck(olderBls, prev).some((p) => p.includes('fulton.labor_force') && p.includes('older than prior period')));

  // 2. Census rollback: 2019-2023 replacing 2020-2024
  const olderCensus = structuredClone(prev);
  olderCensus['fulton.population'].period = '2019-2023';
  assert.ok(sanityCheck(olderCensus, prev).some((p) => p.includes('fulton.population') && p.includes('older than prior period')));

  // 3. School year rollback: 2023-24 replacing 2024-25
  const olderSchool = structuredClone(prev);
  olderSchool['schools.fulton_county.enrollment'].period = '2023-24';
  assert.ok(sanityCheck(olderSchool, prev).some((p) => p.includes('schools.fulton_county.enrollment') && p.includes('older than prior period')));

  // 4. School year 2011-12 vs 2012-13 (must compare as school years, not months!)
  const prevSch = {
    'schools.fulton_county.enrollment': { ...prev['schools.fulton_county.enrollment'], period: '2012-13' },
  };
  const nextSchOlder = {
    'schools.fulton_county.enrollment': { ...prev['schools.fulton_county.enrollment'], period: '2011-12' },
  };
  assert.ok(sanityCheck(nextSchOlder, prevSch).some((p) => p.includes('older than prior period')));

  // 5. BLS annual window rollback: max year drops from 2025 to 2024
  const olderAnnual = {};
  for (const [k, m] of Object.entries(prev)) {
    if (k.includes('.unemployment_rate_annual.2025')) {
      olderAnnual[k.replace('.2025', '.2019')] = { ...m, period: '2019' };
    } else {
      olderAnnual[k] = { ...m };
    }
  }
  assert.ok(sanityCheck(olderAnnual, prev).some((p) => p.includes('annual') && p.includes('older than prior')));

  // 6. Same period (revision) and newer period pass cleanly
  const sameAndNewer = structuredClone(prev);
  for (const k of ['fulton.labor_force', 'fulton.employed', 'fulton.unemployed', 'fulton.unemployment_rate']) {
    sameAndNewer[k].period = '2026-11';
  }
  sameAndNewer['fulton.population'].period = '2021-2025';
  sameAndNewer['schools.fulton_county.enrollment'].period = '2025-26';
  assert.deepEqual(sanityCheck(sameAndNewer, prev), []);
});

test('A3 (M6): blank, whitespace, or null never becomes 0 and BLS accepts only M01-M13', () => {
  const idx = indexSeries([
    { year: '2026', period: 'M10', value: '   ', footnotes: [] },
    { year: '2026', period: 'M09', value: null, footnotes: [] },
    { year: '2026', period: 'M08', value: undefined, footnotes: [] },
    { year: '2026', period: 'M00', value: '5.0', footnotes: [] },
    { year: '2026', period: 'M14', value: '5.0', footnotes: [] },
    { year: '2026', period: 'M99', value: '5.0', footnotes: [] },
    { year: '2026', period: 'M01', value: '4.5', footnotes: [] },
    { year: '2025', period: 'M13', value: '4.8', footnotes: [] },
  ]);
  assert.deepEqual(Object.keys(idx).sort(), ['2025', '2026-01']);

  const baseMeta = {
    B01003_001E: { label: 'Estimate!!Total', concept: 'Total Population' },
    B01002_001E: { label: 'Estimate!!Median age --!!Total:' },
    B19013_001E: { label: 'Estimate!!Median household income in the past 12 months (in 2024 inflation-adjusted dollars)' },
    B19301_001E: { label: 'Estimate!!Per capita income in the past 12 months (in 2024 inflation-adjusted dollars)' },
    B25077_001E: { label: 'Estimate!!Median value (dollars)' },
    B17001_001E: { label: 'Estimate!!Total:', concept: 'Poverty Status in the Past 12 Months by Sex by Age' },
    B17001_002E: { label: 'Estimate!!Total:!!Income in the past 12 months below poverty level:' },
  };
  const p = 'Estimate!!Percent!!AGE BY EDUCATIONAL ATTAINMENT!!Population 25 years and over!!';
  const subjMeta = {
    S1501_C02_014E: { label: `${p}High school graduate or higher` },
    S1501_C02_015E: { label: `${p}Bachelor's degree or higher` },
  };
  const vars = resolveCensusVars(baseMeta, subjMeta);
  const baseRows = [
    ['NAME', 'B01003_001E', 'B01002_001E', 'B19013_001E', 'B19301_001E', 'B25077_001E', 'B17001_001E', 'B17001_002E', 'state', 'county'],
    ['Fulton County, Kentucky', '6409', '40.9', '38217', '21434', '79100', '1000', '226', '21', '075'],
    ['Hickman County, Kentucky', '4439', '45.2', '60867', '32313', '115700', '1000', '205', '21', '105'],
  ];
  const subjWhitespace = [
    ['NAME', 'S1501_C02_014E', 'S1501_C02_015E', 'state', 'county'],
    ['Fulton County, Kentucky', '   ', '16.1', '21', '075'],
    ['Hickman County, Kentucky', '85.6', '15.1', '21', '105'],
  ];
  assert.throws(() => buildCensusMetrics(2024, vars, baseRows, subjWhitespace), /no usable value/);
});

test('A4 (M3): blocks NaN/missing labor parts, enforces Census/school limits and drift, allows Fulton Independent real drop, and honors overrides safely', () => {
  const dec = JSON.parse(readFileSync(new URL('./fixtures/data-2026-12-05.json', import.meta.url), 'utf8')).metrics;

  // 1. Zero labor_force / missing labor parts must never bypass checks via NaN
  const zeroLma = {
    'lma.labor_force': { value: 0, unit: 'persons', period: '2026-10', source: 'BLS', source_url: 'https://www.bls.gov/lau/', stale: false, dataset: 'bls_lma' },
    'lma.unemployed': { value: 0, unit: 'persons', period: '2026-10', source: 'BLS', source_url: 'https://www.bls.gov/lau/', stale: false, dataset: 'bls_lma' },
    'lma.unemployment_rate': { value: 5.0, unit: 'percent', period: '2026-10', source: 'BLS', source_url: 'https://www.bls.gov/lau/', stale: false, dataset: 'bls_lma' },
  };
  assert.ok(sanityCheck(zeroLma).length > 0, 'Zero-LF LMA must fail');

  const partialCounty = {
    'fulton.labor_force': { value: 2500, unit: 'persons', period: '2026-10', source: 'BLS', source_url: 'https://www.bls.gov/lau/', stale: false, dataset: 'bls' },
  };
  assert.ok(sanityCheck(partialCounty).length > 0, 'Missing employed/unemployed/rate must fail');

  // 2. Absurd Census values & bachelor's > high school & negative schools rejected
  const bad = structuredClone(dec);
  bad['fulton.population'].value = 64;
  bad['fulton.median_household_income'].value = 3;
  bad['fulton.median_age'].value = 999;
  bad['fulton.pct_hs_or_higher'].value = 10;
  bad['fulton.pct_bachelors_or_higher'].value = 90;
  bad['schools.fulton_county.enrollment'].value = -50;
  bad['schools.fulton_county.teachers_fte'].value = -5;
  const badProblems = sanityCheck(bad, dec);
  assert.ok(badProblems.some((p) => p.includes('fulton.population')));
  assert.ok(badProblems.some((p) => p.includes('fulton.median_household_income')));
  assert.ok(badProblems.some((p) => p.includes('fulton.median_age')));
  assert.ok(badProblems.some((p) => p.includes('pct_bachelors_or_higher')));
  assert.ok(badProblems.some((p) => p.includes('schools.fulton_county.enrollment')));

  // 3. Real Fulton Independent 2023-24 -> 2024-25 drop (teachers 29 -> 18, ratio 10.1 -> 16.3) must pass
  const prev2324 = {
    ...buildSchoolMetrics('fulton_independent', { year: 2023, enrollment: 293, teachers_total_fte: 29 }),
  };
  const next2425 = {
    ...buildSchoolMetrics('fulton_independent', { year: 2024, enrollment: 293, teachers_total_fte: 18 }),
  };
  assert.deepEqual(sanityCheck(next2425, prev2324), []);

  // 4. Overrides: skips ONLY previous-value drift when exact metric/period/value matches and not expired
  const bigPopJump = structuredClone(dec);
  bigPopJump['fulton.population'].value = 9000;
  bigPopJump['fulton.population'].period = '2021-2025';
  assert.ok(sanityCheck(bigPopJump, dec).some((p) => p.includes('fulton.population')));

  const validOverride = [{
    metric: 'fulton.population',
    period: '2021-2025',
    value: 9000,
    reason: 'Confirmed boundary annexation',
    expires: '2027-06-01',
  }];
  assert.deepEqual(sanityCheck(bigPopJump, dec, { overrides: validOverride, now: new Date('2027-01-15T00:00:00Z') }), []);

  // Expired override must NOT bypass
  assert.ok(sanityCheck(bigPopJump, dec, { overrides: validOverride, now: new Date('2027-06-02T00:00:00Z') }).length > 0);
  // Wrong value override must NOT bypass
  assert.ok(sanityCheck(bigPopJump, dec, {
    overrides: [{ ...validOverride[0], value: 9001 }],
    now: new Date('2027-01-15T00:00:00Z'),
  }).length > 0);
  // Override can NEVER bypass a range or consistency check (e.g. median_household_income = $3)
  const badIncome = structuredClone(dec);
  badIncome['fulton.median_household_income'].value = 3;
  assert.ok(sanityCheck(badIncome, dec, {
    overrides: [{
      metric: 'fulton.median_household_income',
      period: '2020-2024',
      value: 3,
      reason: 'Should not bypass floor',
      expires: '2027-12-31',
    }],
    now: new Date('2027-01-15T00:00:00Z'),
  }).length > 0);

  // validation-overrides.json must have valid structure (empty, valid, or expired entries)
  const cfg = JSON.parse(readFileSync(new URL('../builds/fulton-hickman/validation-overrides.json', import.meta.url), 'utf8'));
  validateOverridesConfig(cfg);
});

function validateOverridesConfig(cfg) {
  assert.ok(cfg && typeof cfg === 'object' && !Array.isArray(cfg), 'validation-overrides.json must be a JSON object');
  assert.ok(Array.isArray(cfg.overrides), 'validation-overrides.json must have an overrides array');
  for (const [i, o] of cfg.overrides.entries()) {
    assert.ok(o && typeof o === 'object' && !Array.isArray(o), `override[${i}] must be an object`);
    assert.ok(typeof o.metric === 'string' && o.metric.trim().length > 0, `override[${i}] missing metric`);
    assert.ok(typeof o.period === 'string' && o.period.trim().length > 0, `override[${i}] missing period`);
    assert.ok(typeof o.value === 'number' && Number.isFinite(o.value), `override[${i}] value must be a finite number`);
    assert.ok(typeof o.reason === 'string' && o.reason.trim().length > 0, `override[${i}] missing reason`);
    assert.ok(typeof o.expires === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(o.expires) && !Number.isNaN(Date.parse(`${o.expires}T00:00:00Z`)), `override[${i}] expires must be YYYY-MM-DD`);
  }
}

test('R2: validation-overrides.json validator accepts empty, valid, and expired entries and rejects malformed ones', () => {
  validateOverridesConfig({ overrides: [] });
  validateOverridesConfig({
    overrides: [{
      metric: 'fulton.population',
      period: '2021-2025',
      value: 9000,
      reason: 'Confirmed boundary change',
      expires: '2027-06-01',
    }],
  });
  validateOverridesConfig({
    overrides: [{
      metric: 'fulton.population',
      period: '2020-2024',
      value: 6409,
      reason: 'Historical entry now expired',
      expires: '2020-01-01',
    }],
  });
  assert.throws(() => validateOverridesConfig({ overrides: 'bad' }));
  assert.throws(() => validateOverridesConfig({ overrides: [{ metric: 'fulton.population', period: '2021-2025', value: '9000', reason: 'bad type', expires: '2027-06-01' }] }));
  assert.throws(() => validateOverridesConfig({ overrides: [{ metric: 'fulton.population', period: '2021-2025', value: 9000, reason: '', expires: '2027-06-01' }] }));
  assert.throws(() => validateOverridesConfig({ overrides: [{ metric: 'fulton.population', period: '2021-2025', value: 9000, reason: 'bad date', expires: '2027-6-1' }] }));
});

test('A5 (M2): per-source validation isolates a failing source as stale, publishes healthy sources with exit 2, and exits 1 when nothing valid can be written', async () => {
  const decFile = JSON.parse(readFileSync(new URL('./fixtures/data-2026-12-05.json', import.meta.url), 'utf8'));
  const dir = mkdtempSync(path.join(os.tmpdir(), 'twky-a5-'));
  try {
    const dataFile = path.join(dir, 'data.json');
    const lmaFile = path.join(dir, 'lma.json');
    const overridesFile = path.join(dir, 'overrides.json');
    writeFileSync(dataFile, JSON.stringify(decFile, null, 2));
    writeFileSync(lmaFile, JSON.stringify({ confirmed: false, counties: [] }));
    writeFileSync(overridesFile, JSON.stringify({ overrides: [] }));

    // Fresh BLS (2026-11), fresh Census, BAD Schools (ratio 50 fails sanityCheck)
    const freshBls = Object.fromEntries(Object.entries(decFile.metrics).filter(([, m]) => m.dataset === 'bls').map(([k, m]) => [k, { ...m }]));
    freshBls['fulton.labor_force'].value = 2560;
    freshBls['fulton.labor_force'].period = '2026-11';
    freshBls['fulton.employed'].value = 2437;
    freshBls['fulton.employed'].period = '2026-11';
    freshBls['fulton.unemployed'].value = 123;
    freshBls['fulton.unemployed'].period = '2026-11';
    freshBls['fulton.unemployment_rate'].value = 4.8;
    freshBls['fulton.unemployment_rate'].period = '2026-11';
    const freshCensus = Object.fromEntries(Object.entries(decFile.metrics).filter(([, m]) => m.dataset === 'census').map(([k, m]) => [k, { ...m }]));
    const badSchools = {
      ...buildSchoolMetrics('fulton_county', { year: 2024, enrollment: 500, teachers_total_fte: 10 }), // ratio 50 -> fails 3..40
    };

    const res = await runRefresh({
      config: FIXTURE_CONFIG,
      dataFile,
      lmaFile,
      overridesFile,
      env: { BLS_API_KEY: 'k1', CENSUS_API_KEY: 'k2' },
      now: new Date('2027-01-05T18:00:00Z'),
      fetchers: {
        bls: async () => freshBls,
        census: async () => freshCensus,
        schools: async () => badSchools,
      },
      log: () => {},
      error: () => {},
    });

    assert.equal(res.exitCode, 2, 'Expected exit 2 when one source fails sanityCheck while healthy sources publish');
    const saved = JSON.parse(readFileSync(dataFile, 'utf8'));
    assert.equal(saved.metrics['fulton.labor_force'].value, 2560, 'Healthy BLS update must be written');
    assert.equal(saved.metrics['fulton.labor_force'].stale, false);
    assert.equal(saved.metrics['schools.fulton_county.student_teacher_ratio'].value, 13.6, 'Bad school ratio must not be written');
    assert.equal(saved.metrics['schools.fulton_county.student_teacher_ratio'].stale, true, 'Failed source keeps old values marked stale');

    // When nothing valid can be written (empty prior data + all sources fail), exit 1 and write nothing
    const emptyDataFile = path.join(dir, 'empty-data.json');
    const resEmpty = await runRefresh({
      config: FIXTURE_CONFIG,
      dataFile: emptyDataFile,
      lmaFile,
      overridesFile,
      env: { BLS_API_KEY: 'k1', CENSUS_API_KEY: 'k2' },
      now: new Date('2027-01-05T18:00:00Z'),
      fetchers: {
        bls: async () => { throw new Error('down'); },
        census: async () => { throw new Error('down'); },
        schools: async () => badSchools,
      },
      log: () => {},
      error: () => {},
    });
    assert.equal(resEmpty.exitCode, 1, 'Expected exit 1 when nothing valid can be written');
    assert.equal(resEmpty.wrote, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('B1 (M5): fetchJson skips retries on 3xx/4xx except 429, and retries 429/500', async () => {
  const origFetch = globalThis.fetch;
  try {
    let calls = 0;
    globalThis.fetch = async () => { calls++; return new Response('not found', { status: 404 }); };
    await assert.rejects(() => fetchJson('https://example.org/x', { retries: 2, retryDelayMs: 1 }), /HTTP 404/);
    assert.equal(calls, 1, '404 must not be retried');

    calls = 0;
    globalThis.fetch = async () => { calls++; return new Response('', { status: 302, headers: { location: 'https://example.org/login' } }); };
    await assert.rejects(() => fetchJson('https://example.org/x', { retries: 2, retryDelayMs: 1 }), /redirected/);
    assert.equal(calls, 1, '3xx redirect must not be retried');

    calls = 0;
    globalThis.fetch = async () => {
      calls++;
      if (calls === 1) return new Response('rate limit', { status: 429 });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };
    const res429 = await fetchJson('https://example.org/x', { retries: 2, retryDelayMs: 1 });
    assert.equal(res429.ok, true);
    assert.equal(calls, 2, '429 must be retried');
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('B1 (M5): fetchSchools queries once per state-year (?fips=21), falls back on 404/empty, parses numeric strings, and fails on missing district', async () => {
  const origFetch = globalThis.fetch;
  try {
    const requestedUrls = [];
    globalThis.fetch = async (url) => {
      requestedUrls.push(String(url));
      if (String(url).includes('/2026/')) return new Response('not found', { status: 404 });
      if (String(url).includes('/2025/')) return new Response(JSON.stringify({ results: [] }), { status: 200 });
      if (String(url).includes('/2024/')) {
        return new Response(JSON.stringify({
          results: [
            { year: 2024, leaid: '2100001', enrollment: 5000, teachers_total_fte: 300 },
            { year: 2024, leaid: '2102100', enrollment: '611', teachers_total_fte: '45' },
            { year: 2024, leaid: '2102070', enrollment: '293', teachers_total_fte: '18' },
            { year: 2024, leaid: '2102790', enrollment: 759, teachers_total_fte: 55 },
          ],
        }), { status: 200 });
      }
      return new Response(JSON.stringify({ results: [] }), { status: 200 });
    };

    const m = await fetchSchools(2026, { timeoutMs: 5000, totalBudgetMs: 10000, retryDelayMs: 1 });
    assert.ok(requestedUrls.every((u) => u.includes('?fips=21')), `Expected ?fips=21 state query, got: ${requestedUrls.join(', ')}`);
    assert.equal(requestedUrls.length, 3, 'Expected 1 request per year (2026, 2025, 2024)');
    assert.equal(m['schools.fulton_county.enrollment'].value, 611);
    assert.equal(typeof m['schools.fulton_county.enrollment'].value, 'number');
    assert.equal(m['schools.fulton_independent.student_teacher_ratio'].value, 16.3);
    assert.equal(m['schools.hickman_county.teachers_fte'].value, 55);

    // Stage 3D H1: missing one configured district isolates only that district (reporting it in PARTIAL_MISSING)
    // while keeping the present districts fresh; if ALL districts are missing, fetchSchools still rejects.
    globalThis.fetch = async (url) => {
      if (String(url).includes('/2024/')) {
        return new Response(JSON.stringify({
          results: [
            { year: 2024, leaid: '2102100', enrollment: 611, teachers_total_fte: 45 },
            { year: 2024, leaid: '2102070', enrollment: 293, teachers_total_fte: 18 },
            // 2102790 (Hickman County) missing!
          ],
        }), { status: 200 });
      }
      return new Response(JSON.stringify({ results: [] }), { status: 200 });
    };
    const partial = await fetchSchools(2024, { timeoutMs: 5000, totalBudgetMs: 10000, retryDelayMs: 1 });
    assert.equal(partial['schools.fulton_county.enrollment'].value, 611);
    assert.equal(partial['schools.fulton_independent.enrollment'].value, 293);
    assert.equal(partial['schools.hickman_county.enrollment'], undefined);
    assert.ok(partial[PARTIAL_MISSING]?.some((x) => /Hickman County Schools/.test(x.reason)));

    // All districts missing must still fail the whole source
    globalThis.fetch = async (url) => {
      if (String(url).includes('/2024/')) {
        return new Response(JSON.stringify({
          results: [{ year: 2024, leaid: '2100001', enrollment: 5000, teachers_total_fte: 300 }],
        }), { status: 200 });
      }
      return new Response(JSON.stringify({ results: [] }), { status: 200 });
    };
    await assert.rejects(
      () => fetchSchools(2024, { timeoutMs: 5000, totalBudgetMs: 10000, retryDelayMs: 1 }),
      /Fulton County Schools/,
    );
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('B2 (M4, N4): refresh.yml uses one separate alert job covering refresh and deploy non-success/non-skipped results', () => {
  const yml = readFileSync(new URL('../.github/workflows/refresh.yml', import.meta.url), 'utf8');
  assert.match(yml, /^\s{2}alert:\s*$/m, 'Expected separate alert job');
  const alertBlock = yml.slice(yml.indexOf('\n  alert:'));
  assert.match(alertBlock, /needs:\s*\[refresh,\s*deploy\]/, 'alert job must depend on [refresh, deploy]');
  assert.ok(
    alertBlock.includes("needs.refresh.result != 'success'")
    && alertBlock.includes("needs.refresh.result != 'skipped'")
    && alertBlock.includes("needs.deploy.result != 'success'")
    && alertBlock.includes("needs.deploy.result != 'skipped'")
    && alertBlock.includes("needs.refresh.outputs.code == '2'"),
    'alert condition must fire on any non-success/non-skipped refresh or deploy result (including cancelled/timeout) or exit code 2',
  );
  // Only one issue-reporting step in the entire workflow (no duplicate reports)
  assert.equal((yml.match(/gh issue create/g) || []).length, 1, 'Expected exactly one gh issue create step');
});

test('R1: alert job script works outside any git repo with GH_REPO set from workflow env', () => {
  const yml = readFileSync(new URL('../.github/workflows/refresh.yml', import.meta.url), 'utf8');
  const alertBlock = yml.slice(yml.indexOf('\n  alert:'));
  const envStart = alertBlock.indexOf('\n        env:\n');
  const runStart = alertBlock.indexOf('\n        run: |\n');
  assert.ok(envStart > 0 && runStart > envStart, 'Expected env and run blocks in alert step');

  // Parse env mappings directly from the workflow step (substituting GitHub expressions)
  const exprValues = {
    '${{ github.token }}': 'SYNTHETIC_GH_TOKEN',
    '${{ github.repository }}': 'mpperrusquia-ui/thinkwestky-data',
    '${{ needs.refresh.result }}': 'failure',
    '${{ needs.deploy.result }}': 'skipped',
    '${{ needs.refresh.outputs.code }}': '1',
    '${{ needs.refresh.outputs.log_tail }}': 'FAILED bls: timeout',
    '${{ github.server_url }}/${{ github.repository }}/actions/runs/${{ github.run_id }}': 'https://github.com/mpperrusquia-ui/thinkwestky-data/actions/runs/999',
  };
  const stepEnv = {};
  for (const line of alertBlock.slice(envStart + '\n        env:\n'.length, runStart).split('\n')) {
    const m = /^\s{10}([A-Z0-9_]+):\s*(.+)$/.exec(line);
    if (!m) continue;
    stepEnv[m[1]] = exprValues[m[2].trim()] ?? m[2].trim();
  }
  const script = alertBlock.slice(runStart + '\n        run: |\n'.length).replace(/^          /gm, '');

  const dir = mkdtempSync(path.join(os.tmpdir(), 'twky-r1-nogit-'));
  try {
    // Stand-in gh that enforces real gh behavior: fails outside a git repo unless GH_REPO is set
    const binDir = path.join(dir, 'bin');
    const callsFile = path.join(dir, 'gh-calls.log');
    mkdirSync(binDir);
    const fakeGh = path.join(binDir, 'gh');
    writeFileSync(fakeGh, `#!/usr/bin/env bash
set -euo pipefail
if [ -z "\${GH_REPO:-}" ] && ! git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  echo "not a git repository (or any of the parent directories): .git" >&2
  exit 1
fi
printf '%s | repo=%s\\n' "$*" "\${GH_REPO:-}" >> "${callsFile}"
if [ "$1" = "issue" ] && [ "$2" = "list" ]; then
  echo ""
fi
`, { mode: 0o755 });

    const runDir = path.join(dir, 'work');
    mkdirSync(runDir);
    const res = spawnSync('bash', ['-euo', 'pipefail', '-c', script], {
      cwd: runDir,
      encoding: 'utf8',
      env: {
        PATH: `${binDir}:${process.env.PATH}`,
        ...stepEnv,
      },
    });
    assert.equal(res.status, 0, `alert script failed outside a git repo:\nstderr: ${res.stderr}\nstdout: ${res.stdout}`);
    const calls = readFileSync(callsFile, 'utf8');
    assert.match(calls, /issue list .* \| repo=mpperrusquia-ui\/thinkwestky-data/);
    assert.match(calls, /issue create --title Data refresh failed --label refresh-failure --body-file body\.md \| repo=mpperrusquia-ui\/thinkwestky-data/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('B3 (last_checked): writes last_checked on every completed run (exit 0 or 2) while keeping generated unchanged when metrics do not change', async () => {
  const decFile = JSON.parse(readFileSync(new URL('./fixtures/data-2026-12-05.json', import.meta.url), 'utf8'));
  const dir = mkdtempSync(path.join(os.tmpdir(), 'twky-b3-'));
  try {
    const dataFile = path.join(dir, 'data.json');
    const lmaFile = path.join(dir, 'lma.json');
    const overridesFile = path.join(dir, 'overrides.json');
    writeFileSync(dataFile, JSON.stringify(decFile, null, 2));
    writeFileSync(lmaFile, JSON.stringify({ confirmed: false, counties: [] }));
    writeFileSync(overridesFile, JSON.stringify({ overrides: [] }));

    const byDataset = (ds) => Object.fromEntries(Object.entries(decFile.metrics).filter(([, m]) => m.dataset === ds).map(([k, m]) => [k, { ...m }]));

    // 1. Completed run (exit 0) with ZERO metric changes -> last_checked updates, generated stays Dec 5
    const r0 = await runRefresh({
      config: FIXTURE_CONFIG,
      dataFile,
      lmaFile,
      overridesFile,
      env: { BLS_API_KEY: 'k1', CENSUS_API_KEY: 'k2' },
      now: new Date('2027-01-05T18:00:00Z'),
      fetchers: {
        bls: async () => byDataset('bls'),
        census: async () => byDataset('census'),
        schools: async () => byDataset('schools'),
      },
      log: () => {},
      error: () => {},
    });
    assert.equal(r0.exitCode, 0);
    assert.equal(r0.wrote, true);
    const saved0 = JSON.parse(readFileSync(dataFile, 'utf8'));
    assert.equal(saved0.generated, decFile.generated, 'generated must stay unchanged when figures did not change');
    assert.equal(saved0.last_checked, '2027-01-05T18:00:00Z');
    validateLiveData(saved0);

    // 2. Completed partial run (exit 2) with one failing source -> last_checked updates
    const r2 = await runRefresh({
      config: FIXTURE_CONFIG,
      dataFile,
      lmaFile,
      overridesFile,
      env: { BLS_API_KEY: 'k1', CENSUS_API_KEY: 'k2' },
      now: new Date('2027-02-05T18:00:00Z'),
      fetchers: {
        bls: async () => byDataset('bls'),
        census: async () => byDataset('census'),
        schools: async () => { throw new Error('schools down'); },
      },
      log: () => {},
      error: () => {},
    });
    assert.equal(r2.exitCode, 2);
    assert.equal(r2.wrote, true);
    const saved2 = JSON.parse(readFileSync(dataFile, 'utf8'));
    assert.equal(saved2.last_checked, '2027-02-05T18:00:00Z');
    assert.equal(saved2.metrics['schools.fulton_county.enrollment'].stale, true);
    validateLiveData(saved2);

    // Also confirm validateLiveData accepts both with and without last_checked and rejects invalid
    validateLiveData(decFile);
    assert.throws(() => validateLiveData({ ...decFile, last_checked: 'not-a-date' }));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('R5: generated moves only when a figure value, unit, or period changes or a figure is added/removed, while stale marks and links still save', async () => {
  const decFile = JSON.parse(readFileSync(new URL('./fixtures/data-2026-12-05.json', import.meta.url), 'utf8'));
  const dir = mkdtempSync(path.join(os.tmpdir(), 'twky-r5-'));
  try {
    const dataFile = path.join(dir, 'data.json');
    const lmaFile = path.join(dir, 'lma.json');
    const overridesFile = path.join(dir, 'overrides.json');
    writeFileSync(dataFile, JSON.stringify(decFile, null, 2));
    writeFileSync(lmaFile, JSON.stringify({ confirmed: false, counties: [] }));
    writeFileSync(overridesFile, JSON.stringify({ overrides: [] }));

    const byDataset = (ds) => Object.fromEntries(Object.entries(decFile.metrics).filter(([, m]) => m.dataset === ds).map(([k, m]) => [k, { ...m }]));

    // 1. Failing source flips stale=true only -> generated MUST stay Dec 5, stale mark MUST be saved
    const rStale = await runRefresh({
      config: FIXTURE_CONFIG,
      dataFile,
      lmaFile,
      overridesFile,
      env: { BLS_API_KEY: 'k1', CENSUS_API_KEY: 'k2' },
      now: new Date('2027-01-05T18:00:00Z'),
      fetchers: {
        bls: async () => { throw new Error('bls outage'); },
        census: async () => byDataset('census'),
        schools: async () => byDataset('schools'),
      },
      log: () => {},
      error: () => {},
    });
    assert.equal(rStale.exitCode, 2);
    const savedStale = JSON.parse(readFileSync(dataFile, 'utf8'));
    assert.equal(savedStale.generated, decFile.generated, 'stale mark change alone must not move generated');
    assert.equal(savedStale.last_checked, '2027-01-05T18:00:00Z');
    assert.equal(savedStale.metrics['fulton.labor_force'].stale, true);

    // 2. Link-only update (source_url changes) + recovery from stale -> generated MUST still stay Dec 5, new links & stale=false MUST save
    const censusNewUrl = byDataset('census');
    for (const m of Object.values(censusNewUrl)) m.source_url = 'https://www.census.gov/programs-surveys/acs';
    const rLinks = await runRefresh({
      config: FIXTURE_CONFIG,
      dataFile,
      lmaFile,
      overridesFile,
      env: { BLS_API_KEY: 'k1', CENSUS_API_KEY: 'k2' },
      now: new Date('2027-01-06T18:00:00Z'),
      fetchers: {
        bls: async () => byDataset('bls'),
        census: async () => censusNewUrl,
        schools: async () => byDataset('schools'),
      },
      log: () => {},
      error: () => {},
    });
    assert.equal(rLinks.exitCode, 0);
    const savedLinks = JSON.parse(readFileSync(dataFile, 'utf8'));
    assert.equal(savedLinks.generated, decFile.generated, 'source_url / stale-recovery changes alone must not move generated');
    assert.equal(savedLinks.last_checked, '2027-01-06T18:00:00Z');
    assert.equal(savedLinks.metrics['fulton.population'].source_url, 'https://www.census.gov/programs-surveys/acs');
    assert.equal(savedLinks.metrics['fulton.labor_force'].stale, false);

    // 3. Value/period change -> generated MUST move
    const blsNext = byDataset('bls');
    blsNext['fulton.labor_force'].value = 2560;
    blsNext['fulton.labor_force'].period = '2026-11';
    blsNext['fulton.employed'].value = 2432;
    blsNext['fulton.employed'].period = '2026-11';
    blsNext['fulton.unemployed'].value = 128;
    blsNext['fulton.unemployed'].period = '2026-11';
    blsNext['fulton.unemployment_rate'].value = 5.0;
    blsNext['fulton.unemployment_rate'].period = '2026-11';
    const rVal = await runRefresh({
      config: FIXTURE_CONFIG,
      dataFile,
      lmaFile,
      overridesFile,
      env: { BLS_API_KEY: 'k1', CENSUS_API_KEY: 'k2' },
      now: new Date('2027-02-05T18:00:00Z'),
      fetchers: {
        bls: async () => blsNext,
        census: async () => censusNewUrl,
        schools: async () => byDataset('schools'),
      },
      log: () => {},
      error: () => {},
    });
    assert.equal(rVal.exitCode, 0);
    const savedVal = JSON.parse(readFileSync(dataFile, 'utf8'));
    assert.equal(savedVal.generated, '2027-02-05T18:00:00Z', 'figure value/period change must move generated');

    // 4. Direct helper checks: unit change, added figure, removed figure must move generated
    const before = { a: { value: 10, unit: 'persons', period: '2026-10', stale: false, source_url: 'https://a.example' } };
    assert.equal(figuresChanged(before, { a: { value: 10, unit: 'persons', period: '2026-10', stale: true, source_url: 'https://b.example' } }), false);
    assert.equal(figuresChanged(before, { a: { value: 11, unit: 'persons', period: '2026-10', stale: false, source_url: 'https://a.example' } }), true);
    assert.equal(figuresChanged(before, { a: { value: 10, unit: 'students', period: '2026-10', stale: false, source_url: 'https://a.example' } }), true);
    assert.equal(figuresChanged(before, { a: { value: 10, unit: 'persons', period: '2026-11', stale: false, source_url: 'https://a.example' } }), true);
    assert.equal(figuresChanged(before, { ...before, b: { value: 1, unit: 'persons', period: '2026-10' } }), true);
    assert.equal(figuresChanged(before, {}), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('B5 (M12): refresh.yml rebases with retries before pushing, fails on data.json conflict, and never force-pushes', () => {
  const yml = readFileSync(new URL('../.github/workflows/refresh.yml', import.meta.url), 'utf8');
  const commitBlock = yml.slice(yml.indexOf('Commit updated data'), yml.indexOf('\n      - name: Scrub refresh log'));
  assert.match(commitBlock, /git rebase origin\/main/, 'Must rebase onto origin/main on push rejection');
  assert.match(commitBlock, /git rebase --abort/, 'Must abort cleanly on rebase conflict');
  assert.match(commitBlock, /for\s+attempt\s+in\s+1\s+2\s+3/, 'Must retry push a few times');
  assert.doesNotMatch(commitBlock, /--force|-f\b/, 'Must never force-push');

  // Extract the exact run script and execute it against a real local bare repo for both race cases
  const runMatch = commitBlock.match(/run:\s*\|\n([\s\S]+)$/);
  assert.ok(runMatch, 'Expected multiline run block in commit step');
  const script = runMatch[1].replace(/^ {10}/gm, '');

  const dir = mkdtempSync(path.join(os.tmpdir(), 'twky-b5-'));
  try {
    const bare = path.join(dir, 'origin.git');
    const c1 = path.join(dir, 'c1');
    const c2 = path.join(dir, 'c2');
    const outFile = path.join(dir, 'gh-out.txt');
    const dataRel = 'builds/fulton-hickman/data/data.json';
    const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' });

    execFileSync('git', ['init', '--bare', '-b', 'main', bare], { stdio: 'pipe' });
    execFileSync('git', ['clone', bare, c1], { stdio: 'pipe' });
    git(c1, 'config', 'user.name', 'Test');
    git(c1, 'config', 'user.email', 'test@local');
    mkdirSync(path.join(c1, 'builds/fulton-hickman/data'), { recursive: true });
    writeFileSync(path.join(c1, dataRel), '{"v":1}\n');
    writeFileSync(path.join(c1, 'README.md'), 'init\n');
    git(c1, 'add', '.');
    git(c1, 'commit', '-m', 'init');
    git(c1, 'push', '-u', 'origin', 'main');

    execFileSync('git', ['clone', bare, c2], { stdio: 'pipe' });
    git(c2, 'config', 'user.name', 'Other');
    git(c2, 'config', 'user.email', 'other@local');

    // Race 1: non-conflicting commit lands on origin/main while refresh edits data.json -> rebase succeeds
    writeFileSync(path.join(c2, 'README.md'), 'updated by maintainer\n');
    git(c2, 'add', 'README.md');
    git(c2, 'commit', '-m', 'docs update');
    git(c2, 'push', 'origin', 'main');

    writeFileSync(path.join(c1, dataRel), '{"v":2}\n');
    writeFileSync(outFile, '');
    execFileSync('bash', ['-euo', 'pipefail', '-c', script], {
      cwd: c1,
      env: { ...process.env, GITHUB_OUTPUT: outFile },
      stdio: 'pipe',
    });
    assert.match(readFileSync(outFile, 'utf8'), /changed=true/);

    // Race 2: conflicting commit to data.json lands on origin/main -> fails cleanly without force-push
    git(c2, 'pull', '--ff-only', 'origin', 'main');
    writeFileSync(path.join(c2, dataRel), '{"v":99}\n');
    git(c2, 'add', dataRel);
    git(c2, 'commit', '-m', 'conflicting data');
    git(c2, 'push', 'origin', 'main');

    writeFileSync(path.join(c1, dataRel), '{"v":3}\n');
    assert.throws(() => execFileSync('bash', ['-euo', 'pipefail', '-c', script], {
      cwd: c1,
      env: { ...process.env, GITHUB_OUTPUT: outFile },
      stdio: 'pipe',
    }));
    // Remote must still hold {"v":99} (no force-push)
    assert.equal(git(bare, 'show', `main:${dataRel}`).trim(), '{"v":99}');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('B6 (L5): workflows use least-privilege job permissions, env for outputs, 40-char pinned SHAs, and publish only data.json', () => {
  const refresh = readFileSync(new URL('../.github/workflows/refresh.yml', import.meta.url), 'utf8');
  const pages = readFileSync(new URL('../.github/workflows/pages.yml', import.meta.url), 'utf8');

  // Top-level permissions must be empty {} in both workflows
  assert.match(refresh, /^permissions:\s*\{\}\s*$/m, 'refresh.yml must set top-level permissions: {}');
  assert.match(pages, /^permissions:\s*\{\}\s*$/m, 'pages.yml must set top-level permissions: {}');

  // Refresh job should only have contents: write (not issues: write)
  const refreshJob = refresh.slice(refresh.indexOf('\n  refresh:'), refresh.indexOf('\n  deploy:'));
  assert.match(refreshJob, /contents:\s*write/);
  assert.doesNotMatch(refreshJob, /issues:\s*write/);

  // Every external action (uses: owner/repo@...) in both files must be pinned to a 40-char SHA
  for (const [name, yml] of [['refresh.yml', refresh], ['pages.yml', pages]]) {
    const uses = [...yml.matchAll(/uses:\s*([^\s#]+)/g)].map((m) => m[1]).filter((u) => !u.startsWith('./'));
    assert.ok(uses.length > 0, `${name}: expected external uses`);
    for (const u of uses) {
      assert.match(u, /@[0-9a-f]{40}$/, `${name}: action not pinned to 40-char SHA: ${u}`);
    }
    // No ${{ ... }} interpolation directly inside shell run: blocks
    const runs = [...yml.matchAll(/run:\s*\|\n((?: {10}.*\n|\n)*)/g)].map((m) => m[1]);
    for (const r of runs) {
      assert.doesNotMatch(r, /\$\{\{/, `${name}: direct \${{ }} interpolation found in run block`);
    }
  }

  // pages.yml uses the site builder (npm run build) into _site/ and Node 24
  assert.match(pages, /run:\s*npm run build/);
  assert.match(pages, /node-version:\s*24/);
  assert.match(refresh, /node-version:\s*24/);
  assert.doesNotMatch(pages, /cp\s+-R[^\n]*\bdata\b\s+_site\//);
});

test('C7 (L6): buildLmaMetrics preserves preliminary flag when underlying county data is preliminary', () => {
  const prelimObs = (year, period, value) => ({ year, period, value: String(value), footnotes: [{ text: 'Data are preliminary.' }] });
  const raw = {
    [lausSeriesId('21075', '06')]: [prelimObs('2026', 'M10', 1000)],
    [lausSeriesId('21075', '04')]: [prelimObs('2026', 'M10', 100)],
    [lausSeriesId('47131', '06')]: [obs('2026', 'M10', 9000)],
    [lausSeriesId('47131', '04')]: [obs('2026', 'M10', 180)],
  };
  const lma = { counties: [{ name: 'Fulton County', state: 'KY', fips: '21075' }, { name: 'Obion County', state: 'TN', fips: '47131' }] };
  const m = buildLmaMetrics(raw, lma);
  assert.equal(m['lma.labor_force'].preliminary, true);
  assert.equal(m['lma.unemployed'].preliminary, true);
  assert.equal(m['lma.unemployment_rate'].preliminary, true);
});

test('C8 (L1): buildCensusMetrics links source_url to the readable Census ACS page, not the JSON API', () => {
  const baseMeta = {
    B01003_001E: { label: 'Estimate!!Total', concept: 'Total Population' },
    B01002_001E: { label: 'Estimate!!Median age --!!Total:' },
    B19013_001E: { label: 'Estimate!!Median household income in the past 12 months (in 2024 inflation-adjusted dollars)' },
    B19301_001E: { label: 'Estimate!!Per capita income in the past 12 months (in 2024 inflation-adjusted dollars)' },
    B25077_001E: { label: 'Estimate!!Median value (dollars)' },
    B17001_001E: { label: 'Estimate!!Total:', concept: 'Poverty Status in the Past 12 Months by Sex by Age' },
    B17001_002E: { label: 'Estimate!!Total:!!Income in the past 12 months below poverty level:' },
  };
  const p = 'Estimate!!Percent!!AGE BY EDUCATIONAL ATTAINMENT!!Population 25 years and over!!';
  const subjMeta = {
    S1501_C02_014E: { label: `${p}High school graduate or higher` },
    S1501_C02_015E: { label: `${p}Bachelor's degree or higher` },
  };
  const vars = resolveCensusVars(baseMeta, subjMeta);
  const baseRows = [
    ['NAME', 'B01003_001E', 'B01002_001E', 'B19013_001E', 'B19301_001E', 'B25077_001E', 'B17001_001E', 'B17001_002E', 'state', 'county'],
    ['Fulton County, Kentucky', '6409', '40.9', '38217', '21434', '79100', '1000', '226', '21', '075'],
    ['Hickman County, Kentucky', '4439', '45.2', '60867', '32313', '115700', '1000', '205', '21', '105'],
  ];
  const subjRows = [
    ['NAME', 'S1501_C02_014E', 'S1501_C02_015E', 'state', 'county'],
    ['Fulton County, Kentucky', '85.9', '16.1', '21', '075'],
    ['Hickman County, Kentucky', '85.6', '15.1', '21', '105'],
  ];
  const m = buildCensusMetrics(2024, vars, baseRows, subjRows);
  for (const [k, metric] of Object.entries(m)) {
    assert.equal(metric.source_url, 'https://www.census.gov/programs-surveys/acs', `${k} pointed to ${metric.source_url}`);
  }
});

// ---------------------------------------------------------------- Stage 3A unit tests

test('3A config: validateConfig rejects every class of bad configuration with clear field and problem messages', () => {
  const sampleCfg = JSON.parse(readFileSync(path.join(ROOT, 'builds', 'sample', 'config.json'), 'utf8'));
  assert.deepEqual(validateConfig(sampleCfg), []);
  assert.ok(loadConfig(EDP_BUILD_DIR).config, 'Live EDP build config must be valid');

  const cases = [
    ['non-object', null, /config: must be a JSON object/],
    ['bad id', { ...sampleCfg, id: 'Bad Space!' }, /id:/],
    ['non-https site_url', { ...sampleCfg, site_url: 'http://example.org/' }, /site_url: must be a valid https:\/\//],
    ['empty counties', { ...sampleCfg, counties: [] }, /counties: must be a non-empty array/],
    ['3-digit county FIPS (N3)', { ...sampleCfg, counties: [{ key: 'a', name: 'A', state: 'KY', fips: '075' }] }, /counties\[0\]\.fips: must be a 5-digit/],
    ['duplicate county FIPS', { ...sampleCfg, counties: [{ key: 'a', name: 'A', state: 'KY', fips: '21075' }, { key: 'b', name: 'B', state: 'KY', fips: '21075' }] }, /duplicate county FIPS/],
    ['bad state code', { ...sampleCfg, counties: [{ key: 'a', name: 'A', state: 'Kentucky', fips: '21075' }] }, /counties\[0\]\.state: must be a 2-letter/],
    ['no sources enabled', { ...sampleCfg, sources: { bls_laus: false, census_acs: false, ccd_schools: false } }, /at least one data source/],
    ['unknown source', { ...sampleCfg, sources: { bls_laus: true, mystery: true } }, /sources\.mystery: unknown data source/],
    ['missing school districts when enabled', { ...sampleCfg, school_districts: [] }, /school_districts: must be a non-empty array/],
    ['bad school leaid', { ...sampleCfg, school_districts: [{ key: 'd1', name: 'D1', county: 'River', state: 'XX', state_fips: '99', leaid: '123' }] }, /school_districts\[0\]\.leaid: must be a 7-digit/],
    ['unknown section', { ...sampleCfg, sections: ['workforce', 'bogus'] }, /sections\[1\]: unknown section/],
    ['missing page heading', { ...sampleCfg, page: { ...sampleCfg.page, heading: '' } }, /page\.heading: must be a non-empty string/],
    ['non-https back_link', { ...sampleCfg, page: { ...sampleCfg.page, back_link: { label: 'Home', url: 'javascript:alert(1)' } } }, /page\.back_link\.url: must be a valid https:\/\//],
    ['bad hex color', { ...sampleCfg, theme: { accent: 'red' } }, /theme\.accent: must be a hex color/],
    ['asset path traversal', { ...sampleCfg, header: { enabled: true, logo: { src: '../secret.svg', alt: 'Logo' } } }, /header\.logo\.src: must stay inside/],
    ['invalid validation range', { ...sampleCfg, validation: { population_min: 1000, population_max: 500 } }, /validation\.population_min: must be less than/],
    ['attempt to hide sources', { ...sampleCfg, hide_sources: true }, /cannot be hidden/],
    ['attempt to disable stale marks', { ...sampleCfg, show_stale: false }, /cannot be hidden/],
  ];
  for (const [label, cfg, pattern] of cases) {
    const errs = validateConfig(cfg);
    assert.ok(errs.length > 0, `Expected error for ${label}`);
    assert.ok(errs.some((e) => pattern.test(e)), `${label}: expected ${pattern}, got ${JSON.stringify(errs)}`);
  }

  // Missing referenced asset file on disk
  const missingLogoErrs = validateConfig(
    { ...sampleCfg, header: { enabled: true, logo: { src: 'assets/missing.svg', alt: 'Logo' } } },
    { buildDir: path.join(ROOT, 'builds', 'sample') },
  );
  assert.ok(missingLogoErrs.some((e) => /does not exist/.test(e)));
});

test('3A keys: runRefresh requires API keys only for sources enabled in config', async () => {
  const sampleCfg = JSON.parse(readFileSync(path.join(ROOT, 'builds', 'sample', 'config.json'), 'utf8'));
  const dir = mkdtempSync(path.join(os.tmpdir(), 'twky-keys-'));
  try {
    // 1. Schools-only build succeeds with ZERO API keys
    const schoolsOnly = {
      ...sampleCfg,
      sources: { bls_laus: false, census_acs: false, ccd_schools: true },
      sections: ['schools'],
    };
    const rSchools = await runRefresh({
      config: schoolsOnly,
      dataFile: path.join(dir, 'schools.json'),
      env: {},
      now: new Date('2026-12-30T12:00:00Z'),
      fetchers: {
        schools: async () => ({
          ...buildSchoolMetrics('river_valley', { year: 2024, enrollment: 1540, teachers_total_fte: 110 }),
          ...buildSchoolMetrics('meadow_unified', { year: 2024, enrollment: 1120, teachers_total_fte: 80 }),
        }),
      },
      log: () => {},
      error: () => {},
    });
    assert.equal(rSchools.exitCode, 0, 'Schools-only build must not require BLS or Census API keys');

    // 2. BLS-only build requires BLS_API_KEY and NOT CENSUS_API_KEY
    const blsOnly = {
      ...sampleCfg,
      sources: { bls_laus: true, census_acs: false, ccd_schools: false },
      sections: ['workforce', 'history'],
      school_districts: [],
    };
    const rBlsMissing = await runRefresh({
      config: blsOnly,
      dataFile: path.join(dir, 'bls.json'),
      env: { CENSUS_API_KEY: 'unused' },
      log: () => {},
      error: () => {},
    });
    assert.equal(rBlsMissing.exitCode, 1);

    const rBlsOk = await runRefresh({
      config: blsOnly,
      dataFile: path.join(dir, 'bls-ok.json'),
      env: { BLS_API_KEY: 'SYNTHETIC_BLS_ONLY' },
      now: new Date('2026-12-30T12:00:00Z'),
      fetchers: {
        bls: async () => ({
          'river.labor_force': { value: 6000, unit: 'persons', period: '2026-10', period_type: 'month', source: 'S', source_url: 'https://www.bls.gov/lau/', stale: false, dataset: 'bls' },
          'river.employed': { value: 5730, unit: 'persons', period: '2026-10', period_type: 'month', source: 'S', source_url: 'https://www.bls.gov/lau/', stale: false, dataset: 'bls' },
          'river.unemployed': { value: 270, unit: 'persons', period: '2026-10', period_type: 'month', source: 'S', source_url: 'https://www.bls.gov/lau/', stale: false, dataset: 'bls' },
          'river.unemployment_rate': { value: 4.5, unit: 'percent', period: '2026-10', period_type: 'month', source: 'S', source_url: 'https://www.bls.gov/lau/', stale: false, dataset: 'bls' },
        }),
      },
      log: () => {},
      error: () => {},
    });
    assert.equal(rBlsOk.exitCode, 0, 'BLS-only build must succeed without CENSUS_API_KEY');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('3A N3: Census groups requests by state and identifies counties by full 5-digit FIPS (KY 21075 vs TN 47075)', async () => {
  // Synthetic multi-state counties sharing the exact same 3-digit county code (075)
  const counties = [
    { key: 'ky_075', name: 'Synthetic KY County', state: 'KY', fips: '21075' },
    { key: 'tn_075', name: 'Synthetic TN County', state: 'TN', fips: '47075' },
  ];
  const grouped = groupCountiesByState(counties);
  assert.deepEqual([...grouped.keys()].sort(), ['21', '47']);

  const origFetch = globalThis.fetch;
  const requestedUrls = [];
  const p = 'Estimate!!Percent!!AGE BY EDUCATIONAL ATTAINMENT!!Population 25 years and over!!';
  globalThis.fetch = async (url) => {
    const u = String(url);
    requestedUrls.push(u);
    if (u.endsWith('/data.json')) {
      return new Response(JSON.stringify({
        dataset: [
          { c_dataset: ['acs', 'acs5'], c_vintage: 2024 },
          { c_dataset: ['acs', 'acs5', 'subject'], c_vintage: 2024 },
        ],
      }), { status: 200 });
    }
    if (u.endsWith('/acs5/variables.json')) {
      return new Response(JSON.stringify({
        variables: {
          B01003_001E: { label: 'Estimate!!Total', concept: 'Total Population' },
          B01002_001E: { label: 'Estimate!!Median age --!!Total:' },
          B19013_001E: { label: 'Estimate!!Median household income in the past 12 months' },
          B19301_001E: { label: 'Estimate!!Per capita income in the past 12 months' },
          B25077_001E: { label: 'Estimate!!Median value (dollars)' },
          B17001_001E: { label: 'Estimate!!Total:', concept: 'Poverty Status in the Past 12 Months by Sex by Age' },
          B17001_002E: { label: 'Estimate!!Total:!!Income in the past 12 months below poverty level:' },
        },
      }), { status: 200 });
    }
    if (u.endsWith('/acs5/subject/variables.json')) {
      return new Response(JSON.stringify({
        variables: {
          S1501_C02_014E: { label: `${p}High school graduate or higher` },
          S1501_C02_015E: { label: `${p}Bachelor's degree or higher` },
        },
      }), { status: 200 });
    }
    if (u.includes('/acs5/subject?')) {
      const isKy = u.includes('in=state:21');
      return new Response(JSON.stringify([
        ['NAME', 'S1501_C02_014E', 'S1501_C02_015E', 'state', 'county'],
        isKy ? ['Synthetic KY', '84.0', '16.0', '21', '075'] : ['Synthetic TN', '91.0', '28.0', '47', '075'],
      ]), { status: 200 });
    }
    if (u.includes('/acs5?')) {
      const isKy = u.includes('in=state:21');
      return new Response(JSON.stringify([
        ['NAME', 'B01003_001E', 'B01002_001E', 'B19013_001E', 'B19301_001E', 'B25077_001E', 'B17001_001E', 'B17001_002E', 'state', 'county'],
        isKy ? ['Synthetic KY', '6111', '41.0', '40000', '22000', '80000', '1000', '200', '21', '075']
             : ['Synthetic TN', '28999', '37.5', '72000', '35000', '210000', '1000', '110', '47', '075'],
      ]), { status: 200 });
    }
    throw new Error(`Unexpected URL: ${u}`);
  };

  try {
    const m = await fetchCensus('SYNTHETIC_CENSUS_KEY', counties);
    assert.equal(m['ky_075.population'].value, 6111, 'KY 21075 must keep its own population');
    assert.equal(m['tn_075.population'].value, 28999, 'TN 47075 must keep its own population');
    assert.equal(m['ky_075.pct_bachelors_or_higher'].value, 16.0);
    assert.equal(m['tn_075.pct_bachelors_or_higher'].value, 28.0);
    assert.equal(m['ky_075.population'].period_type, 'year_range');
    assert.ok(requestedUrls.some((u) => u.includes('for=county:075&in=state:21')));
    assert.ok(requestedUrls.some((u) => u.includes('for=county:075&in=state:47')));
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('3A N3: Schools adapter groups requests by state_fips across multiple states', async () => {
  const districts = [
    { key: 'ky_d', name: 'Synthetic KY Schools', county: 'A', state: 'KY', state_fips: '21', leaid: '2100001' },
    { key: 'tn_d', name: 'Synthetic TN Schools', county: 'B', state: 'TN', state_fips: '47', leaid: '4700001' },
  ];
  assert.deepEqual([...groupDistrictsByState(districts).keys()].sort(), ['21', '47']);
  const origFetch = globalThis.fetch;
  const urls = [];
  globalThis.fetch = async (url) => {
    const u = String(url);
    urls.push(u);
    if (u.includes('?fips=21')) {
      return new Response(JSON.stringify({ results: [{ year: 2024, leaid: '2100001', enrollment: 500, teachers_total_fte: 40 }] }), { status: 200 });
    }
    if (u.includes('?fips=47')) {
      return new Response(JSON.stringify({ results: [{ year: 2024, leaid: '4700001', enrollment: 1200, teachers_total_fte: 80 }] }), { status: 200 });
    }
    return new Response(JSON.stringify({ results: [] }), { status: 200 });
  };
  try {
    const m = await _fetchSchools(districts, 2024, { timeoutMs: 2000, totalBudgetMs: 5000, retries: 0 });
    assert.equal(urls.length, 2, 'Expected exactly one request per state');
    assert.equal(m['schools.ky_d.enrollment'].value, 500);
    assert.equal(m['schools.tn_d.enrollment'].value, 1200);
    assert.equal(m['schools.ky_d.enrollment'].period_type, 'school_year');
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('3A period_type: parsePeriod and sanityCheck use explicit period_type instead of guessing', () => {
  assert.equal(parsePeriod('2011-12', { periodType: 'school_year' })?.type, 'school_year');
  assert.equal(parsePeriod('2011-12', { periodType: 'month' })?.type, 'month');
  assert.equal(comparePeriods('2011-12', '2011-12', { periodTypeA: 'school_year', periodTypeB: 'month' }), null);
  assert.equal(parsePeriod('2024-26', { periodType: 'school_year' }), null);
  assert.equal(parsePeriod('2024', { periodType: 'month' }), null);

  const badType = {
    'river.population': {
      value: 10000, unit: 'persons', period: '2020-2024', period_type: 'bogus',
      source: 'S', source_url: 'https://www.census.gov/programs-surveys/acs', stale: false, dataset: 'census',
    },
  };
  assert.ok(sanityCheck(badType, {}, { countyKeys: ['river'] }).some((p) => /invalid period_type/.test(p)));
});

test('3A builder: failed build (bad config or missing data) throws and leaves outDir absent/untouched', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'twky-buildfail-'));
  try {
    const badBuild = path.join(dir, 'bad-build');
    mkdirSync(badBuild);
    writeFileSync(path.join(badBuild, 'config.json'), JSON.stringify({ id: 'bad', counties: [] }));
    const outDir = path.join(dir, '_site');
    assert.throws(() => buildSite({ buildDir: badBuild, outDir }), /counties: must be a non-empty array/);
    assert.equal(existsSync(outDir), false, 'Failed build must not leave partial _site/');

    // Missing data.json also fails cleanly without touching existing outDir
    const noDataBuild = path.join(dir, 'nodata');
    mkdirSync(noDataBuild);
    writeFileSync(path.join(noDataBuild, 'config.json'), readFileSync(path.join(ROOT, 'builds', 'sample', 'config.json')));
    assert.throws(() => buildSite({ buildDir: noDataBuild, outDir }), /Data file not found/);
    assert.equal(existsSync(outDir), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('3A workflows: pages.yml build step runs locally in a separate clone and publishes only EDP site + /data/data.json', () => {
  const pagesYml = readFileSync(new URL('../.github/workflows/pages.yml', import.meta.url), 'utf8');
  const buildMatch = pagesYml.match(/- name: Build site\s*\n\s*run:\s*(.+)/);
  assert.ok(buildMatch, 'Expected Build site step in pages.yml');
  const dir = mkdtempSync(path.join(os.tmpdir(), 'twky-pages-step-'));
  try {
    // Run the exact pages.yml build command inside a clean working copy (independent job workspace)
    execFileSync('git', ['clone', '--quiet', ROOT, dir], { stdio: 'pipe' });
    execFileSync('bash', ['-euo', 'pipefail', '-c', buildMatch[1].trim()], { cwd: dir, stdio: 'pipe' });
    const siteDir = path.join(dir, '_site');
    assert.ok(existsSync(path.join(siteDir, 'index.html')));
    assert.ok(existsSync(path.join(siteDir, 'sw.js')));
    assert.ok(existsSync(path.join(siteDir, 'data', 'data.json')));
    assert.ok(!existsSync(path.join(siteDir, 'data', 'sites.json')), 'sites.json must not be published');
    assert.ok(!readFileSync(path.join(siteDir, 'index.html'), 'utf8').includes('Sample data'), 'Sample build must not be published');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('S1: refresh.yml fetch step accepts only exit codes 0 and 2 (rejects 1, 134, 137) and guards commit step', () => {
  const yml = readFileSync(new URL('../.github/workflows/refresh.yml', import.meta.url), 'utf8');
  const fetchStart = yml.indexOf('- name: Fetch federal data');
  const commitStart = yml.indexOf('- name: Commit updated data');
  assert.ok(fetchStart > 0 && commitStart > fetchStart);
  const fetchBlock = yml.slice(fetchStart, commitStart);
  const commitBlock = yml.slice(commitStart, yml.indexOf('- name: Scrub refresh log'));
  const runMatch = fetchBlock.match(/run:\s*\|\n([\s\S]+)$/);
  assert.ok(runMatch, 'Expected multiline run block in Fetch federal data step');
  const script = runMatch[1].replace(/^ {10}/gm, '');

  const dir = mkdtempSync(path.join(os.tmpdir(), 'twky-s1-'));
  try {
    const binDir = path.join(dir, 'bin');
    mkdirSync(binDir);
    writeFileSync(path.join(binDir, 'node'), '#!/usr/bin/env bash\nexit "${FAKE_EXIT:-0}"\n', { mode: 0o755 });
    const outFile = path.join(dir, 'gh-out.txt');
    for (const [code, expectPass] of [[0, true], [2, true], [1, false], [134, false], [137, false]]) {
      writeFileSync(outFile, '');
      const res = spawnSync('bash', ['-euo', 'pipefail', '-c', script], {
        cwd: dir,
        encoding: 'utf8',
        env: {
          PATH: `${binDir}:${process.env.PATH}`,
          GITHUB_OUTPUT: outFile,
          FAKE_EXIT: String(code),
        },
      });
      if (expectPass) {
        assert.equal(res.status, 0, `Exit code ${code} must be accepted by fetch step (got status ${res.status})`);
      } else {
        assert.notEqual(res.status, 0, `Exit code ${code} must fail fetch step, not pass!`);
      }
      assert.match(readFileSync(outFile, 'utf8'), new RegExp(`code=${code}\\b`));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  assert.match(commitBlock, /if:\s*steps\.fetch\.outcome\s*==\s*'success'/, 'Commit step must require steps.fetch.outcome == success');
});

test('S2: resolveCensusVars enforces exact anchored label and concept checks for all 9 Census variables', () => {
  const validBase = {
    B01003_001E: { label: 'Estimate!!Total', concept: 'Total Population' },
    B01002_001E: { label: 'Estimate!!Median age --!!Total:' },
    B19013_001E: { label: 'Estimate!!Median household income in the past 12 months (in 2024 inflation-adjusted dollars)' },
    B19301_001E: { label: 'Estimate!!Per capita income in the past 12 months (in 2024 inflation-adjusted dollars)' },
    B25077_001E: { label: 'Estimate!!Median value (dollars)' },
    B17001_001E: { label: 'Estimate!!Total:', concept: 'Poverty Status in the Past 12 Months by Sex by Age' },
    B17001_002E: { label: 'Estimate!!Total:!!Income in the past 12 months below poverty level:' },
  };
  const p = 'Estimate!!Percent!!AGE BY EDUCATIONAL ATTAINMENT!!Population 25 years and over!!';
  const validSubj = {
    S1501_C02_014E: { label: `${p}High school graduate or higher` },
    S1501_C02_015E: { label: `${p}Bachelor's degree or higher` },
  };
  assert.ok(resolveCensusVars(validBase, validSubj));

  // Every single variable's label or concept mutation must be rejected
  const baseMutations = [
    ['B01003_001E label suffix', { B01003_001E: { label: 'Estimate!!Total!!Male', concept: 'Total Population' } }],
    ['B01003_001E concept drift', { B01003_001E: { label: 'Estimate!!Total', concept: 'Total Population in Households' } }],
    ['B01002_001E label prefix', { B01002_001E: { label: 'Margin of Error!!Median age --!!Total:' } }],
    ['B01002_001E label suffix', { B01002_001E: { label: 'Estimate!!Median age --!!Total:!!Male' } }],
    ['B19013_001E label prefix', { B19013_001E: { label: 'Aggregate change in Median household income' } }],
    ['B19301_001E label prefix', { B19301_001E: { label: 'Aggregate change in Per capita income' } }],
    ['B25077_001E label suffix', { B25077_001E: { label: 'Estimate!!Median value (dollars)!!Lower quartile' } }],
    ['B17001_001E concept drift', { B17001_001E: { label: 'Estimate!!Total:', concept: 'Poverty Status of Families' } }],
    ['B17001_002E label suffix', { B17001_002E: { label: 'Estimate!!Total:!!Income in the past 12 months below poverty level:!!Male:' } }],
  ];
  for (const [label, patch] of baseMutations) {
    assert.throws(
      () => resolveCensusVars({ ...validBase, ...patch }, validSubj),
      /Census:/,
      `Expected resolveCensusVars to reject mutated ${label}`,
    );
  }

  assert.throws(
    () => resolveCensusVars(validBase, { ...validSubj, S1501_C02_014E: { label: `${p}High school graduate or higher!!Male` } }),
    /Census:/,
    'Expected resolveCensusVars to reject mutated pct_hs_or_higher',
  );
  assert.throws(
    () => resolveCensusVars(validBase, { ...validSubj, S1501_C02_015E: { label: `${p}Bachelor's degree or higher!!Male` } }),
    /Census:/,
    'Expected resolveCensusVars to reject mutated pct_bachelors_or_higher',
  );
});

test('S4: validateConfig rejects shared/reserved keys, unknown settings at every level, state/FIPS mismatches, section/source mismatches, dangling anchors, unsafe file paths, and unsafe font weight', () => {
  const sampleCfg = JSON.parse(readFileSync(path.join(ROOT, 'builds', 'sample', 'config.json'), 'utf8'));
  const edpRaw = JSON.parse(readFileSync(new URL('./fixtures/config-2026-12-30.json', import.meta.url), 'utf8'));
  assert.deepEqual(validateConfig(sampleCfg), []);
  assert.deepEqual(validateConfig(edpRaw), []);

  const cases = [
    ['county/comparison shared key', {
      ...sampleCfg,
      counties: [{ key: 'us', name: 'Union County', short_name: 'Union Co.', state: 'XX', fips: '99001' }],
    }, /comparisons\[1\]\.key.*collides|shared|duplicate/i],
    ['reserved county key schools', {
      ...sampleCfg,
      counties: [{ key: 'schools', name: 'Schools County', state: 'XX', fips: '99001' }],
    }, /counties\[0\]\.key:.*reserved/i],
    ['reserved county key lma', {
      ...sampleCfg,
      counties: [{ key: 'lma', name: 'LMA County', state: 'XX', fips: '99001' }],
    }, /counties\[0\]\.key:.*reserved/i],
    ['reserved comparison key lma', {
      ...sampleCfg,
      comparisons: [{ key: 'lma', name: 'LMA', series: 'SAMPLE_X' }],
    }, /comparisons\[0\]\.key:.*reserved/i],
    ['misspelled top-level key comparisions', {
      ...sampleCfg,
      comparisions: [],
    }, /comparisions: unknown/i],
    ['unknown nested key in page', {
      ...sampleCfg,
      page: { ...sampleCfg.page, subtitel: 'typo' },
    }, /page\.subtitel: unknown/i],
    ['unknown nested key in county', {
      ...sampleCfg,
      counties: [{ ...sampleCfg.counties[0], extra_field: 1 }],
    }, /counties\[0\]\.extra_field: unknown/i],
    ['unknown nested key in theme', {
      ...sampleCfg,
      theme: { accent: '#112233', bad_color_key: '#000000' },
    }, /theme\.bad_color_key: unknown/i],
    ['unknown nested key in comparison', {
      ...sampleCfg,
      comparisons: [{ ...sampleCfg.comparisons[0], bogus: true }],
    }, /comparisons\[0\]\.bogus: unknown/i],
    ['unknown nested key in school_district', {
      ...sampleCfg,
      school_districts: [{ ...sampleCfg.school_districts[0], bogus: true }],
    }, /school_districts\[0\]\.bogus: unknown/i],
    ['unknown nested key in files', {
      ...sampleCfg,
      files: { data: 'data/data.json', extra: 'x.json' },
    }, /files\.extra: unknown/i],
    ['unknown nested key in header', {
      ...sampleCfg,
      header: { enabled: false, extra: 1 },
    }, /header\.extra: unknown/i],
    ['unknown nested key in contact', {
      ...sampleCfg,
      contact: { email: 'a@example.org', fax: '555-0100' },
    }, /contact\.fax: unknown/i],
    ['school district state_fips 47 with KY leaid 2102100', {
      ...edpRaw,
      school_districts: [{ key: 'd1', name: 'District 1', county: 'Test', state: 'TN', state_fips: '47', leaid: '2102100' }],
    }, /school_districts\[0\]\.leaid.*state_fips/i],
    ['school district state TN with state_fips 21', {
      ...edpRaw,
      school_districts: [{ key: 'd1', name: 'District 1', county: 'Test', state: 'TN', state_fips: '21', leaid: '2102100' }],
    }, /school_districts\[0\]\.state_fips.*state "TN"/i],
    ['county state TN with KY FIPS 21075', {
      ...edpRaw,
      counties: [{ key: 'c1', name: 'Test County', state: 'TN', fips: '21075' }],
    }, /counties\[0\]\.fips.*state "TN"/i],
    ['schools section shown while ccd_schools source is off', {
      ...sampleCfg,
      sources: { bls_laus: true, census_acs: true, ccd_schools: false },
      sections: ['workforce', 'history', 'demographics', 'schools'],
    }, /sections.*schools.*sources\.ccd_schools/i],
    ['demographics section shown while census_acs source is off', {
      ...sampleCfg,
      sources: { bls_laus: true, census_acs: false, ccd_schools: true },
      sections: ['workforce', 'demographics'],
    }, /sections.*demographics.*sources\.census_acs/i],
    ['header Contact button to #contact with no contact section', {
      ...sampleCfg,
      header: { enabled: true, action: { label: 'Contact us', href: '#contact' } },
      sections: ['workforce', 'history', 'demographics', 'schools'],
    }, /header\.action\.href.*#contact/i],
    ['header Contact button to #contact when contact section listed without contact block', {
      ...sampleCfg,
      header: { enabled: true, action: { label: 'Contact us', href: '#contact' } },
      sections: ['workforce', 'contact'],
    }, /header\.action\.href.*#contact/i],
    ['files.data escaping build folder', {
      ...sampleCfg,
      files: { data: '../../etc/passwd' },
    }, /files\.data: must stay inside/i],
    ['files.overrides absolute path', {
      ...sampleCfg,
      files: { overrides: '/etc/passwd' },
    }, /files\.overrides: must stay inside/i],
    ['theme.heading_font.weight CSS injection', {
      ...sampleCfg,
      theme: {
        heading_font: { family: 'Custom', file: 'assets/font.woff2', weight: '400; } body { display: none' },
      },
    }, /theme\.heading_font\.weight/i],
    ['comparisons dash injection', {
      ...sampleCfg,
      comparisons: [{ key: 'st', name: 'State', series: 'S1', dash: '6 4" onclick="alert(1)' }],
    }, /comparisons\[0\]\.dash/i],
  ];

  for (const [label, cfg, pattern] of cases) {
    const errs = validateConfig(cfg);
    assert.ok(errs.length > 0, `S4 (${label}): expected validation failure, got none`);
    assert.ok(errs.some((e) => pattern.test(e)), `S4 (${label}): expected ${pattern}, got ${JSON.stringify(errs)}`);
  }
});

test('S6: buildSite refuses unsafe or foreign non-empty output folders and leaves them untouched, while allowing repeat builds', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'twky-s6-'));
  try {
    // Throwaway project layout inside os.tmpdir() — never touches any real project folder.
    const projDir = path.join(dir, 'fake-project');
    const sampleCopy = path.join(projDir, 'builds', 'sample');
    mkdirSync(path.join(projDir, 'base'), { recursive: true });
    mkdirSync(path.join(projDir, '.git'), { recursive: true });
    mkdirSync(path.join(projDir, 'builds'), { recursive: true });
    cpSync(path.join(ROOT, 'builds', 'sample'), sampleCopy, { recursive: true });
    writeFileSync(path.join(projDir, 'keep.txt'), 'do-not-delete');
    writeFileSync(path.join(projDir, 'base', 'sentinel.txt'), 'base-intact');
    writeFileSync(path.join(projDir, '.git', 'HEAD'), 'ref: refs/heads/main\n');

    // 1. Existing non-empty folder containing an unrelated file -> MUST refuse and leave file intact.
    const foreignDir = path.join(dir, 'foreign-out');
    mkdirSync(foreignDir, { recursive: true });
    const keepFile = path.join(foreignDir, 'keep.txt');
    writeFileSync(keepFile, 'unrelated-user-file');
    assert.throws(
      () => buildSite({ buildDir: sampleCopy, outDir: foreignDir }),
      /refusing|not created by buildSite|unsafe/i,
      'Must refuse non-empty folder not created by buildSite',
    );
    assert.equal(readFileSync(keepFile, 'utf8'), 'unrelated-user-file', 'Unrelated file must remain untouched');

    // 2. Folder containing the build (throwaway project root, builds/, build dir itself, or inside build dir) -> MUST refuse.
    for (const unsafeOut of [projDir, path.join(projDir, 'builds'), sampleCopy, path.join(sampleCopy, 'nested-out')]) {
      assert.throws(
        () => buildSite({ buildDir: sampleCopy, outDir: unsafeOut }),
        /refusing|unsafe|build/i,
        `Must refuse unsafe output folder ${unsafeOut}`,
      );
    }
    assert.equal(readFileSync(path.join(projDir, 'keep.txt'), 'utf8'), 'do-not-delete');
    assert.equal(readFileSync(path.join(projDir, 'base', 'sentinel.txt'), 'utf8'), 'base-intact');
    assert.equal(existsSync(path.join(sampleCopy, 'config.json')), true);

    // 3. Normal first build + repeat build into a throwaway _site folder -> MUST succeed.
    const siteOut = path.join(projDir, '_site');
    const first = buildSite({ buildDir: sampleCopy, outDir: siteOut });
    assert.ok(first.files.includes('index.html'));
    const second = buildSite({ buildDir: sampleCopy, outDir: siteOut });
    assert.equal(second.version, first.version, 'Repeat build into builder-created folder must succeed');

    // 4. Empty existing throwaway folder -> MUST succeed.
    const emptyOut = path.join(dir, 'empty-out');
    mkdirSync(emptyOut);
    const third = buildSite({ buildDir: sampleCopy, outDir: emptyOut });
    assert.ok(third.files.includes('index.html'));

    // 5. Foreign file dropped into a previously built output folder -> MUST refuse and preserve it.
    const dropped = path.join(siteOut, 'user-notes.txt');
    writeFileSync(dropped, 'important-notes');
    assert.throws(
      () => buildSite({ buildDir: sampleCopy, outDir: siteOut }),
      /refusing|unrecognized|not created by buildSite/i,
      'Must refuse when an unrecognized file was added to output folder',
    );
    assert.equal(readFileSync(dropped, 'utf8'), 'important-notes', 'Foreign file added to _site must remain untouched');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('3B config: rejects wrong value types in wording fields (e.g. object for cta.lead) and validates embed settings', () => {
  const sampleCfg = JSON.parse(readFileSync(path.join(ROOT, 'builds', 'sample', 'config.json'), 'utf8'));
  const edpRaw = JSON.parse(readFileSync(new URL('./fixtures/config-2026-12-30.json', import.meta.url), 'utf8'));
  assert.deepEqual(validateConfig(sampleCfg), []);
  assert.deepEqual(validateConfig(edpRaw), []);

  const cases = [
    ['object for cta.lead', { ...sampleCfg, cta: { lead: { text: 'bad' } } }, /cta\.lead:.*string/i],
    ['number for cta.body', { ...sampleCfg, cta: { body: 42 } }, /cta\.body:.*string/i],
    ['array for cta.aria_label', { ...sampleCfg, cta: { aria_label: ['a'] } }, /cta\.aria_label:.*string/i],
    ['object for cta.phone', { ...sampleCfg, cta: { phone: {} } }, /cta\.phone:.*string/i],
    ['object for contact.intro', { ...sampleCfg, contact: { intro: { x: 1 } } }, /contact\.intro:.*string/i],
    ['boolean for contact.phone', { ...sampleCfg, contact: { phone: true } }, /contact\.phone:.*string/i],
    ['array for contact.web_label', { ...sampleCfg, contact: { web_label: ['site'] } }, /contact\.web_label:.*string/i],
    ['object for page.app_name', { ...sampleCfg, page: { ...sampleCfg.page, app_name: {} } }, /page\.app_name:.*string/i],
    ['object for disabled header.logo.alt', { ...sampleCfg, header: { enabled: false, logo: { alt: {} } } }, /header\.logo\.alt:.*string/i],
    ['unknown embed setting', { ...sampleCfg, embed: { header: false, bogus: true } }, /embed\.bogus: unknown/i],
    ['non-boolean embed.header', { ...sampleCfg, embed: { header: 'yes' } }, /embed\.header: must be true or false/i],
    ['embed.header true while header.enabled false', { ...sampleCfg, embed: { header: true } }, /embed\.header: requires header\.enabled/i],
    ['embed.contact true without contact section', { ...sampleCfg, embed: { contact: true } }, /embed\.contact: requires the "contact" section/i],
    ['embed.header true with #contact while embed.contact false', { ...edpRaw, embed: { header: true, contact: false } }, /embed\.header:.*#contact.*embed\.contact/i],
  ];
  for (const [label, cfg, pattern] of cases) {
    const errs = validateConfig(cfg);
    assert.ok(errs.length > 0, `3B config (${label}): expected error`);
    assert.ok(errs.some((e) => pattern.test(e)), `3B config (${label}): expected ${pattern}, got ${JSON.stringify(errs)}`);
  }

  // Valid embed opt-in passes
  assert.deepEqual(validateConfig({ ...edpRaw, embed: { header: true, contact: true } }), []);
  assert.deepEqual(validateConfig({ ...edpRaw, embed: { header: false, contact: false } }), []);
});

test('3C QCEW: parses recorded 2026 Q2 Fulton/Hickman totals & private supersectors, marks disclosure_code N as undisclosed (never 0), handles 404/January/500/timeout/truncation/bad-column/older/extreme', async () => {
  const fultonCsv = readFileSync(new URL('./fixtures/qcew-21075-2026q2-recorded.csv', import.meta.url), 'utf8');
  const hickmanCsv = readFileSync(new URL('./fixtures/qcew-21105-2026q2-recorded.csv', import.meta.url), 'utf8');
  const counties = [
    { key: 'fulton', name: 'Fulton County', state: 'KY', fips: '21075' },
    { key: 'hickman', name: 'Hickman County', state: 'KY', fips: '21105' },
  ];

  // 1. Exact recorded 2026 Q2 totals & suppressed private rows
  const fM = parseQcewCsv(fultonCsv, counties[0], 2026, 2);
  const hM = parseQcewCsv(hickmanCsv, counties[1], 2026, 2);
  const all = { ...fM, ...hM };

  assert.equal(all['fulton.qcew_establishments'].value, 210);
  assert.equal(all['fulton.qcew_jobs'].value, 2284);
  assert.equal(all['fulton.qcew_avg_weekly_wage'].value, 895);
  assert.equal(all['fulton.qcew_jobs'].period, '2026-Q2');
  assert.equal(all['fulton.qcew_jobs'].period_type, 'quarter');
  assert.equal(all['hickman.qcew_establishments'].value, 112);
  assert.equal(all['hickman.qcew_jobs'].value, 948);
  assert.equal(all['hickman.qcew_avg_weekly_wage'].value, 862);

  // Suppressed private rows (disclosure_code='N') MUST be null + disclosed:false, NEVER 0
  assert.equal(all['fulton.qcew_ind.1022.jobs'].value, null);
  assert.equal(all['fulton.qcew_ind.1022.jobs'].disclosed, false);
  assert.equal(all['fulton.qcew_ind.1022.avg_weekly_wage'].value, null);
  assert.equal(all['fulton.qcew_ind.1022.avg_weekly_wage'].disclosed, false);
  assert.equal(all['fulton.qcew_ind.1022.jobs'].ownership, 'Private');
  assert.equal(all['hickman.qcew_ind.1013.jobs'].value, null);
  assert.equal(all['hickman.qcew_ind.1013.jobs'].disclosed, false);
  // Disclosed private row example
  assert.equal(all['fulton.qcew_ind.1013.jobs'].value, 583);
  assert.equal(all['fulton.qcew_ind.1013.avg_weekly_wage'].value, 1247);

  // Sanity check passes on recorded data (including suppressed rows)
  assert.deepEqual(sanityCheck(all, {}, { countyKeys: ['fulton', 'hickman'] }), []);

  // 2. New quarter (2026-Q3) accepted; older quarter (2026-Q1) rejected
  const q3 = Object.fromEntries(Object.entries(all).map(([k, m]) => [k, { ...m, period: '2026-Q3' }]));
  assert.deepEqual(sanityCheck(q3, all, { countyKeys: ['fulton', 'hickman'] }), []);
  const q1 = Object.fromEntries(Object.entries(all).map(([k, m]) => [k, { ...m, period: '2026-Q1' }]));
  assert.ok(sanityCheck(q1, all, { countyKeys: ['fulton', 'hickman'] }).some((p) => /older than prior period 2026-Q2/.test(p)));

  // 3. Extreme wage & big drift rejected
  const badWage = { ...all, 'fulton.qcew_avg_weekly_wage': { ...all['fulton.qcew_avg_weekly_wage'], value: 50000 } };
  assert.ok(sanityCheck(badWage, {}, { countyKeys: ['fulton', 'hickman'] }).some((p) => /weekly wage 50000 outside/.test(p)));
  const bigJump = { ...all, 'fulton.qcew_jobs': { ...all['fulton.qcew_jobs'], value: 9000 } };
  assert.ok(sanityCheck(bigJump, all, { countyKeys: ['fulton', 'hickman'] }).some((p) => /more than 50% away/.test(p)));

  // 4. Malformed inputs: missing county, missing column, empty reply, truncated row, unclosed quote
  assert.throws(() => parseQcewCsv(fultonCsv, counties[1], 2026, 2), /missing from CSV/);
  assert.throws(() => parseQcewCsv(fultonCsv.replace('"avg_wkly_wage"', '"wrong_col"'), counties[0], 2026, 2), /missing required column "avg_wkly_wage"/);
  assert.throws(() => parseQcewCsv('', counties[0], 2026, 2), /empty or header-only CSV/);
  assert.throws(() => parseQcewCsv(`${fultonCsv.split('\n')[0]}\n"21075","0","10"`, counties[0], 2026, 2), /truncated row/);
  assert.throws(() => parseQcewCsv(`${fultonCsv.split('\n')[0]}\n"21075","0","10`, counties[0], 2026, 2), /unterminated quoted field/);

  // 5. Network behaviors: January 404 fallback, 500 failure, truncated Content-Length, timeout
  const origFetch = globalThis.fetch;
  try {
    // January 2027: 2027-Q1, 2026-Q4, 2026-Q3 return 404 -> falls back cleanly to 2026-Q2
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes('/2026/2/area/21075.csv')) return new Response(fultonCsv, { status: 200 });
      if (u.includes('/2026/2/area/21105.csv')) return new Response(hickmanCsv, { status: 200 });
      return new Response('not found', { status: 404 });
    };
    const janRes = await fetchQcew(counties, { now: new Date('2027-01-05T12:00:00Z'), retries: 0 });
    assert.equal(janRes['fulton.qcew_jobs'].value, 2284);
    assert.equal(janRes['hickman.qcew_jobs'].value, 948);

    // 500 error fails QCEW cleanly
    globalThis.fetch = async () => new Response('err', { status: 500 });
    await assert.rejects(() => fetchQcew(counties, { now: new Date('2026-12-30T12:00:00Z'), retries: 0 }), /HTTP 500/);

    // Truncated Content-Length fails cleanly
    globalThis.fetch = async () => new Response('short', { status: 200, headers: { 'Content-Length': '50000' } });
    await assert.rejects(() => fetchQcew(counties, { now: new Date('2026-12-30T12:00:00Z'), retries: 0 }), /truncated download/);

    // Timeout fails cleanly
    globalThis.fetch = async (_url, opts) => new Promise((_res, rej) => {
      opts.signal.addEventListener('abort', () => rej(new Error('timeout aborted')));
    });
    await assert.rejects(() => fetchQcew(counties, { now: new Date('2026-12-30T12:00:00Z'), timeoutMs: 40, retries: 0 }), /timeout|abort/i);
  } finally {
    globalThis.fetch = origFetch;
  }

  // 6. QCEW requires zero API keys and its failure isolates as stale without blocking healthy sources
  const dir = mkdtempSync(path.join(os.tmpdir(), 'twky-qcew-'));
  try {
    const sampleCfg = JSON.parse(readFileSync(path.join(ROOT, 'builds', 'sample', 'config.json'), 'utf8'));
    const qcewOnly = {
      ...sampleCfg,
      counties,
      sources: { bls_laus: false, census_acs: false, ccd_schools: false, bls_qcew: true },
      sections: ['jobs'],
      school_districts: [],
    };
    const dataFile = path.join(dir, 'data.json');
    const r1 = await runRefresh({
      config: qcewOnly,
      dataFile,
      env: {},
      now: new Date('2026-12-30T12:00:00Z'),
      fetchers: { qcew: async () => all },
      log: () => {},
      error: () => {},
    });
    assert.equal(r1.exitCode, 0, 'QCEW-only refresh must succeed with zero API keys');

    // Failing QCEW keeps prior QCEW marked stale while healthy schools still publish (exit 2)
    const both = {
      ...sampleCfg,
      counties,
      sources: { bls_laus: false, census_acs: false, ccd_schools: true, bls_qcew: true },
      sections: ['jobs', 'schools'],
    };
    const r2 = await runRefresh({
      config: both,
      dataFile,
      env: {},
      now: new Date('2027-01-05T12:00:00Z'),
      fetchers: {
        qcew: async () => { throw new Error('QCEW HTTP 503'); },
        schools: async () => ({
          ...buildSchoolMetrics('river_valley', { year: 2024, enrollment: 1540, teachers_total_fte: 110 }),
          ...buildSchoolMetrics('meadow_unified', { year: 2024, enrollment: 1120, teachers_total_fte: 80 }),
        }),
      },
      log: () => {},
      error: () => {},
    });
    assert.equal(r2.exitCode, 2);
    assert.equal(r2.metrics['fulton.qcew_jobs'].stale, true);
    assert.equal(r2.metrics['fulton.qcew_ind.1022.jobs'].disclosed, false);
    assert.equal(r2.metrics['fulton.qcew_ind.1022.jobs'].stale, true);
    assert.equal(r2.metrics['schools.river_valley.enrollment'].stale, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('3C LODES: parses recorded KY 2024 main+aux .csv.gz, skips download when saved year is newest, handles 404/January/500/timeout/truncation/missing-col/missing-county/older/extreme', async () => {
  const { Readable } = await import('node:stream');
  const zlib = await import('node:zlib');
  const mainGz = readFileSync(new URL('./fixtures/lodes-ky-main-2024-recorded-excerpt.csv.gz', import.meta.url));
  const auxGz = readFileSync(new URL('./fixtures/lodes-ky-aux-2024-recorded-excerpt.csv.gz', import.meta.url));
  const countyTxt = readFileSync(new URL('./fixtures/national-county-2020-recorded-excerpt.txt', import.meta.url), 'utf8');
  const counties = [
    { key: 'fulton', name: 'Fulton County', state: 'KY', fips: '21075' },
    { key: 'hickman', name: 'Hickman County', state: 'KY', fips: '21105' },
  ];

  // 1. Real recorded KY 2024 main + aux + county names via fetchLodes (January 2027: 2026 & 2025 are 404 -> 2024)
  const origFetch = globalThis.fetch;
  let getCount = 0;
  let headCount = 0;
  const mockLodesFetch = (availYears = [2024]) => async (url, opts = {}) => {
    const u = String(url);
    const method = opts.method || 'GET';
    if (method === 'HEAD') headCount++;
    else getCount++;
    if (u.includes('national_county2020.txt')) return new Response(countyTxt, { status: 200 });
    const ym = /_JT00_(\d{4})\.csv\.gz$/.exec(u);
    if (ym && availYears.includes(Number(ym[1]))) {
      if (method === 'HEAD') return new Response(null, { status: 200 });
      const buf = u.includes('_main_') ? mainGz : auxGz;
      return new Response(buf, { status: 200, headers: { 'Content-Length': String(buf.byteLength) } });
    }
    return new Response('not found', { status: 404 });
  };

  let parsed2024;
  try {
    globalThis.fetch = mockLodesFetch([2024]);
    parsed2024 = await fetchLodes(counties, { now: new Date('2027-01-05T12:00:00Z'), retries: 0 });
    assert.equal(parsed2024['fulton.lodes_jobs_total'].value, 2120);
    assert.equal(parsed2024['fulton.lodes_jobs_residents'].value, 705);
    assert.equal(parsed2024['fulton.lodes_jobs_in_commuters'].value, 1415);
    assert.equal(parsed2024['fulton.lodes_jobs_total'].period, '2024');
    assert.equal(parsed2024['fulton.lodes_jobs_total'].period_type, 'year');
    assert.equal(parsed2024['fulton.lodes_jobs_total'].note, 'estimate');
    assert.equal(parsed2024['fulton.lodes_inflow.1'].home_fips, '47131');
    assert.equal(parsed2024['fulton.lodes_inflow.1'].home_name, 'Obion County, TN');
    assert.equal(parsed2024['fulton.lodes_inflow.1'].value, 405);
    assert.equal(parsed2024['fulton.lodes_inflow.2'].home_fips, '21083');
    assert.equal(parsed2024['fulton.lodes_inflow.2'].home_name, 'Graves County, KY');
    assert.equal(parsed2024['fulton.lodes_inflow.2'].value, 202);
    assert.equal(parsed2024['fulton.lodes_inflow.3'].home_fips, '21105');
    assert.equal(parsed2024['fulton.lodes_inflow.3'].home_name, 'Hickman County, KY');
    assert.equal(parsed2024['fulton.lodes_inflow.3'].value, 158);
    assert.equal(parsed2024['hickman.lodes_jobs_total'].value, 950);
    assert.equal(parsed2024['hickman.lodes_jobs_residents'].value, 486);
    assert.equal(parsed2024['hickman.lodes_jobs_in_commuters'].value, 464);
    assert.deepEqual(sanityCheck(parsed2024, {}, { countyKeys: ['fulton', 'hickman'] }), []);

    // 2. Skip download when saved year (2024) is already newest -> 0 GET requests!
    getCount = 0;
    headCount = 0;
    const skipped = await fetchLodes(counties, { now: new Date('2027-01-05T12:00:00Z'), previous: parsed2024, retries: 0 });
    assert.equal(getCount, 0, 'Must skip downloading .csv.gz files when saved year is already newest');
    assert.ok(headCount >= 2, 'Should still probe via HEAD');
    assert.equal(skipped['fulton.lodes_jobs_total'].value, 2120);

    // 3. New year arriving (2025) triggers download and passes sanityCheck
    getCount = 0;
    globalThis.fetch = mockLodesFetch([2025, 2024]);
    const parsed2025 = await fetchLodes(counties, { now: new Date('2026-12-30T12:00:00Z'), previous: parsed2024, retries: 0 });
    assert.equal(getCount, 3, 'New year 2025 must download county names + main + aux');
    assert.equal(parsed2025['fulton.lodes_jobs_total'].period, '2025');
    assert.deepEqual(sanityCheck(parsed2025, parsed2024, { countyKeys: ['fulton', 'hickman'] }), []);

    // 4. Faults: missing county, 500, timeout, truncated gzip, missing column, empty file
    globalThis.fetch = mockLodesFetch([2024]);
    await assert.rejects(
      () => fetchLodes([{ key: 'missing', name: 'Missing Co', state: 'KY', fips: '21999' }], { now: new Date('2026-12-30T12:00:00Z'), retries: 0 }),
      /has no workplace jobs/,
    );

    globalThis.fetch = async () => new Response('err', { status: 500 });
    await assert.rejects(() => fetchLodes(counties, { now: new Date('2026-12-30T12:00:00Z'), retries: 0 }), /HTTP 500/);

    globalThis.fetch = async (_u, opts) => new Promise((_r, rej) => opts.signal.addEventListener('abort', () => rej(new Error('timeout aborted'))));
    await assert.rejects(() => fetchLodes(counties, { now: new Date('2026-12-30T12:00:00Z'), headTimeoutMs: 40, retries: 0 }), /timeout|abort/i);

    // Truncated gzip stream
    const stats = new Map([['21075', { total: 0, residents: 0, byHome: new Map() }]]);
    await assert.rejects(
      () => aggregateLodesGzipStream(Readable.from([mainGz.subarray(0, 200)]), new Set(['21075']), stats),
      /corrupt or truncated gzip/,
    );
    // Missing required column
    const badColGz = zlib.gzipSync(Buffer.from('wrong_col,h_geocode,S000\n210750000000001,210750000000001,5\n'));
    await assert.rejects(
      () => aggregateLodesGzipStream(Readable.from([badColGz]), new Set(['21075']), stats),
      /missing required column/,
    );
    // Empty CSV inside gzip
    const emptyGz = zlib.gzipSync(Buffer.from('w_geocode,h_geocode,S000\n'));
    await assert.rejects(
      () => aggregateLodesGzipStream(Readable.from([emptyGz]), new Set(['21075']), stats),
      /empty CSV/,
    );
    assert.throws(() => parseCountyNamesTxt('BAD|HDR\n1|2\n'), /missing required columns/);
  } finally {
    globalThis.fetch = origFetch;
  }

  // 5. Older year rollback, inconsistent sum, and extreme swing rejected by sanityCheck
  const older2023 = Object.fromEntries(Object.entries(parsed2024).map(([k, m]) => [k, { ...m, period: '2023' }]));
  assert.ok(sanityCheck(older2023, parsed2024, { countyKeys: ['fulton', 'hickman'] }).some((p) => /older than prior period 2024/.test(p)));
  const badSum = { ...parsed2024, 'fulton.lodes_jobs_residents': { ...parsed2024['fulton.lodes_jobs_residents'], value: 999 } };
  assert.ok(sanityCheck(badSum, {}, { countyKeys: ['fulton', 'hickman'] }).some((p) => /!= lodes_jobs_total/.test(p)));
  const extreme = { ...parsed2024, 'fulton.lodes_jobs_total': { ...parsed2024['fulton.lodes_jobs_total'], value: 90000000 } };
  assert.ok(sanityCheck(extreme, {}, { countyKeys: ['fulton', 'hickman'] }).some((p) => /commuting total jobs/.test(p)));
});

test('3C PopEst: decodes non-UTF-8 Latin-1 CSV, parses recorded 2020-2025 Fulton/Hickman totals & components, replaces vintages atomically, handles 404/January/500/timeout/truncation/missing-col/missing-county/older/extreme', async () => {
  const rawBuf = readFileSync(new URL('./fixtures/popest-2025-recorded-excerpt.csv', import.meta.url));
  // Confirm recorded fixture genuinely contains non-UTF-8 Latin-1 bytes (Doña Ana)
  assert.throws(() => new TextDecoder('utf-8', { fatal: true }).decode(rawBuf));
  const text = decodePopestBuffer(rawBuf);
  assert.ok(text.includes('Doña Ana County'), 'Latin-1 windows-1252 decode must preserve Doña Ana County');

  const counties = [
    { key: 'fulton', name: 'Fulton County', state: 'KY', fips: '21075' },
    { key: 'hickman', name: 'Hickman County', state: 'KY', fips: '21105' },
  ];

  // 1. Exact recorded 2020-2025 figures & 2025 components
  const v2025 = parsePopestCsv(text, counties, 2025);
  assert.equal(v2025['fulton.popest.2020'].value, 6510);
  assert.equal(v2025['fulton.popest.2021'].value, 6487);
  assert.equal(v2025['fulton.popest.2022'].value, 6389);
  assert.equal(v2025['fulton.popest.2023'].value, 6355);
  assert.equal(v2025['fulton.popest.2024'].value, 6260);
  assert.equal(v2025['fulton.popest.2025'].value, 6218);
  assert.equal(v2025['fulton.popest_births'].value, 57);
  assert.equal(v2025['fulton.popest_deaths'].value, 101);
  assert.equal(v2025['fulton.popest_net_migration'].value, 4);
  assert.equal(v2025['hickman.popest.2020'].value, 4528);
  assert.equal(v2025['hickman.popest.2025'].value, 4372);
  assert.equal(v2025['hickman.popest_births'].value, 36);
  assert.equal(v2025['hickman.popest_deaths'].value, 92);
  assert.equal(v2025['hickman.popest_net_migration'].value, 38);
  assert.equal(v2025['fulton.popest.2025'].period_type, 'year');
  assert.equal(v2025['fulton.popest.2025'].release_year, 2025);
  assert.deepEqual(sanityCheck(v2025, {}, { countyKeys: ['fulton', 'hickman'] }), []);

  // Negative net migration is valid; extreme births or population fails
  const negMig = { ...v2025, 'fulton.popest_net_migration': { ...v2025['fulton.popest_net_migration'], value: -45 } };
  assert.deepEqual(sanityCheck(negMig, {}, { countyKeys: ['fulton', 'hickman'] }), []);
  const badBirths = { ...v2025, 'fulton.popest_births': { ...v2025['fulton.popest_births'], value: 3000 } };
  assert.ok(sanityCheck(badBirths, {}, { countyKeys: ['fulton', 'hickman'] }).some((p) => /popest_births.*implausibly high/.test(p)));
  const badPop = { ...v2025, 'fulton.popest.2025': { ...v2025['fulton.popest.2025'], value: 12 } };
  assert.ok(sanityCheck(badPop, {}, { countyKeys: ['fulton', 'hickman'] }).some((p) => /popest population 12 outside/.test(p)));

  // 2. Vintage rollback rejected; newer vintage replaces all earlier years atomically
  const v2024 = parsePopestCsv(text, counties, 2024);
  assert.ok(sanityCheck(v2024, v2025, { countyKeys: ['fulton', 'hickman'] }).some((p) => /older than prior vintage 2025/.test(p)));
  const v2026 = {};
  for (const [k, m] of Object.entries(v2025)) {
    v2026[k] = { ...m, release_year: 2026, source: 'U.S. Census Bureau, Population Estimates Program (Vintage 2026)', value: k === 'fulton.popest.2020' ? 6505 : m.value };
  }
  v2026['fulton.popest.2026'] = { ...v2025['fulton.popest.2025'], period: '2026', value: 6200, release_year: 2026, source: 'U.S. Census Bureau, Population Estimates Program (Vintage 2026)' };
  v2026['hickman.popest.2026'] = { ...v2025['hickman.popest.2025'], period: '2026', value: 4360, release_year: 2026, source: 'U.S. Census Bureau, Population Estimates Program (Vintage 2026)' };
  v2026['fulton.popest_births'] = { ...v2025['fulton.popest_births'], period: '2026', release_year: 2026 };
  v2026['fulton.popest_deaths'] = { ...v2025['fulton.popest_deaths'], period: '2026', release_year: 2026 };
  v2026['fulton.popest_net_migration'] = { ...v2025['fulton.popest_net_migration'], period: '2026', release_year: 2026 };
  v2026['hickman.popest_births'] = { ...v2025['hickman.popest_births'], period: '2026', release_year: 2026 };
  v2026['hickman.popest_deaths'] = { ...v2025['hickman.popest_deaths'], period: '2026', release_year: 2026 };
  v2026['hickman.popest_net_migration'] = { ...v2025['hickman.popest_net_migration'], period: '2026', release_year: 2026 };
  assert.deepEqual(sanityCheck(v2026, v2025, { countyKeys: ['fulton', 'hickman'] }), []);
  const merged2026 = merge(v2025, v2026, new Set());
  assert.equal(merged2026['fulton.popest.2020'].value, 6505, 'New vintage must atomically replace revised 2020 value');
  assert.equal(merged2026['fulton.popest.2020'].release_year, 2026);
  assert.equal(merged2026['fulton.popest.2026'].value, 6200);

  // 3. Malformed inputs: missing county, missing column, empty reply, truncated row
  assert.throws(() => parsePopestCsv(text, [{ key: 'missing', name: 'Missing Co', state: 'KY', fips: '21999' }], 2025), /missing from vintage 2025 CSV/);
  assert.throws(() => parsePopestCsv(text.replace('POPESTIMATE2025', 'POP_BAD'), counties, 2025), /missing required column "POPESTIMATE2025"/);
  assert.throws(() => parsePopestCsv('', counties, 2025), /empty or header-only CSV/);
  assert.throws(() => parsePopestCsv(`${text.split('\n')[0]}\n050,3,6,21,075`, counties, 2025), /truncated row/);

  // 4. Network faults: January 2027 404 fallback -> 2025, 500, truncated Content-Length, timeout
  const origFetch = globalThis.fetch;
  try {
    globalThis.fetch = async (url) => {
      if (String(url).includes('co-est2025-alldata.csv')) return new Response(rawBuf, { status: 200, headers: { 'Content-Length': String(rawBuf.byteLength) } });
      return new Response('not found', { status: 404 });
    };
    const janRes = await fetchPopest(counties, { now: new Date('2027-01-05T12:00:00Z'), retries: 0 });
    assert.equal(janRes['fulton.popest.2025'].value, 6218);

    globalThis.fetch = async () => new Response('err', { status: 500 });
    await assert.rejects(() => fetchPopest(counties, { now: new Date('2026-12-30T12:00:00Z'), retries: 0 }), /HTTP 500/);

    globalThis.fetch = async () => new Response(rawBuf.subarray(0, 100), { status: 200, headers: { 'Content-Length': String(rawBuf.byteLength) } });
    await assert.rejects(() => fetchPopest(counties, { now: new Date('2026-12-30T12:00:00Z'), retries: 0 }), /truncated download/);

    globalThis.fetch = async (_u, opts) => new Promise((_r, rej) => opts.signal.addEventListener('abort', () => rej(new Error('timeout aborted'))));
    await assert.rejects(() => fetchPopest(counties, { now: new Date('2026-12-30T12:00:00Z'), timeoutMs: 40, retries: 0 }), /timeout|abort/i);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('G1: validateLiveData accepts all 3 new sources with undisclosed null rows (as-is, next quarter, all stale, added county) and still rejects plain null', async () => {
  const { Readable } = await import('node:stream');
  const baseDoc = JSON.parse(readFileSync(new URL('./fixtures/data-2026-12-05.json', import.meta.url), 'utf8'));
  const counties = [
    { key: 'fulton', name: 'Fulton County', state: 'KY', fips: '21075' },
    { key: 'hickman', name: 'Hickman County', state: 'KY', fips: '21105' },
  ];

  // Build combined data file by running the real adapters on the recorded fixtures.
  const qcewMetrics = {
    ...parseQcewCsv(readFileSync(new URL('./fixtures/qcew-21075-2026q2-recorded.csv', import.meta.url), 'utf8'), counties[0], 2026, 2),
    ...parseQcewCsv(readFileSync(new URL('./fixtures/qcew-21105-2026q2-recorded.csv', import.meta.url), 'utf8'), counties[1], 2026, 2),
  };
  const countyNames = parseCountyNamesTxt(readFileSync(new URL('./fixtures/national-county-2020-recorded-excerpt.txt', import.meta.url), 'utf8'));
  const lodesStats = new Map(counties.map((c) => [c.fips, { total: 0, residents: 0, byHome: new Map() }]));
  await aggregateLodesGzipStream(
    Readable.from([readFileSync(new URL('./fixtures/lodes-ky-main-2024-recorded-excerpt.csv.gz', import.meta.url))]),
    new Set(['21075', '21105']),
    lodesStats,
  );
  await aggregateLodesGzipStream(
    Readable.from([readFileSync(new URL('./fixtures/lodes-ky-aux-2024-recorded-excerpt.csv.gz', import.meta.url))]),
    new Set(['21075', '21105']),
    lodesStats,
  );
  const lodesMetrics = buildLodesMetrics(2024, counties, lodesStats, countyNames);
  const popestMetrics = parsePopestCsv(
    decodePopestBuffer(readFileSync(new URL('./fixtures/popest-2025-recorded-excerpt.csv', import.meta.url))),
    counties,
    2025,
  );

  const combined = {
    generated: '2026-12-30T14:00:00Z',
    last_checked: '2026-12-30T14:00:00Z',
    metrics: { ...baseDoc.metrics, ...qcewMetrics, ...lodesMetrics, ...popestMetrics },
  };
  assert.equal(combined.metrics['fulton.qcew_ind.1022.avg_weekly_wage'].value, null);
  assert.equal(combined.metrics['fulton.qcew_ind.1022.avg_weekly_wage'].disclosed, false);

  // 1. As-is (contains real undisclosed null metrics from QCEW)
  validateLiveData(combined);

  // 2. Next quarter
  const nextQuarter = structuredClone(combined);
  nextQuarter.generated = '2027-03-05T14:00:00Z';
  nextQuarter.last_checked = '2027-03-05T14:00:00Z';
  for (const m of Object.values(nextQuarter.metrics)) {
    if (m.dataset === 'qcew') m.period = '2026-Q3';
  }
  validateLiveData(nextQuarter);

  // 3. All sources stale (including undisclosed rows)
  const allStale = structuredClone(combined);
  for (const m of Object.values(allStale.metrics)) m.stale = true;
  validateLiveData(allStale);

  // 4. Added third county (synthetic county with BLS, QCEW including undisclosed row, LODES, PopEst, Census)
  const addedCounty = structuredClone(combined);
  for (const [k, m] of Object.entries(combined.metrics)) {
    if (k.startsWith('hickman.')) {
      addedCounty.metrics[k.replace(/^hickman\./, 'graves.')] = structuredClone(m);
    }
  }
  validateLiveData(addedCounty);

  // 5. Strictness preserved: plain null (without disclosed:false), disclosed:false with numeric 0, or missing metadata still fail
  const plainNull = structuredClone(combined);
  plainNull.metrics['fulton.qcew_jobs'] = { ...plainNull.metrics['fulton.qcew_jobs'], value: null };
  assert.throws(() => validateLiveData(plainNull), /value must be a number/);

  const disclosedTrueNull = structuredClone(combined);
  disclosedTrueNull.metrics['fulton.qcew_ind.1022.jobs'] = { ...disclosedTrueNull.metrics['fulton.qcew_ind.1022.jobs'], disclosed: true };
  assert.throws(() => validateLiveData(disclosedTrueNull), /value must be a number/);

  const suppressedWithZero = structuredClone(combined);
  suppressedWithZero.metrics['fulton.qcew_ind.1022.jobs'] = { ...suppressedWithZero.metrics['fulton.qcew_ind.1022.jobs'], value: 0 };
  assert.throws(() => validateLiveData(suppressedWithZero), /undisclosed value must be null/);

  const suppressedMissingSource = structuredClone(combined);
  suppressedMissingSource.metrics['fulton.qcew_ind.1022.jobs'] = { ...suppressedMissingSource.metrics['fulton.qcew_ind.1022.jobs'], source: '' };
  assert.throws(() => validateLiveData(suppressedMissingSource), /missing source/);
});

test('G2: rejects industry sum > total, industry job >6x & >100 drift, industry wage >5x drift, all industries disappearing, and births/deaths >10% of pop, while passing real data and overrides', () => {
  const counties = [
    { key: 'fulton', name: 'Fulton County', state: 'KY', fips: '21075' },
    { key: 'hickman', name: 'Hickman County', state: 'KY', fips: '21105' },
  ];
  const qcew = {
    ...parseQcewCsv(readFileSync(new URL('./fixtures/qcew-21075-2026q2-recorded.csv', import.meta.url), 'utf8'), counties[0], 2026, 2),
    ...parseQcewCsv(readFileSync(new URL('./fixtures/qcew-21105-2026q2-recorded.csv', import.meta.url), 'utf8'), counties[1], 2026, 2),
  };
  const popest = parsePopestCsv(
    decodePopestBuffer(readFileSync(new URL('./fixtures/popest-2025-recorded-excerpt.csv', import.meta.url))),
    counties,
    2025,
  );

  // Real recorded QCEW and PopEst data must pass cleanly.
  assert.deepEqual(sanityCheck(qcew, qcew, { countyKeys: ['fulton', 'hickman'] }), []);
  assert.deepEqual(sanityCheck(popest, popest, { countyKeys: ['fulton', 'hickman'] }), []);

  // 1. Disclosed industry jobs exceeding county total (583 -> 34,980 in 2,284-job county) must fail even without prior.
  const hugeInd = structuredClone(qcew);
  hugeInd['fulton.qcew_ind.1013.jobs'].value = 34980;
  assert.ok(
    sanityCheck(hugeInd, {}, { countyKeys: ['fulton', 'hickman'] }).some((p) => /exceeds county total jobs/.test(p)),
    'Expected disclosed industry sum > county total to fail',
  );

  // 2. Industry jobs drop >6x and >100 jobs (583 -> 5) must fail; real-scale 5.47x drop (164 -> 30) and dated override must pass.
  const dropJobs = structuredClone(qcew);
  dropJobs['fulton.qcew_ind.1013.jobs'].value = 5;
  assert.ok(
    sanityCheck(dropJobs, qcew, { countyKeys: ['fulton', 'hickman'] }).some((p) => /changed more than 6x/.test(p)),
    'Expected 583 -> 5 industry jobs drop to fail',
  );
  const okDrop = structuredClone(qcew);
  okDrop['hickman.qcew_ind.1021.jobs'].value = 30; // 164 -> 30 = 5.47x (<= 6x)
  assert.deepEqual(sanityCheck(okDrop, qcew, { countyKeys: ['fulton', 'hickman'] }), []);
  assert.deepEqual(
    sanityCheck(dropJobs, qcew, {
      countyKeys: ['fulton', 'hickman'],
      now: new Date('2026-12-30T00:00:00Z'),
      overrides: [{ metric: 'fulton.qcew_ind.1013.jobs', period: '2026-Q2', value: 5, reason: 'Confirmed plant closure', expires: '2027-06-01' }],
    }),
    [],
  );

  // 3. Industry pay jump >5x ($1,247 -> $9,900) must fail; 3.6x ($200 -> $720) and dated override must pass.
  const hugePay = structuredClone(qcew);
  hugePay['fulton.qcew_ind.1013.avg_weekly_wage'].value = 9900;
  assert.ok(
    sanityCheck(hugePay, qcew, { countyKeys: ['fulton', 'hickman'] }).some((p) => /changed more than 5x/.test(p)),
    'Expected $1,247 -> $9,900 industry wage jump to fail',
  );
  const okPay = structuredClone(qcew);
  okPay['hickman.qcew_ind.1026.avg_weekly_wage'].value = 720; // $200 -> $720 = 3.6x (<= 5x)
  assert.deepEqual(sanityCheck(okPay, qcew, { countyKeys: ['fulton', 'hickman'] }), []);
  assert.deepEqual(
    sanityCheck(hugePay, qcew, {
      countyKeys: ['fulton', 'hickman'],
      now: new Date('2026-12-30T00:00:00Z'),
      overrides: [{ metric: 'fulton.qcew_ind.1013.avg_weekly_wage', period: '2026-Q2', value: 9900, reason: 'Confirmed bonus spike', expires: '2027-06-01' }],
    }),
    [],
  );

  // 4. Every industry row disappearing fails; one missing industry still passes.
  const noInd = Object.fromEntries(Object.entries(qcew).filter(([k]) => !k.startsWith('fulton.qcew_ind.')));
  assert.ok(
    sanityCheck(noInd, qcew, { countyKeys: ['fulton', 'hickman'] }).some((p) => /all QCEW industry rows missing/.test(p)),
    'Expected all Fulton industry rows disappearing to fail',
  );
  const oneMissingInd = Object.fromEntries(Object.entries(qcew).filter(([k]) => !k.startsWith('fulton.qcew_ind.1027.')));
  assert.deepEqual(sanityCheck(oneMissingInd, qcew, { countyKeys: ['fulton', 'hickman'] }), []);

  // 5. Births/deaths >10% of population fail (e.g. 1,500 births in 6,218 county); <=10% (e.g. 500 = 8.04%) passes.
  const badBirths = structuredClone(popest);
  badBirths['fulton.popest_births'].value = 1500;
  assert.ok(
    sanityCheck(badBirths, {}, { countyKeys: ['fulton', 'hickman'] }).some((p) => /popest_births.*>10%/.test(p)),
    'Expected 1,500 births in 6,218 county to fail 10% check',
  );
  const badDeaths = structuredClone(popest);
  badDeaths['fulton.popest_deaths'].value = 700;
  assert.ok(
    sanityCheck(badDeaths, {}, { countyKeys: ['fulton', 'hickman'] }).some((p) => /popest_deaths.*>10%/.test(p)),
    'Expected 700 deaths in 6,218 county to fail 10% check',
  );
  const highRealBirths = structuredClone(popest);
  highRealBirths['fulton.popest_births'].value = 500; // 8.04% <= 10%
  assert.deepEqual(sanityCheck(highRealBirths, {}, { countyKeys: ['fulton', 'hickman'] }), []);
});

test('G4: accepts disclosed industry with 0 jobs and $0 pay, rejects $0 pay when jobs > 0 or on county total', () => {
  const counties = [
    { key: 'fulton', name: 'Fulton County', state: 'KY', fips: '21075' },
  ];
  const fultonCsv = readFileSync(new URL('./fixtures/qcew-21075-2026q2-recorded.csv', import.meta.url), 'utf8');
  // Replace a suppressed private row (1022) with a disclosed row having 0 jobs and $0 average weekly pay.
  const zeroRowCsv = fultonCsv.replace(
    /^"21075","5","1022","73",.*$/m,
    '"21075","5","1022","73","0","2026","2","",0,0,0,0,0,0,0,0,"",0,0,0,0,0,0,0,0,"",0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0',
  );
  const parsed = parseQcewCsv(zeroRowCsv, counties[0], 2026, 2);
  assert.equal(parsed['fulton.qcew_ind.1022.jobs'].value, 0);
  assert.equal(parsed['fulton.qcew_ind.1022.avg_weekly_wage'].value, 0);
  assert.notEqual(parsed['fulton.qcew_ind.1022.jobs'].disclosed, false);

  // Disclosed 0 jobs + $0 pay must PASS validation and not block QCEW.
  assert.deepEqual(sanityCheck(parsed, {}, { countyKeys: ['fulton'] }), []);

  // $0 pay when jobs > 0 MUST still be rejected.
  const badZeroPay = structuredClone(parsed);
  badZeroPay['fulton.qcew_ind.1022.jobs'].value = 12;
  assert.ok(
    sanityCheck(badZeroPay, {}, { countyKeys: ['fulton'] }).some((p) => /weekly wage 0 outside/.test(p)),
    'Expected $0 pay with 12 jobs to fail',
  );

  // $50 pay when jobs == 0 MUST still be rejected.
  const badLowPay = structuredClone(parsed);
  badLowPay['fulton.qcew_ind.1022.avg_weekly_wage'].value = 50;
  assert.ok(
    sanityCheck(badLowPay, {}, { countyKeys: ['fulton'] }).some((p) => /weekly wage 50 outside/.test(p)),
    'Expected $50 pay with 0 jobs to fail',
  );

  // County total $0 weekly pay MUST still be rejected.
  const badCountyPay = structuredClone(parsed);
  badCountyPay['fulton.qcew_avg_weekly_wage'].value = 0;
  assert.ok(
    sanityCheck(badCountyPay, {}, { countyKeys: ['fulton'] }).some((p) => /fulton\.qcew_avg_weekly_wage: weekly wage 0 outside/.test(p)),
    'Expected county total $0 pay to fail',
  );
});

test('G5: LODES re-downloads when a county FIPS changes even if key and year match', async () => {
  const zlib = await import('node:zlib');
  const countyTxt = readFileSync(new URL('./fixtures/national-county-2020-recorded-excerpt.txt', import.meta.url), 'utf8');
  const mainGz = zlib.gzipSync(Buffer.from(
    'w_geocode,h_geocode,S000\n'
    + '210750000000001,210750000000001,705\n'
    + '210750000000001,210830000000001,1415\n'
    + '210830000000001,210830000000001,5000\n'
    + '210830000000001,210750000000001,800\n',
  ));
  const auxGz = zlib.gzipSync(Buffer.from('w_geocode,h_geocode,S000\n210830000000001,471310000000001,200\n'));

  const origFetch = globalThis.fetch;
  let getCount = 0;
  try {
    globalThis.fetch = async (url, opts = {}) => {
      const u = String(url);
      const method = opts.method || 'GET';
      if (method !== 'HEAD') getCount++;
      if (u.includes('national_county2020.txt')) return new Response(countyTxt, { status: 200 });
      if (u.includes('_JT00_2024.csv.gz')) {
        if (method === 'HEAD') return new Response(null, { status: 200 });
        const buf = u.includes('_main_') ? mainGz : auxGz;
        return new Response(buf, { status: 200, headers: { 'Content-Length': String(buf.byteLength) } });
      }
      return new Response('not found', { status: 404 });
    };

    const initial = await fetchLodes(
      [{ key: 'fulton', name: 'Fulton County', state: 'KY', fips: '21075' }],
      { now: new Date('2026-12-30T12:00:00Z'), retries: 0 },
    );
    assert.equal(initial['fulton.lodes_jobs_total'].value, 2120);

    // Same key ('fulton'), same year (2024), corrected FIPS (21075 -> 21083): MUST NOT skip!
    getCount = 0;
    const corrected = await fetchLodes(
      [{ key: 'fulton', name: 'Graves County', state: 'KY', fips: '21083' }],
      { now: new Date('2026-12-30T12:00:00Z'), previous: initial, retries: 0 },
    );
    assert.equal(getCount, 3, 'Must re-download LODES when county FIPS changed');
    assert.equal(corrected['fulton.lodes_jobs_total'].value, 6000);
    assert.equal(corrected['fulton.lodes_jobs_total'].county_fips, '21083');
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('H1: one missing county or district isolates only that entity across all 6 sources (old values stale, no-old absent, exit 2), while all-missing still fails', async () => {
  const zlib = await import('node:zlib');
  const sampleCfg = JSON.parse(readFileSync(path.join(ROOT, 'builds', 'sample', 'config.json'), 'utf8'));
  const counties3 = [
    { key: 'fulton', name: 'Fulton County', short_name: 'Fulton Co.', state: 'KY', fips: '21075' },
    { key: 'hickman', name: 'Hickman County', short_name: 'Hickman Co.', state: 'KY', fips: '21105' },
    { key: 'ghost', name: 'Ghost County', short_name: 'Ghost Co.', state: 'KY', fips: '21999' },
  ];
  const districts3 = [
    { key: 'fulton_county', name: 'Fulton County Schools', county: 'Fulton', state: 'KY', state_fips: '21', leaid: '2102100' },
    { key: 'hickman_county', name: 'Hickman County Schools', county: 'Hickman', state: 'KY', state_fips: '21', leaid: '2102790' },
    { key: 'ghost_district', name: 'Ghost Unified Schools', county: 'Ghost', state: 'KY', state_fips: '21', leaid: '2199999' },
  ];
  const cfg3 = {
    ...sampleCfg,
    counties: counties3,
    comparisons: [
      { key: 'kentucky', name: 'Kentucky', series: 'LAUST210000000000003' },
      { key: 'us', name: 'U.S.', csv_name: 'United States', series: 'LNU04000000', dash: '6 4' },
    ],
    school_districts: districts3,
    sources: { bls_laus: true, bls_qcew: true, census_lodes: true, census_popest: true, census_acs: true, ccd_schools: true },
    sections: ['workforce', 'history', 'jobs', 'commuting', 'population', 'demographics', 'schools'],
  };

  const fQcew = readFileSync(new URL('./fixtures/qcew-21075-2026q2-recorded.csv', import.meta.url), 'utf8');
  const hQcew = readFileSync(new URL('./fixtures/qcew-21105-2026q2-recorded.csv', import.meta.url), 'utf8');
  const mainGz = readFileSync(new URL('./fixtures/lodes-ky-main-2024-recorded-excerpt.csv.gz', import.meta.url));
  const auxGz = readFileSync(new URL('./fixtures/lodes-ky-aux-2024-recorded-excerpt.csv.gz', import.meta.url));
  const countyTxt = readFileSync(new URL('./fixtures/national-county-2020-recorded-excerpt.txt', import.meta.url), 'utf8');
  const popBuf = readFileSync(new URL('./fixtures/popest-2025-recorded-excerpt.csv', import.meta.url));

  const annual = (vals) => vals.map((v, i) => obs(String(2020 + i), 'M13', v));
  const blsRaw = {
    [lausSeriesId('21075', '03')]: [obs('2026', 'M11', 4.8), ...annual([5.6, 4.5, 4.1, 4.5, 5.0, 4.8])],
    [lausSeriesId('21075', '04')]: [obs('2026', 'M11', 120)],
    [lausSeriesId('21075', '05')]: [obs('2026', 'M11', 2380)],
    [lausSeriesId('21075', '06')]: [obs('2026', 'M11', 2500)],
    [lausSeriesId('21105', '03')]: [obs('2026', 'M11', 4.5), ...annual([5.1, 4.1, 4.1, 4.3, 4.8, 4.5])],
    [lausSeriesId('21105', '04')]: [obs('2026', 'M11', 81)],
    [lausSeriesId('21105', '05')]: [obs('2026', 'M11', 1719)],
    [lausSeriesId('21105', '06')]: [obs('2026', 'M11', 1800)],
    LAUST210000000000003: annual([6.5, 4.4, 4.0, 4.2, 4.8, 4.6]),
    LNU04000000: annual([8.1, 5.3, 3.6, 3.6, 4.0, 4.3]),
  };
  const baseVars = {
    B01003_001E: { label: 'Estimate!!Total', concept: 'Total Population' },
    B01002_001E: { label: 'Estimate!!Median age --!!Total:', concept: 'Median Age' },
    B19013_001E: { label: 'Estimate!!Median household income in the past 12 months (in 2024 inflation-adjusted dollars)', concept: 'Income' },
    B19301_001E: { label: 'Estimate!!Per capita income in the past 12 months (in 2024 inflation-adjusted dollars)', concept: 'Income' },
    B25077_001E: { label: 'Estimate!!Median value (dollars)', concept: 'Housing' },
    B17001_001E: { label: 'Estimate!!Total:', concept: 'Poverty Status in the Past 12 Months by Sex by Age' },
    B17001_002E: { label: 'Estimate!!Total:!!Income in the past 12 months below poverty level:', concept: 'Poverty' },
  };
  const subjVars = {
    S1501_C02_014E: { label: 'Estimate!!Percent!!AGE BY EDUCATIONAL ATTAINMENT!!Population 25 years and over!!High school graduate or higher' },
    S1501_C02_015E: { label: "Estimate!!Percent!!AGE BY EDUCATIONAL ATTAINMENT!!Population 25 years and over!!Bachelor's degree or higher" },
  };
  const censusBaseRows = [
    ['NAME', 'B01003_001E', 'B01002_001E', 'B19013_001E', 'B19301_001E', 'B25077_001E', 'B17001_001E', 'B17001_002E', 'state', 'county'],
    ['Fulton County, Kentucky', '6409', '40.9', '38217', '21434', '79100', '6000', '1356', '21', '075'],
    ['Hickman County, Kentucky', '4439', '45.2', '60867', '32313', '115700', '4200', '861', '21', '105'],
  ];
  const censusSubjRows = [
    ['NAME', 'S1501_C02_014E', 'S1501_C02_015E', 'state', 'county'],
    ['Fulton County, Kentucky', '85.9', '16.1', '21', '075'],
    ['Hickman County, Kentucky', '85.6', '15.1', '21', '105'],
  ];

  const origFetch = globalThis.fetch;
  const dir = mkdtempSync(path.join(os.tmpdir(), 'twky-h1-'));
  try {
    globalThis.fetch = async (url, opts = {}) => {
      const u = String(url);
      const method = opts.method || 'GET';
      if (u.includes('api.bls.gov')) {
        const body = JSON.parse(opts.body);
        const series = body.seriesid.filter((id) => blsRaw[id]).map((id) => ({ seriesID: id, data: blsRaw[id] }));
        const msg = body.seriesid.some((id) => id.includes('21999'))
          ? ['Series does not exist for Series LAUCN219990000000003']
          : [];
        return new Response(JSON.stringify({ status: 'REQUEST_SUCCEEDED', message: msg, Results: { series } }), { status: 200 });
      }
      if (u.includes('data.bls.gov/cew/')) {
        if (u.includes('/2026/2/area/21075.csv')) return new Response(fQcew, { status: 200 });
        if (u.includes('/2026/2/area/21105.csv')) return new Response(hQcew, { status: 200 });
        return new Response('not found', { status: 404 });
      }
      if (u.includes('national_county2020.txt')) return new Response(countyTxt, { status: 200 });
      if (u.includes('lodes/LODES8/ky/od/ky_od_')) {
        if (!u.includes('_2024.csv.gz')) return new Response('not found', { status: 404 });
        if (method === 'HEAD') return new Response(null, { status: 200 });
        const buf = u.includes('_main_') ? mainGz : auxGz;
        return new Response(buf, { status: 200, headers: { 'Content-Length': String(buf.byteLength) } });
      }
      if (u.includes('popest/datasets/2020-2025/')) {
        return new Response(popBuf, { status: 200, headers: { 'Content-Length': String(popBuf.byteLength) } });
      }
      if (u.includes('popest/datasets/')) return new Response('not found', { status: 404 });
      if (u === 'https://api.census.gov/data.json') {
        return new Response(JSON.stringify({
          dataset: [
            { c_dataset: ['acs', 'acs5'], c_vintage: 2024 },
            { c_dataset: ['acs', 'acs5', 'subject'], c_vintage: 2024 },
          ],
        }), { status: 200 });
      }
      if (u.includes('/acs/acs5/variables.json')) return new Response(JSON.stringify({ variables: baseVars }), { status: 200 });
      if (u.includes('/acs/acs5/subject/variables.json')) return new Response(JSON.stringify({ variables: subjVars }), { status: 200 });
      if (u.includes('/acs/acs5/subject?')) return new Response(JSON.stringify(censusSubjRows), { status: 200 });
      if (u.includes('/acs/acs5?')) return new Response(JSON.stringify(censusBaseRows), { status: 200 });
      if (u.includes('educationdata.urban.org')) {
        if (u.includes('/2024/')) {
          return new Response(JSON.stringify({
            results: [
              { year: 2024, leaid: '2102100', enrollment: 611, teachers_total_fte: 45 },
              { year: 2024, leaid: '2102790', enrollment: 759, teachers_total_fte: 55 },
            ],
          }), { status: 200 });
        }
        return new Response(JSON.stringify({ results: [] }), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    };

    // Case 1: Missing county/district with NO prior figures -> healthy counties/districts update fresh across ALL 6 sources; ghost absent; exit 2 with named errors.
    const dataFile = path.join(dir, 'data.json');
    const errs1 = [];
    const r1 = await runRefresh({
      config: cfg3,
      dataFile,
      env: { BLS_API_KEY: 'FAKE_BLS', CENSUS_API_KEY: 'FAKE_CENSUS' },
      now: new Date('2026-12-30T12:00:00Z'),
      log: () => {},
      error: (m) => errs1.push(String(m)),
    });
    assert.equal(r1.exitCode, 2, `Expected exit 2 for missing county/district, got ${r1.exitCode} (errors: ${r1.errors?.join('; ')})`);
    assert.equal(r1.metrics['fulton.labor_force'].value, 2500);
    assert.equal(r1.metrics['fulton.labor_force'].stale, false);
    assert.equal(r1.metrics['hickman.qcew_jobs'].value, 948);
    assert.equal(r1.metrics['hickman.qcew_jobs'].stale, false);
    assert.equal(r1.metrics['fulton.lodes_jobs_total'].value, 2120);
    assert.equal(r1.metrics['fulton.lodes_jobs_total'].stale, false);
    assert.equal(r1.metrics['hickman.popest.2025'].value, 4372);
    assert.equal(r1.metrics['hickman.popest.2025'].stale, false);
    assert.equal(r1.metrics['fulton.population'].value, 6409);
    assert.equal(r1.metrics['fulton.population'].stale, false);
    assert.equal(r1.metrics['schools.fulton_county.enrollment'].value, 611);
    assert.equal(r1.metrics['schools.fulton_county.enrollment'].stale, false);
    // Ghost entity has no figures (never 0 or blank)
    assert.equal(r1.metrics['ghost.labor_force'], undefined);
    assert.equal(r1.metrics['ghost.qcew_jobs'], undefined);
    assert.equal(r1.metrics['ghost.lodes_jobs_total'], undefined);
    assert.equal(r1.metrics['ghost.popest.2025'], undefined);
    assert.equal(r1.metrics['ghost.population'], undefined);
    assert.equal(r1.metrics['schools.ghost_district.enrollment'], undefined);
    // All 6 missing-entity warnings are named in errors
    assert.ok(r1.errors.some((e) => /Ghost County.*21999/.test(e)), `Expected Ghost County named in errors: ${r1.errors}`);
    assert.ok(r1.errors.some((e) => /Ghost Unified Schools.*2199999/.test(e)), `Expected Ghost Unified Schools named in errors: ${r1.errors}`);

    // Case 2: Missing county/district WITH prior figures -> prior ghost figures kept marked stale:true while healthy ones stay fresh!
    const seeded = JSON.parse(readFileSync(dataFile, 'utf8'));
    seeded.metrics['ghost.labor_force'] = { ...seeded.metrics['hickman.labor_force'], value: 900, stale: false };
    seeded.metrics['ghost.qcew_jobs'] = { ...seeded.metrics['hickman.qcew_jobs'], value: 400, stale: false };
    seeded.metrics['ghost.lodes_jobs_total'] = { ...seeded.metrics['hickman.lodes_jobs_total'], value: 410, stale: false };
    seeded.metrics['ghost.popest.2025'] = { ...seeded.metrics['hickman.popest.2025'], value: 1500, stale: false };
    seeded.metrics['ghost.population'] = { ...seeded.metrics['hickman.population'], value: 1520, stale: false };
    seeded.metrics['schools.ghost_district.enrollment'] = { ...seeded.metrics['schools.hickman_county.enrollment'], value: 220, stale: false };
    writeFileSync(dataFile, JSON.stringify(seeded, null, 2));

    const r2 = await runRefresh({
      config: cfg3,
      dataFile,
      env: { BLS_API_KEY: 'FAKE_BLS', CENSUS_API_KEY: 'FAKE_CENSUS' },
      now: new Date('2026-12-30T13:00:00Z'),
      log: () => {},
      error: () => {},
    });
    assert.equal(r2.exitCode, 2);
    assert.equal(r2.metrics['fulton.labor_force'].stale, false);
    assert.equal(r2.metrics['fulton.qcew_jobs'].stale, false);
    assert.equal(r2.metrics['fulton.lodes_jobs_total'].stale, false);
    assert.equal(r2.metrics['fulton.popest.2025'].stale, false);
    assert.equal(r2.metrics['fulton.population'].stale, false);
    assert.equal(r2.metrics['schools.fulton_county.enrollment'].stale, false);
    assert.equal(r2.metrics['ghost.labor_force'].stale, true);
    assert.equal(r2.metrics['ghost.labor_force'].value, 900);
    assert.equal(r2.metrics['ghost.qcew_jobs'].stale, true);
    assert.equal(r2.metrics['ghost.lodes_jobs_total'].stale, true);
    assert.equal(r2.metrics['ghost.popest.2025'].stale, true);
    assert.equal(r2.metrics['ghost.population'].stale, true);
    assert.equal(r2.metrics['schools.ghost_district.enrollment'].stale, true);

    // Case 3: ALL counties/districts missing -> every source fails completely -> exit 1 when no prior exists.
    const allGhostCfg = {
      ...cfg3,
      counties: [{ key: 'ghost', name: 'Ghost County', short_name: 'Ghost Co.', state: 'KY', fips: '21999' }],
      school_districts: [{ key: 'ghost_district', name: 'Ghost Unified Schools', county: 'Ghost', state: 'KY', state_fips: '21', leaid: '2199999' }],
    };
    const r3 = await runRefresh({
      config: allGhostCfg,
      dataFile: path.join(dir, 'empty-all-ghost.json'),
      env: { BLS_API_KEY: 'FAKE_BLS', CENSUS_API_KEY: 'FAKE_CENSUS' },
      now: new Date('2026-12-30T13:00:00Z'),
      log: () => {},
      error: () => {},
    });
    assert.equal(r3.exitCode, 1, 'When every county and district is missing and no prior exists, refresh must exit 1');
    assert.equal(r3.wrote, false);
  } finally {
    globalThis.fetch = origFetch;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('H2: first-time build works without data.json via --allow-empty-data while default build still fails on missing data', () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'twky-h2-'));
  try {
    const newBuild = path.join(tmp, 'new-build');
    mkdirSync(newBuild, { recursive: true });
    const sampleCfg = JSON.parse(readFileSync(path.join(ROOT, 'builds', 'sample', 'config.json'), 'utf8'));
    writeFileSync(path.join(newBuild, 'config.json'), JSON.stringify({ ...sampleCfg, id: 'fresh-start' }, null, 2));

    const defaultOut = path.join(tmp, 'out-default');
    // Existing-build safety: default buildSite MUST still fail when data.json is missing.
    assert.throws(() => buildSite({ buildDir: newBuild, outDir: defaultOut }), /Data file not found/);
    assert.equal(existsSync(defaultOut), false, 'Failed default build must not create outDir');

    // First-time setup: buildSite with allowEmptyData succeeds without hand-writing data.json.
    const firstOut = path.join(tmp, 'out-first');
    const res = buildSite({ buildDir: newBuild, outDir: firstOut, allowEmptyData: true });
    assert.equal(res.emptyData, true);
    assert.equal(existsSync(path.join(firstOut, 'index.html')), true);
    assert.equal(existsSync(path.join(firstOut, 'embed', 'v1', 'embed.js')), true);
    assert.equal(existsSync(path.join(firstOut, 'sw.js')), true);
    const outData = JSON.parse(readFileSync(path.join(firstOut, 'data', 'data.json'), 'utf8'));
    assert.deepEqual(outData.metrics, {});
    assert.equal(existsSync(path.join(newBuild, 'data', 'data.json')), false, 'Must not hand-create data.json in build dir');

    // CLI --allow-empty-data works from outside the repo, while default CLI fails without data.json.
    const cliOut = path.join(tmp, 'out-cli');
    const cliFail = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'build-site.js'), '--build', newBuild, '--out', cliOut], { encoding: 'utf8' });
    assert.notEqual(cliFail.status, 0);
    assert.match(cliFail.stderr, /Data file not found/);
    const cliOk = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'build-site.js'), '--build', newBuild, '--out', cliOut, '--allow-empty-data'], { encoding: 'utf8' });
    assert.equal(cliOk.status, 0, `CLI --allow-empty-data failed: ${cliOk.stderr}`);
    assert.equal(existsSync(path.join(cliOut, 'index.html')), true);

    // If data.json DOES exist on disk but is corrupt JSON, even allowEmptyData must fail!
    mkdirSync(path.join(newBuild, 'data'), { recursive: true });
    writeFileSync(path.join(newBuild, 'data', 'data.json'), '{not valid json');
    assert.throws(() => buildSite({ buildDir: newBuild, outDir: path.join(tmp, 'out-corrupt'), allowEmptyData: true }), /Invalid JSON/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('H3: default population_min accepts Loving County, TX (46) while still rejecting absurd values', () => {
  const loving = {
    'loving.population': {
      value: 46,
      unit: 'persons',
      period: '2020-2024',
      period_type: 'year_range',
      source: 'U.S. Census Bureau, American Community Survey 5-Year Estimates, 2020–2024',
      source_url: 'https://www.census.gov/programs-surveys/acs',
      stale: false,
      dataset: 'census',
    },
    'loving.popest.2025': {
      value: 46,
      unit: 'persons',
      period: '2025',
      period_type: 'year',
      source: 'U.S. Census Bureau, Population Estimates Program (Vintage 2025)',
      source_url: 'https://www.census.gov/programs-surveys/popest.html',
      stale: false,
      dataset: 'popest',
      release_year: 2025,
    },
  };
  assert.deepEqual(sanityCheck(loving, {}, { countyKeys: ['loving'] }), []);
  const tooSmall = structuredClone(loving);
  tooSmall['loving.population'].value = 5;
  assert.ok(sanityCheck(tooSmall, {}, { countyKeys: ['loving'] }).some((p) => /population 5 outside/.test(p)));
});

test('J2: starter/ template copies into an empty folder, has no base code or branding, and its test passes for any valid build', () => {
  const starterDir = path.join(ROOT, 'starter');
  const requiredFiles = [
    'package.json',
    '.gitignore',
    '.env.example',
    'README.md',
    'build/config.json',
    'build/validation-overrides.json',
    'scripts/run-base.mjs',
    'scripts/test-build.js',
    '.github/workflows/refresh.yml',
    '.github/workflows/pages.yml',
  ];
  for (const rel of requiredFiles) {
    assert.equal(existsSync(path.join(starterDir, rel)), true, `Missing starter file: starter/${rel}`);
  }
  assert.equal(existsSync(path.join(starterDir, 'base')), false, 'starter/ must never contain base code');

  // Verify zero EDP or Illinois branding or license wording in starter/
  const walk = (dir) => {
    const out = [];
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) out.push(...walk(full));
      else out.push(full);
    }
    return out;
  };
  for (const f of walk(starterDir)) {
    const text = readFileSync(f, 'utf8');
    // Allow repository URL mpperrusquia-ui/thinkwestky-data, reject any EDP/Illinois branding or license wording
    const stripped = text.replace(/mpperrusquia-ui\/thinkwestky-data(?:\.git)?/g, '');
    assert.doesNotMatch(stripped, /thinkwest|hickman|peoria|knox|17057|17095|17143|270-970|1a428a|f5333f|c8202b|montserrat/i, `Branding leaked into ${path.relative(ROOT, f)}`);
    assert.doesNotMatch(stripped, /\bMIT License\b|\bApache License\b|\bGPL\b/i, `License wording leaked into ${path.relative(ROOT, f)}`);
  }

  // Copy starter/ into an empty folder, pin HEAD, run npm test and npm run build:preview
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'twky-j2-starter-'));
  try {
    const proj = path.join(tmp, 'my-county-data');
    mkdirSync(proj, { recursive: true });
    cpSync(starterDir, proj, { recursive: true });
    const headHash = spawnSync('git', ['-C', ROOT, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim();
    writeFileSync(path.join(proj, 'BASE_VERSION'), `${headHash}\n`);

    const env = { ...process.env, BASE_DIR: ROOT };
    delete env.NODE_TEST_CONTEXT;
    const t1 = spawnSync('npm', ['test'], { cwd: proj, env, encoding: 'utf8' });
    assert.equal(t1.status, 0, `Starter npm test failed as-is:\n${t1.stdout}\n${t1.stderr}`);
    assert.match(t1.stdout, /pass 4\b/, `Expected starter npm test to run all 4 tests:\n${t1.stdout}`);

    // Change config to a 1-county build in a completely different state (no Kentucky or Illinois)
    const oneCountyCfg = {
      id: 'indiana-one-county-test',
      counties: [
        { key: 'floyd', name: 'Floyd County', short_name: 'Floyd Co.', state: 'IN', fips: '18043' },
      ],
      comparisons: [],
      school_districts: [],
      sources: {
        bls_laus: false,
        bls_qcew: true,
        census_lodes: true,
        census_popest: true,
        census_acs: false,
        ccd_schools: false,
      },
      sections: ['jobs', 'commuting', 'population'],
      page: {
        title: 'Floyd County, Indiana — County Data',
        heading: 'Floyd County, Indiana',
        description: 'Public federal jobs, commuting, and population figures for Floyd County, Indiana.',
        lede: 'Public federal data for Floyd County, Indiana.',
      },
      header: { enabled: false },
    };
    writeFileSync(path.join(proj, 'build', 'config.json'), `${JSON.stringify(oneCountyCfg, null, 2)}\n`);

    const t2 = spawnSync('npm', ['test'], { cwd: proj, env, encoding: 'utf8' });
    assert.equal(t2.status, 0, `Starter npm test failed for custom 1-county build:\n${t2.stdout}\n${t2.stderr}`);
    assert.match(t2.stdout, /pass 4\b/, `Expected starter npm test to run all 4 tests:\n${t2.stdout}`);

    const b1 = spawnSync('npm', ['run', 'build:preview'], { cwd: proj, env, encoding: 'utf8' });
    assert.equal(b1.status, 0, `Starter build:preview failed:\n${b1.stdout}\n${b1.stderr}`);
    assert.equal(existsSync(path.join(proj, '_site', 'index.html')), true);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }

  // Verify docs/NEW-BUILD.md documents starter/, a complete config.json example, and the expected first-push Deploy site failure
  const guide = readFileSync(path.join(ROOT, 'docs', 'NEW-BUILD.md'), 'utf8');
  assert.match(guide, /starter\//, 'docs/NEW-BUILD.md must reference starter/ files');
  assert.match(guide, /"counties"\s*:/, 'docs/NEW-BUILD.md must include a complete example config.json');
  assert.match(guide, /Deploy site[\s\S]{0,200}(fail|red|no data)/i, 'docs/NEW-BUILD.md must explain the expected first-push Deploy site failure before data exists');
});

test('J3: docs/UPDATING-THE-BASE.md rolls back BASE_VERSION without reverting monthly refresh data', () => {
  const doc = readFileSync(path.join(ROOT, 'docs', 'UPDATING-THE-BASE.md'), 'utf8');
  const codeBlocks = [...doc.matchAll(/```[\w-]*\n([\s\S]*?)```/g)].map((m) => m[1]).join('\n');
  assert.doesNotMatch(codeBlocks, /git\s+revert\s+HEAD/, 'Rollback commands must NEVER tell users to run git revert HEAD');
  assert.match(codeBlocks, /git\s+pull/, 'Rollback commands must pull latest changes first');
  assert.match(codeBlocks, /BASE_VERSION/, 'Rollback commands must write previous hash back to BASE_VERSION');
  assert.match(codeBlocks, /git\s+add\s+BASE_VERSION/, 'Rollback commands must stage BASE_VERSION');

  // End-to-end git test: update base -> add monthly refresh commit -> follow rollback steps -> old base returns & new data stays!
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'twky-j3-rollback-'));
  try {
    const bare = path.join(tmp, 'origin.git');
    const work = path.join(tmp, 'site');
    const bot = path.join(tmp, 'bot');
    const oldHash = '1111111111111111111111111111111111111111';
    const newHash = '2222222222222222222222222222222222222222';
    const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });

    execFileSync('git', ['init', '--bare', bare]);
    mkdirSync(path.join(work, 'build', 'data'), { recursive: true });
    git(work, 'init', '-b', 'main');
    git(work, 'config', 'user.name', 'Test User');
    git(work, 'config', 'user.email', 'test@example.org');
    writeFileSync(path.join(work, 'BASE_VERSION'), `${oldHash}\n`);
    writeFileSync(path.join(work, 'build', 'data', 'data.json'), '{"generated":"2026-12-05T12:00:00Z","metrics":{"m":1}}\n');
    git(work, 'add', '.');
    git(work, 'commit', '-m', 'Initial');
    git(work, 'remote', 'add', 'origin', bare);
    git(work, 'push', '-u', 'origin', 'main');

    // Step 1: Update base and push
    writeFileSync(path.join(work, 'BASE_VERSION'), `${newHash}\n`);
    git(work, 'add', 'BASE_VERSION');
    git(work, 'commit', '-m', 'Update base to 2222222');
    git(work, 'push', 'origin', 'main');

    // Step 2: Monthly refresh lands on origin/main from GitHub Actions bot
    execFileSync('git', ['clone', '--branch', 'main', bare, bot]);
    git(bot, 'config', 'user.name', 'github-actions[bot]');
    git(bot, 'config', 'user.email', 'bot@users.noreply.github.com');
    writeFileSync(path.join(bot, 'build', 'data', 'data.json'), '{"generated":"2027-01-05T12:00:00Z","metrics":{"m":2}}\n');
    git(bot, 'add', 'build/data/data.json');
    git(bot, 'commit', '-m', 'Refresh data (2027-01-05)');
    git(bot, 'push', 'origin', 'main');

    // Step 3: Follow docs/UPDATING-THE-BASE.md rollback steps in work
    git(work, 'checkout', 'main');
    git(work, 'pull', '--ff-only', 'origin', 'main');
    writeFileSync(path.join(work, 'BASE_VERSION'), `${oldHash}\n`);
    git(work, 'add', 'BASE_VERSION');
    git(work, 'commit', '-m', 'Roll back base to 1111111');
    git(work, 'push', 'origin', 'main');

    assert.equal(readFileSync(path.join(work, 'BASE_VERSION'), 'utf8').trim(), oldHash, 'BASE_VERSION must return to old hash');
    const finalData = JSON.parse(readFileSync(path.join(work, 'build', 'data', 'data.json'), 'utf8'));
    assert.equal(finalData.generated, '2027-01-05T12:00:00Z', 'Monthly refresh data must NOT be undone by base rollback');
    assert.equal(finalData.metrics.m, 2);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('J4: QCEW picks newest quarter any county has (even when first county lacks it) and multi-state Schools isolates a state whose districts are all missing while still failing on download errors', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'twky-j4-'));
  const origFetch = globalThis.fetch;
  try {
    const fQcewQ2 = readFileSync(new URL('./fixtures/qcew-21075-2026q2-recorded.csv', import.meta.url), 'utf8');
    const hQcewQ2 = readFileSync(new URL('./fixtures/qcew-21105-2026q2-recorded.csv', import.meta.url), 'utf8');
    const fQcewQ1 = fQcewQ2.replace(/,"2026","2",/g, ',"2026","1",');

    // --- Part A: QCEW where FIRST county (21075) 404s on 2026-Q2 (but has 2026-Q1), while SECOND county (21105) has 2026-Q2 ---
    const qcewCfg = normalizeConfig({
      id: 'j4-qcew',
      counties: [
        { key: 'fulton', name: 'Fulton County', short_name: 'Fulton Co.', state: 'KY', fips: '21075' },
        { key: 'hickman', name: 'Hickman County', short_name: 'Hickman Co.', state: 'KY', fips: '21105' },
      ],
      comparisons: [],
      school_districts: [],
      sources: { bls_laus: false, bls_qcew: true, census_lodes: false, census_popest: false, census_acs: false, ccd_schools: false },
      sections: ['jobs'],
      page: { title: 'J4 QCEW', heading: 'J4 QCEW', description: 'J4', lede: 'J4' },
    });

    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes('/2026/2/area/21105.csv')) return new Response(hQcewQ2, { status: 200 });
      if (u.includes('/2026/1/area/21075.csv')) return new Response(fQcewQ1, { status: 200 });
      return new Response('not found', { status: 404 });
    };

    // A1: Without saved figures -> must pick 2026-Q2, update hickman fresh, keep fulton absent, exit 2
    const qcewFile = path.join(dir, 'qcew-no-saved.json');
    const qa1 = await runRefresh({
      config: qcewCfg,
      dataFile: qcewFile,
      env: {},
      now: new Date('2026-12-30T12:00:00Z'),
      log: () => {},
      error: () => {},
    });
    assert.equal(qa1.exitCode, 2, `Expected exit 2 when first county lacks newest QCEW quarter, got ${qa1.exitCode}`);
    assert.equal(qa1.metrics['hickman.qcew_jobs']?.period, '2026-Q2', 'Second county must update to 2026-Q2');
    assert.equal(qa1.metrics['hickman.qcew_jobs']?.value, 948);
    assert.equal(qa1.metrics['hickman.qcew_jobs']?.stale, false);
    assert.equal(qa1.metrics['fulton.qcew_jobs'], undefined, 'First county missing 2026-Q2 must stay absent (not fall back to Q1)');

    // A2: With saved 2026-Q2 figures for BOTH counties -> hickman stays fresh at 2026-Q2, ONLY fulton goes stale (not all 69 figures!)
    const seededQcew = {
      generated: '2026-12-05T12:00:00Z',
      last_checked: '2026-12-05T12:00:00Z',
      metrics: {
        ...parseQcewCsv(fQcewQ2, qcewCfg.counties[0], 2026, 2),
        ...parseQcewCsv(hQcewQ2, qcewCfg.counties[1], 2026, 2),
      },
    };
    const qcewSavedFile = path.join(dir, 'qcew-saved.json');
    writeFileSync(qcewSavedFile, JSON.stringify(seededQcew, null, 2));
    const qa2 = await runRefresh({
      config: qcewCfg,
      dataFile: qcewSavedFile,
      env: {},
      now: new Date('2026-12-30T13:00:00Z'),
      log: () => {},
      error: () => {},
    });
    assert.equal(qa2.exitCode, 2);
    assert.equal(qa2.metrics['hickman.qcew_jobs']?.stale, false, 'Hickman 2026-Q2 must remain fresh when Fulton lacks 2026-Q2');
    assert.equal(qa2.metrics['hickman.qcew_jobs']?.period, '2026-Q2');
    assert.equal(qa2.metrics['fulton.qcew_jobs']?.stale, true, 'Fulton saved 2026-Q2 must be kept and marked stale');
    assert.equal(qa2.metrics['fulton.qcew_jobs']?.value, 2284);

    // --- Part B: Two-state Schools where ALL districts in state 21 are missing, while state 47 succeeds ---
    const schoolsCfg = normalizeConfig({
      id: 'j4-schools',
      counties: [
        { key: 'fulton_ky', name: 'Fulton County', short_name: 'Fulton KY', state: 'KY', fips: '21075' },
        { key: 'obion_tn', name: 'Obion County', short_name: 'Obion TN', state: 'TN', fips: '47131' },
      ],
      comparisons: [],
      school_districts: [
        { key: 'ky_dist', name: 'Missing KY District', county: 'Fulton', state: 'KY', state_fips: '21', leaid: '2102100' },
        { key: 'tn_dist', name: 'Present TN District', county: 'Obion', state: 'TN', state_fips: '47', leaid: '4703240' },
      ],
      sources: { bls_laus: false, bls_qcew: false, census_lodes: false, census_popest: false, census_acs: false, ccd_schools: true },
      sections: ['schools'],
      page: { title: 'J4 Schools', heading: 'J4 Schools', description: 'J4', lede: 'J4' },
    });

    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes('/2024/?fips=21')) {
        // Populated KY directory containing other districts, but NONE of our configured KY districts
        return new Response(JSON.stringify({
          results: [{ year: 2024, leaid: '2199001', enrollment: 1000, teachers_total_fte: 70 }],
        }), { status: 200 });
      }
      if (u.includes('/2024/?fips=47')) {
        return new Response(JSON.stringify({
          results: [{ year: 2024, leaid: '4703240', enrollment: 3100, teachers_total_fte: 200 }],
        }), { status: 200 });
      }
      return new Response(JSON.stringify({ results: [] }), { status: 200 });
    };

    // B1: Without saved figures -> TN district updates fresh, KY district absent, exit 2
    const schoolsFile = path.join(dir, 'schools-no-saved.json');
    const sb1 = await runRefresh({
      config: schoolsCfg,
      dataFile: schoolsFile,
      env: {},
      now: new Date('2026-12-30T12:00:00Z'),
      log: () => {},
      error: () => {},
    });
    assert.equal(sb1.exitCode, 2, `Expected exit 2 when one state's districts are all missing, got ${sb1.exitCode}`);
    assert.equal(sb1.metrics['schools.tn_dist.enrollment']?.value, 3100);
    assert.equal(sb1.metrics['schools.tn_dist.enrollment']?.stale, false);
    assert.equal(sb1.metrics['schools.ky_dist.enrollment'], undefined);

    // B2: With saved figures for BOTH states -> TN updates fresh, KY kept stale, exit 2
    const seededSchools = {
      generated: '2026-12-05T12:00:00Z',
      last_checked: '2026-12-05T12:00:00Z',
      metrics: {
        ...buildSchoolMetrics('ky_dist', { year: 2023, enrollment: 611, teachers_total_fte: 45 }),
        ...buildSchoolMetrics('tn_dist', { year: 2023, enrollment: 3050, teachers_total_fte: 198 }),
      },
    };
    const schoolsSavedFile = path.join(dir, 'schools-saved.json');
    writeFileSync(schoolsSavedFile, JSON.stringify(seededSchools, null, 2));
    const sb2 = await runRefresh({
      config: schoolsCfg,
      dataFile: schoolsSavedFile,
      env: {},
      now: new Date('2026-12-30T13:00:00Z'),
      log: () => {},
      error: () => {},
    });
    assert.equal(sb2.exitCode, 2);
    assert.equal(sb2.metrics['schools.tn_dist.enrollment']?.value, 3100);
    assert.equal(sb2.metrics['schools.tn_dist.enrollment']?.period, '2024-25');
    assert.equal(sb2.metrics['schools.tn_dist.enrollment']?.stale, false);
    assert.equal(sb2.metrics['schools.ky_dist.enrollment']?.value, 611);
    assert.equal(sb2.metrics['schools.ky_dist.enrollment']?.stale, true);

    // B3: If BOTH states have zero configured districts found -> source must fail (exit 1 when no saved data)
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes('/2024/')) {
        return new Response(JSON.stringify({
          results: [{ year: 2024, leaid: '9999999', enrollment: 500, teachers_total_fte: 40 }],
        }), { status: 200 });
      }
      return new Response(JSON.stringify({ results: [] }), { status: 200 });
    };
    await assert.rejects(
      () => _fetchSchools(schoolsCfg.school_districts, 2026, { retryDelayMs: 0 }),
      /missing enrollment\/teacher data|no configured district/i,
    );

    // B4: A failed download (HTTP 500) in one state MUST still fail the whole school source!
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes('fips=21')) return new Response('server error', { status: 500 });
      if (u.includes('/2024/?fips=47')) {
        return new Response(JSON.stringify({
          results: [{ year: 2024, leaid: '4703240', enrollment: 3100, teachers_total_fte: 200 }],
        }), { status: 200 });
      }
      return new Response(JSON.stringify({ results: [] }), { status: 200 });
    };
    await assert.rejects(
      () => _fetchSchools(schoolsCfg.school_districts, 2026, { retries: 0, retryDelayMs: 0 }),
      /HTTP 500/,
    );
  } finally {
    globalThis.fetch = origFetch;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('J5: run-base.mjs warns clearly when BASE_DIR commit does not match BASE_VERSION, and stays quiet when it matches', async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'twky-j5-basedir-'));
  try {
    const proj = path.join(tmp, 'site');
    mkdirSync(proj, { recursive: true });
    cpSync(path.join(ROOT, 'starter'), proj, { recursive: true });

    const headHash = execFileSync('git', ['-C', ROOT, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    const prevHash = 'a'.repeat(40); // any other hash; GitHub Actions checks out only one commit, so HEAD~1 may not exist
    assert.notEqual(headHash, prevHash);

    const childEnv = (baseDir) => {
      const e = { ...process.env, BASE_DIR: baseDir };
      delete e.NODE_TEST_CONTEXT;
      return e;
    };

    // 1. Mismatched BASE_VERSION vs BASE_DIR -> must print a clear warning in both npm test and build:preview
    writeFileSync(path.join(proj, 'BASE_VERSION'), `${prevHash}\n`);
    const mismatchRun = spawnSync('npm', ['test'], { cwd: proj, env: childEnv(ROOT), encoding: 'utf8' });
    assert.equal(mismatchRun.status, 0, `npm test should still run: ${mismatchRun.stderr}`);
    assert.match(mismatchRun.stdout, /pass 4\b/, `Expected 4 starter tests to run:\n${mismatchRun.stdout}`);
    const mismatchOut = `${mismatchRun.stdout}\n${mismatchRun.stderr}`;
    assert.match(mismatchOut, /Warning:.*BASE_DIR.*does not match BASE_VERSION/i, `Expected BASE_DIR mismatch warning, got: ${JSON.stringify(mismatchOut)}`);
    assert.ok(mismatchOut.includes(headHash.slice(0, 7)), `Warning should include actual hash ${headHash.slice(0, 7)}`);
    assert.ok(mismatchOut.includes(prevHash.slice(0, 7)), `Warning should include expected hash ${prevHash.slice(0, 7)}`);

    const mismatchBuild = spawnSync('npm', ['run', 'build:preview'], { cwd: proj, env: childEnv(ROOT), encoding: 'utf8' });
    assert.equal(mismatchBuild.status, 0, `build:preview should still run: ${mismatchBuild.stderr}`);
    assert.match(mismatchBuild.stderr, /Warning:.*BASE_DIR.*does not match BASE_VERSION/i, `Expected BASE_DIR mismatch warning on build stderr, got: ${JSON.stringify(mismatchBuild.stderr)}`);

    // 2. Matching BASE_VERSION vs BASE_DIR -> no mismatch warning
    writeFileSync(path.join(proj, 'BASE_VERSION'), `${headHash}\n`);
    const matchRun = spawnSync('npm', ['test'], { cwd: proj, env: childEnv(ROOT), encoding: 'utf8' });
    assert.equal(matchRun.status, 0, `npm test failed on matching BASE_DIR: ${matchRun.stderr}`);
    assert.match(matchRun.stdout, /pass 4\b/, `Expected 4 starter tests to run:\n${matchRun.stdout}`);
    assert.doesNotMatch(`${matchRun.stdout}\n${matchRun.stderr}`, /does not match BASE_VERSION/i, `Unexpected mismatch warning when BASE_DIR matches`);

    // 3. Non-git BASE_DIR -> prints warning that commit cannot be verified
    const nonGitBase = path.join(tmp, 'exported-base');
    mkdirSync(path.join(nonGitBase, 'base', 'core'), { recursive: true });
    cpSync(path.join(ROOT, 'base'), path.join(nonGitBase, 'base'), { recursive: true });
    cpSync(path.join(ROOT, 'scripts'), path.join(nonGitBase, 'scripts'), { recursive: true });
    const nonGitRun = spawnSync('npm', ['test'], { cwd: proj, env: childEnv(nonGitBase), encoding: 'utf8' });
    assert.equal(nonGitRun.status, 0, `npm test failed on non-git BASE_DIR: ${nonGitRun.stderr}`);
    assert.match(nonGitRun.stdout, /pass 4\b/, `Expected 4 starter tests to run:\n${nonGitRun.stdout}`);
    assert.match(`${nonGitRun.stdout}\n${nonGitRun.stderr}`, /Warning:.*BASE_DIR.*BASE_VERSION/i, `Expected warning for non-git BASE_DIR`);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
