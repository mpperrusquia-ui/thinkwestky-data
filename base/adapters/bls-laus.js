// BLS Local Area Unemployment Statistics (LAUS) adapter. Zero dependencies.

import { fetchJson, metric, parseFiniteNum, PARTIAL_MISSING, redactSecrets, round } from '../core/http.js';

export const BLS_SOURCE = 'U.S. Bureau of Labor Statistics, Local Area Unemployment Statistics';
export const BLS_URL = 'https://www.bls.gov/lau/';

export const MEASURES = {
  unemployment_rate: { code: '03', unit: 'percent' },
  unemployed: { code: '04', unit: 'persons' },
  employed: { code: '05', unit: 'persons' },
  labor_force: { code: '06', unit: 'persons' },
};

// LAUS county series: LAUCN + 5-digit county FIPS + 8 zeros + measure code.
export const lausSeriesId = (fips5, measureCode) => `LAUCN${fips5}00000000${measureCode}`;

export async function fetchBls(seriesIds, apiKey, startYear, endYear, { userAgent } = {}) {
  const out = {};
  const chunkSize = 50; // BLS v2 API accepts up to 50 series per POST request.
  for (let i = 0; i < seriesIds.length; i += chunkSize) {
    const chunk = seriesIds.slice(i, i + chunkSize);
    const j = await fetchJson('https://api.bls.gov/publicAPI/v2/timeseries/data/', {
      method: 'POST',
      userAgent,
      body: {
        seriesid: chunk,
        startyear: String(startYear),
        endyear: String(endYear),
        annualaverage: true,
        registrationkey: apiKey,
      },
    });
    if (j.status !== 'REQUEST_SUCCEEDED') {
      throw new Error(redactSecrets(`BLS: ${j.status} — ${(j.message || []).join('; ')}`, [apiKey]));
    }
    const seriesList = j.Results?.series || [];
    const hasAnyObs = seriesList.some((s) => Array.isArray(s.data) && s.data.length > 0);
    const msgs = (j.message || []).map((m) => redactSecrets(m, [apiKey]));
    const fatal = msgs.filter((m) => /does not exist/i.test(m));
    if (fatal.length && !hasAnyObs) throw new Error(`BLS: ${fatal.join('; ')}`);
    const warnings = msgs.filter((m) => /No Data|does not exist/i.test(m));
    if (warnings.length) {
      for (const w of warnings) console.warn(`BLS warning: ${w}`);
    }
    for (const s of seriesList) out[s.seriesID] = s.data || [];
  }
  return out;
}

// Convert a BLS observation list into { 'YYYY-MM': { value, footnotes } }.
// M13 is the annual average, stored under 'YYYY-annual'.
export function indexSeries(observations) {
  const idx = {};
  for (const d of observations || []) {
    if (d.value == null) continue;
    const rawVal = String(d.value).trim();
    if (rawVal === '' || rawVal === '-') continue;
    if (!/^\d{4}$/.test(String(d.year ?? ''))) continue;
    if (!/^M(0[1-9]|1[0-3])$/.test(String(d.period ?? ''))) continue;
    const value = parseFiniteNum(rawVal);
    if (value == null) continue;
    const key = d.period === 'M13' ? d.year : `${d.year}-${d.period.slice(1)}`;
    idx[key] = { value, footnotes: (d.footnotes || []).map((f) => f.text).filter(Boolean) };
  }
  return idx;
}

const isPreliminary = (obs) => obs.footnotes.some((f) => /preliminary/i.test(f));

export function buildBlsMetrics(raw, { counties, comparisons = [] }) {
  const metrics = {};
  const indexed = Object.fromEntries(Object.entries(raw).map(([id, obs]) => [id, indexSeries(obs)]));
  const missing = [];
  const presentCounties = [];

  for (const county of counties) {
    const key = county.key;
    const byMeasure = Object.fromEntries(
      Object.entries(MEASURES).map(([name, m]) => [name, indexed[lausSeriesId(county.fips, m.code)] || {}]),
    );
    const months = Object.keys(byMeasure.unemployment_rate)
      .filter((k) => /^\d{4}-\d{2}$/.test(k))
      .filter((k) => Object.values(byMeasure).every((m) => k in m))
      .sort();
    const latest = months.at(-1);
    const annualYears = Object.keys(byMeasure.unemployment_rate).filter((k) => /^\d{4}$/.test(k));
    if (!latest || annualYears.length < 6) {
      missing.push({
        keyPrefix: `${key}.`,
        label: `${county.name} (${county.fips})`,
        reason: !latest
          ? `BLS: no complete month for ${county.name} (${county.fips})`
          : `BLS: expected 6 annual average years for ${county.name} (${county.fips}), found ${annualYears.length}`,
      });
      continue;
    }

    presentCounties.push(county);
    for (const [name, m] of Object.entries(MEASURES)) {
      const obs = byMeasure[name][latest];
      const extra = { series: lausSeriesId(county.fips, m.code) };
      if (isPreliminary(obs)) extra.note = 'preliminary';
      metrics[`${key}.${name}`] = metric(obs.value, m.unit, latest, 'month', BLS_SOURCE, BLS_URL, 'bls', extra);
    }
  }

  if (presentCounties.length === 0) {
    throw new Error(missing[0]?.reason || 'BLS: no complete month for any configured county');
  }

  // Annual averages: the six most recent years present across all present counties and comparisons.
  const rateSeries = [
    ...presentCounties.map((c) => [c.key, lausSeriesId(c.fips, '03')]),
    ...comparisons.map((c) => [c.key, c.series]),
  ];
  const annualSets = rateSeries.map(([, id]) =>
    new Set(Object.keys(indexed[id] || {}).filter((k) => /^\d{4}$/.test(k))));
  const commonYears = [...annualSets[0]]
    .filter((y) => annualSets.every((s) => s.has(y)))
    .sort()
    .slice(-6);
  if (commonYears.length < 6) {
    throw new Error(`BLS: expected 6 annual average years, found ${commonYears.length} (${commonYears.join(', ')})`);
  }

  for (const [geo, id] of rateSeries) {
    for (const y of commonYears) {
      const obs = indexed[id][y];
      metrics[`${geo}.unemployment_rate_annual.${y}`] = metric(
        obs.value, 'percent', y, 'year', BLS_SOURCE, BLS_URL, 'bls', { series: id },
      );
    }
  }

  if (missing.length) metrics[PARTIAL_MISSING] = missing;
  return metrics;
}

// Regional labor market area: sum county labor force and unemployed across the
// confirmed county list, then calculate the rate from those totals.
export function buildLmaMetrics(raw, lma) {
  const indexed = Object.fromEntries(Object.entries(raw).map(([id, obs]) => [id, indexSeries(obs)]));
  const perCounty = lma.counties.map((c) => ({
    ...c,
    lf: indexed[lausSeriesId(c.fips, '06')] || {},
    un: indexed[lausSeriesId(c.fips, '04')] || {},
  }));
  const months = Object.keys(perCounty[0].lf)
    .filter((k) => /^\d{4}-\d{2}$/.test(k))
    .filter((k) => perCounty.every((c) => k in c.lf && k in c.un))
    .sort();
  const latest = months.at(-1);
  if (!latest) throw new Error('BLS LMA: no month present across all listed counties');

  const totalLf = perCounty.reduce((sum, c) => sum + c.lf[latest].value, 0);
  const totalUn = perCounty.reduce((sum, c) => sum + c.un[latest].value, 0);
  const rate = round((totalUn / totalLf) * 100, 1);
  const prelim = perCounty.some((c) => isPreliminary(c.lf[latest]) || isPreliminary(c.un[latest]));
  const countyNames = lma.counties.map((c) => `${c.name}, ${c.state}`).join('; ');
  const extra = {
    series: `${lma.counties.length}-county sum`,
    note: `Combined counties: ${countyNames}`,
    ...(prelim ? { preliminary: true } : {}),
  };

  return {
    'lma.labor_force': metric(totalLf, 'persons', latest, 'month', BLS_SOURCE, BLS_URL, 'bls_lma', extra),
    'lma.unemployed': metric(totalUn, 'persons', latest, 'month', BLS_SOURCE, BLS_URL, 'bls_lma', extra),
    'lma.unemployment_rate': metric(rate, 'percent', latest, 'month', BLS_SOURCE, BLS_URL, 'bls_lma', extra),
  };
}

export async function fetchBlsForConfig(config, apiKey, thisYear) {
  const countySeries = config.counties.flatMap((c) =>
    Object.values(MEASURES).map((m) => lausSeriesId(c.fips, m.code)),
  );
  const compSeries = (config.comparisons || []).map((c) => c.series);
  const raw = await fetchBls([...countySeries, ...compSeries], apiKey, thisYear - 8, thisYear, {
    userAgent: config.user_agent,
  });
  return buildBlsMetrics(raw, config);
}

export async function fetchLmaForConfig(config, lma, apiKey, thisYear) {
  const ids = lma.counties.flatMap((c) => [lausSeriesId(c.fips, '06'), lausSeriesId(c.fips, '04')]);
  const raw = await fetchBls(ids, apiKey, thisYear - 1, thisYear, { userAgent: config.user_agent });
  return buildLmaMetrics(raw, lma);
}
