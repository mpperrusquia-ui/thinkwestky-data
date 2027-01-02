// Census LEHD LODES 8 origin-destination commuting adapter (JT00 = all jobs).
// Keyless, zero dependencies, streaming gunzip (low memory).
//
// Files read by the monthly job only (never by a visitor's browser):
//   - https://lehd.ces.census.gov/data/lodes/LODES8/{st}/od/{st}_od_main_JT00_{year}.csv.gz (in-state homes)
//   - https://lehd.ces.census.gov/data/lodes/LODES8/{st}/od/{st}_od_aux_JT00_{year}.csv.gz  (out-of-state homes)
//   - https://www2.census.gov/geo/docs/reference/codes2020/national_county2020.txt          (official county names)
//
// Rules:
//   - Shows workplace jobs located in the county, held by residents vs in-commuters, and top home counties.
//   - NEVER shows where residents go to work (out-commuting requires files from every other state).
//   - Skips downloading the large .csv.gz files when the saved year is already the newest published year.
//   - Marks every figure as an estimate.

import { Readable } from 'node:stream';
import zlib from 'node:zlib';
import readline from 'node:readline';
import { DEFAULT_USER_AGENT, fetchBuffer, metric, PARTIAL_MISSING, redactSecrets } from '../core/http.js';

export const LODES_SOURCE = 'U.S. Census Bureau, LEHD Origin-Destination Employment Statistics (LODES 8)';
export const LODES_URL = 'https://lehd.ces.census.gov/data/';
export const COUNTY_NAMES_URL = 'https://www2.census.gov/geo/docs/reference/codes2020/national_county2020.txt';

const BLOCK_RE = /^\d{15}$/;
const TOP_HOME_COUNTIES = 5;

export function lodesOdUrl(stateAbbr, kind, year) {
  const st = String(stateAbbr).toLowerCase();
  return `https://lehd.ces.census.gov/data/lodes/LODES8/${st}/od/${st}_od_${kind}_JT00_${year}.csv.gz`;
}

export function parseCountyNamesTxt(text) {
  const lines = String(text ?? '').replace(/^\uFEFF/, '').split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (lines.length < 2) throw new Error('LODES county names: empty reference file');
  const hdr = lines[0].split('|').map((h) => h.trim());
  const stIdx = hdr.indexOf('STATE');
  const stFpIdx = hdr.indexOf('STATEFP');
  const ctyFpIdx = hdr.indexOf('COUNTYFP');
  const nameIdx = hdr.indexOf('COUNTYNAME');
  if (stIdx < 0 || stFpIdx < 0 || ctyFpIdx < 0 || nameIdx < 0) {
    throw new Error('LODES county names: missing required columns in national_county2020.txt');
  }
  const map = new Map();
  for (let i = 1; i < lines.length; i++) {
    const cols = lines[i].split('|');
    if (cols.length <= Math.max(stIdx, stFpIdx, ctyFpIdx, nameIdx)) continue;
    const fips5 = cols[stFpIdx].trim().padStart(2, '0') + cols[ctyFpIdx].trim().padStart(3, '0');
    const name = cols[nameIdx].trim();
    const st = cols[stIdx].trim();
    if (/^\d{5}$/.test(fips5) && name && st) map.set(fips5, `${name}, ${st}`);
  }
  if (map.size === 0) throw new Error('LODES county names: parsed zero counties');
  return map;
}

// Stream a gzipped LODES OD CSV from a Node Readable (or Web ReadableStream) into statsByFips.
export async function aggregateLodesGzipStream(stream, targetFipsSet, statsByFips, { label = 'LODES', expectedBytes = null } = {}) {
  const nodeStream = typeof stream?.getReader === 'function' ? Readable.fromWeb(stream) : stream;
  const gunzip = zlib.createGunzip();
  let compressedBytes = 0;

  nodeStream.on('data', (chunk) => { compressedBytes += chunk.length; });

  const streamError = new Promise((_, reject) => {
    nodeStream.on('error', (err) => reject(new Error(`${label}: stream error (${redactSecrets(err.message)})`)));
    gunzip.on('error', (err) => reject(new Error(`${label}: corrupt or truncated gzip (${redactSecrets(err.message)})`)));
  });

  nodeStream.pipe(gunzip);
  const rl = readline.createInterface({ input: gunzip, crlfDelay: Infinity });

  const parsePromise = (async () => {
    let header = null;
    let wi = -1;
    let hi = -1;
    let si = -1;
    let rowCount = 0;

    for await (const line of rl) {
      if (!line) continue;
      if (!header) {
        header = line.replace(/^\uFEFF/, '').split(',').map((h) => h.trim());
        wi = header.indexOf('w_geocode');
        hi = header.indexOf('h_geocode');
        si = header.indexOf('S000');
        if (wi < 0 || hi < 0 || si < 0) {
          throw new Error(`${label}: missing required column (need w_geocode, h_geocode, S000)`);
        }
        continue;
      }
      const cols = line.split(',');
      if (cols.length < header.length) {
        throw new Error(`${label}: truncated row at line ${rowCount + 2}`);
      }
      rowCount++;
      const wCode = cols[wi].trim();
      const hCode = cols[hi].trim();
      if (!BLOCK_RE.test(wCode) || !BLOCK_RE.test(hCode)) {
        throw new Error(`${label}: invalid geocode at line ${rowCount + 1}`);
      }
      const wFips = wCode.slice(0, 5);
      if (!targetFipsSet.has(wFips)) continue;
      const hFips = hCode.slice(0, 5);
      const jobs = Number(cols[si].trim());
      if (!Number.isFinite(jobs) || jobs < 0 || !Number.isInteger(jobs)) {
        throw new Error(`${label}: invalid S000 value "${cols[si]}" at line ${rowCount + 1}`);
      }
      const st = statsByFips.get(wFips);
      st.total += jobs;
      if (hFips === wFips) st.residents += jobs;
      else st.byHome.set(hFips, (st.byHome.get(hFips) || 0) + jobs);
    }

    if (!header || rowCount === 0) {
      throw new Error(`${label}: empty CSV`);
    }
    if (expectedBytes != null && compressedBytes < expectedBytes) {
      throw new Error(`${label}: truncated download (${compressedBytes} of ${expectedBytes} bytes)`);
    }
  })();

  try {
    await Promise.race([parsePromise, streamError]);
  } catch (err) {
    rl.close();
    nodeStream.destroy();
    gunzip.destroy();
    throw err;
  }
}

export function buildLodesMetrics(year, counties, statsByFips, countyNames) {
  const period = String(year);
  const out = {};
  const missing = [];
  for (const c of counties) {
    const st = statsByFips.get(c.fips);
    if (!st || st.total <= 0) {
      missing.push({
        keyPrefix: `${c.key}.`,
        label: `${c.name} (${c.fips})`,
        reason: `LODES: county ${c.name} (${c.fips}) has no workplace jobs in ${year}`,
      });
      continue;
    }
    const inCommuters = st.total - st.residents;
    out[`${c.key}.lodes_jobs_total`] = metric(
      st.total, 'jobs', period, 'year', LODES_SOURCE, LODES_URL, 'lodes', { note: 'estimate', county_fips: c.fips },
    );
    out[`${c.key}.lodes_jobs_residents`] = metric(
      st.residents, 'jobs', period, 'year', LODES_SOURCE, LODES_URL, 'lodes', { note: 'estimate', county_fips: c.fips },
    );
    out[`${c.key}.lodes_jobs_in_commuters`] = metric(
      inCommuters, 'jobs', period, 'year', LODES_SOURCE, LODES_URL, 'lodes', { note: 'estimate', county_fips: c.fips },
    );
    const topHomes = [...st.byHome.entries()]
      .filter(([, n]) => n > 0)
      .sort((a, b) => (b[1] - a[1]) || a[0].localeCompare(b[0]))
      .slice(0, TOP_HOME_COUNTIES);
    topHomes.forEach(([homeFips, jobs], idx) => {
      const homeName = countyNames.get(homeFips) || `County ${homeFips}`;
      out[`${c.key}.lodes_inflow.${idx + 1}`] = metric(
        jobs, 'jobs', period, 'year', LODES_SOURCE, LODES_URL, 'lodes',
        { note: 'estimate', county_fips: c.fips, home_fips: homeFips, home_name: homeName },
      );
    });
  }
  if (Object.keys(out).length === 0) {
    throw new Error(missing[0]?.reason || `LODES: no configured county has workplace jobs in ${year}`);
  }
  if (missing.length) out[PARTIAL_MISSING] = missing;
  return out;
}

async function fetchLodesGzipStream(url, { timeoutMs = 120_000, retries = 1, retryDelayMs = 2000, userAgent = DEFAULT_USER_AGENT } = {}) {
  let lastErr;
  const safeUrl = redactSecrets(url);
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await fetch(url, {
        method: 'GET',
        headers: { 'User-Agent': userAgent },
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (res.status >= 300 && res.status < 400) {
        const err = new Error(`${safeUrl}: redirected to ${redactSecrets(res.headers.get('location'))}`);
        err.status = res.status;
        err.noRetry = true;
        throw err;
      }
      if (!res.ok) {
        const err = new Error(`${safeUrl}: HTTP ${res.status}`);
        err.status = res.status;
        if (res.status >= 400 && res.status < 500 && res.status !== 429) err.noRetry = true;
        throw err;
      }
      if (!res.body) throw new Error(`${safeUrl}: empty response body`);
      const cl = res.headers.get('content-length');
      const expectedBytes = cl != null && /^\d+$/.test(cl.trim()) ? Number(cl.trim()) : null;
      return { body: res.body, expectedBytes };
    } catch (err) {
      const safeErr = new Error(redactSecrets(err.message));
      if (err.status != null) safeErr.status = err.status;
      if (err.noRetry) safeErr.noRetry = true;
      lastErr = safeErr;
      if (safeErr.noRetry || attempt >= retries) break;
      await new Promise((r) => setTimeout(r, retryDelayMs * (attempt + 1)));
    }
  }
  throw lastErr;
}

function hasCurrentFreshLodes(previous, counties, year) {
  if (!previous || typeof previous !== 'object') return false;
  const targetPeriod = String(year);
  for (const c of counties) {
    for (const f of ['lodes_jobs_total', 'lodes_jobs_residents', 'lodes_jobs_in_commuters']) {
      const m = previous[`${c.key}.${f}`];
      if (!m || m.dataset !== 'lodes' || m.stale === true) return false;
      if (Number(m.period) < Number(targetPeriod) || m.period !== targetPeriod) return false;
      if (m.county_fips !== c.fips) return false;
    }
  }
  return true;
}

export async function fetchLodes(
  counties,
  {
    now = new Date(),
    previous = {},
    userAgent = DEFAULT_USER_AGENT,
    timeoutMs = 120_000,
    headTimeoutMs = 15_000,
    retries = 1,
    retryDelayMs = 1000,
  } = {},
) {
  if (!counties?.length) return {};
  const states = [...new Set(counties.map((c) => c.state.toLowerCase()))].sort();
  const thisYear = now.getUTCFullYear();

  // Probe newest available LODES year across all configured states via lightweight HEAD requests.
  let latestYear = null;
  for (let yr = thisYear - 1; yr >= thisYear - 5; yr--) {
    let allStatesAvailable = true;
    for (const st of states) {
      for (const kind of ['main', 'aux']) {
        try {
          await fetchBuffer(lodesOdUrl(st, kind, yr), {
            method: 'HEAD',
            timeoutMs: headTimeoutMs,
            retries,
            retryDelayMs,
            userAgent,
          });
        } catch (err) {
          if (err.status === 404) {
            allStatesAvailable = false;
            break;
          }
          throw err;
        }
      }
      if (!allStatesAvailable) break;
    }
    if (allStatesAvailable) {
      latestYear = yr;
      break;
    }
  }

  if (latestYear == null) {
    throw new Error(`LODES: no published OD files found between ${thisYear - 5} and ${thisYear - 1}`);
  }

  // Skip downloading the large (~10 MB) .csv.gz files when the saved year and county codes match.
  if (hasCurrentFreshLodes(previous, counties, latestYear)) {
    const allowedKeys = new Set(counties.map((c) => c.key));
    const kept = {};
    for (const [k, m] of Object.entries(previous)) {
      if (m && m.dataset === 'lodes' && allowedKeys.has(k.split('.')[0])) {
        kept[k] = { ...m, stale: false };
      }
    }
    return kept;
  }

  // Fetch official Census county names reference file.
  const namesRes = await fetchBuffer(COUNTY_NAMES_URL, {
    timeoutMs: 30_000,
    retries,
    retryDelayMs,
    userAgent,
  });
  const countyNames = parseCountyNamesTxt(namesRes.body.toString('utf8'));

  const targetFipsSet = new Set(counties.map((c) => c.fips));
  const statsByFips = new Map(counties.map((c) => [c.fips, { total: 0, residents: 0, byHome: new Map() }]));

  for (const st of states) {
    for (const kind of ['main', 'aux']) {
      const url = lodesOdUrl(st, kind, latestYear);
      const { body, expectedBytes } = await fetchLodesGzipStream(url, { timeoutMs, retries, retryDelayMs, userAgent });
      await aggregateLodesGzipStream(body, targetFipsSet, statsByFips, {
        label: `LODES ${st}_${kind}_${latestYear}`,
        expectedBytes,
      });
    }
  }

  return buildLodesMetrics(latestYear, counties, statsByFips, countyNames);
}
