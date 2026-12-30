// Configuration loader and validator. Zero dependencies.
// Rejects bad configurations before fetching or building, naming the field and problem.

import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

export const VALID_SECTIONS = ['workforce', 'history', 'region', 'demographics', 'schools', 'contact'];
export const DEFAULT_CHART_COLORS = ['#2f5fb3', '#e0303c', '#16998a', '#c27c0e', '#7b4fa2', '#2e7d32'];

export const DEFAULT_THEME = {
  accent: '#2c4a6b',
  accent_dark: '#1e354f',
  accent_2: '#5a6b7c',
  accent_2_ink: '#374759',
  accent_2_hover: '#263442',
  tint: '#f2f4f7',
  page: '#f7f7f8',
  heading_font: null,
  chart_colors: DEFAULT_CHART_COLORS,
};

export const DEFAULT_VALIDATION = {
  unemployment_rate_max: 30,
  population_min: 50,
  population_max: 50_000_000,
  median_age_min: 15,
  median_age_max: 75,
  median_household_income_min: 10_000,
  median_household_income_max: 500_000,
  per_capita_income_min: 5_000,
  per_capita_income_max: 300_000,
  median_home_value_min: 15_000,
  median_home_value_max: 5_000_000,
  student_teacher_ratio_min: 3,
  student_teacher_ratio_max: 40,
  drift: {
    labor_force_pct: 0.50,
    population_pct: 0.25,
    median_age_pct: 0.15,
    income_home_pct: 0.40,
    rate_pct_points: 15,
    school_count_pct: 0.50,
    school_ratio_pct: 0.75,
    annual_rate_points: 2.0,
  },
};

const HEX_COLOR = /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;
const KEY_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;
const STATE_RE = /^[A-Z]{2}$/;
const FIPS5_RE = /^\d{5}$/;
const STATE_FIPS_RE = /^\d{2}$/;
const LEAID_RE = /^\d{7}$/;

function isPlainObject(v) {
  return Boolean(v && typeof v === 'object' && !Array.isArray(v));
}

function isHttpsUrl(u) {
  if (typeof u !== 'string' || !u.trim()) return false;
  try {
    return new URL(u).protocol === 'https:';
  } catch {
    return false;
  }
}

function checkRelativeAsset(relPath, field, buildDir, errors) {
  if (typeof relPath !== 'string' || !relPath.trim()) {
    errors.push(`${field}: must be a non-empty relative path`);
    return;
  }
  if (path.isAbsolute(relPath) || relPath.split(/[\\/]/).includes('..')) {
    errors.push(`${field}: must stay inside the build directory (${relPath})`);
    return;
  }
  if (buildDir) {
    const full = path.resolve(buildDir, relPath);
    const root = path.resolve(buildDir);
    if (!full.startsWith(`${root}${path.sep}`)) {
      errors.push(`${field}: escapes build directory (${relPath})`);
      return;
    }
    if (!existsSync(full)) {
      errors.push(`${field}: referenced file does not exist (${relPath})`);
    }
  }
}

// Returns a list of validation error strings (empty when valid).
export function validateConfig(cfg, { buildDir = null } = {}) {
  const errors = [];
  if (!isPlainObject(cfg)) {
    return ['config: must be a JSON object'];
  }

  // Provenance and stale markings are non-negotiable and can never be disabled.
  for (const forbidden of ['hide_sources', 'hide_dates', 'hide_stale']) {
    if (cfg[forbidden] === true) {
      errors.push(`${forbidden}: source credits, dates, and stale marks cannot be hidden`);
    }
  }
  for (const mandatory of ['show_sources', 'show_dates', 'show_stale']) {
    if (cfg[mandatory] === false) {
      errors.push(`${mandatory}: source credits, dates, and stale marks cannot be hidden`);
    }
  }

  if (typeof cfg.id !== 'string' || !KEY_RE.test(cfg.id)) {
    errors.push('id: must be 1-48 lowercase letters, digits, hyphens, or underscores');
  }

  if (cfg.legacy_cache_prefix != null && (typeof cfg.legacy_cache_prefix !== 'string' || !KEY_RE.test(cfg.legacy_cache_prefix))) {
    errors.push('legacy_cache_prefix: must be lowercase letters, digits, hyphens, or underscores');
  }

  if (cfg.site_url != null && !isHttpsUrl(cfg.site_url)) {
    errors.push('site_url: must be a valid https:// URL');
  }

  if (cfg.user_agent != null && (typeof cfg.user_agent !== 'string' || !cfg.user_agent.trim())) {
    errors.push('user_agent: must be a non-empty string when provided');
  }

  // Counties (full 5-digit FIPS + state required everywhere — N3)
  if (!Array.isArray(cfg.counties) || cfg.counties.length === 0) {
    errors.push('counties: must be a non-empty array');
  } else {
    const seenKeys = new Set();
    const seenFips = new Set();
    cfg.counties.forEach((c, i) => {
      if (!isPlainObject(c)) {
        errors.push(`counties[${i}]: must be an object`);
        return;
      }
      if (typeof c.key !== 'string' || !KEY_RE.test(c.key)) {
        errors.push(`counties[${i}].key: must be lowercase letters, digits, hyphens, or underscores`);
      } else if (seenKeys.has(c.key)) {
        errors.push(`counties[${i}].key: duplicate county key "${c.key}"`);
      } else {
        seenKeys.add(c.key);
      }
      if (typeof c.name !== 'string' || !c.name.trim()) {
        errors.push(`counties[${i}].name: must be a non-empty string`);
      }
      if (typeof c.state !== 'string' || !STATE_RE.test(c.state)) {
        errors.push(`counties[${i}].state: must be a 2-letter uppercase state code (e.g. AL)`);
      }
      if (typeof c.fips !== 'string' || !FIPS5_RE.test(c.fips)) {
        errors.push(`counties[${i}].fips: must be a 5-digit county FIPS code (e.g. 01001)`);
      } else if (seenFips.has(c.fips)) {
        errors.push(`counties[${i}].fips: duplicate county FIPS "${c.fips}"`);
      } else {
        seenFips.add(c.fips);
      }
    });
  }

  // Sources
  if (!isPlainObject(cfg.sources)) {
    errors.push('sources: must be an object with boolean flags (bls_laus, census_acs, ccd_schools)');
  } else {
    const knownSources = ['bls_laus', 'census_acs', 'ccd_schools'];
    for (const k of Object.keys(cfg.sources)) {
      if (!knownSources.includes(k)) {
        errors.push(`sources.${k}: unknown data source`);
      } else if (typeof cfg.sources[k] !== 'boolean') {
        errors.push(`sources.${k}: must be true or false`);
      }
    }
    if (!knownSources.some((k) => cfg.sources[k] === true)) {
      errors.push('sources: at least one data source must be enabled');
    }
  }

  // Comparisons (optional, used by history chart/table when bls_laus is enabled)
  if (cfg.comparisons != null) {
    if (!Array.isArray(cfg.comparisons)) {
      errors.push('comparisons: must be an array');
    } else {
      const seenKeys = new Set();
      cfg.comparisons.forEach((c, i) => {
        if (!isPlainObject(c)) {
          errors.push(`comparisons[${i}]: must be an object`);
          return;
        }
        if (typeof c.key !== 'string' || !KEY_RE.test(c.key)) {
          errors.push(`comparisons[${i}].key: must be lowercase letters, digits, hyphens, or underscores`);
        } else if (seenKeys.has(c.key)) {
          errors.push(`comparisons[${i}].key: duplicate comparison key "${c.key}"`);
        } else {
          seenKeys.add(c.key);
        }
        if (typeof c.name !== 'string' || !c.name.trim()) {
          errors.push(`comparisons[${i}].name: must be a non-empty string`);
        }
        if (typeof c.series !== 'string' || !c.series.trim()) {
          errors.push(`comparisons[${i}].series: must be a non-empty BLS series ID`);
        }
      });
    }
  }

  // School districts (required when ccd_schools source is enabled)
  const schoolsEnabled = cfg.sources?.ccd_schools === true;
  if (cfg.school_districts != null && !Array.isArray(cfg.school_districts)) {
    errors.push('school_districts: must be an array');
  } else if (schoolsEnabled && (!Array.isArray(cfg.school_districts) || cfg.school_districts.length === 0)) {
    errors.push('school_districts: must be a non-empty array when sources.ccd_schools is true');
  } else if (Array.isArray(cfg.school_districts)) {
    const seenKeys = new Set();
    const seenIds = new Set();
    cfg.school_districts.forEach((d, i) => {
      if (!isPlainObject(d)) {
        errors.push(`school_districts[${i}]: must be an object`);
        return;
      }
      if (typeof d.key !== 'string' || !KEY_RE.test(d.key)) {
        errors.push(`school_districts[${i}].key: must be lowercase letters, digits, hyphens, or underscores`);
      } else if (seenKeys.has(d.key)) {
        errors.push(`school_districts[${i}].key: duplicate district key "${d.key}"`);
      } else {
        seenKeys.add(d.key);
      }
      if (typeof d.name !== 'string' || !d.name.trim()) {
        errors.push(`school_districts[${i}].name: must be a non-empty string`);
      }
      if (typeof d.county !== 'string' || !d.county.trim()) {
        errors.push(`school_districts[${i}].county: must be a non-empty string`);
      }
      if (typeof d.state !== 'string' || !STATE_RE.test(d.state)) {
        errors.push(`school_districts[${i}].state: must be a 2-letter uppercase state code`);
      }
      if (typeof d.state_fips !== 'string' || !STATE_FIPS_RE.test(d.state_fips)) {
        errors.push(`school_districts[${i}].state_fips: must be a 2-digit state FIPS code`);
      }
      if (typeof d.leaid !== 'string' || !LEAID_RE.test(d.leaid)) {
        errors.push(`school_districts[${i}].leaid: must be a 7-digit NCES district ID`);
      } else if (seenIds.has(d.leaid)) {
        errors.push(`school_districts[${i}].leaid: duplicate NCES district ID "${d.leaid}"`);
      } else {
        seenIds.add(d.leaid);
      }
    });
  }

  // Sections
  if (!Array.isArray(cfg.sections) || cfg.sections.length === 0) {
    errors.push('sections: must be a non-empty array');
  } else {
    const seen = new Set();
    cfg.sections.forEach((s, i) => {
      if (typeof s !== 'string' || !VALID_SECTIONS.includes(s)) {
        errors.push(`sections[${i}]: unknown section "${s}" (allowed: ${VALID_SECTIONS.join(', ')})`);
      } else if (seen.has(s)) {
        errors.push(`sections[${i}]: duplicate section "${s}"`);
      } else {
        seen.add(s);
      }
    });
  }

  // Page wording
  if (!isPlainObject(cfg.page)) {
    errors.push('page: must be an object');
  } else {
    for (const f of ['title', 'heading', 'description', 'lede']) {
      if (typeof cfg.page[f] !== 'string' || !cfg.page[f].trim()) {
        errors.push(`page.${f}: must be a non-empty string`);
      }
    }
    if (cfg.page.back_link != null) {
      if (!isPlainObject(cfg.page.back_link)) {
        errors.push('page.back_link: must be an object with label and url');
      } else {
        if (typeof cfg.page.back_link.label !== 'string' || !cfg.page.back_link.label.trim()) {
          errors.push('page.back_link.label: must be a non-empty string');
        }
        if (!isHttpsUrl(cfg.page.back_link.url)) {
          errors.push('page.back_link.url: must be a valid https:// URL');
        }
      }
    }
  }

  // Optional header
  if (cfg.header != null) {
    if (!isPlainObject(cfg.header)) {
      errors.push('header: must be an object');
    } else {
      if (typeof cfg.header.enabled !== 'boolean') {
        errors.push('header.enabled: must be true or false');
      }
      if (cfg.header.enabled && cfg.header.logo != null) {
        if (!isPlainObject(cfg.header.logo)) {
          errors.push('header.logo: must be an object');
        } else {
          checkRelativeAsset(cfg.header.logo.src, 'header.logo.src', buildDir, errors);
          if (typeof cfg.header.logo.alt !== 'string' || !cfg.header.logo.alt.trim()) {
            errors.push('header.logo.alt: must be a non-empty string');
          }
          if (cfg.header.logo.url != null && !isHttpsUrl(cfg.header.logo.url)) {
            errors.push('header.logo.url: must be a valid https:// URL');
          }
        }
      }
      if (cfg.header.enabled && cfg.header.action != null) {
        if (!isPlainObject(cfg.header.action)) {
          errors.push('header.action: must be an object');
        } else {
          if (typeof cfg.header.action.label !== 'string' || !cfg.header.action.label.trim()) {
            errors.push('header.action.label: must be a non-empty string');
          }
          const href = cfg.header.action.href;
          if (typeof href !== 'string' || (!href.startsWith('#') && !isHttpsUrl(href))) {
            errors.push('header.action.href: must be a #section anchor or https:// URL');
          }
        }
      }
    }
  }

  // Optional contact / CTA
  const checkContactFields = (obj, prefix) => {
    if (obj.email != null && (typeof obj.email !== 'string' || !/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(obj.email))) {
      errors.push(`${prefix}.email: must be a valid email address`);
    }
    if (obj.web_url != null && !isHttpsUrl(obj.web_url)) {
      errors.push(`${prefix}.web_url: must be a valid https:// URL`);
    }
    if (obj.phone_href != null && (typeof obj.phone_href !== 'string' || !/^[+\d().\-\s]+$/.test(obj.phone_href))) {
      errors.push(`${prefix}.phone_href: must contain only phone characters`);
    }
  };
  if (cfg.contact != null) {
    if (!isPlainObject(cfg.contact)) errors.push('contact: must be an object');
    else checkContactFields(cfg.contact, 'contact');
  }
  if (cfg.cta != null) {
    if (!isPlainObject(cfg.cta)) errors.push('cta: must be an object');
    else checkContactFields(cfg.cta, 'cta');
  }

  // Optional theme
  if (cfg.theme != null) {
    if (!isPlainObject(cfg.theme)) {
      errors.push('theme: must be an object');
    } else {
      for (const k of ['accent', 'accent_dark', 'accent_2', 'accent_2_ink', 'accent_2_hover', 'tint', 'page']) {
        if (cfg.theme[k] != null && (typeof cfg.theme[k] !== 'string' || !HEX_COLOR.test(cfg.theme[k]))) {
          errors.push(`theme.${k}: must be a hex color like #2c4a6b`);
        }
      }
      if (cfg.theme.chart_colors != null) {
        if (!Array.isArray(cfg.theme.chart_colors) || cfg.theme.chart_colors.length === 0) {
          errors.push('theme.chart_colors: must be a non-empty array of hex colors');
        } else {
          cfg.theme.chart_colors.forEach((c, i) => {
            if (typeof c !== 'string' || !HEX_COLOR.test(c)) {
              errors.push(`theme.chart_colors[${i}]: must be a hex color like #2f5fb3`);
            }
          });
        }
      }
      if (cfg.theme.heading_font != null) {
        if (!isPlainObject(cfg.theme.heading_font)) {
          errors.push('theme.heading_font: must be an object');
        } else {
          if (typeof cfg.theme.heading_font.family !== 'string' || !/^[A-Za-z0-9 _-]+$/.test(cfg.theme.heading_font.family)) {
            errors.push('theme.heading_font.family: must be a safe font family name');
          }
          checkRelativeAsset(cfg.theme.heading_font.file, 'theme.heading_font.file', buildDir, errors);
        }
      }
    }
  }

  // Optional icons
  if (cfg.icons != null) {
    if (!isPlainObject(cfg.icons)) {
      errors.push('icons: must be an object');
    } else {
      for (const k of ['icon_192', 'icon_512', 'maskable_512', 'apple_touch']) {
        if (cfg.icons[k] != null) checkRelativeAsset(cfg.icons[k], `icons.${k}`, buildDir, errors);
      }
    }
  }

  // Optional validation limits
  if (cfg.validation != null) {
    if (!isPlainObject(cfg.validation)) {
      errors.push('validation: must be an object');
    } else {
      const pairs = [
        ['population_min', 'population_max'],
        ['median_age_min', 'median_age_max'],
        ['median_household_income_min', 'median_household_income_max'],
        ['per_capita_income_min', 'per_capita_income_max'],
        ['median_home_value_min', 'median_home_value_max'],
        ['student_teacher_ratio_min', 'student_teacher_ratio_max'],
      ];
      const merged = { ...DEFAULT_VALIDATION, ...cfg.validation };
      for (const [k, v] of Object.entries(cfg.validation)) {
        if (k === 'drift') continue;
        if (!(k in DEFAULT_VALIDATION)) {
          errors.push(`validation.${k}: unknown validation limit`);
        } else if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) {
          errors.push(`validation.${k}: must be a positive finite number`);
        }
      }
      for (const [lo, hi] of pairs) {
        if (typeof merged[lo] === 'number' && typeof merged[hi] === 'number' && merged[lo] >= merged[hi]) {
          errors.push(`validation.${lo}: must be less than validation.${hi}`);
        }
      }
      if (cfg.validation.drift != null) {
        if (!isPlainObject(cfg.validation.drift)) {
          errors.push('validation.drift: must be an object');
        } else {
          for (const [k, v] of Object.entries(cfg.validation.drift)) {
            if (!(k in DEFAULT_VALIDATION.drift)) {
              errors.push(`validation.drift.${k}: unknown drift limit`);
            } else if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) {
              errors.push(`validation.drift.${k}: must be a positive finite number`);
            }
          }
        }
      }
    }
  }

  return errors;
}

export function normalizeConfig(cfg) {
  const theme = {
    ...DEFAULT_THEME,
    ...(cfg.theme || {}),
    chart_colors: cfg.theme?.chart_colors || DEFAULT_THEME.chart_colors,
  };
  const validation = {
    ...DEFAULT_VALIDATION,
    ...(cfg.validation || {}),
    drift: {
      ...DEFAULT_VALIDATION.drift,
      ...(cfg.validation?.drift || {}),
    },
  };
  return {
    ...cfg,
    comparisons: cfg.comparisons || [],
    school_districts: cfg.school_districts || [],
    files: {
      data: 'data/data.json',
      overrides: 'validation-overrides.json',
      labor_market_area: 'labor-market-area.json',
      ...(cfg.files || {}),
    },
    header: cfg.header || { enabled: false },
    theme,
    validation,
  };
}

export function loadConfig(buildDir) {
  const resolvedDir = path.resolve(buildDir);
  const configPath = path.join(resolvedDir, 'config.json');
  if (!existsSync(configPath)) {
    throw new Error(`Configuration file not found: ${configPath}`);
  }
  let raw;
  try {
    raw = JSON.parse(readFileSync(configPath, 'utf8'));
  } catch (err) {
    throw new Error(`Invalid JSON in ${configPath}: ${err.message}`);
  }
  const errors = validateConfig(raw, { buildDir: resolvedDir });
  if (errors.length) {
    throw new Error(`Invalid configuration (${configPath}):\n  - ${errors.join('\n  - ')}`);
  }
  return {
    buildDir: resolvedDir,
    configPath,
    config: normalizeConfig(raw),
  };
}
