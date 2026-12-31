// Configuration loader and validator. Zero dependencies.
// Rejects bad configurations before fetching or building, naming the field and problem.

import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

export const VALID_SECTIONS = ['workforce', 'history', 'region', 'jobs', 'commuting', 'population', 'demographics', 'schools', 'contact'];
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
  qcew_weekly_wage_min: 100,
  qcew_weekly_wage_max: 10_000,
  drift: {
    labor_force_pct: 0.50,
    population_pct: 0.25,
    median_age_pct: 0.15,
    income_home_pct: 0.40,
    rate_pct_points: 15,
    school_count_pct: 0.50,
    school_ratio_pct: 0.75,
    annual_rate_points: 2.0,
    qcew_count_pct: 0.50,
    qcew_wage_pct: 0.40,
  },
};

const HEX_COLOR = /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;
const KEY_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;
const STATE_RE = /^[A-Z]{2}$/;
const FIPS5_RE = /^\d{5}$/;
const STATE_FIPS_RE = /^\d{2}$/;
const LEAID_RE = /^\d{7}$/;
const FONT_WEIGHT_RE = /^\d{3}(\s+\d{3})?$/;
const DASH_RE = /^\d+(\s+\d+)*$/;
const ANCHOR_RE = /^#[a-z0-9_-]+$/i;

const RESERVED_GEO_KEYS = new Set(['schools', 'lma']);

const SECTION_REQUIRED_SOURCE = {
  workforce: 'bls_laus',
  history: 'bls_laus',
  region: 'bls_laus',
  jobs: 'bls_qcew',
  commuting: 'census_lodes',
  population: 'census_popest',
  demographics: 'census_acs',
  schools: 'ccd_schools',
};

const STATE_TO_FIPS = {
  AL: '01', AK: '02', AZ: '04', AR: '05', CA: '06', CO: '08', CT: '09', DE: '10',
  DC: '11', FL: '12', GA: '13', HI: '15', ID: '16', IL: '17', IN: '18', IA: '19',
  KS: '20', KY: '21', LA: '22', ME: '23', MD: '24', MA: '25', MI: '26', MN: '27',
  MS: '28', MO: '29', MT: '30', NE: '31', NV: '32', NH: '33', NJ: '34', NM: '35',
  NY: '36', NC: '37', ND: '38', OH: '39', OK: '40', OR: '41', PA: '42', RI: '44',
  SC: '45', SD: '46', TN: '47', TX: '48', UT: '49', VT: '50', VA: '51', WA: '53',
  WV: '54', WI: '55', WY: '56', AS: '60', GU: '66', MP: '69', PR: '72', VI: '78',
};

const ALLOWED_TOP_KEYS = new Set([
  'id', 'legacy_cache_prefix', 'site_url', 'user_agent', 'sample_notice',
  'counties', 'comparisons', 'school_districts', 'sources', 'sections',
  'files', 'csv_prefix', 'page', 'header', 'cta', 'contact', 'embed',
  'theme', 'icons', 'validation',
]);
const ALLOWED_EMBED_KEYS = new Set(['header', 'contact']);
const ALLOWED_COUNTY_KEYS = new Set(['key', 'name', 'short_name', 'state', 'fips']);
const ALLOWED_COMPARISON_KEYS = new Set(['key', 'name', 'csv_name', 'series', 'dash']);
const ALLOWED_DISTRICT_KEYS = new Set(['key', 'name', 'county', 'state', 'state_fips', 'leaid']);
const ALLOWED_FILES_KEYS = new Set(['data', 'overrides', 'labor_market_area']);
const ALLOWED_PAGE_KEYS = new Set([
  'title', 'app_name', 'short_name', 'app_description', 'heading',
  'description', 'lede', 'print_source', 'bls_source_note', 'back_link',
]);
const ALLOWED_BACK_LINK_KEYS = new Set(['label', 'url']);
const ALLOWED_HEADER_KEYS = new Set(['enabled', 'logo', 'action']);
const ALLOWED_LOGO_KEYS = new Set(['src', 'alt', 'url', 'width', 'height']);
const ALLOWED_ACTION_KEYS = new Set(['label', 'href']);
const ALLOWED_CTA_KEYS = new Set(['aria_label', 'lead', 'body', 'email', 'phone', 'phone_href']);
const ALLOWED_CONTACT_KEYS = new Set(['intro', 'email', 'phone', 'phone_href', 'web_label', 'web_url']);
const ALLOWED_THEME_KEYS = new Set([
  'accent', 'accent_dark', 'accent_2', 'accent_2_ink', 'accent_2_hover',
  'tint', 'page', 'heading_font', 'chart_colors',
]);
const ALLOWED_HEADING_FONT_KEYS = new Set(['family', 'file', 'weight']);
const ALLOWED_ICONS_KEYS = new Set(['icon_192', 'icon_512', 'maskable_512', 'apple_touch']);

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

function checkUnknownKeys(obj, allowed, prefix, errors, skip = null) {
  for (const k of Object.keys(obj)) {
    if (allowed.has(k) || (skip && skip.has(k))) continue;
    errors.push(`${prefix ? `${prefix}.` : ''}${k}: unknown setting`);
  }
}

function expectedStateFips(stateCode, isSample) {
  if (isSample && stateCode === 'XX') return '99';
  return STATE_TO_FIPS[stateCode] || null;
}

function checkRelativePath(relPath, field, buildDir, errors, { mustExist = false } = {}) {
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
    if (mustExist && !existsSync(full)) {
      errors.push(`${field}: referenced file does not exist (${relPath})`);
    }
  }
}

function checkRelativeAsset(relPath, field, buildDir, errors) {
  checkRelativePath(relPath, field, buildDir, errors, { mustExist: true });
}

// Returns a list of validation error strings (empty when valid).
export function validateConfig(cfg, { buildDir = null } = {}) {
  const errors = [];
  if (!isPlainObject(cfg)) {
    return ['config: must be a JSON object'];
  }

  // Provenance and stale markings are non-negotiable and can never be disabled.
  const handledForbidden = new Set();
  for (const forbidden of ['hide_sources', 'hide_dates', 'hide_stale']) {
    if (cfg[forbidden] === true) {
      errors.push(`${forbidden}: source credits, dates, and stale marks cannot be hidden`);
      handledForbidden.add(forbidden);
    }
  }
  for (const mandatory of ['show_sources', 'show_dates', 'show_stale']) {
    if (cfg[mandatory] === false) {
      errors.push(`${mandatory}: source credits, dates, and stale marks cannot be hidden`);
      handledForbidden.add(mandatory);
    }
  }

  checkUnknownKeys(cfg, ALLOWED_TOP_KEYS, '', errors, handledForbidden);

  const isSample = typeof cfg.sample_notice === 'string' && cfg.sample_notice.trim().length > 0;
  if (cfg.sample_notice != null && !isSample) {
    errors.push('sample_notice: must be a non-empty string when provided');
  }

  if (typeof cfg.id !== 'string' || !KEY_RE.test(cfg.id)) {
    errors.push('id: must be 1-48 lowercase letters, digits, hyphens, or underscores');
  }

  if (cfg.legacy_cache_prefix != null && (typeof cfg.legacy_cache_prefix !== 'string' || !KEY_RE.test(cfg.legacy_cache_prefix))) {
    errors.push('legacy_cache_prefix: must be lowercase letters, digits, hyphens, or underscores');
  }

  if (cfg.csv_prefix != null && (typeof cfg.csv_prefix !== 'string' || !KEY_RE.test(cfg.csv_prefix))) {
    errors.push('csv_prefix: must be lowercase letters, digits, hyphens, or underscores');
  }

  if (cfg.site_url != null && !isHttpsUrl(cfg.site_url)) {
    errors.push('site_url: must be a valid https:// URL');
  }

  if (cfg.user_agent != null && (typeof cfg.user_agent !== 'string' || !cfg.user_agent.trim())) {
    errors.push('user_agent: must be a non-empty string when provided');
  }

  // Counties (full 5-digit FIPS + state required everywhere — N3)
  const countyKeys = new Set();
  if (!Array.isArray(cfg.counties) || cfg.counties.length === 0) {
    errors.push('counties: must be a non-empty array');
  } else {
    const seenFips = new Set();
    cfg.counties.forEach((c, i) => {
      if (!isPlainObject(c)) {
        errors.push(`counties[${i}]: must be an object`);
        return;
      }
      checkUnknownKeys(c, ALLOWED_COUNTY_KEYS, `counties[${i}]`, errors);
      if (typeof c.key !== 'string' || !KEY_RE.test(c.key)) {
        errors.push(`counties[${i}].key: must be lowercase letters, digits, hyphens, or underscores`);
      } else if (RESERVED_GEO_KEYS.has(c.key)) {
        errors.push(`counties[${i}].key: "${c.key}" is a reserved key`);
      } else if (countyKeys.has(c.key)) {
        errors.push(`counties[${i}].key: duplicate county key "${c.key}"`);
      } else {
        countyKeys.add(c.key);
      }
      if (typeof c.name !== 'string' || !c.name.trim()) {
        errors.push(`counties[${i}].name: must be a non-empty string`);
      }
      if (c.short_name != null && (typeof c.short_name !== 'string' || !c.short_name.trim())) {
        errors.push(`counties[${i}].short_name: must be a non-empty string when provided`);
      }
      let expectedPrefix = null;
      if (typeof c.state !== 'string' || !STATE_RE.test(c.state)) {
        errors.push(`counties[${i}].state: must be a 2-letter uppercase state code (e.g. AL)`);
      } else {
        expectedPrefix = expectedStateFips(c.state, isSample);
        if (!expectedPrefix) {
          errors.push(`counties[${i}].state: unknown state code "${c.state}"`);
        }
      }
      if (typeof c.fips !== 'string' || !FIPS5_RE.test(c.fips)) {
        errors.push(`counties[${i}].fips: must be a 5-digit county FIPS code (e.g. 01001)`);
      } else {
        if (seenFips.has(c.fips)) {
          errors.push(`counties[${i}].fips: duplicate county FIPS "${c.fips}"`);
        } else {
          seenFips.add(c.fips);
        }
        if (expectedPrefix && c.fips.slice(0, 2) !== expectedPrefix) {
          errors.push(`counties[${i}].fips: "${c.fips}" does not match state "${c.state}" (expected prefix ${expectedPrefix})`);
        }
      }
    });
  }

  // Sources
  if (!isPlainObject(cfg.sources)) {
    errors.push('sources: must be an object with boolean flags (bls_laus, census_acs, ccd_schools, bls_qcew, census_lodes, census_popest)');
  } else {
    const knownSources = ['bls_laus', 'census_acs', 'ccd_schools', 'bls_qcew', 'census_lodes', 'census_popest'];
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
        checkUnknownKeys(c, ALLOWED_COMPARISON_KEYS, `comparisons[${i}]`, errors);
        if (typeof c.key !== 'string' || !KEY_RE.test(c.key)) {
          errors.push(`comparisons[${i}].key: must be lowercase letters, digits, hyphens, or underscores`);
        } else if (RESERVED_GEO_KEYS.has(c.key)) {
          errors.push(`comparisons[${i}].key: "${c.key}" is a reserved key`);
        } else if (countyKeys.has(c.key)) {
          errors.push(`comparisons[${i}].key: collides with county key "${c.key}"`);
        } else if (seenKeys.has(c.key)) {
          errors.push(`comparisons[${i}].key: duplicate comparison key "${c.key}"`);
        } else {
          seenKeys.add(c.key);
        }
        if (typeof c.name !== 'string' || !c.name.trim()) {
          errors.push(`comparisons[${i}].name: must be a non-empty string`);
        }
        if (c.csv_name != null && (typeof c.csv_name !== 'string' || !c.csv_name.trim())) {
          errors.push(`comparisons[${i}].csv_name: must be a non-empty string when provided`);
        }
        if (typeof c.series !== 'string' || !c.series.trim()) {
          errors.push(`comparisons[${i}].series: must be a non-empty BLS series ID`);
        }
        if (c.dash != null && (typeof c.dash !== 'string' || !DASH_RE.test(c.dash))) {
          errors.push(`comparisons[${i}].dash: must be space-separated numbers like "6 4"`);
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
      checkUnknownKeys(d, ALLOWED_DISTRICT_KEYS, `school_districts[${i}]`, errors);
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
      let expectedPrefix = null;
      if (typeof d.state !== 'string' || !STATE_RE.test(d.state)) {
        errors.push(`school_districts[${i}].state: must be a 2-letter uppercase state code`);
      } else {
        expectedPrefix = expectedStateFips(d.state, isSample);
        if (!expectedPrefix) {
          errors.push(`school_districts[${i}].state: unknown state code "${d.state}"`);
        }
      }
      const validStateFips = typeof d.state_fips === 'string' && STATE_FIPS_RE.test(d.state_fips);
      if (!validStateFips) {
        errors.push(`school_districts[${i}].state_fips: must be a 2-digit state FIPS code`);
      } else if (expectedPrefix && d.state_fips !== expectedPrefix) {
        errors.push(`school_districts[${i}].state_fips: "${d.state_fips}" does not match state "${d.state}" (expected ${expectedPrefix})`);
      }
      if (typeof d.leaid !== 'string' || !LEAID_RE.test(d.leaid)) {
        errors.push(`school_districts[${i}].leaid: must be a 7-digit NCES district ID`);
      } else {
        if (seenIds.has(d.leaid)) {
          errors.push(`school_districts[${i}].leaid: duplicate NCES district ID "${d.leaid}"`);
        } else {
          seenIds.add(d.leaid);
        }
        if (validStateFips && d.leaid.slice(0, 2) !== d.state_fips) {
          errors.push(`school_districts[${i}].leaid: "${d.leaid}" does not match state_fips "${d.state_fips}"`);
        }
      }
    });
  }

  // Sections
  const validSectionsPresent = new Set();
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
        validSectionsPresent.add(s);
        const reqSource = SECTION_REQUIRED_SOURCE[s];
        if (reqSource && isPlainObject(cfg.sources) && cfg.sources[reqSource] !== true) {
          errors.push(`sections[${i}]: section "${s}" requires sources.${reqSource} to be true`);
        }
      }
    });
  }

  // Optional file paths (must stay inside build directory)
  if (cfg.files != null) {
    if (!isPlainObject(cfg.files)) {
      errors.push('files: must be an object');
    } else {
      checkUnknownKeys(cfg.files, ALLOWED_FILES_KEYS, 'files', errors);
      for (const k of ['data', 'overrides', 'labor_market_area']) {
        if (cfg.files[k] != null) {
          checkRelativePath(cfg.files[k], `files.${k}`, buildDir, errors, { mustExist: false });
        }
      }
    }
  }

  // Page wording
  if (!isPlainObject(cfg.page)) {
    errors.push('page: must be an object');
  } else {
    checkUnknownKeys(cfg.page, ALLOWED_PAGE_KEYS, 'page', errors);
    for (const f of ['title', 'heading', 'description', 'lede']) {
      if (typeof cfg.page[f] !== 'string' || !cfg.page[f].trim()) {
        errors.push(`page.${f}: must be a non-empty string`);
      }
    }
    for (const f of ['app_name', 'short_name', 'app_description', 'print_source', 'bls_source_note']) {
      if (cfg.page[f] != null && typeof cfg.page[f] !== 'string') {
        errors.push(`page.${f}: must be a string when provided`);
      }
    }
    if (cfg.page.back_link != null) {
      if (!isPlainObject(cfg.page.back_link)) {
        errors.push('page.back_link: must be an object with label and url');
      } else {
        checkUnknownKeys(cfg.page.back_link, ALLOWED_BACK_LINK_KEYS, 'page.back_link', errors);
        if (typeof cfg.page.back_link.label !== 'string' || !cfg.page.back_link.label.trim()) {
          errors.push('page.back_link.label: must be a non-empty string');
        }
        if (!isHttpsUrl(cfg.page.back_link.url)) {
          errors.push('page.back_link.url: must be a valid https:// URL');
        }
      }
    }
  }

  // Optional contact / CTA
  const checkContactFields = (obj, prefix, allowed, stringFields) => {
    checkUnknownKeys(obj, allowed, prefix, errors);
    for (const f of stringFields) {
      if (obj[f] != null && (typeof obj[f] !== 'string' || !obj[f].trim())) {
        errors.push(`${prefix}.${f}: must be a non-empty string when provided`);
      }
    }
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
    else checkContactFields(cfg.contact, 'contact', ALLOWED_CONTACT_KEYS, ['intro', 'phone', 'web_label']);
  }
  if (cfg.cta != null) {
    if (!isPlainObject(cfg.cta)) errors.push('cta: must be an object');
    else checkContactFields(cfg.cta, 'cta', ALLOWED_CTA_KEYS, ['aria_label', 'lead', 'body', 'phone']);
  }

  // Rendered anchor targets on the page (used to verify header.action.href #anchors)
  const renderedAnchors = new Set(['main']);
  for (const s of validSectionsPresent) {
    if (s === 'contact' && !isPlainObject(cfg.contact)) continue;
    renderedAnchors.add(s);
  }

  // Optional header
  if (cfg.header != null) {
    if (!isPlainObject(cfg.header)) {
      errors.push('header: must be an object');
    } else {
      checkUnknownKeys(cfg.header, ALLOWED_HEADER_KEYS, 'header', errors);
      if (typeof cfg.header.enabled !== 'boolean') {
        errors.push('header.enabled: must be true or false');
      }
      if (cfg.header.logo != null) {
        if (!isPlainObject(cfg.header.logo)) {
          errors.push('header.logo: must be an object');
        } else {
          checkUnknownKeys(cfg.header.logo, ALLOWED_LOGO_KEYS, 'header.logo', errors);
          if (cfg.header.enabled) {
            checkRelativeAsset(cfg.header.logo.src, 'header.logo.src', buildDir, errors);
            if (typeof cfg.header.logo.alt !== 'string' || !cfg.header.logo.alt.trim()) {
              errors.push('header.logo.alt: must be a non-empty string');
            }
          } else {
            if (cfg.header.logo.src != null && typeof cfg.header.logo.src !== 'string') {
              errors.push('header.logo.src: must be a string when provided');
            }
            if (cfg.header.logo.alt != null && typeof cfg.header.logo.alt !== 'string') {
              errors.push('header.logo.alt: must be a string when provided');
            }
          }
          if (cfg.header.logo.url != null && !isHttpsUrl(cfg.header.logo.url)) {
            errors.push('header.logo.url: must be a valid https:// URL');
          }
          for (const dim of ['width', 'height']) {
            if (cfg.header.logo[dim] != null && (typeof cfg.header.logo[dim] !== 'number' || !Number.isFinite(cfg.header.logo[dim]) || cfg.header.logo[dim] <= 0)) {
              errors.push(`header.logo.${dim}: must be a positive number`);
            }
          }
        }
      }
      if (cfg.header.action != null) {
        if (!isPlainObject(cfg.header.action)) {
          errors.push('header.action: must be an object');
        } else {
          checkUnknownKeys(cfg.header.action, ALLOWED_ACTION_KEYS, 'header.action', errors);
          if (cfg.header.enabled) {
            if (typeof cfg.header.action.label !== 'string' || !cfg.header.action.label.trim()) {
              errors.push('header.action.label: must be a non-empty string');
            }
            const href = cfg.header.action.href;
            if (typeof href !== 'string' || (!href.startsWith('#') && !isHttpsUrl(href))) {
              errors.push('header.action.href: must be a #section anchor or https:// URL');
            } else if (href.startsWith('#')) {
              if (!ANCHOR_RE.test(href)) {
                errors.push(`header.action.href: invalid anchor "${href}"`);
              } else if (!renderedAnchors.has(href.slice(1))) {
                errors.push(`header.action.href: anchor "${href}" targets a section that is not rendered on this page`);
              }
            }
          } else {
            if (cfg.header.action.label != null && typeof cfg.header.action.label !== 'string') {
              errors.push('header.action.label: must be a string when provided');
            }
            if (cfg.header.action.href != null && typeof cfg.header.action.href !== 'string') {
              errors.push('header.action.href: must be a string when provided');
            }
          }
        }
      }
    }
  }

  // Optional embed chrome settings (header/logo and contact are OFF by default in embeds)
  if (cfg.embed != null) {
    if (!isPlainObject(cfg.embed)) {
      errors.push('embed: must be an object');
    } else {
      checkUnknownKeys(cfg.embed, ALLOWED_EMBED_KEYS, 'embed', errors);
      if (cfg.embed.header != null && typeof cfg.embed.header !== 'boolean') {
        errors.push('embed.header: must be true or false');
      }
      if (cfg.embed.contact != null && typeof cfg.embed.contact !== 'boolean') {
        errors.push('embed.contact: must be true or false');
      }
      if (cfg.embed.header === true && cfg.header?.enabled !== true) {
        errors.push('embed.header: requires header.enabled to be true');
      }
      if (cfg.embed.contact === true && (!validSectionsPresent.has('contact') || !isPlainObject(cfg.contact))) {
        errors.push('embed.contact: requires the "contact" section and a contact block');
      }
      if (cfg.embed.header === true && cfg.header?.action?.href === '#contact' && cfg.embed.contact !== true) {
        errors.push('embed.header: header.action.href "#contact" requires embed.contact to be true');
      }
    }
  }

  // Optional theme
  if (cfg.theme != null) {
    if (!isPlainObject(cfg.theme)) {
      errors.push('theme: must be an object');
    } else {
      checkUnknownKeys(cfg.theme, ALLOWED_THEME_KEYS, 'theme', errors);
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
          checkUnknownKeys(cfg.theme.heading_font, ALLOWED_HEADING_FONT_KEYS, 'theme.heading_font', errors);
          if (typeof cfg.theme.heading_font.family !== 'string' || !/^[A-Za-z0-9 _-]+$/.test(cfg.theme.heading_font.family)) {
            errors.push('theme.heading_font.family: must be a safe font family name');
          }
          checkRelativeAsset(cfg.theme.heading_font.file, 'theme.heading_font.file', buildDir, errors);
          if (cfg.theme.heading_font.weight != null && (typeof cfg.theme.heading_font.weight !== 'string' || !FONT_WEIGHT_RE.test(cfg.theme.heading_font.weight))) {
            errors.push('theme.heading_font.weight: must be a numeric font weight like "400" or "400 800"');
          }
        }
      }
    }
  }

  // Optional icons
  if (cfg.icons != null) {
    if (!isPlainObject(cfg.icons)) {
      errors.push('icons: must be an object');
    } else {
      checkUnknownKeys(cfg.icons, ALLOWED_ICONS_KEYS, 'icons', errors);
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
        ['qcew_weekly_wage_min', 'qcew_weekly_wage_max'],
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
    embed: { header: false, contact: false, ...(cfg.embed || {}) },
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
