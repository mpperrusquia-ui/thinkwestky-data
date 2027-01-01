// Data validation, period parsing/comparison, and dated one-time drift overrides. Zero dependencies.

import { existsSync, readFileSync } from 'node:fs';
import { DEFAULT_VALIDATION } from './config.js';
import { round } from './http.js';

export const VALID_PERIOD_TYPES = new Set(['month', 'quarter', 'year', 'year_range', 'school_year']);

// Parse a period into { type, sortKey }. Uses explicit period_type first; falls back
// to dataset/unit/pattern only for pre-3A data.json snapshots that predate period_type.
export function parsePeriod(period, { periodType, dataset, unit } = {}) {
  const s = String(period ?? '').trim();
  if (!s) return null;

  let m;
  if (periodType) {
    if (!VALID_PERIOD_TYPES.has(periodType)) return null;
    if (periodType === 'school_year') {
      m = /^(\d{4})-(\d{2})$/.exec(s);
      if (!m) return null;
      const start = Number(m[1]);
      if (Number(m[2]) !== (start + 1) % 100) return null;
      return { type: 'school_year', sortKey: [start, start + 1] };
    }
    if (periodType === 'year_range') {
      m = /^(\d{4})-(\d{4})$/.exec(s);
      if (!m) return null;
      const start = Number(m[1]);
      const end = Number(m[2]);
      if (end < start) return null;
      return { type: 'year_range', sortKey: [end, start] };
    }
    if (periodType === 'month') {
      m = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(s);
      if (!m) return null;
      return { type: 'month', sortKey: [Number(m[1]), Number(m[2])] };
    }
    if (periodType === 'quarter') {
      m = /^(\d{4})-Q([1-4])$/.exec(s);
      if (!m) return null;
      return { type: 'quarter', sortKey: [Number(m[1]), Number(m[2])] };
    }
    if (periodType === 'year') {
      m = /^(\d{4})$/.exec(s);
      if (!m) return null;
      return { type: 'year', sortKey: [Number(m[1]), 0] };
    }
  }

  // Legacy fallback for pre-3A snapshots without period_type.
  const isSchool = dataset === 'schools' || unit === 'students' || unit === 'fte' || unit === 'ratio';
  if (isSchool) return parsePeriod(s, { periodType: 'school_year' });
  if (/^\d{4}-\d{4}$/.test(s)) return parsePeriod(s, { periodType: 'year_range' });
  if (/^\d{4}-Q[1-4]$/.test(s)) return parsePeriod(s, { periodType: 'quarter' });
  if (/^\d{4}-(0[1-9]|1[0-2])$/.test(s)) return parsePeriod(s, { periodType: 'month' });
  if (/^\d{4}$/.test(s)) return parsePeriod(s, { periodType: 'year' });
  return null;
}

export function comparePeriods(a, b, opts = {}) {
  const pa = parsePeriod(a, { ...opts, periodType: opts.periodTypeA ?? opts.periodType });
  const pb = parsePeriod(b, { ...opts, periodType: opts.periodTypeB ?? opts.periodType });
  if (!pa || !pb || pa.type !== pb.type) return null;
  for (let i = 0; i < pa.sortKey.length; i++) {
    if (pa.sortKey[i] !== pb.sortKey[i]) return pa.sortKey[i] < pb.sortKey[i] ? -1 : 1;
  }
  return 0;
}

export function loadOverrides(file) {
  if (!file || !existsSync(file)) return [];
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
export function sanityCheck(
  metrics,
  previous = {},
  { overrides = [], now = new Date(), countyKeys = null, limits = DEFAULT_VALIDATION } = {},
) {
  const cfg = {
    ...DEFAULT_VALIDATION,
    ...(limits || {}),
    drift: { ...DEFAULT_VALIDATION.drift, ...(limits?.drift || {}) },
  };
  const problems = [];
  const v = (k) => metrics[k]?.value;
  const todayUtc = now.toISOString().slice(0, 10);

  const geos = countyKeys
    ? [...countyKeys]
    : [...new Set(
      Object.keys(metrics)
        .filter((k) => !k.startsWith('schools.') && !k.startsWith('lma.') && !k.includes('.unemployment_rate_annual.'))
        .map((k) => k.split('.')[0]),
    )];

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
    const parts = k.split('.');
    const field = parts[1] || '';
    const subField = parts[3] || '';
    const schoolField = k.startsWith('schools.') ? (parts[2] || '') : '';
    const isSuppressed = m.value === null && m.disclosed === false;
    if (!isSuppressed && (typeof m.value !== 'number' || !Number.isFinite(m.value))) {
      problems.push(`${k}: not a number (${m.value})`);
    }
    if (!m.period || !m.source || !m.source_url) problems.push(`${k}: missing provenance`);
    if (m.period_type != null && !VALID_PERIOD_TYPES.has(m.period_type)) {
      problems.push(`${k}: invalid period_type (${m.period_type})`);
    }
    if (m.period && !parsePeriod(m.period, { periodType: m.period_type, dataset: m.dataset, unit: m.unit })) {
      problems.push(`${k}: invalid period (${m.period}) for type ${m.period_type || 'inferred'}`);
    }
    if (!isSuppressed && /unemployment_rate/.test(k) && !(m.value >= 0 && m.value <= cfg.unemployment_rate_max)) {
      problems.push(`${k}: rate ${m.value} outside 0–${cfg.unemployment_rate_max}`);
    }
    if (!isSuppressed && m.unit === 'percent' && !(m.value >= 0 && m.value <= 100)) problems.push(`${k}: percent ${m.value} outside 0–100`);

    // Domain limits (never skipped by overrides)
    if (!isSuppressed && field === 'population' && !(m.value >= cfg.population_min && m.value <= cfg.population_max)) {
      problems.push(`${k}: population ${m.value} outside ${cfg.population_min.toLocaleString('en-US')}–${cfg.population_max.toLocaleString('en-US')}`);
    }
    if (!isSuppressed && field === 'median_age' && !(m.value >= cfg.median_age_min && m.value <= cfg.median_age_max)) {
      problems.push(`${k}: median_age ${m.value} outside ${cfg.median_age_min}–${cfg.median_age_max}`);
    }
    if (!isSuppressed && field === 'median_household_income' && !(m.value >= cfg.median_household_income_min && m.value <= cfg.median_household_income_max)) {
      problems.push(`${k}: median_household_income ${m.value} outside $${cfg.median_household_income_min.toLocaleString('en-US')}–$${cfg.median_household_income_max.toLocaleString('en-US')}`);
    }
    if (!isSuppressed && field === 'per_capita_income' && !(m.value >= cfg.per_capita_income_min && m.value <= cfg.per_capita_income_max)) {
      problems.push(`${k}: per_capita_income ${m.value} outside $${cfg.per_capita_income_min.toLocaleString('en-US')}–$${cfg.per_capita_income_max.toLocaleString('en-US')}`);
    }
    if (!isSuppressed && field === 'median_home_value' && !(m.value >= cfg.median_home_value_min && m.value <= cfg.median_home_value_max)) {
      problems.push(`${k}: median_home_value ${m.value} outside $${cfg.median_home_value_min.toLocaleString('en-US')}–$${cfg.median_home_value_max.toLocaleString('en-US')}`);
    }
    if (!isSuppressed && (schoolField === 'enrollment' || schoolField === 'teachers_fte') && !(m.value > 0)) {
      problems.push(`${k}: must be > 0 (${m.value})`);
    }
    if (!isSuppressed && schoolField === 'student_teacher_ratio' && !(m.value >= cfg.student_teacher_ratio_min && m.value <= cfg.student_teacher_ratio_max)) {
      problems.push(`${k}: ratio ${m.value} outside ${cfg.student_teacher_ratio_min}–${cfg.student_teacher_ratio_max}`);
    }
    // QCEW domain limits
    if (!isSuppressed && field === 'qcew_establishments' && !(m.value > 0 && m.value <= cfg.population_max)) {
      problems.push(`${k}: establishments ${m.value} outside 1–${cfg.population_max.toLocaleString('en-US')}`);
    }
    if (!isSuppressed && (field === 'qcew_jobs' || (field === 'qcew_ind' && subField === 'jobs')) && !(m.value >= 0 && m.value <= cfg.population_max)) {
      problems.push(`${k}: jobs ${m.value} outside 0–${cfg.population_max.toLocaleString('en-US')}`);
    }
    if (!isSuppressed && (field === 'qcew_avg_weekly_wage' || (field === 'qcew_ind' && subField === 'avg_weekly_wage'))) {
      const siblingJobs = field === 'qcew_ind' ? metrics[`${parts[0]}.qcew_ind.${parts[2]}.jobs`] : null;
      const isZeroJobIndustry = field === 'qcew_ind'
        && m.value === 0
        && siblingJobs
        && siblingJobs.disclosed !== false
        && siblingJobs.value === 0;
      if (!isZeroJobIndustry && !(m.value >= cfg.qcew_weekly_wage_min && m.value <= cfg.qcew_weekly_wage_max)) {
        problems.push(`${k}: weekly wage ${m.value} outside $${cfg.qcew_weekly_wage_min}–$${cfg.qcew_weekly_wage_max.toLocaleString('en-US')}`);
      }
    }
    // LODES commuting domain limits
    if (!isSuppressed && field === 'lodes_jobs_total' && !(m.value > 0 && m.value <= cfg.population_max)) {
      problems.push(`${k}: commuting total jobs ${m.value} outside 1–${cfg.population_max.toLocaleString('en-US')}`);
    }
    if (!isSuppressed && (field === 'lodes_jobs_residents' || field === 'lodes_jobs_in_commuters') && !(m.value >= 0 && m.value <= cfg.population_max)) {
      problems.push(`${k}: commuting count ${m.value} outside 0–${cfg.population_max.toLocaleString('en-US')}`);
    }
    if (!isSuppressed && field === 'lodes_inflow' && !(m.value > 0 && m.value <= cfg.population_max)) {
      problems.push(`${k}: commuting inflow ${m.value} outside 1–${cfg.population_max.toLocaleString('en-US')}`);
    }
    // Population Estimates domain limits
    if (!isSuppressed && field === 'popest' && !(m.value >= cfg.population_min && m.value <= cfg.population_max)) {
      problems.push(`${k}: popest population ${m.value} outside ${cfg.population_min.toLocaleString('en-US')}–${cfg.population_max.toLocaleString('en-US')}`);
    }
    if (!isSuppressed && (field === 'popest_births' || field === 'popest_deaths') && !(m.value >= 0 && m.value <= cfg.population_max)) {
      problems.push(`${k}: ${field} ${m.value} outside 0–${cfg.population_max.toLocaleString('en-US')}`);
    }
    if (!isSuppressed && field === 'popest_net_migration' && !(Math.abs(m.value) <= cfg.population_max)) {
      problems.push(`${k}: net migration ${m.value} out of range`);
    }

    // Never replace a published figure with an earlier period (compared by period type)
    const prevMetric = previous[k];
    if (prevMetric?.period && m.period) {
      const cmp = comparePeriods(m.period, prevMetric.period, {
        periodTypeA: m.period_type,
        periodTypeB: prevMetric.period_type,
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
      if (field === 'population') checkDriftPct(k, m, cfg.drift.population_pct);
      else if (field === 'median_age') checkDriftPct(k, m, cfg.drift.median_age_pct);
      else if (field === 'median_household_income' || field === 'per_capita_income' || field === 'median_home_value') checkDriftPct(k, m, cfg.drift.income_home_pct);
      else if (field === 'poverty_rate' || field === 'pct_hs_or_higher' || field === 'pct_bachelors_or_higher') checkDriftAbs(k, m, cfg.drift.rate_pct_points, ' points');
      else if (schoolField === 'enrollment' || schoolField === 'teachers_fte') checkDriftPct(k, m, cfg.drift.school_count_pct);
      else if (schoolField === 'student_teacher_ratio') checkDriftPct(k, m, cfg.drift.school_ratio_pct);
      else if (field === 'unemployment_rate_annual') checkDriftAbs(k, m, cfg.drift.annual_rate_points, ' points');
      else if (field === 'qcew_jobs' || field === 'qcew_establishments') checkDriftPct(k, m, cfg.drift.qcew_count_pct);
      else if (field === 'qcew_avg_weekly_wage') checkDriftPct(k, m, cfg.drift.qcew_wage_pct);
      else if (field === 'qcew_ind' && subField === 'jobs') {
        const prior = previous[k]?.value;
        if (typeof prior === 'number' && Number.isFinite(prior) && previous[k]?.disclosed !== false) {
          const hi = Math.max(m.value, prior);
          const lo = Math.min(m.value, prior);
          if (hi - lo > 100 && hi > lo * 6 && !matchesOverride(overrides, k, m, todayUtc)) {
            problems.push(`${k}: industry jobs ${m.value} changed more than 6x and >100 jobs from prior ${prior}`);
          }
        }
      } else if (field === 'qcew_ind' && subField === 'avg_weekly_wage') {
        const prior = previous[k]?.value;
        if (typeof prior === 'number' && prior > 0 && m.value > 0 && previous[k]?.disclosed !== false) {
          const hi = Math.max(m.value, prior);
          const lo = Math.min(m.value, prior);
          if (hi > lo * 5 && !matchesOverride(overrides, k, m, todayUtc)) {
            problems.push(`${k}: industry weekly wage ${m.value} changed more than 5x from prior ${prior}`);
          }
        }
      } else if (field === 'lodes_jobs_total') checkDriftPct(k, m, cfg.drift.qcew_count_pct);
      else if (field === 'popest') checkDriftPct(k, m, cfg.drift.population_pct);
    }
  }

  // Education attainment invariant: bachelor's or higher cannot exceed high school or higher.
  for (const geo of geos) {
    const hs = v(`${geo}.pct_hs_or_higher`);
    const bach = v(`${geo}.pct_bachelors_or_higher`);
    if (typeof hs === 'number' && typeof bach === 'number' && Number.isFinite(hs) && Number.isFinite(bach) && bach > hs) {
      problems.push(`${geo}: pct_bachelors_or_higher (${bach}%) exceeds pct_hs_or_higher (${hs}%)`);
    }
  }

  // School district consistency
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

  // QCEW private industry consistency & completeness checks
  for (const geo of geos) {
    const hasQcew = metrics[`${geo}.qcew_jobs`] != null
      || metrics[`${geo}.qcew_establishments`] != null
      || Object.keys(metrics).some((k) => k.startsWith(`${geo}.qcew_ind.`));
    if (!hasQcew) continue;

    const totMetric = metrics[`${geo}.qcew_jobs`];
    const tot = totMetric && totMetric.disclosed !== false ? totMetric.value : null;
    let disclosedIndSum = 0;
    let nextIndCount = 0;
    for (const [k, m] of Object.entries(metrics)) {
      if (!k.startsWith(`${geo}.qcew_ind.`) || !k.endsWith('.jobs')) continue;
      nextIndCount++;
      if (m && m.disclosed !== false && typeof m.value === 'number' && Number.isFinite(m.value)) {
        disclosedIndSum += m.value;
      }
    }
    if (typeof tot === 'number' && Number.isFinite(tot) && disclosedIndSum > tot) {
      problems.push(`${geo}: disclosed industry jobs sum (${disclosedIndSum}) exceeds county total jobs (${tot})`);
    }

    let prevIndCount = 0;
    for (const k of Object.keys(previous)) {
      if (k.startsWith(`${geo}.qcew_ind.`) && k.endsWith('.jobs')) prevIndCount++;
    }
    if (prevIndCount > 0 && nextIndCount === 0) {
      problems.push(`${geo}: all QCEW industry rows missing (had ${prevIndCount}, now 0)`);
    }
  }

  // LODES commuting consistency: residents + in-commuters === total workplace jobs; inflows <= in-commuters.
  for (const geo of geos) {
    const lKeys = ['lodes_jobs_total', 'lodes_jobs_residents', 'lodes_jobs_in_commuters'].map((f) => `${geo}.${f}`);
    if (!lKeys.some((k) => metrics[k] != null)) continue;
    const tot = v(`${geo}.lodes_jobs_total`);
    const res = v(`${geo}.lodes_jobs_residents`);
    const inc = v(`${geo}.lodes_jobs_in_commuters`);
    if (!(typeof tot === 'number' && Number.isFinite(tot) && tot > 0
      && typeof res === 'number' && Number.isFinite(res) && res >= 0
      && typeof inc === 'number' && Number.isFinite(inc) && inc >= 0)) {
      problems.push(`${geo}: missing or invalid LODES commuting totals`);
      continue;
    }
    if (res + inc !== tot) {
      problems.push(`${geo}: lodes_jobs_residents (${res}) + lodes_jobs_in_commuters (${inc}) != lodes_jobs_total (${tot})`);
    }
    let inflowSum = 0;
    for (const [k, m] of Object.entries(metrics)) {
      if (k.startsWith(`${geo}.lodes_inflow.`) && typeof m?.value === 'number' && Number.isFinite(m.value)) {
        inflowSum += m.value;
      }
    }
    if (inflowSum > inc) {
      problems.push(`${geo}: top LODES inflows (${inflowSum}) exceed lodes_jobs_in_commuters (${inc})`);
    }
  }

  // PopEst vintage rollback and component bounds check (each vintage revises all years since 2020).
  const maxPopest = (obj) => {
    const out = {};
    for (const [k, m] of Object.entries(obj)) {
      const hit = /^([^.]+)\.popest\.(\d{4})$/.exec(k);
      if (!hit || !m) continue;
      const yr = Number(hit[2]);
      const rel = typeof m.release_year === 'number' ? m.release_year : yr;
      if (!out[hit[1]] || rel > out[hit[1]].rel || (rel === out[hit[1]].rel && yr > out[hit[1]].yr)) {
        out[hit[1]] = { yr, rel };
      }
    }
    return out;
  };
  const nextPopest = maxPopest(metrics);
  const prevPopest = maxPopest(previous);
  for (const [geo, info] of Object.entries(nextPopest)) {
    if (prevPopest[geo] && (info.rel < prevPopest[geo].rel || info.yr < prevPopest[geo].yr)) {
      problems.push(`${geo}: PopEst vintage ${info.rel} (${info.yr}) is older than prior vintage ${prevPopest[geo].rel} (${prevPopest[geo].yr})`);
    }
    const latestPop = v(`${geo}.popest.${info.yr}`);
    if (typeof latestPop === 'number' && latestPop > 0) {
      const births = v(`${geo}.popest_births`);
      const deaths = v(`${geo}.popest_deaths`);
      const netmig = v(`${geo}.popest_net_migration`);
      if (typeof births === 'number' && births > latestPop * 0.10) {
        problems.push(`${geo}: popest_births (${births}) implausibly high (>10% of population ${latestPop})`);
      }
      if (typeof deaths === 'number' && deaths > latestPop * 0.10) {
        problems.push(`${geo}: popest_deaths (${deaths}) implausibly high (>10% of population ${latestPop})`);
      }
      if (typeof netmig === 'number' && Math.abs(netmig) > latestPop * 0.5) {
        problems.push(`${geo}: popest_net_migration (${netmig}) implausibly large for population ${latestPop}`);
      }
    }
  }

  for (const geo of [...geos, 'lma']) {
    const keys = ['labor_force', 'unemployed', 'employed', 'unemployment_rate'].map((f) => `${geo}.${f}`);
    if (!keys.some((k) => metrics[k] != null)) continue;
    const lf = v(`${geo}.labor_force`);
    const un = v(`${geo}.unemployed`);
    const emp = v(`${geo}.employed`);
    const rate = v(`${geo}.unemployment_rate`);
    const requireEmp = geo !== 'lma';
    if (!(typeof lf === 'number' && Number.isFinite(lf) && lf > 0)) {
      problems.push(`${geo}: missing or invalid labor_force (${lf})`);
      continue;
    }
    if (!(typeof un === 'number' && Number.isFinite(un) && un >= 0)) {
      problems.push(`${geo}: missing or invalid unemployed (${un})`);
      continue;
    }
    if (!(typeof rate === 'number' && Number.isFinite(rate))) {
      problems.push(`${geo}: missing or invalid unemployment_rate (${rate})`);
      continue;
    }
    if (requireEmp) {
      if (!(typeof emp === 'number' && Number.isFinite(emp) && emp >= 0)) {
        problems.push(`${geo}: missing or invalid employed (${emp})`);
        continue;
      }
      if (emp + un !== lf) problems.push(`${geo}: employed (${emp}) + unemployed (${un}) != labor_force (${lf})`);
      if (emp === un && emp > 0) problems.push(`${geo}: employed equals unemployed (${emp})`);
    }
    const calc = (un / lf) * 100;
    const countRoundingBand = Math.max(
      Math.abs(((un + 0.5) / Math.max(1, lf - 0.5)) * 100 - calc),
      Math.abs((Math.max(0, un - 0.5) / (lf + 0.5)) * 100 - calc),
    );
    const maxRateDiff = 0.05 + countRoundingBand + 0.005;
    if (Math.abs(calc - rate) > maxRateDiff) {
      problems.push(`${geo}: rate ${rate}% does not match ${un}/${lf} (${round(calc, 2)}%, max diff ${round(maxRateDiff, 3)}%)`);
    }
    checkDriftPct(`${geo}.labor_force`, metrics[`${geo}.labor_force`], cfg.drift.labor_force_pct);
  }
  return problems;
}
