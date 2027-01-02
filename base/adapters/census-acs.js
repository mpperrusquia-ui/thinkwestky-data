// U.S. Census Bureau ACS 5-Year Estimates adapter. Zero dependencies.
// Groups requests by state and keys every county strictly by full 5-digit FIPS (N3).

import { fetchJson, metric, parseFiniteNum, PARTIAL_MISSING, round } from '../core/http.js';

export const CENSUS_URL = 'https://www.census.gov/programs-surveys/acs';

// Census variables are resolved by label, not trusted by code: Census
// renumbers subject-table columns between vintages.
export const CENSUS_VARS = {
  population: { table: 'base', code: 'B01003_001E', labelMatch: /^Estimate!!Total$/, conceptMatch: /^Total Population$/i, unit: 'persons' },
  median_age: { table: 'base', code: 'B01002_001E', labelMatch: /^Estimate!!Median age --!!Total:?$/, unit: 'years' },
  median_household_income: { table: 'base', code: 'B19013_001E', labelMatch: /^Estimate!!Median household income in the past 12 months/, unit: 'dollars' },
  per_capita_income: { table: 'base', code: 'B19301_001E', labelMatch: /^Estimate!!Per capita income in the past 12 months/, unit: 'dollars' },
  median_home_value: { table: 'base', code: 'B25077_001E', labelMatch: /^Estimate!!Median value \(dollars\)$/, unit: 'dollars' },
  poverty_universe: { table: 'base', code: 'B17001_001E', labelMatch: /^Estimate!!Total:?$/, conceptMatch: /^Poverty Status in the Past 12 Months by Sex by Age/i, internal: true },
  poverty_below: { table: 'base', code: 'B17001_002E', labelMatch: /^Estimate!!Total:?!!Income in the past 12 months below poverty level:?$/, internal: true },
  pct_hs_or_higher: {
    table: 'subject',
    group: 'S1501',
    labelExact: 'Estimate!!Percent!!AGE BY EDUCATIONAL ATTAINMENT!!Population 25 years and over!!High school graduate or higher',
    unit: 'percent',
  },
  pct_bachelors_or_higher: {
    table: 'subject',
    group: 'S1501',
    labelExact: "Estimate!!Percent!!AGE BY EDUCATIONAL ATTAINMENT!!Population 25 years and over!!Bachelor's degree or higher",
    unit: 'percent',
  },
};

export function resolveCensusVars(baseVars, subjectVars) {
  const resolved = {};
  for (const [key, spec] of Object.entries(CENSUS_VARS)) {
    const dict = spec.table === 'base' ? baseVars : subjectVars;
    if (spec.code) {
      const meta = dict[spec.code];
      if (!meta) throw new Error(`Census: variable ${spec.code} (${key}) missing from variables.json`);
      if (!spec.labelMatch.test(meta.label || '')) {
        throw new Error(`Census: ${spec.code} no longer means ${key} (label: "${meta.label}")`);
      }
      if (spec.conceptMatch && !spec.conceptMatch.test(meta.concept || '')) {
        throw new Error(`Census: ${spec.code} concept changed to "${meta.concept}"`);
      }
      resolved[key] = { ...spec, code: spec.code };
    } else {
      const matches = Object.entries(dict)
        .filter(([code, m]) => code.startsWith(`${spec.group}_`) && code.endsWith('E') && m.label === spec.labelExact)
        .map(([code]) => code);
      if (matches.length !== 1) {
        throw new Error(`Census: expected one ${spec.group} variable for "${spec.labelExact}", found ${matches.length} (${matches.join(', ')})`);
      }
      resolved[key] = { ...spec, code: matches[0] };
    }
  }
  return resolved;
}

export async function newestAcsVintage({ userAgent } = {}) {
  const catalog = await fetchJson('https://api.census.gov/data.json', { userAgent });
  const years = (t) => new Set(
    (catalog.dataset || [])
      .filter((d) => Array.isArray(d.c_dataset) && d.c_dataset.join('/') === t && d.c_vintage)
      .map((d) => Number(d.c_vintage)),
  );
  const base = years('acs/acs5');
  const subj = years('acs/acs5/subject');
  const both = [...base].filter((y) => subj.has(y)).sort((a, b) => a - b);
  if (!both.length) throw new Error('Census: no ACS 5-year vintage found in catalog');
  return both.at(-1);
}

// Parse one or more Census table responses (each `[headerRow, ...dataRows]`) into a
// Map keyed by full 5-digit county FIPS (`state` + `county`) — never 3-digit county alone (N3).
function indexCensusRowsByFips5(rowSets, label) {
  const tables = Array.isArray(rowSets[0]?.[0]) ? rowSets : [rowSets];
  const byFips = new Map();
  for (const rows of tables) {
    if (!Array.isArray(rows) || rows.length < 2) {
      throw new Error(`Census: empty ${label} response`);
    }
    const [header, ...body] = rows;
    const stateIdx = header.indexOf('state');
    const countyIdx = header.indexOf('county');
    if (stateIdx === -1 || countyIdx === -1) {
      throw new Error(`Census: ${label} response missing state/county columns`);
    }
    for (const r of body) {
      const fips5 = String(r[stateIdx]).padStart(2, '0') + String(r[countyIdx]).padStart(3, '0');
      const rec = {};
      header.forEach((col, i) => { rec[col] = r[i]; });
      byFips.set(fips5, rec);
    }
  }
  return byFips;
}

export function buildCensusMetrics(vintage, vars, baseRows, subjectRows, counties) {
  const period = `${vintage - 4}-${vintage}`;
  const source = `U.S. Census Bureau, American Community Survey 5-Year Estimates, ${vintage - 4}–${vintage}`;
  const url = CENSUS_URL;

  const baseByFips = indexCensusRowsByFips5(baseRows, 'base');
  const subjByFips = indexCensusRowsByFips5(subjectRows, 'subject');

  const metrics = {};
  const missing = [];
  for (const county of counties) {
    const key = county.key;
    const bRow = baseByFips.get(county.fips);
    const sRow = subjByFips.get(county.fips);
    if (!bRow || !sRow) {
      missing.push({
        keyPrefix: `${key}.`,
        label: `${county.name} (${county.fips})`,
        reason: `Census: missing row for ${county.name} (${county.fips})`,
      });
      continue;
    }

    const val = (name) => {
      const spec = vars[name];
      const rec = spec.table === 'base' ? bRow : sRow;
      const raw = rec[spec.code];
      const n = parseFiniteNum(raw);
      // Census uses large negative numbers (-666666666 etc.) for missing estimates.
      if (n == null || n < 0) throw new Error(`Census: no usable value for ${spec.code} in ${county.name} (${raw})`);
      return n;
    };

    const countyMetrics = {};
    for (const [name, spec] of Object.entries(vars)) {
      if (spec.internal) continue;
      countyMetrics[`${key}.${name}`] = metric(val(name), spec.unit, period, 'year_range', source, url, 'census', { series: spec.code });
    }
    const povUniverse = val('poverty_universe');
    if (!(povUniverse > 0)) {
      throw new Error(`Census: poverty universe must be positive in ${county.name} (${povUniverse})`);
    }
    countyMetrics[`${key}.poverty_rate`] = metric(
      round((val('poverty_below') / povUniverse) * 100, 1), 'percent', period, 'year_range', source, url, 'census',
      { series: `${vars.poverty_below.code} / ${vars.poverty_universe.code}` },
    );
    Object.assign(metrics, countyMetrics);
  }
  if (Object.keys(metrics).length === 0) {
    throw new Error(missing[0]?.reason || 'Census: no configured county found in response');
  }
  if (missing.length) metrics[PARTIAL_MISSING] = missing;
  return metrics;
}

// Group counties by 2-digit state FIPS so multi-state builds make one pair of requests per state.
export function groupCountiesByState(counties) {
  const byState = new Map();
  for (const c of counties) {
    const stateFips = c.fips.slice(0, 2);
    if (!byState.has(stateFips)) byState.set(stateFips, []);
    byState.get(stateFips).push(c);
  }
  return byState;
}

export async function fetchCensus(apiKey, counties, { userAgent } = {}) {
  const vintage = await newestAcsVintage({ userAgent });
  const root = `https://api.census.gov/data/${vintage}/acs/acs5`;
  const [baseVars, subjectVars] = await Promise.all([
    fetchJson(`${root}/variables.json`, { userAgent }).then((j) => j.variables),
    fetchJson(`${root}/subject/variables.json`, { userAgent }).then((j) => j.variables),
  ]);
  const vars = resolveCensusVars(baseVars, subjectVars);
  const codes = (t) => Object.values(vars).filter((v) => v.table === t).map((v) => v.code).join(',');

  const byState = groupCountiesByState(counties);
  const baseRowSets = [];
  const subjRowSets = [];
  for (const [stateFips, list] of byState.entries()) {
    const countyCodes = list.map((c) => c.fips.slice(2)).join(',');
    const geo = `for=county:${countyCodes}&in=state:${stateFips}`;
    const [bRows, sRows] = await Promise.all([
      fetchJson(`${root}?get=NAME,${codes('base')}&${geo}&key=${apiKey}`, { userAgent }),
      fetchJson(`${root}/subject?get=NAME,${codes('subject')}&${geo}&key=${apiKey}`, { userAgent }),
    ]);
    baseRowSets.push(bRows);
    subjRowSets.push(sRows);
  }
  return buildCensusMetrics(Number(vintage), vars, baseRowSets, subjRowSets, counties);
}
