#!/usr/bin/env node
// Monthly data pull for the thinkwestky data page.
//
// Reads BLS LAUS, Census ACS 5-year, and NCES CCD (via the Urban Institute
// Education Data API), validates every number, and rewrites data/data.json.
//
// Rules (see README.md):
//   - Each source is fetched and validated independently. If a source fails to
//     download OR fails its sanity checks, its previous values are kept and
//     marked stale: true, while healthy sources still publish.
//   - Exit 1 only for a missing API key or when nothing valid can be written.
//
// Exit codes: 0 = all sources fresh, 1 = hard failure (nothing written),
//             2 = partial (written, but at least one source failed and is stale).

import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA_FILE = path.join(ROOT, 'data', 'data.json');
const LMA_FILE = path.join(ROOT, 'config', 'labor-market-area.json');
const OVERRIDES_FILE = path.join(ROOT, 'config', 'validation-overrides.json');

export const COUNTIES = {
  fulton: { name: 'Fulton County', fips: '21075' },
  hickman: { name: 'Hickman County', fips: '21105' },
};

// LAUS county series: LAUCN + 5-digit FIPS + 8 zeros + measure code.
// Measure codes: 03 rate, 04 unemployed, 05 employed, 06 labor force.
const MEASURES = {
  unemployment_rate: { code: '03', unit: 'percent' },
  unemployed: { code: '04', unit: 'persons' },
  employed: { code: '05', unit: 'persons' },
  labor_force: { code: '06', unit: 'persons' },
};

// Kentucky and U.S. rates, not seasonally adjusted to match the county series.
// BLS publishes annual averages as period M13 of these monthly series (requested
// with annualaverage: true); there is no separate "...A" annual series ID.
const KY_RATE_SERIES = 'LAUST210000000000003';
const US_RATE_SERIES = 'LNU04000000';

export const SCHOOL_DISTRICTS = {
  fulton_county: { name: 'Fulton County Schools', leaid: '2102100' },
  fulton_independent: { name: 'Fulton Independent Schools', leaid: '2102070' },
  hickman_county: { name: 'Hickman County Schools', leaid: '2102790' },
};

const BLS_SOURCE = 'U.S. Bureau of Labor Statistics, Local Area Unemployment Statistics';
const BLS_URL = 'https://www.bls.gov/lau/';
const CENSUS_URL = 'https://www.census.gov/programs-surveys/acs';
const SCHOOLS_SOURCE = 'NCES Common Core of Data, via Urban Institute Education Data Portal';
const SCHOOLS_URL = 'https://educationdata.urban.org/documentation/school-districts.html';

// Census variables are resolved by label, not trusted by code: Census
// renumbers subject-table columns between vintages. Each entry must match
// exactly one variable in that vintage's variables.json or the run fails.
export const CENSUS_VARS = {
  population: { table: 'base', code: 'B01003_001E', label: /^Estimate!!Total$/, concept: /^Total Population$/i, unit: 'persons' },
  median_age: { table: 'base', code: 'B01002_001E', label: /^Estimate!!Median age --!!Total:?$/, unit: 'years' },
  median_household_income: { table: 'base', code: 'B19013_001E', label: /^Estimate!!Median household income in the past 12 months/, unit: 'dollars' },
  per_capita_income: { table: 'base', code: 'B19301_001E', label: /^Estimate!!Per capita income in the past 12 months/, unit: 'dollars' },
  median_home_value: { table: 'base', code: 'B25077_001E', label: /^Estimate!!Median value \(dollars\)$/, unit: 'dollars' },
  poverty_universe: { table: 'base', code: 'B17001_001E', label: /^Estimate!!Total:?$/, concept: /^Poverty Status in the Past 12 Months by Sex by Age/i, helper: true },
  poverty_below: { table: 'base', code: 'B17001_002E', label: /^Estimate!!Total:?!!Income in the past 12 months below poverty level:?$/, helper: true },
  pct_hs_or_higher: { table: 'subject', group: 'S1501', label: /^Estimate!!Percent!!AGE BY EDUCATIONAL ATTAINMENT!!Population 25 years and over!!High school graduate or higher$/, unit: 'percent' },
  pct_bachelors_or_higher: { table: 'subject', group: 'S1501', label: /^Estimate!!Percent!!AGE BY EDUCATIONAL ATTAINMENT!!Population 25 years and over!!Bachelor's degree or higher$/, unit: 'percent' },
};

// ---------------------------------------------------------------- utilities

export function loadDotEnv(file = path.join(ROOT, '.env')) {
  if (!existsSync(file)) return;
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (!m || process.env[m[1]]) continue;
    process.env[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2');
  }
}

export async function fetchJson(url, { method = 'GET', body, timeoutMs = 120_000, retries = 2, retryDelayMs = 5000 } = {}) {
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await fetch(url, {
        method,
        headers: {
          // Some APIs (educationdata.urban.org) reject Node's default "node" user agent.
          'User-Agent': USER_AGENT,
          ...(body && { 'Content-Type': 'application/json' }),
        },
        body: body ? JSON.stringify(body) : undefined,
        redirect: 'manual', // Census redirects to an HTML page on key errors
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (res.status >= 300 && res.status < 400) {
        const loc = redactSecrets(res.headers.get('location') || '');
        const err = new Error(`redirected to ${loc} (usually a missing or invalid API key)`);
        err.status = res.status;
        err.retryable = false;
        throw err;
      }
      if (!res.ok) {
        const err = new Error(`HTTP ${res.status}`);
        err.status = res.status;
        err.retryable = res.status === 429 || res.status >= 500;
        throw err;
      }
      return await res.json();
    } catch (err) {
      lastErr = err;
      if (err?.retryable === false || attempt >= retries) break;
      await new Promise((r) => setTimeout(r, retryDelayMs * (attempt + 1)));
    }
  }
  const wrapped = new Error(redactSecrets(`${url}: ${lastErr.message}`));
  if (lastErr?.status) wrapped.status = lastErr.status;
  throw wrapped;
}

const USER_AGENT = 'thinkwestky-data-refresh/1.0 (+https://github.com/mpperrusquia-ui/thinkwestky-data)';

export function redactSecrets(text, extraSecrets = []) {
  let out = String(text ?? '');
  const secrets = [
    process.env.BLS_API_KEY,
    process.env.CENSUS_API_KEY,
    ...extraSecrets,
  ].filter((s) => typeof s === 'string' && s.length > 0);
  for (const s of secrets) {
    out = out.replaceAll(s, '***');
    const encoded = encodeURIComponent(s);
    if (encoded !== s) out = out.replaceAll(encoded, '***');
  }
  return out
    .replace(/([?&](?:key|api_key|registrationkey)=)[^&\s]+/gi, '$1***')
    .replace(/(\bkey\s*:\s*)[^\s,;'"()]+/gi, '$1***');
}

const round = (n, d) => Math.round(n * 10 ** d) / 10 ** d;

function metric(value, unit, period, source, sourceUrl, dataset, extra = {}) {
  return { value, unit, period, source, source_url: sourceUrl, stale: false, dataset, ...extra };
}

// ---------------------------------------------------------------- BLS

export const lausSeriesId = (fips, code) => `LAUCN${fips}00000000${code}`;

export async function fetchBls(seriesIds, apiKey, startYear, endYear) {
  const out = {};
  // v2 registered limit is 50 series per request.
  for (let i = 0; i < seriesIds.length; i += 50) {
    const j = await fetchJson('https://api.bls.gov/publicAPI/v2/timeseries/data/', {
      method: 'POST',
      body: {
        seriesid: seriesIds.slice(i, i + 50),
        startyear: String(startYear),
        endyear: String(endYear),
        annualaverage: true,
        registrationkey: apiKey,
      },
    });
    if (j.status !== 'REQUEST_SUCCEEDED') {
      throw new Error(redactSecrets(`BLS: ${j.status} ${(j.message || []).join('; ')}`, [apiKey]));
    }
    const missing = (j.message || []).filter((m) => /does not exist/i.test(m));
    if (missing.length) throw new Error(redactSecrets(`BLS: ${missing.join('; ')}`, [apiKey]));
    for (const m of (j.message || []).filter((msg) => /No Data/i.test(msg))) {
      console.warn(redactSecrets(`warn   BLS: ${m}`, [apiKey]));
    }
    for (const s of j.Results.series) out[s.seriesID] = s.data;
  }
  return out;
}

// Index one series' observations as { 'YYYY-MM' | 'YYYY': {value, footnotes} },
// skipping BLS "-" placeholders (e.g. months not collected).
export function indexSeries(data = []) {
  const idx = {};
  for (const d of data) {
    if (d.value == null || String(d.value).trim() === '') continue;
    const value = Number(d.value);
    if (!Number.isFinite(value)) continue;
    const month = /^M(0[1-9]|1[0-3])$/.exec(d.period)?.[1];
    if (!month) continue;
    const key = month === '13' ? d.year : `${d.year}-${month}`;
    idx[key] = { value, footnotes: (d.footnotes || []).map((f) => f.text).filter(Boolean) };
  }
  return idx;
}

export function buildBlsMetrics(raw) {
  const metrics = {};
  const idx = Object.fromEntries(Object.entries(raw).map(([id, data]) => [id, indexSeries(data)]));

  // Latest month: the newest month present for all four measures of a county.
  for (const [key, county] of Object.entries(COUNTIES)) {
    const series = Object.fromEntries(
      Object.entries(MEASURES).map(([m, { code }]) => [m, idx[lausSeriesId(county.fips, code)] || {}]),
    );
    const months = Object.keys(series.labor_force).filter((p) => p.includes('-')).sort().reverse();
    const period = months.find((p) => Object.values(series).every((s) => s[p]));
    if (!period) throw new Error(`BLS: no complete month for ${county.name}`);
    for (const [m, { code, unit }] of Object.entries(MEASURES)) {
      const obs = series[m][period];
      const note = obs.footnotes.some((f) => /preliminary/i.test(f)) ? 'preliminary' : undefined;
      metrics[`${key}.${m}`] = metric(obs.value, unit, period, BLS_SOURCE, BLS_URL, 'bls', {
        series: lausSeriesId(county.fips, code),
        ...(note && { note }),
      });
    }
  }

  // Annual averages: the last 6 years where all four rate series have one.
  const rateSeries = {
    fulton: lausSeriesId(COUNTIES.fulton.fips, '03'),
    hickman: lausSeriesId(COUNTIES.hickman.fips, '03'),
    kentucky: KY_RATE_SERIES,
    us: US_RATE_SERIES,
  };
  const years = Object.keys(idx[rateSeries.fulton] || {})
    .filter((p) => /^\d{4}$/.test(p))
    .filter((y) => Object.values(rateSeries).every((id) => idx[id]?.[y]))
    .sort()
    .slice(-6);
  if (years.length < 6) throw new Error(`BLS: only ${years.length} complete annual averages available`);
  for (const [geo, id] of Object.entries(rateSeries)) {
    for (const y of years) {
      metrics[`${geo}.unemployment_rate_annual.${y}`] = metric(
        idx[id][y].value, 'percent', y, BLS_SOURCE, BLS_URL, 'bls', { series: id },
      );
    }
  }
  return metrics;
}

// Labor market area: summed counts across the confirmed county list, rate
// derived from the sums (never an average of county rates).
export function buildLmaMetrics(raw, lma) {
  const counties = lma.counties;
  const lf = counties.map((c) => indexSeries(raw[lausSeriesId(c.fips, '06')]));
  const un = counties.map((c) => indexSeries(raw[lausSeriesId(c.fips, '04')]));
  const months = Object.keys(lf[0]).filter((p) => p.includes('-')).sort().reverse();
  const period = months.find((p) => lf.every((s) => s[p]) && un.every((s) => s[p]));
  if (!period) throw new Error('BLS: no month with data for every labor market area county');
  const laborForce = lf.reduce((a, s) => a + s[period].value, 0);
  const unemployed = un.reduce((a, s) => a + s[period].value, 0);
  const preliminary = [...lf, ...un].some((s) => s[period].footnotes.some((f) => /preliminary/i.test(f)));
  const note = `Sum of ${counties.map((c) => `${c.name}, ${c.state}`).join('; ')}`;
  const extra = { note, ...(preliminary && { preliminary: true }) };
  return {
    'lma.labor_force': metric(laborForce, 'persons', period, BLS_SOURCE, BLS_URL, 'bls_lma', extra),
    'lma.unemployed': metric(unemployed, 'persons', period, BLS_SOURCE, BLS_URL, 'bls_lma', extra),
    'lma.unemployment_rate': metric(round((unemployed / laborForce) * 100, 1), 'percent', period, BLS_SOURCE, BLS_URL, 'bls_lma', {
      note: `${note}. Rate derived from summed totals.`,
      ...(preliminary && { preliminary: true }),
    }),
  };
}

// ---------------------------------------------------------------- Census

async function newestAcsVintage() {
  const catalog = await fetchJson('https://api.census.gov/data.json');
  const vintages = (name) =>
    new Set(catalog.dataset.filter((d) => d.c_dataset?.join('/') === name && d.c_vintage).map((d) => d.c_vintage));
  const base = vintages('acs/acs5');
  const subject = vintages('acs/acs5/subject');
  const both = [...base].filter((v) => subject.has(v)).sort((a, b) => b - a);
  if (!both.length) throw new Error('Census: could not find an ACS 5-year vintage');
  return both[0];
}

export function resolveCensusVars(baseVars, subjectVars) {
  const resolved = {};
  for (const [key, spec] of Object.entries(CENSUS_VARS)) {
    const vars = spec.table === 'base' ? baseVars : subjectVars;
    let code;
    if (spec.code) {
      const v = vars[spec.code];
      if (!v || !spec.label.test(v.label) || (spec.concept && !spec.concept.test(v.concept || ''))) {
        throw new Error(`Census: ${spec.code} no longer means "${key}" (label: ${v?.label ?? 'missing'})`);
      }
      code = spec.code;
    } else {
      const hits = Object.entries(vars).filter(
        ([c, v]) => c.startsWith(`${spec.group}_`) && c.endsWith('E') && spec.label.test(v.label),
      );
      if (hits.length !== 1) throw new Error(`Census: expected one ${spec.group} variable for "${key}", found ${hits.length}`);
      code = hits[0][0];
    }
    resolved[key] = { ...spec, code };
  }
  return resolved;
}

export function buildCensusMetrics(vintage, vars, baseRows, subjectRows) {
  const period = `${vintage - 4}-${vintage}`;
  const source = `U.S. Census Bureau, American Community Survey 5-Year Estimates, ${vintage - 4}–${vintage}`;
  const url = CENSUS_URL;
  const table = (rows) => {
    const [header, ...data] = rows;
    return Object.fromEntries(data.map((r) => [r[header.indexOf('county')], Object.fromEntries(header.map((h, i) => [h, r[i]]))]));
  };
  const base = table(baseRows);
  const subject = table(subjectRows);
  const metrics = {};
  for (const [key, county] of Object.entries(COUNTIES)) {
    const countyCode = county.fips.slice(2);
    const val = (k) => {
      const v = vars[k];
      const raw = (v.table === 'base' ? base : subject)[countyCode]?.[v.code];
      const blank = raw == null || String(raw).trim() === '';
      const n = blank ? NaN : Number(raw);
      // Census uses large negative sentinels (e.g. -666666666) for "no estimate".
      if (blank || !Number.isFinite(n) || n < 0) {
        throw new Error(`Census: no usable value for ${v.code} in ${county.name} (${raw})`);
      }
      return n;
    };
    for (const [k, v] of Object.entries(vars)) {
      if (v.helper) continue;
      metrics[`${key}.${k}`] = metric(val(k), v.unit, period, source, url, 'census', { series: v.code });
    }
    const povUniverse = val('poverty_universe');
    if (povUniverse <= 0) {
      throw new Error(`Census: poverty universe must be positive in ${county.name} (${povUniverse})`);
    }
    metrics[`${key}.poverty_rate`] = metric(
      round((val('poverty_below') / povUniverse) * 100, 1), 'percent', period, source, url, 'census',
      { series: `${vars.poverty_below.code} / ${vars.poverty_universe.code}` },
    );
  }
  return metrics;
}

async function fetchCensus(apiKey) {
  const vintage = await newestAcsVintage();
  const root = `https://api.census.gov/data/${vintage}/acs/acs5`;
  const [baseVars, subjectVars] = await Promise.all([
    fetchJson(`${root}/variables.json`).then((j) => j.variables),
    fetchJson(`${root}/subject/variables.json`).then((j) => j.variables),
  ]);
  const vars = resolveCensusVars(baseVars, subjectVars);
  const codes = (t) => Object.values(vars).filter((v) => v.table === t).map((v) => v.code).join(',');
  const geo = `for=county:${Object.values(COUNTIES).map((c) => c.fips.slice(2)).join(',')}&in=state:21`;
  const [baseRows, subjectRows] = await Promise.all([
    fetchJson(`${root}?get=NAME,${codes('base')}&${geo}&key=${apiKey}`),
    fetchJson(`${root}/subject?get=NAME,${codes('subject')}&${geo}&key=${apiKey}`),
  ]);
  return buildCensusMetrics(Number(vintage), vars, baseRows, subjectRows);
}

// ---------------------------------------------------------------- Schools

function parsePositiveNum(raw) {
  if (raw == null || String(raw).trim() === '') return null;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : null;
}

// Urban's `year` is the fall of the school year (2024 = 2024–25).
export function buildSchoolMetrics(key, rec) {
  const year = Number(rec.year);
  const enrollment = parsePositiveNum(rec.enrollment);
  const teachers = parsePositiveNum(rec.teachers_total_fte);
  if (!Number.isInteger(year) || enrollment == null || teachers == null) {
    throw new Error(`Schools: invalid record for ${key}`);
  }
  const period = `${year}-${String((year + 1) % 100).padStart(2, '0')}`;
  const m = (value, unit, series) =>
    metric(value, unit, period, SCHOOLS_SOURCE, SCHOOLS_URL, 'schools', { series });
  return {
    [`schools.${key}.enrollment`]: m(enrollment, 'students', 'enrollment'),
    [`schools.${key}.teachers_fte`]: m(teachers, 'fte', 'teachers_total_fte'),
    [`schools.${key}.student_teacher_ratio`]: m(round(enrollment / teachers, 1), 'ratio', 'enrollment / teachers_total_fte'),
  };
}

export async function fetchSchools(
  thisYear = new Date().getUTCFullYear(),
  { timeoutMs = 60_000, totalBudgetMs = 300_000, retries = 1, retryDelayMs = 5000 } = {},
) {
  const started = Date.now();
  const stateFips = '21';
  for (let y = thisYear; y >= thisYear - 5; y--) {
    const remaining = totalBudgetMs - (Date.now() - started);
    if (remaining <= 0) throw new Error(`Schools: exceeded total time budget (${totalBudgetMs}ms)`);
    let j;
    try {
      j = await fetchJson(
        `https://educationdata.urban.org/api/v1/school-districts/ccd/directory/${y}/?fips=${stateFips}`,
        { timeoutMs: Math.min(timeoutMs, remaining), retries, retryDelayMs },
      );
    } catch (err) {
      if (err?.status === 404) continue;
      throw err;
    }
    const results = Array.isArray(j?.results) ? j.results : [];
    if (!results.length) continue;
    // Skip years whose directory rows exist but have not published enrollment/teacher counts yet.
    const hasPopulatedData = results.some(
      (r) => parsePositiveNum(r.enrollment) != null && parsePositiveNum(r.teachers_total_fte) != null,
    );
    if (!hasPopulatedData) continue;

    const byLeaid = new Map(results.map((r) => [String(r.leaid), r]));
    const metrics = {};
    const missingDistricts = [];
    for (const [key, d] of Object.entries(SCHOOL_DISTRICTS)) {
      const r = byLeaid.get(d.leaid);
      const enrollment = r ? parsePositiveNum(r.enrollment) : null;
      const teachers = r ? parsePositiveNum(r.teachers_total_fte) : null;
      if (!r || enrollment == null || teachers == null) {
        missingDistricts.push(`${d.name} (${d.leaid})`);
        continue;
      }
      Object.assign(metrics, buildSchoolMetrics(key, {
        year: Number(r.year) || y,
        enrollment,
        teachers_total_fte: teachers,
      }));
    }
    if (missingDistricts.length) {
      throw new Error(`Schools: missing enrollment/teacher data in ${y} for ${missingDistricts.join(', ')}`);
    }
    return metrics;
  }
  throw new Error('Schools: no populated state directory found in the last 6 years');
}

// ---------------------------------------------------------------- validation

// Parse a period into { type, sortKey } so periods are compared by type, never
// as plain strings. School years (e.g. 2011-12) are identified by dataset/unit
// first so they are never confused with YYYY-MM calendar months.
export function parsePeriod(period, { dataset, unit } = {}) {
  const s = String(period ?? '').trim();
  let m;
  const isSchool = dataset === 'schools' || unit === 'students' || unit === 'fte' || unit === 'ratio';
  if (isSchool) {
    m = /^(\d{4})-(\d{2})$/.exec(s);
    if (!m) return null;
    const start = Number(m[1]);
    if (Number(m[2]) !== (start + 1) % 100) return null;
    return { type: 'school_year', sortKey: [start, start + 1] };
  }
  if ((m = /^(\d{4})-(\d{4})$/.exec(s))) {
    const start = Number(m[1]);
    const end = Number(m[2]);
    if (end < start) return null;
    return { type: 'year_range', sortKey: [end, start] };
  }
  if ((m = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(s))) {
    return { type: 'month', sortKey: [Number(m[1]), Number(m[2])] };
  }
  if ((m = /^(\d{4})$/.exec(s))) {
    return { type: 'year', sortKey: [Number(m[1]), 0] };
  }
  return null;
}

export function comparePeriods(a, b, meta = {}) {
  const pa = parsePeriod(a, meta);
  const pb = parsePeriod(b, meta);
  if (!pa || !pb || pa.type !== pb.type) return null;
  if (pa.sortKey[0] !== pb.sortKey[0]) return pa.sortKey[0] - pb.sortKey[0];
  return pa.sortKey[1] - pb.sortKey[1];
}

export function loadOverrides(file = OVERRIDES_FILE) {
  if (!existsSync(file)) return [];
  const parsed = JSON.parse(readFileSync(file, 'utf8'));
  return Array.isArray(parsed?.overrides) ? parsed.overrides : [];
}

function matchesOverride(overrides, key, m, todayUtc) {
  return overrides.some((o) =>
    o && o.metric === key
    && o.period === m.period
    && typeof o.value === 'number' && Number.isFinite(o.value) && o.value === m.value
    && typeof o.reason === 'string' && o.reason.trim().length > 0
    && typeof o.expires === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(o.expires) && todayUtc <= o.expires);
}

// Returns a list of problems. Any problem fails validation before writing.
export function sanityCheck(metrics, previous = {}, { overrides = [], now = new Date() } = {}) {
  const problems = [];
  const v = (k) => metrics[k]?.value;
  const todayUtc = now.toISOString().slice(0, 10);

  const checkDriftPct = (key, m, maxFrac) => {
    const prior = previous[key]?.value;
    if (!(typeof prior === 'number' && prior > 0)) return;
    if (matchesOverride(overrides, key, m, todayUtc)) return;
    if (Math.abs(m.value - prior) / prior > maxFrac) {
      problems.push(`${key}: value ${m.value} is more than ${Math.round(maxFrac * 100)}% away from prior value ${prior}`);
    }
  };
  const checkDriftAbs = (key, m, maxDiff, unitLabel = '') => {
    const prior = previous[key]?.value;
    if (!(typeof prior === 'number' && Number.isFinite(prior))) return;
    if (matchesOverride(overrides, key, m, todayUtc)) return;
    if (Math.abs(m.value - prior) > maxDiff) {
      problems.push(`${key}: value ${m.value} differs by more than ${maxDiff}${unitLabel} from prior value ${prior}`);
    }
  };

  for (const [k, m] of Object.entries(metrics)) {
    const field = k.split('.')[1] || '';
    const schoolField = k.startsWith('schools.') ? (k.split('.')[2] || '') : '';
    if (typeof m.value !== 'number' || !Number.isFinite(m.value)) problems.push(`${k}: not a number (${m.value})`);
    if (!m.period || !m.source || !m.source_url) problems.push(`${k}: missing provenance`);
    if (/unemployment_rate/.test(k) && !(m.value >= 0 && m.value <= 30)) problems.push(`${k}: rate ${m.value} outside 0–30`);
    if (m.unit === 'percent' && !(m.value >= 0 && m.value <= 100)) problems.push(`${k}: percent ${m.value} outside 0–100`);

    // Domain limits (never skipped by overrides)
    if (field === 'population' && !(m.value >= 50 && m.value <= 50_000_000)) {
      problems.push(`${k}: population ${m.value} outside 50–50,000,000`);
    }
    if (field === 'median_age' && !(m.value >= 15 && m.value <= 75)) {
      problems.push(`${k}: median age ${m.value} outside 15–75`);
    }
    if (field === 'median_household_income' && !(m.value >= 10_000 && m.value <= 500_000)) {
      problems.push(`${k}: median household income ${m.value} outside $10,000–$500,000`);
    }
    if (field === 'per_capita_income' && !(m.value >= 5_000 && m.value <= 300_000)) {
      problems.push(`${k}: per capita income ${m.value} outside $5,000–$300,000`);
    }
    if (field === 'median_home_value' && !(m.value >= 15_000 && m.value <= 5_000_000)) {
      problems.push(`${k}: median home value ${m.value} outside $15,000–$5,000,000`);
    }
    if (schoolField === 'enrollment' && !(m.value > 0 && m.value <= 2_000_000)) {
      problems.push(`${k}: enrollment ${m.value} outside 1–2,000,000`);
    }
    if (schoolField === 'teachers_fte' && !(m.value > 0 && m.value <= 200_000)) {
      problems.push(`${k}: teachers FTE ${m.value} outside 0–200,000`);
    }
    if (/student_teacher_ratio/.test(k) && !(m.value >= 3 && m.value <= 40)) {
      problems.push(`${k}: ratio ${m.value} outside 3–40`);
    }

    // Previous-period check (never skipped by overrides)
    const prevMetric = previous[k];
    if (prevMetric?.period && m.period) {
      const cmp = comparePeriods(m.period, prevMetric.period, {
        dataset: m.dataset || prevMetric.dataset,
        unit: m.unit || prevMetric.unit,
      });
      if (cmp === null) {
        problems.push(`${k}: incompatible period format (${m.period} vs prior ${prevMetric.period})`);
      } else if (cmp < 0) {
        problems.push(`${k}: period ${m.period} is older than prior period ${prevMetric.period}`);
      }
    }

    // Previous-value drift checks (skippable only with a matching, unexpired override)
    if (typeof m.value === 'number' && Number.isFinite(m.value)) {
      if (field === 'population') checkDriftPct(k, m, 0.25);
      else if (field === 'median_age') checkDriftPct(k, m, 0.15);
      else if (field === 'median_household_income' || field === 'per_capita_income' || field === 'median_home_value') checkDriftPct(k, m, 0.40);
      else if (field === 'poverty_rate' || field === 'pct_hs_or_higher' || field === 'pct_bachelors_or_higher') checkDriftAbs(k, m, 15, ' points');
      else if (schoolField === 'enrollment' || schoolField === 'teachers_fte') checkDriftPct(k, m, 0.50);
      else if (schoolField === 'student_teacher_ratio') checkDriftPct(k, m, 0.75);
      else if (field === 'unemployment_rate_annual') checkDriftAbs(k, m, 2.0, ' points');
    }
  }

  // Education attainment invariant: bachelor's or higher cannot exceed high school or higher.
  for (const geo of Object.keys(COUNTIES)) {
    const hs = v(`${geo}.pct_hs_or_higher`);
    const bach = v(`${geo}.pct_bachelors_or_higher`);
    if (typeof hs === 'number' && typeof bach === 'number' && Number.isFinite(hs) && Number.isFinite(bach) && bach > hs) {
      problems.push(`${geo}: pct_bachelors_or_higher (${bach}%) exceeds pct_hs_or_higher (${hs}%)`);
    }
  }

  // School district consistency: if any school metric is present for a district, all three must be consistent.
  const schoolKeys = new Set(Object.keys(metrics).filter((k) => k.startsWith('schools.')).map((k) => k.split('.')[1]));
  for (const d of schoolKeys) {
    const enr = v(`schools.${d}.enrollment`);
    const fte = v(`schools.${d}.teachers_fte`);
    const ratio = v(`schools.${d}.student_teacher_ratio`);
    if (!(typeof enr === 'number' && enr > 0 && typeof fte === 'number' && fte > 0 && typeof ratio === 'number' && Number.isFinite(ratio))) {
      problems.push(`schools.${d}: missing or non-positive enrollment/teachers/ratio`);
    } else if (Math.abs(enr / fte - ratio) > 0.15) {
      problems.push(`schools.${d}: student_teacher_ratio (${ratio}) does not match enrollment/teachers (${round(enr / fte, 2)})`);
    }
  }

  // Never roll back the newest annual unemployment average year for any geography.
  const maxAnnual = (obj) => {
    const out = {};
    for (const [k, m] of Object.entries(obj)) {
      const hit = /^([^.]+)\.unemployment_rate_annual\.(\d{4})$/.exec(k);
      if (!hit) continue;
      const yr = Number(hit[2]);
      if (m && yr > (out[hit[1]] ?? -Infinity)) out[hit[1]] = yr;
    }
    return out;
  };
  const nextAnnual = maxAnnual(metrics);
  const prevAnnual = maxAnnual(previous);
  for (const [geo, yr] of Object.entries(nextAnnual)) {
    if (prevAnnual[geo] != null && yr < prevAnnual[geo]) {
      problems.push(`${geo}: newest annual unemployment average ${yr} is older than prior ${prevAnnual[geo]}`);
    }
  }

  for (const geo of [...Object.keys(COUNTIES), 'lma']) {
    const keys = ['labor_force', 'unemployed', 'employed', 'unemployment_rate'].map((f) => `${geo}.${f}`);
    if (!keys.some((k) => metrics[k] != null)) continue;
    const lf = v(`${geo}.labor_force`);
    const un = v(`${geo}.unemployed`);
    const emp = v(`${geo}.employed`);
    const rate = v(`${geo}.unemployment_rate`);
    const requireEmp = geo !== 'lma';
    if (!(typeof lf === 'number' && Number.isFinite(lf) && lf > 0)) {
      problems.push(`${geo}: labor_force must be a positive number (${lf})`);
      continue;
    }
    if (!(typeof un === 'number' && Number.isFinite(un) && un >= 0)) {
      problems.push(`${geo}: unemployed missing or invalid (${un})`);
      continue;
    }
    if (requireEmp && !(typeof emp === 'number' && Number.isFinite(emp) && emp >= 0)) {
      problems.push(`${geo}: employed missing or invalid (${emp})`);
      continue;
    }
    if (!(typeof rate === 'number' && Number.isFinite(rate) && rate >= 0)) {
      problems.push(`${geo}: unemployment_rate missing or invalid (${rate})`);
      continue;
    }
    if (requireEmp && emp + un !== lf) {
      problems.push(`${geo}: employed (${emp}) + unemployed (${un}) = ${emp + un}, not labor force (${lf})`);
    }
    if (!requireEmp && un > lf) {
      problems.push(`${geo}: unemployed (${un}) exceeds labor force (${lf})`);
    }
    if (requireEmp && emp === un) problems.push(`${geo}: employed equals unemployed (${emp})`);
    // Published counts are rounded to integers (±0.5) and rates to 0.1% (±0.05);
    // derive tolerance from worst-case rounding of unrounded counts.
    const maxRate = lf > 0.5 ? ((un + 0.5) / (lf - 0.5)) * 100 + 0.055 : Infinity;
    const minRate = (Math.max(0, un - 0.5) / (lf + 0.5)) * 100 - 0.055;
    if (!Number.isFinite(rate) || rate < minRate || rate > maxRate) {
      problems.push(`${geo}: published rate ${rate} does not match unemployed/labor force (${round((un / lf) * 100, 2)})`);
    }
    const prior = previous[`${geo}.labor_force`]?.value;
    if (prior && !matchesOverride(overrides, `${geo}.labor_force`, metrics[`${geo}.labor_force`], todayUtc) && Math.abs(lf - prior) / prior > 0.5) {
      problems.push(`${geo}: labor force ${lf} is more than 50% away from prior value ${prior}`);
    }
  }
  return problems;
}

// ---------------------------------------------------------------- merge

// Fresh metrics replace everything from their dataset. For a failed dataset,
// the previous values are carried forward with stale: true.
export function merge(previous, fresh, failedDatasets) {
  const out = {};
  for (const [k, m] of Object.entries(previous)) {
    if (failedDatasets.has(m.dataset)) out[k] = { ...m, stale: true };
  }
  Object.assign(out, fresh);
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => a.localeCompare(b)));
}

// True only when a figure was added/removed or its value, unit, or period changed.
// Metadata-only changes (stale marks, source_url, notes) still save to data.json
// without advancing `generated`.
export function figuresChanged(previous, next) {
  const prevKeys = Object.keys(previous || {});
  const nextKeys = Object.keys(next || {});
  if (prevKeys.length !== nextKeys.length) return true;
  for (const k of nextKeys) {
    const a = previous[k];
    const b = next[k];
    if (!a || !b) return true;
    if (a.value !== b.value || a.unit !== b.unit || a.period !== b.period) return true;
  }
  return false;
}

// ---------------------------------------------------------------- main

export async function runRefresh({
  dataFile = DATA_FILE,
  lmaFile = LMA_FILE,
  overridesFile = OVERRIDES_FILE,
  env = process.env,
  now = new Date(),
  fetchers,
  log = console.log,
  error = console.error,
} = {}) {
  const missing = ['BLS_API_KEY', 'CENSUS_API_KEY'].filter((k) => !env[k]);
  if (missing.length) {
    error(`ERROR: ${missing.join(' and ')} ${missing.length > 1 ? 'are' : 'is'} not set.`);
    error('In GitHub Actions, add them as repository secrets. Locally, copy .env.example to .env and fill them in.');
    return { exitCode: 1, wrote: false, errors: ['missing API key'] };
  }

  const previousFile = existsSync(dataFile) ? JSON.parse(readFileSync(dataFile, 'utf8')) : { metrics: {} };
  const previous = previousFile.metrics || {};
  const lma = existsSync(lmaFile) ? JSON.parse(readFileSync(lmaFile, 'utf8')) : { confirmed: false, counties: [] };
  const lmaEnabled = lma.confirmed === true && lma.counties?.length > 0;
  const overrides = loadOverrides(overridesFile);

  const thisYear = now.getUTCFullYear();
  const countySeries = Object.values(COUNTIES).flatMap((c) =>
    Object.values(MEASURES).map((m) => lausSeriesId(c.fips, m.code)),
  );
  const sources = fetchers || {
    bls: async () => buildBlsMetrics(await fetchBls([...countySeries, KY_RATE_SERIES, US_RATE_SERIES], env.BLS_API_KEY, thisYear - 8, thisYear)),
    bls_lma: async () => {
      const ids = lma.counties.flatMap((c) => [lausSeriesId(c.fips, '06'), lausSeriesId(c.fips, '04')]);
      return buildLmaMetrics(await fetchBls(ids, env.BLS_API_KEY, thisYear - 1, thisYear), lma);
    },
    census: () => fetchCensus(env.CENSUS_API_KEY),
    schools: () => fetchSchools(thisYear),
  };

  const fresh = {};
  const failed = new Set();
  const errors = [];
  const run = async (dataset, fn) => {
    try {
      const batch = await fn();
      const prevForDataset = Object.fromEntries(
        Object.entries(previous).filter(([, m]) => m.dataset === dataset),
      );
      const problems = sanityCheck(batch, prevForDataset, { overrides, now });
      if (problems.length) {
        failed.add(dataset);
        for (const p of problems) {
          const msg = redactSecrets(`${dataset} validation: ${p}`);
          errors.push(msg);
          error(`FAILED ${msg}`);
        }
        return;
      }
      Object.assign(fresh, batch);
      log(`ok     ${dataset}`);
    } catch (err) {
      const msg = redactSecrets(err.message);
      failed.add(dataset);
      errors.push(`${dataset}: ${msg}`);
      error(`FAILED ${dataset}: ${msg}`);
    }
  };

  await run('bls', sources.bls);
  if (lmaEnabled && sources.bls_lma) await run('bls_lma', sources.bls_lma);
  await run('census', sources.census);
  await run('schools', sources.schools);

  const metrics = merge(previous, fresh, failed);
  // Drop LMA figures entirely if the area is not (or no longer) confirmed.
  if (!lmaEnabled) for (const k of Object.keys(metrics)) if (k.startsWith('lma.')) delete metrics[k];

  if (Object.keys(metrics).length === 0) {
    error('\nNo valid metrics available. data.json was NOT written.');
    return { exitCode: 1, wrote: false, errors };
  }

  const nowIso = now.toISOString().replace(/\.\d{3}Z$/, 'Z');
  const dataFiguresChanged = figuresChanged(previous, metrics);
  const generated = dataFiguresChanged || !previousFile.generated ? nowIso : previousFile.generated;
  const out = { generated, last_checked: nowIso, metrics };
  writeFileSync(dataFile, `${JSON.stringify(out, null, 2)}\n`);
  const wrote = true;
  if (dataFiguresChanged) {
    log(`\nWrote ${Object.keys(metrics).length} metrics to data/data.json`);
  } else {
    log(`\nNo figure changes; updated last_checked (${nowIso}) in data/data.json`);
  }

  if (errors.length) {
    error(`\n${errors.length} source problem(s); previous values kept and marked stale:`);
    for (const e of errors) error(`  - ${e}`);
    return { exitCode: 2, wrote, errors, metrics };
  }
  return { exitCode: 0, wrote, errors, metrics };
}

async function main() {
  loadDotEnv();
  const res = await runRefresh();
  if (res.exitCode) process.exit(res.exitCode);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(redactSecrets(err?.stack || err?.message || err));
    process.exit(1);
  });
}
