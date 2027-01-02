// HTTP fetching with timeout, bounded retry, and API secret redaction. Zero dependencies.

import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

export const DEFAULT_USER_AGENT = 'county-data-pwa/1.0';
export const PARTIAL_MISSING = Symbol('partialMissing');

// Scrub real secret values (raw + URL-encoded) and common key patterns before logging.
export function redactSecrets(input, extraSecrets = []) {
  let out = String(input ?? '');
  const secrets = [
    process.env.BLS_API_KEY,
    process.env.CENSUS_API_KEY,
    ...extraSecrets,
  ].filter((s) => typeof s === 'string' && s.length > 0);
  for (const s of secrets) {
    out = out.replaceAll(s, '***');
    const enc = encodeURIComponent(s);
    if (enc !== s) out = out.replaceAll(enc, '***');
  }
  return out
    .replace(/([?&](?:key|api_key|registrationkey)=)[^&\s]+/gi, '$1***')
    .replace(/(\bkey\s*:\s*)[^\s,;'"()]+/gi, '$1***');
}

export function loadDotEnv(rootDir) {
  const file = path.join(rootDir, '.env');
  if (!existsSync(file)) return;
  for (const raw of readFileSync(file, 'utf8').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq < 1) continue;
    const key = line.slice(0, eq).trim();
    const val = line.slice(eq + 1).trim().replace(/^(['"])(.*)\1$/, '$2');
    if (!(key in process.env)) process.env[key] = val;
  }
}

export const round = (n, places = 1) => Math.round(n * 10 ** places) / 10 ** places;

export function parseFiniteNum(raw) {
  if (raw == null) return null;
  const s = String(raw).trim();
  if (!s) return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

export function metric(value, unit, period, periodType, source, sourceUrl, dataset, extra = {}) {
  return {
    value,
    unit,
    period,
    period_type: periodType,
    source,
    source_url: sourceUrl,
    stale: false,
    dataset,
    ...extra,
  };
}

export async function fetchJson(
  url,
  { method = 'GET', body, retries = 2, timeoutMs = 30_000, retryDelayMs = 2000, userAgent = DEFAULT_USER_AGENT } = {},
) {
  let lastErr;
  const safeUrl = redactSecrets(url);
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await fetch(url, {
        method,
        headers: {
          'User-Agent': userAgent,
          ...(body ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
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
      return await res.json();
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

// Fetch raw bytes (or HEAD status/headers) with bounded retries, secret redaction,
// and Content-Length truncation checking.
export async function fetchBuffer(
  url,
  { method = 'GET', retries = 2, timeoutMs = 30_000, retryDelayMs = 2000, userAgent = DEFAULT_USER_AGENT } = {},
) {
  let lastErr;
  const safeUrl = redactSecrets(url);
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await fetch(url, {
        method,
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
      if (method === 'HEAD') {
        return { status: res.status, headers: res.headers, body: Buffer.alloc(0) };
      }
      const buf = Buffer.from(await res.arrayBuffer());
      const clHeader = res.headers.get('content-length');
      if (clHeader != null && /^\d+$/.test(clHeader.trim())) {
        const expected = Number(clHeader.trim());
        if (buf.byteLength < expected) {
          throw new Error(`${safeUrl}: truncated download (${buf.byteLength} of ${expected} bytes)`);
        }
      }
      return { status: res.status, headers: res.headers, body: buf };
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

// Parse one RFC-4180 CSV line; throws on an unterminated quoted field (truncated download).
export function parseCsvLine(line) {
  const out = [];
  let cur = '';
  let inQ = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQ) {
      if (ch === '"' && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else if (ch === '"') {
        inQ = false;
      } else {
        cur += ch;
      }
    } else if (ch === '"') {
      inQ = true;
    } else if (ch === ',') {
      out.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  if (inQ) throw new Error('CSV: unterminated quoted field (possible truncated download)');
  out.push(cur);
  return out;
}

// Parse a full CSV string into { headers, rows } (array of objects). Rejects empty or truncated rows.
export function parseCsv(text, { label = 'CSV' } = {}) {
  const clean = String(text ?? '').replace(/^\uFEFF/, '');
  const lines = clean.split(/\r?\n/).filter((l) => l.length > 0);
  if (lines.length < 2) throw new Error(`${label}: empty or header-only CSV`);
  const headers = parseCsvLine(lines[0]).map((h) => h.trim());
  const rows = [];
  for (let i = 1; i < lines.length; i++) {
    const cols = parseCsvLine(lines[i]);
    if (cols.length < headers.length) {
      throw new Error(`${label}: truncated row at line ${i + 1} (got ${cols.length} of ${headers.length} columns)`);
    }
    const obj = {};
    for (let j = 0; j < headers.length; j++) obj[headers[j]] = cols[j];
    rows.push(obj);
  }
  return { headers, rows };
}
