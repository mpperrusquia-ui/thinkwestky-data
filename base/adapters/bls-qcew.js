// BLS Quarterly Census of Employment and Wages (QCEW) adapter. Keyless, zero dependencies.
// Source CSV API: https://data.bls.gov/cew/data/api/{year}/{quarter}/area/{fips}.csv
//
// Rules:
//   - Totals come from own_code=0 (Total Covered), industry_code=10 (Total, all industries), agglvl_code=70.
//   - Industry breakdown covers Private sector only (own_code=5, agglvl_code=73 supersectors 1011–1027).
//   - disclosure_code === 'N' means BLS suppressed employment and wages for confidentiality and wrote 0.
//     NEVER store or display that 0: store { value: null, disclosed: false } and NEVER sum industry rows.
//   - A 404 for an unpublished quarter is normal and falls back to the preceding quarter.

import { DEFAULT_USER_AGENT, fetchBuffer, metric, parseCsv, parseFiniteNum, PARTIAL_MISSING } from '../core/http.js';

export const QCEW_SOURCE = 'U.S. Bureau of Labor Statistics, Quarterly Census of Employment and Wages';
export const QCEW_URL = 'https://www.bls.gov/cew/';

// Official BLS QCEW NAICS supersector codes & titles (verified against industry_titles.csv).
export const QCEW_PRIVATE_SUPERSECTORS = [
  ['1011', 'Natural resources and mining'],
  ['1012', 'Construction'],
  ['1013', 'Manufacturing'],
  ['1021', 'Trade, transportation, and utilities'],
  ['1022', 'Information'],
  ['1023', 'Financial activities'],
  ['1024', 'Professional and business services'],
  ['1025', 'Education and health services'],
  ['1026', 'Leisure and hospitality'],
  ['1027', 'Other services'],
];

const QUARTER_MONTH3 = { 1: 'March', 2: 'June', 3: 'September', 4: 'December' };

const REQUIRED_COLS = [
  'area_fips', 'own_code', 'industry_code', 'agglvl_code', 'year', 'qtr',
  'disclosure_code', 'qtrly_estabs', 'month3_emplvl', 'avg_wkly_wage',
];

export function qcewCsvUrl(year, quarter, fips5) {
  return `https://data.bls.gov/cew/data/api/${year}/${quarter}/area/${fips5}.csv`;
}

// Generate candidate (year, qtr) pairs stepping backwards from now (newest first).
export function candidateQuarters(now = new Date(), count = 8) {
  let y = now.getUTCFullYear();
  let q = Math.floor(now.getUTCMonth() / 3) + 1;
  const out = [];
  for (let i = 0; i < count; i++) {
    out.push({ year: y, qtr: q });
    q -= 1;
    if (q < 1) { q = 4; y -= 1; }
  }
  return out;
}

export function parseQcewCsv(csvText, county, expectedYear, expectedQtr) {
  const { headers, rows } = parseCsv(csvText, { label: `QCEW (${county.name})` });
  for (const col of REQUIRED_COLS) {
    if (!headers.includes(col)) {
      throw new Error(`QCEW: missing required column "${col}" for ${county.name}`);
    }
  }
  const fipsRows = rows.filter((r) => String(r.area_fips).trim() === county.fips);
  if (!fipsRows.length) {
    throw new Error(`QCEW: county FIPS ${county.fips} (${county.name}) missing from CSV`);
  }

  const period = `${expectedYear}-Q${expectedQtr}`;
  const month3Name = QUARTER_MONTH3[expectedQtr];
  const findRow = (own, ind, agglvl) => fipsRows.find((r) =>
    String(r.own_code).trim() === own
    && String(r.industry_code).trim() === ind
    && String(r.agglvl_code).trim() === agglvl);

  const totalRow = findRow('0', '10', '70');
  if (!totalRow) {
    throw new Error(`QCEW: missing total covered row (own_code=0, industry_code=10, agglvl_code=70) for ${county.name}`);
  }
  if (String(totalRow.year).trim() !== String(expectedYear) || String(totalRow.qtr).trim() !== String(expectedQtr)) {
    throw new Error(`QCEW: period mismatch in CSV (got ${totalRow.year}-Q${totalRow.qtr}, expected ${period})`);
  }

  const out = {};
  const totalDisclosed = String(totalRow.disclosure_code).trim() !== 'N';
  const estabs = parseFiniteNum(totalRow.qtrly_estabs);
  if (estabs == null) throw new Error(`QCEW: invalid qtrly_estabs for ${county.name}`);
  out[`${county.key}.qcew_establishments`] = metric(
    Math.round(estabs), 'establishments', period, 'quarter', QCEW_SOURCE, QCEW_URL, 'qcew',
    { ownership: 'Total Covered' },
  );

  if (!totalDisclosed) {
    out[`${county.key}.qcew_jobs`] = metric(
      null, 'jobs', period, 'quarter', QCEW_SOURCE, QCEW_URL, 'qcew',
      { disclosed: false, ownership: 'Total Covered', note: `${month3Name} workplace jobs` },
    );
    out[`${county.key}.qcew_avg_weekly_wage`] = metric(
      null, 'dollars', period, 'quarter', QCEW_SOURCE, QCEW_URL, 'qcew',
      { disclosed: false, ownership: 'Total Covered' },
    );
  } else {
    const jobs = parseFiniteNum(totalRow.month3_emplvl);
    const wage = parseFiniteNum(totalRow.avg_wkly_wage);
    if (jobs == null || wage == null) {
      throw new Error(`QCEW: invalid total employment or wage for ${county.name}`);
    }
    out[`${county.key}.qcew_jobs`] = metric(
      Math.round(jobs), 'jobs', period, 'quarter', QCEW_SOURCE, QCEW_URL, 'qcew',
      { ownership: 'Total Covered', note: `${month3Name} workplace jobs` },
    );
    out[`${county.key}.qcew_avg_weekly_wage`] = metric(
      Math.round(wage), 'dollars', period, 'quarter', QCEW_SOURCE, QCEW_URL, 'qcew',
      { ownership: 'Total Covered' },
    );
  }

  // Private-sector supersector breakdown (own_code=5, agglvl_code=73).
  // Never add industry rows into a total; store suppressed (disclosure_code='N') rows as null + disclosed:false.
  for (const [indCode, indTitle] of QCEW_PRIVATE_SUPERSECTORS) {
    const row = findRow('5', indCode, '73');
    if (!row) continue;
    const isSuppressed = String(row.disclosure_code).trim() === 'N';
    const extraBase = { industry_code: indCode, industry: indTitle, ownership: 'Private' };
    if (isSuppressed) {
      out[`${county.key}.qcew_ind.${indCode}.jobs`] = metric(
        null, 'jobs', period, 'quarter', QCEW_SOURCE, QCEW_URL, 'qcew',
        { ...extraBase, disclosed: false, note: `${month3Name} workplace jobs` },
      );
      out[`${county.key}.qcew_ind.${indCode}.avg_weekly_wage`] = metric(
        null, 'dollars', period, 'quarter', QCEW_SOURCE, QCEW_URL, 'qcew',
        { ...extraBase, disclosed: false },
      );
    } else {
      const jobs = parseFiniteNum(row.month3_emplvl);
      const wage = parseFiniteNum(row.avg_wkly_wage);
      if (jobs == null || wage == null) {
        throw new Error(`QCEW: invalid private industry ${indCode} values for ${county.name}`);
      }
      out[`${county.key}.qcew_ind.${indCode}.jobs`] = metric(
        Math.round(jobs), 'jobs', period, 'quarter', QCEW_SOURCE, QCEW_URL, 'qcew',
        { ...extraBase, note: `${month3Name} workplace jobs` },
      );
      out[`${county.key}.qcew_ind.${indCode}.avg_weekly_wage`] = metric(
        Math.round(wage), 'dollars', period, 'quarter', QCEW_SOURCE, QCEW_URL, 'qcew',
        extraBase,
      );
    }
  }

  return out;
}

export async function fetchQcew(
  counties,
  { now = new Date(), userAgent = DEFAULT_USER_AGENT, timeoutMs = 20_000, retries = 1, retryDelayMs = 1000, totalBudgetMs = 120_000 } = {},
) {
  if (!counties?.length) return {};
  const deadline = Date.now() + totalBudgetMs;
  const quarters = candidateQuarters(now, 8);

  let foundYear = null;
  let foundQtr = null;
  const prefetchedCsvByFips = new Map();
  let notFoundInFoundQuarter = new Set();

  // Probe newest quarter first across ALL configured counties so a single county
  // lacking the newest quarter never forces every other county back to an older quarter.
  for (const { year, qtr } of quarters) {
    const missingThisQuarter = new Set();
    for (const probeCounty of counties) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error(`QCEW: exceeded total time budget (${totalBudgetMs}ms)`);
      try {
        const res = await fetchBuffer(qcewCsvUrl(year, qtr, probeCounty.fips), {
          timeoutMs: Math.min(timeoutMs, remaining),
          retries,
          retryDelayMs,
          userAgent,
        });
        foundYear = year;
        foundQtr = qtr;
        prefetchedCsvByFips.set(probeCounty.fips, res.body.toString('utf8'));
        notFoundInFoundQuarter = missingThisQuarter;
        break;
      } catch (err) {
        if (err.status === 404) {
          missingThisQuarter.add(probeCounty.fips);
          continue; // Unpublished quarter or missing county
        }
        throw err;
      }
    }
    if (foundYear != null) break;
  }

  if (foundYear == null) {
    throw new Error('QCEW: no published quarter found in the last 8 quarters');
  }

  const out = {};
  const missing = [];
  for (const c of counties) {
    if (notFoundInFoundQuarter.has(c.fips)) {
      missing.push({
        keyPrefix: `${c.key}.`,
        label: `${c.name} (${c.fips})`,
        reason: `QCEW: county ${c.name} (${c.fips}) missing (HTTP 404) for ${foundYear}-Q${foundQtr}`,
      });
      continue;
    }
    let csvText = prefetchedCsvByFips.get(c.fips);
    if (csvText == null) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error(`QCEW: exceeded total time budget (${totalBudgetMs}ms)`);
      try {
        const res = await fetchBuffer(qcewCsvUrl(foundYear, foundQtr, c.fips), {
          timeoutMs: Math.min(timeoutMs, remaining),
          retries,
          retryDelayMs,
          userAgent,
        });
        csvText = res.body.toString('utf8');
      } catch (err) {
        if (err.status === 404) {
          missing.push({
            keyPrefix: `${c.key}.`,
            label: `${c.name} (${c.fips})`,
            reason: `QCEW: county ${c.name} (${c.fips}) missing (HTTP 404) for ${foundYear}-Q${foundQtr}`,
          });
          continue;
        }
        throw err;
      }
    }
    try {
      Object.assign(out, parseQcewCsv(csvText, c, foundYear, foundQtr));
    } catch (err) {
      if (/missing from CSV/i.test(err.message)) {
        missing.push({
          keyPrefix: `${c.key}.`,
          label: `${c.name} (${c.fips})`,
          reason: err.message,
        });
        continue;
      }
      throw err;
    }
  }

  if (Object.keys(out).length === 0) {
    throw new Error(missing[0]?.reason || `QCEW: no configured county found for ${foundYear}-Q${foundQtr}`);
  }
  if (missing.length) out[PARTIAL_MISSING] = missing;
  return out;
}
