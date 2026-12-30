// HTTP fetching with timeout, bounded retry, and API secret redaction. Zero dependencies.

import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

export const DEFAULT_USER_AGENT = 'county-data-pwa/1.0';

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
