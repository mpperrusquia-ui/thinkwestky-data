// Config-driven monthly refresh orchestrator. Zero dependencies.
//
// Rules:
//   - Validates build config before fetching anything.
//   - Requires an API key ONLY for sources the build uses.
//   - Fetches and validates each enabled source independently; a failing source
//     keeps its previous values marked stale: true while healthy sources publish.
//   - Exit 1 only for invalid config, missing required key, or nothing valid to write.
//   - Exit 2 for partial success (written with at least one source stale).
//   - Exit 0 when all enabled sources are fresh.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { loadConfig, normalizeConfig, validateConfig } from './config.js';
import { PARTIAL_MISSING, redactSecrets } from './http.js';
import { figuresChanged, merge } from './merge.js';
import { loadOverrides, sanityCheck } from './validate.js';
import { fetchBlsForConfig, fetchLmaForConfig } from '../adapters/bls-laus.js';
import { fetchQcew } from '../adapters/bls-qcew.js';
import { fetchLodes } from '../adapters/census-lodes.js';
import { fetchPopest } from '../adapters/census-popest.js';
import { fetchCensus } from '../adapters/census-acs.js';
import { fetchSchools } from '../adapters/ccd-schools.js';

export async function runRefresh({
  buildDir,
  config: configOverride,
  dataFile,
  lmaFile,
  overridesFile,
  env = process.env,
  now = new Date(),
  fetchers,
  log = console.log,
  error = console.error,
} = {}) {
  let config;
  let resolvedBuildDir = buildDir ? path.resolve(buildDir) : null;
  if (configOverride) {
    const cfgErrors = validateConfig(configOverride, { buildDir: resolvedBuildDir });
    if (cfgErrors.length) {
      const msg = `Invalid configuration:\n  - ${cfgErrors.join('\n  - ')}`;
      error(msg);
      return { exitCode: 1, wrote: false, errors: cfgErrors };
    }
    config = normalizeConfig(configOverride);
  } else {
    if (!resolvedBuildDir) {
      error('ERROR: buildDir or config is required.');
      return { exitCode: 1, wrote: false, errors: ['missing buildDir'] };
    }
    try {
      ({ config, buildDir: resolvedBuildDir } = loadConfig(resolvedBuildDir));
    } catch (err) {
      error(err.message);
      return { exitCode: 1, wrote: false, errors: [err.message] };
    }
  }

  // Require an API key ONLY for a source the build actually uses.
  const requiredKeys = [];
  if (config.sources.bls_laus) requiredKeys.push('BLS_API_KEY');
  if (config.sources.census_acs) requiredKeys.push('CENSUS_API_KEY');
  const missing = requiredKeys.filter((k) => !env[k]);
  if (missing.length) {
    error(`ERROR: ${missing.join(' and ')} ${missing.length > 1 ? 'are' : 'is'} not set.`);
    error('In GitHub Actions, add them as repository secrets. Locally, copy .env.example to .env and fill them in.');
    return { exitCode: 1, wrote: false, errors: ['missing API key'] };
  }

  const resolvedDataFile = dataFile || (resolvedBuildDir ? path.join(resolvedBuildDir, config.files.data) : null);
  const resolvedLmaFile = lmaFile || (resolvedBuildDir && config.files.labor_market_area ? path.join(resolvedBuildDir, config.files.labor_market_area) : null);
  const resolvedOverridesFile = overridesFile || (resolvedBuildDir && config.files.overrides ? path.join(resolvedBuildDir, config.files.overrides) : null);

  const previousFile = existsSync(resolvedDataFile) ? JSON.parse(readFileSync(resolvedDataFile, 'utf8')) : { metrics: {} };
  const previous = previousFile.metrics || {};
  const lma = resolvedLmaFile && existsSync(resolvedLmaFile)
    ? JSON.parse(readFileSync(resolvedLmaFile, 'utf8'))
    : { confirmed: false, counties: [] };
  const lmaEnabled = config.sources.bls_laus && lma.confirmed === true && lma.counties?.length > 0;
  const overrides = loadOverrides(resolvedOverridesFile);

  const thisYear = now.getUTCFullYear();
  const countyKeys = config.counties.map((c) => c.key);
  const sources = fetchers || {
    bls: () => fetchBlsForConfig(config, env.BLS_API_KEY, thisYear),
    bls_lma: () => fetchLmaForConfig(config, lma, env.BLS_API_KEY, thisYear),
    qcew: () => fetchQcew(config.counties, { now, userAgent: config.user_agent }),
    lodes: () => fetchLodes(config.counties, { now, previous, userAgent: config.user_agent }),
    popest: () => fetchPopest(config.counties, { now, userAgent: config.user_agent }),
    census: () => fetchCensus(env.CENSUS_API_KEY, config.counties, { userAgent: config.user_agent }),
    schools: () => fetchSchools(config.school_districts, thisYear, { userAgent: config.user_agent }),
  };

  const fresh = {};
  const failed = new Set();
  const partialMissingByDataset = new Map();
  const errors = [];
  const run = async (dataset, fn) => {
    try {
      const batch = await fn();
      const partialMissing = Array.isArray(batch?.[PARTIAL_MISSING]) ? batch[PARTIAL_MISSING] : [];
      const prevForDataset = Object.fromEntries(
        Object.entries(previous).filter(([, m]) => m.dataset === dataset),
      );
      const problems = sanityCheck(batch, prevForDataset, {
        overrides,
        now,
        countyKeys,
        limits: config.validation,
      });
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
      if (partialMissing.length) {
        const prefixes = new Set();
        for (const miss of partialMissing) {
          if (miss?.keyPrefix) prefixes.add(miss.keyPrefix);
          const msg = redactSecrets(`${dataset}: ${miss?.reason || `missing ${miss?.label || 'entity'}`}`);
          errors.push(msg);
          error(`PARTIAL ${msg}`);
        }
        if (prefixes.size) partialMissingByDataset.set(dataset, prefixes);
        log(`partial ${dataset} (${partialMissing.length} missing)`);
      } else {
        log(`ok     ${dataset}`);
      }
    } catch (err) {
      const msg = redactSecrets(err.message);
      failed.add(dataset);
      errors.push(`${dataset}: ${msg}`);
      error(`FAILED ${dataset}: ${msg}`);
    }
  };

  if (config.sources.bls_laus && sources.bls) await run('bls', sources.bls);
  if (lmaEnabled && sources.bls_lma) await run('bls_lma', sources.bls_lma);
  if (config.sources.bls_qcew && sources.qcew) await run('qcew', sources.qcew);
  if (config.sources.census_lodes && sources.lodes) await run('lodes', sources.lodes);
  if (config.sources.census_popest && sources.popest) await run('popest', sources.popest);
  if (config.sources.census_acs && sources.census) await run('census', sources.census);
  if (config.sources.ccd_schools && sources.schools) await run('schools', sources.schools);

  const metrics = merge(previous, fresh, failed, partialMissingByDataset);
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
  mkdirSync(path.dirname(resolvedDataFile), { recursive: true });
  writeFileSync(resolvedDataFile, `${JSON.stringify(out, null, 2)}\n`);
  const wrote = true;
  if (dataFiguresChanged) {
    log(`\nWrote ${Object.keys(metrics).length} metrics to ${path.relative(process.cwd(), resolvedDataFile)}`);
  } else {
    log(`\nNo figure changes; updated last_checked (${nowIso}) in ${path.relative(process.cwd(), resolvedDataFile)}`);
  }

  if (errors.length) {
    error(`\n${errors.length} source problem(s); previous values kept and marked stale:`);
    for (const e of errors) error(`  - ${e}`);
    return { exitCode: 2, wrote, errors, metrics };
  }
  return { exitCode: 0, wrote, errors, metrics };
}
