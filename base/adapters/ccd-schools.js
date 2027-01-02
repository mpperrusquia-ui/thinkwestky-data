// NCES Common Core of Data (CCD) adapter via Urban Institute Education Data API.
// Zero dependencies. Groups school requests by 2-digit state FIPS.

import { fetchJson, metric, PARTIAL_MISSING, round } from '../core/http.js';

export const SCHOOLS_SOURCE = 'NCES Common Core of Data, via Urban Institute Education Data Portal';
export const SCHOOLS_URL = 'https://educationdata.urban.org/documentation/school-districts.html';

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
    metric(value, unit, period, 'school_year', SCHOOLS_SOURCE, SCHOOLS_URL, 'schools', { series });
  return {
    [`schools.${key}.enrollment`]: m(enrollment, 'students', 'enrollment'),
    [`schools.${key}.teachers_fte`]: m(teachers, 'fte', 'teachers_total_fte'),
    [`schools.${key}.student_teacher_ratio`]: m(round(enrollment / teachers, 1), 'ratio', 'enrollment / teachers_total_fte'),
  };
}

export function groupDistrictsByState(districts) {
  const byState = new Map();
  for (const d of districts) {
    if (!byState.has(d.state_fips)) byState.set(d.state_fips, []);
    byState.get(d.state_fips).push(d);
  }
  return byState;
}

export async function fetchSchools(
  districts,
  thisYear = new Date().getUTCFullYear(),
  { timeoutMs = 60_000, totalBudgetMs = 300_000, retries = 1, retryDelayMs = 5000, userAgent } = {},
) {
  const started = Date.now();
  const byState = groupDistrictsByState(districts);
  const allMetrics = {};
  const missing = [];

  for (const [stateFips, stateDistricts] of byState.entries()) {
    let found = false;
    for (let y = thisYear; y >= thisYear - 5; y--) {
      const remaining = totalBudgetMs - (Date.now() - started);
      if (remaining <= 0) throw new Error(`Schools: exceeded total time budget (${totalBudgetMs}ms)`);
      let j;
      try {
        j = await fetchJson(
          `https://educationdata.urban.org/api/v1/school-districts/ccd/directory/${y}/?fips=${stateFips}`,
          { timeoutMs: Math.min(timeoutMs, remaining), retries, retryDelayMs, userAgent },
        );
      } catch (err) {
        if (err?.status === 404) continue;
        throw err;
      }
      const results = Array.isArray(j?.results) ? j.results : [];
      if (!results.length) continue;
      const hasPopulatedData = results.some(
        (r) => parsePositiveNum(r.enrollment) != null && parsePositiveNum(r.teachers_total_fte) != null,
      );
      if (!hasPopulatedData) continue;

      const byLeaid = new Map(results.map((r) => [String(r.leaid), r]));
      const stateMissing = [];
      let stateMatched = 0;
      for (const d of stateDistricts) {
        const r = byLeaid.get(d.leaid);
        const enrollment = r ? parsePositiveNum(r.enrollment) : null;
        const teachers = r ? parsePositiveNum(r.teachers_total_fte) : null;
        if (!r || enrollment == null || teachers == null) {
          stateMissing.push({
            keyPrefix: `schools.${d.key}.`,
            label: `${d.name} (${d.leaid})`,
            reason: `Schools: missing enrollment/teacher data in ${y} for ${d.name} (${d.leaid})`,
          });
          continue;
        }
        stateMatched++;
        Object.assign(allMetrics, buildSchoolMetrics(d.key, {
          year: Number(r.year) || y,
          enrollment,
          teachers_total_fte: teachers,
        }));
      }
      if (stateMatched === 0) {
        throw new Error(stateMissing[0]?.reason || `Schools: none of the configured districts in state ${stateFips} had enrollment/teacher data in ${y}`);
      }
      missing.push(...stateMissing);
      found = true;
      break;
    }
    if (!found) {
      throw new Error(`Schools: no populated state directory found for state ${stateFips} in the last 6 years`);
    }
  }
  if (Object.keys(allMetrics).length === 0) {
    throw new Error(missing[0]?.reason || 'Schools: no configured district found');
  }
  if (missing.length) allMetrics[PARTIAL_MISSING] = missing;
  return allMetrics;
}
