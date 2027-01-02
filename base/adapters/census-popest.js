// Census Population Estimates Program (PEP) county totals adapter. Keyless, zero dependencies.
// Source CSV: https://www2.census.gov/programs-surveys/popest/datasets/2020-{year}/counties/totals/co-est{year}-alldata.csv
//
// Rules:
//   - The official Census CSV is Windows-1252 / Latin-1 (NOT UTF-8); always decode with TextDecoder('windows-1252').
//   - Each release (Vintage {year}) revises EVERY year since 2020. All years are replaced atomically together.
//   - Filter strictly to county rows (SUMLEV === '050') matched by 5-digit FIPS.
//   - Returns annual population (2020..releaseYear) plus births, deaths, and net migration for releaseYear.

import { DEFAULT_USER_AGENT, fetchBuffer, metric, parseCsv, parseFiniteNum, PARTIAL_MISSING } from '../core/http.js';

export const POPEST_URL = 'https://www.census.gov/programs-surveys/popest.html';

export function popestCsvUrl(year) {
  return `https://www2.census.gov/programs-surveys/popest/datasets/2020-${year}/counties/totals/co-est${year}-alldata.csv`;
}

export function popestSource(releaseYear) {
  return `U.S. Census Bureau, Population Estimates Program (Vintage ${releaseYear})`;
}

export function decodePopestBuffer(buf) {
  return new TextDecoder('windows-1252').decode(buf);
}

export function parsePopestCsv(csvText, counties, releaseYear) {
  const { headers, rows } = parseCsv(csvText, { label: `PopEst (${releaseYear})` });
  const years = [];
  for (let yr = 2020; yr <= releaseYear; yr++) years.push(yr);

  const requiredCols = [
    'SUMLEV', 'STATE', 'COUNTY', 'STNAME', 'CTYNAME',
    ...years.map((yr) => `POPESTIMATE${yr}`),
    `BIRTHS${releaseYear}`,
    `DEATHS${releaseYear}`,
    `NETMIG${releaseYear}`,
  ];
  for (const col of requiredCols) {
    if (!headers.includes(col)) {
      throw new Error(`PopEst: missing required column "${col}" for vintage ${releaseYear}`);
    }
  }

  const byFips = new Map();
  for (const r of rows) {
    if (String(r.SUMLEV).trim() !== '050') continue;
    const fips5 = String(r.STATE).trim().padStart(2, '0') + String(r.COUNTY).trim().padStart(3, '0');
    if (/^\d{5}$/.test(fips5)) byFips.set(fips5, r);
  }

  const source = popestSource(releaseYear);
  const out = {};
  const missing = [];

  for (const c of counties) {
    const row = byFips.get(c.fips);
    if (!row) {
      missing.push({
        keyPrefix: `${c.key}.`,
        label: `${c.name} (${c.fips})`,
        reason: `PopEst: county ${c.name} (${c.fips}) missing from vintage ${releaseYear} CSV`,
      });
      continue;
    }
    const countyMetrics = {};
    let badField = null;
    for (const yr of years) {
      const pop = parseFiniteNum(row[`POPESTIMATE${yr}`]);
      if (pop == null) {
        badField = `PopEst: invalid POPESTIMATE${yr} for ${c.name}`;
        break;
      }
      countyMetrics[`${c.key}.popest.${yr}`] = metric(
        Math.round(pop), 'persons', String(yr), 'year', source, POPEST_URL, 'popest',
        { release_year: releaseYear },
      );
    }
    const births = parseFiniteNum(row[`BIRTHS${releaseYear}`]);
    const deaths = parseFiniteNum(row[`DEATHS${releaseYear}`]);
    const netmig = parseFiniteNum(row[`NETMIG${releaseYear}`]);
    if (!badField && (births == null || deaths == null || netmig == null)) {
      badField = `PopEst: invalid components of change (${releaseYear}) for ${c.name}`;
    }
    if (badField) throw new Error(badField);
    Object.assign(out, countyMetrics);
    out[`${c.key}.popest_births`] = metric(
      Math.round(births), 'persons', String(releaseYear), 'year', source, POPEST_URL, 'popest',
      { release_year: releaseYear },
    );
    out[`${c.key}.popest_deaths`] = metric(
      Math.round(deaths), 'persons', String(releaseYear), 'year', source, POPEST_URL, 'popest',
      { release_year: releaseYear },
    );
    out[`${c.key}.popest_net_migration`] = metric(
      Math.round(netmig), 'persons', String(releaseYear), 'year', source, POPEST_URL, 'popest',
      { release_year: releaseYear },
    );
  }

  if (Object.keys(out).length === 0) {
    throw new Error(missing[0]?.reason || `PopEst: no configured county found in vintage ${releaseYear} CSV`);
  }
  if (missing.length) out[PARTIAL_MISSING] = missing;
  return out;
}

export async function fetchPopest(
  counties,
  { now = new Date(), userAgent = DEFAULT_USER_AGENT, timeoutMs = 45_000, retries = 1, retryDelayMs = 1500 } = {},
) {
  if (!counties?.length) return {};
  const thisYear = now.getUTCFullYear();
  const minYear = Math.max(2021, thisYear - 5);

  for (let yr = thisYear; yr >= minYear; yr--) {
    try {
      const res = await fetchBuffer(popestCsvUrl(yr), {
        timeoutMs,
        retries,
        retryDelayMs,
        userAgent,
      });
      const text = decodePopestBuffer(res.body);
      return parsePopestCsv(text, counties, yr);
    } catch (err) {
      if (err.status === 404) continue; // Unpublished release year is normal
      throw err;
    }
  }
  throw new Error(`PopEst: no published county estimates found between ${minYear} and ${thisYear}`);
}
