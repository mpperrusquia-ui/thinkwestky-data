// Static site builder: combines base/web + one build's config, assets, and data
// into _site/, with deterministic automatic service worker version hashing.
// Zero dependencies. If validation or assembly fails, nothing is written to outDir.

import crypto from 'node:crypto';
import {
  cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync,
  realpathSync, renameSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from './config.js';

const BASE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BASE_WEB_DIR = path.join(BASE_DIR, 'web');
const REPO_ROOT = path.resolve(BASE_DIR, '..');
const BUILDS_DIR = path.join(REPO_ROOT, 'builds');
const BUILD_MARKER = '.county-data-site';

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
})[c]);

function listFilesRecursive(rootDir, currentDir = rootDir) {
  const out = [];
  for (const entry of readdirSync(currentDir, { withFileTypes: true })) {
    if (currentDir === rootDir && entry.name === BUILD_MARKER) continue;
    const full = path.join(currentDir, entry.name);
    if (entry.isDirectory()) {
      out.push(...listFilesRecursive(rootDir, full));
    } else if (entry.isFile()) {
      out.push(path.relative(rootDir, full).split(path.sep).join('/'));
    }
  }
  return out.sort();
}

function canonicalPath(targetPath) {
  const resolved = path.resolve(targetPath);
  const tail = [];
  let cursor = resolved;
  while (!existsSync(cursor)) {
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    tail.unshift(path.basename(cursor));
    cursor = parent;
  }
  const base = existsSync(cursor) ? realpathSync(cursor) : cursor;
  return tail.length ? path.join(base, ...tail) : base;
}

function isSameOrAncestor(ancestor, target) {
  if (ancestor === target) return true;
  const prefix = ancestor.endsWith(path.sep) ? ancestor : `${ancestor}${path.sep}`;
  return target.startsWith(prefix);
}

function checkExistingOutputContents(outDir, expectedFiles) {
  const expectedSet = new Set(expectedFiles);
  const expectedDirs = new Set();
  for (const rel of expectedFiles) {
    let d = path.posix.dirname(rel);
    while (d && d !== '.') {
      expectedDirs.add(d);
      d = path.posix.dirname(d);
    }
  }
  const walk = (currentDir) => {
    for (const entry of readdirSync(currentDir, { withFileTypes: true })) {
      if (currentDir === outDir && entry.name === BUILD_MARKER) continue;
      const full = path.join(currentDir, entry.name);
      const rel = path.relative(outDir, full).split(path.sep).join('/');
      const st = lstatSync(full);
      if (st.isSymbolicLink()) {
        throw new Error(`Refusing to delete symlink "${rel}" in output directory: ${outDir}`);
      }
      if (st.isDirectory()) {
        if (!expectedDirs.has(rel)) {
          throw new Error(`Refusing to delete unrecognized directory "${rel}" not created by buildSite: ${outDir}`);
        }
        walk(full);
      } else if (!expectedSet.has(rel)) {
        throw new Error(`Refusing to delete unrecognized file "${rel}" not created by buildSite: ${outDir}`);
      }
    }
  };
  walk(outDir);
}

function assertSafeOutDir(resolvedOutDir, resolvedBuildDir) {
  const realOut = canonicalPath(resolvedOutDir);
  const realRepo = canonicalPath(REPO_ROOT);
  const realBase = canonicalPath(BASE_DIR);
  const realBuilds = canonicalPath(BUILDS_DIR);
  const realBuild = canonicalPath(resolvedBuildDir);

  if (realOut === path.parse(realOut).root) {
    throw new Error(`Refusing unsafe output directory (filesystem root): ${resolvedOutDir}`);
  }
  if (isSameOrAncestor(realOut, realRepo)) {
    throw new Error(`Refusing unsafe output directory (is or contains project root): ${resolvedOutDir}`);
  }
  if (isSameOrAncestor(realOut, realBase) || isSameOrAncestor(realBase, realOut)) {
    throw new Error(`Refusing unsafe output directory (overlaps the base directory): ${resolvedOutDir}`);
  }
  if (isSameOrAncestor(realOut, realBuilds) || isSameOrAncestor(realBuilds, realOut)) {
    throw new Error(`Refusing unsafe output directory (overlaps the builds directory): ${resolvedOutDir}`);
  }
  if (isSameOrAncestor(realOut, realBuild) || isSameOrAncestor(realBuild, realOut)) {
    throw new Error(`Refusing unsafe output directory (overlaps the build directory): ${resolvedOutDir}`);
  }

  if (!existsSync(resolvedOutDir)) return;

  const st = lstatSync(resolvedOutDir);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error(`Refusing unsafe output path (not a directory): ${resolvedOutDir}`);
  }

  const entries = readdirSync(resolvedOutDir);
  if (entries.length === 0) return;

  if (entries.includes('.git')) {
    throw new Error(`Refusing unsafe output directory (contains .git): ${resolvedOutDir}`);
  }

  const markerPath = path.join(resolvedOutDir, BUILD_MARKER);
  if (!existsSync(markerPath) || !lstatSync(markerPath).isFile()) {
    throw new Error(`Refusing to overwrite non-empty output directory not created by buildSite: ${resolvedOutDir}`);
  }
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(markerPath, 'utf8'));
  } catch {
    throw new Error(`Refusing to overwrite non-empty output directory with invalid builder marker: ${resolvedOutDir}`);
  }
  if (!manifest || manifest.generator !== 'county-data-site' || !Array.isArray(manifest.files)) {
    throw new Error(`Refusing to overwrite non-empty output directory not created by buildSite: ${resolvedOutDir}`);
  }
  checkExistingOutputContents(resolvedOutDir, manifest.files);
}

function renderThemeCss(theme) {
  const lines = [];
  if (theme.heading_font) {
    const relFont = path.posix.relative('assets/css', theme.heading_font.file.split(path.sep).join('/'));
    lines.push(
      '@font-face {',
      `  font-family: '${theme.heading_font.family}';`,
      `  src: url('${relFont}') format('woff2');`,
      `  font-weight: ${theme.heading_font.weight || '400 800'};`,
      '  font-display: swap;',
      '}',
      '',
    );
  }
  const vars = [
    `  --accent: ${theme.accent};`,
    `  --accent-dark: ${theme.accent_dark};`,
    `  --accent-2: ${theme.accent_2};`,
    `  --accent-2-ink: ${theme.accent_2_ink};`,
    `  --accent-2-hover: ${theme.accent_2_hover};`,
    `  --tint: ${theme.tint};`,
    `  --page: ${theme.page};`,
  ];
  if (theme.heading_font) {
    vars.push(`  --font-head: '${theme.heading_font.family}', system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif;`);
  }
  lines.push(':root {', ...vars, '}', '');
  return lines.join('\n');
}

function renderHeader(header, { assetPrefix = '', externalBlank = false } = {}) {
  if (!header?.enabled) return '';
  const blankAttrs = externalBlank ? ' target="_blank" rel="noopener noreferrer"' : '';
  const parts = [];
  if (header.logo) {
    const dims = `${header.logo.width ? ` width="${Number(header.logo.width)}"` : ''}${header.logo.height ? ` height="${Number(header.logo.height)}"` : ''}`;
    const img = `<img src="${esc(`${assetPrefix}${header.logo.src}`)}" alt="${esc(header.logo.alt)}"${dims}>`;
    parts.push(header.logo.url
      ? `      <a class="brand" href="${esc(header.logo.url)}"${blankAttrs}>\n        ${img}\n      </a>`
      : `      <span class="brand">${img}</span>`);
  }
  if (header.action) {
    const isExt = !header.action.href.startsWith('#');
    parts.push(`      <a class="btn btn-contact" href="${esc(header.action.href)}"${isExt ? blankAttrs : ''}>${esc(header.action.label)}</a>`);
  }
  if (!parts.length) return '';
  return `\n\n  <header class="site-header">\n    <div class="wrap header-row">\n${parts.join('\n')}\n    </div>\n  </header>`;
}

function renderCta(cta) {
  if (!cta) return '';
  const links = [];
  if (cta.email) links.push(`          <a href="mailto:${esc(cta.email)}">${esc(cta.email)}</a>`);
  if (cta.phone) links.push(`          <a href="tel:${esc(cta.phone_href || cta.phone)}">${esc(cta.phone)}</a>`);
  return `      <aside class="cta" aria-label="${esc(cta.aria_label || 'Contact')}">
        <p><strong>${esc(cta.lead || '')}</strong>${cta.body ? ` ${esc(cta.body)}` : ''}</p>${links.length ? `\n        <p class="cta-links">\n${links.join('\n')}\n        </p>` : ''}
      </aside>`;
}

function renderContactSection(contact, { externalBlank = false } = {}) {
  if (!contact) return '';
  const blankAttrs = externalBlank ? ' target="_blank" rel="noopener noreferrer"' : '';
  const items = [];
  if (contact.email) items.push(`          <li><span class="label">Email</span> <a href="mailto:${esc(contact.email)}">${esc(contact.email)}</a></li>`);
  if (contact.phone) items.push(`          <li><span class="label">Phone</span> <a href="tel:${esc(contact.phone_href || contact.phone)}">${esc(contact.phone)}</a></li>`);
  if (contact.web_url) items.push(`          <li><span class="label">Web</span> <a href="${esc(contact.web_url)}"${blankAttrs}>${esc(contact.web_label || contact.web_url)}</a></li>`);
  return `      <section id="contact" class="contact" aria-labelledby="contact-h">
        <h2 id="contact-h">Contact</h2>${contact.intro ? `\n        <p>${esc(contact.intro)}</p>` : ''}${items.length ? `\n        <ul class="contact-list">\n${items.join('\n')}\n        </ul>` : ''}
      </section>`;
}

function renderSourcesItems(config, { externalBlank = false } = {}) {
  const blankAttrs = externalBlank ? ' target="_blank" rel="noopener noreferrer"' : '';
  const sourceItems = [];
  if (config.sources.bls_laus) {
    const blsNote = config.page.bls_source_note || 'Figures are not seasonally adjusted.';
    sourceItems.push(`        <li><a href="https://www.bls.gov/lau/"${blankAttrs}>U.S. Bureau of Labor Statistics, Local Area Unemployment Statistics</a>. ${esc(blsNote)}</li>`);
  }
  if (config.sources.bls_qcew) {
    sourceItems.push(`        <li id="src-qcew" hidden><a href="https://www.bls.gov/cew/"${blankAttrs}>U.S. Bureau of Labor Statistics, Quarterly Census of Employment and Wages</a>. Covers jobs located at workplaces in the county.</li>`);
  }
  if (config.sources.census_lodes) {
    sourceItems.push(`        <li id="src-lodes" hidden><a href="https://lehd.ces.census.gov/data/"${blankAttrs}>U.S. Census Bureau, LEHD Origin-Destination Employment Statistics (LODES 8)</a>. Workplace commuting estimates for jobs located in the county.</li>`);
  }
  if (config.sources.census_popest) {
    sourceItems.push(`        <li id="src-popest" hidden><a href="https://www.census.gov/programs-surveys/popest.html"${blankAttrs}>U.S. Census Bureau, Population Estimates Program</a>. Annual July 1 population estimates and components of change.</li>`);
  }
  if (config.sources.census_acs) {
    sourceItems.push(`        <li><a href="https://www.census.gov/programs-surveys/acs"${blankAttrs}>U.S. Census Bureau, American Community Survey 5-Year Estimates</a><span id="acs-vintage"></span>.</li>`);
  }
  if (config.sources.ccd_schools) {
    sourceItems.push(`        <li><a href="https://nces.ed.gov/ccd/"${blankAttrs}>National Center for Education Statistics, Common Core of Data</a>, accessed through the <a href="https://educationdata.urban.org/"${blankAttrs}>Urban Institute Education Data Portal</a>.</li>`);
  }
  if (config.sample_notice) {
    sourceItems.push(`        <li><strong>Sample data:</strong> ${esc(config.sample_notice)}</li>`);
  }
  return sourceItems;
}

function renderSectionsAndToc(config, { includeContact = true, includeCta = true, externalBlank = false } = {}) {
  const tocMeta = {
    workforce: '        <a href="#workforce">Workforce</a>',
    history: '        <a href="#history">Unemployment history</a>',
    region: '        <a href="#region" id="toc-region" hidden>Labor market area</a>',
    jobs: '        <a href="#jobs" id="toc-jobs" hidden>Jobs and wages</a>',
    commuting: '        <a href="#commuting" id="toc-commuting" hidden>Commuting</a>',
    population: '        <a href="#population" id="toc-population" hidden>Population estimates</a>',
    demographics: '        <a href="#demographics">Demographics</a>',
    schools: '        <a href="#schools">Schools</a>',
    contact: (includeContact && config.contact) ? '        <a href="#contact">Contact</a>' : null,
  };
  const tocLinks = config.sections.map((s) => tocMeta[s]).filter(Boolean).join('\n');

  const sectionBlocks = [];
  let firstDataSection = true;
  for (const s of config.sections) {
    if (s === 'workforce') {
      sectionBlocks.push(`      <section id="workforce" aria-labelledby="workforce-h">
        <h2 id="workforce-h">Workforce</h2>
        <div data-render="workforce">${firstDataSection ? '<p class="loading">Loading figures…</p>' : ''}</div>
      </section>`);
      firstDataSection = false;
      if (includeCta && config.cta) sectionBlocks.push(renderCta(config.cta));
    } else if (s === 'history') {
      sectionBlocks.push(`      <section id="history" aria-labelledby="history-h">
        <h2 id="history-h">Unemployment history</h2>
        <div data-render="history">${firstDataSection ? '<p class="loading">Loading figures…</p>' : ''}</div>
      </section>`);
      firstDataSection = false;
    } else if (s === 'region') {
      sectionBlocks.push(`      <section id="region" aria-labelledby="region-h" hidden>
        <h2 id="region-h">Regional labor market area</h2>
        <div data-render="region"></div>
      </section>`);
    } else if (s === 'jobs') {
      sectionBlocks.push(`      <section id="jobs" aria-labelledby="jobs-h" hidden>
        <h2 id="jobs-h">Jobs and wages</h2>
        <div data-render="jobs"></div>
      </section>`);
    } else if (s === 'commuting') {
      sectionBlocks.push(`      <section id="commuting" aria-labelledby="commuting-h" hidden>
        <h2 id="commuting-h">Commuting</h2>
        <div data-render="commuting"></div>
      </section>`);
    } else if (s === 'population') {
      sectionBlocks.push(`      <section id="population" aria-labelledby="population-h" hidden>
        <h2 id="population-h">Population estimates</h2>
        <div data-render="population"></div>
      </section>`);
    } else if (s === 'demographics') {
      sectionBlocks.push(`      <section id="demographics" aria-labelledby="demographics-h">
        <h2 id="demographics-h">Demographics</h2>
        <div data-render="demographics">${firstDataSection ? '<p class="loading">Loading figures…</p>' : ''}</div>
      </section>`);
      firstDataSection = false;
    } else if (s === 'schools') {
      sectionBlocks.push(`      <section id="schools" aria-labelledby="schools-h">
        <h2 id="schools-h">Schools</h2>
        <div data-render="schools">${firstDataSection ? '<p class="loading">Loading figures…</p>' : ''}</div>
      </section>`);
      firstDataSection = false;
    } else if (s === 'contact' && includeContact && config.contact) {
      sectionBlocks.push(renderContactSection(config.contact, { externalBlank }));
    }
  }
  return { tocLinks, sectionBlocks };
}

function renderHtml(config) {
  const template = readFileSync(path.join(BASE_WEB_DIR, 'template.html'), 'utf8');

  const headLinks = [];
  if (config.icons?.icon_192) {
    headLinks.push(`  <link rel="icon" href="${esc(config.icons.icon_192)}" type="image/png">`);
  }
  if (config.icons?.apple_touch) {
    headLinks.push(`  <link rel="apple-touch-icon" href="${esc(config.icons.apple_touch)}">`);
  }
  if (config.theme.heading_font?.file) {
    headLinks.push(`  <link rel="preload" href="${esc(config.theme.heading_font.file)}" as="font" type="font/woff2" crossorigin>`);
  }

  const { tocLinks, sectionBlocks } = renderSectionsAndToc(config, { includeContact: true, includeCta: true, externalBlank: false });
  const sourceItems = renderSourcesItems(config, { externalBlank: false });

  const backLink = config.page.back_link
    ? `\n      <p class="fine"><a href="${esc(config.page.back_link.url)}">${esc(config.page.back_link.label)}</a></p>`
    : '';

  const sampleBanner = config.sample_notice
    ? `\n        <p class="sample-banner" role="note">Sample data — ${esc(config.sample_notice)}</p>`
    : '';

  let noscript = 'This page needs JavaScript to display its figures.';
  if (config.contact?.email && config.contact?.phone) {
    noscript += ` Contact <a href="mailto:${esc(config.contact.email)}">${esc(config.contact.email)}</a> or ${esc(config.contact.phone)} for current data.`;
  } else if (config.contact?.email) {
    noscript += ` Contact <a href="mailto:${esc(config.contact.email)}">${esc(config.contact.email)}</a> for current data.`;
  }

  const replacements = {
    TITLE: esc(config.page.title),
    DESCRIPTION: esc(config.page.description),
    THEME_COLOR: esc(config.theme.accent),
    HEAD_LINKS: headLinks.length ? `\n${headLinks.join('\n')}` : '',
    HEADER: renderHeader(config.header),
    SAMPLE_BANNER: sampleBanner,
    HEADING: esc(config.page.heading),
    LEDE: esc(config.page.lede),
    TOC_LINKS: tocLinks,
    SECTIONS: sectionBlocks.join('\n\n'),
    SOURCES_ITEMS: sourceItems.join('\n'),
    BACK_LINK: backLink,
    NOSCRIPT: noscript,
  };

  return template.replace(/\{\{([A-Z0-9_]+)\}\}/g, (match, key) => (
    Object.prototype.hasOwnProperty.call(replacements, key) ? replacements[key] : match
  ));
}

function renderEmbedHtml(config) {
  const template = readFileSync(path.join(BASE_WEB_DIR, 'embed-template.html'), 'utf8');
  const includeHeader = config.embed?.header === true && config.header?.enabled === true;
  const includeContact = config.embed?.contact === true;

  const headLinks = [];
  if (config.theme.heading_font?.file) {
    headLinks.push(`  <link rel="preload" href="${esc(`../../${config.theme.heading_font.file}`)}" as="font" type="font/woff2" crossorigin>`);
  }

  const { tocLinks, sectionBlocks } = renderSectionsAndToc(config, {
    includeContact,
    includeCta: includeContact,
    externalBlank: true,
  });
  const sourceItems = renderSourcesItems(config, { externalBlank: true });

  const sampleBanner = config.sample_notice
    ? `\n          <p class="sample-banner" role="note">Sample data — ${esc(config.sample_notice)}</p>`
    : '';

  const noscript = 'This embedded view needs JavaScript to display its figures.';

  const replacements = {
    TITLE: esc(config.page.title),
    DESCRIPTION: esc(config.page.description),
    THEME_COLOR: esc(config.theme.accent),
    HEAD_LINKS: headLinks.length ? `\n${headLinks.join('\n')}` : '',
    HEADER: includeHeader ? renderHeader(config.header, { assetPrefix: '../../', externalBlank: true }) : '',
    SAMPLE_BANNER: sampleBanner,
    HEADING: esc(config.page.heading),
    TOC_LINKS: tocLinks,
    SECTIONS: sectionBlocks.join('\n\n'),
    SOURCES_ITEMS: sourceItems.join('\n'),
    NOSCRIPT: noscript,
  };

  return template.replace(/\{\{([A-Z0-9_]+)\}\}/g, (match, key) => (
    Object.prototype.hasOwnProperty.call(replacements, key) ? replacements[key] : match
  ));
}

function renderEmbedScript(config) {
  const template = readFileSync(path.join(BASE_WEB_DIR, 'embed.js'), 'utf8');
  const replacements = {
    "'__EMBED_ID__'": JSON.stringify(config.id),
    "'__EMBED_HEADING__'": JSON.stringify(config.page.heading),
  };
  return template.replace(/'__EMBED_ID__'|'__EMBED_HEADING__'/g, (token) => replacements[token]);
}

function renderManifest(config) {
  const icons = [];
  if (config.icons?.icon_192) icons.push({ src: config.icons.icon_192, sizes: '192x192', type: 'image/png', purpose: 'any' });
  if (config.icons?.icon_512) icons.push({ src: config.icons.icon_512, sizes: '512x512', type: 'image/png', purpose: 'any' });
  if (config.icons?.maskable_512) icons.push({ src: config.icons.maskable_512, sizes: '512x512', type: 'image/png', purpose: 'maskable' });
  return `${JSON.stringify({
    name: config.page.app_name || config.page.heading,
    short_name: config.page.short_name || config.page.heading,
    description: config.page.app_description || config.page.description,
    start_url: './',
    scope: './',
    display: 'standalone',
    background_color: config.theme.page,
    theme_color: config.theme.accent,
    icons,
  }, null, 2)}\n`;
}

function buildRuntimeConfig(config) {
  return {
    id: config.id,
    counties: config.counties,
    comparisons: config.comparisons,
    school_districts: config.school_districts,
    sections: config.sections,
    chart_colors: config.theme.chart_colors,
    csv_prefix: config.csv_prefix || config.id,
    print_source: config.page.print_source || '',
  };
}

export function buildSite({ buildDir, outDir, dataFile = null, allowEmptyData = false }) {
  if (!buildDir) throw new Error('buildSite: buildDir is required');
  if (!outDir) throw new Error('buildSite: outDir is required');

  const resolvedOutDir = path.resolve(outDir);
  assertSafeOutDir(resolvedOutDir, path.resolve(buildDir));

  // 1. Validate build configuration before touching any output directory.
  const { buildDir: resolvedBuildDir, config } = loadConfig(buildDir);
  assertSafeOutDir(resolvedOutDir, resolvedBuildDir);

  // 2. Validate data/data.json exists and contains non-empty metrics.
  //    First-time setup may pass allowEmptyData: true ONLY when the file does not exist yet;
  //    an existing corrupt/empty file is always rejected, and default builds always fail if missing.
  const resolvedDataFile = dataFile ? path.resolve(dataFile) : path.join(resolvedBuildDir, config.files.data);
  let emptyData = false;
  let dataBytes;
  if (!existsSync(resolvedDataFile)) {
    if (!allowEmptyData) {
      throw new Error(`Data file not found: ${resolvedDataFile} (run refresh first, or pass --allow-empty-data for a first-time preview build without figures)`);
    }
    emptyData = true;
    dataBytes = Buffer.from(`${JSON.stringify({ generated: null, last_checked: null, metrics: {} }, null, 2)}\n`);
  } else {
    let parsedData;
    try {
      dataBytes = readFileSync(resolvedDataFile);
      parsedData = JSON.parse(dataBytes.toString('utf8'));
    } catch (err) {
      throw new Error(`Invalid JSON in data file (${resolvedDataFile}): ${err.message}`);
    }
    if (!parsedData || typeof parsedData !== 'object' || !parsedData.metrics || Object.keys(parsedData.metrics).length === 0) {
      throw new Error(`Data file contains no metrics: ${resolvedDataFile}`);
    }
  }

  const parentDir = path.dirname(resolvedOutDir);
  mkdirSync(parentDir, { recursive: true });
  const stageDir = path.join(parentDir, `.stage-${path.basename(resolvedOutDir)}-${process.pid}-${Date.now()}`);

  try {
    mkdirSync(path.join(stageDir, 'assets', 'css'), { recursive: true });
    mkdirSync(path.join(stageDir, 'assets', 'js'), { recursive: true });
    mkdirSync(path.join(stageDir, 'data'), { recursive: true });
    mkdirSync(path.join(stageDir, 'embed', 'v1'), { recursive: true });

    // Copy build's static assets (logo, fonts, icons) if present.
    const buildAssetsDir = path.join(resolvedBuildDir, 'assets');
    if (existsSync(buildAssetsDir) && statSync(buildAssetsDir).isDirectory()) {
      cpSync(buildAssetsDir, path.join(stageDir, 'assets'), { recursive: true });
    }

    // Write base web files + generated HTML, embed page/loader, theme CSS, manifest, and runtime site-config.
    writeFileSync(path.join(stageDir, 'index.html'), renderHtml(config));
    writeFileSync(path.join(stageDir, 'embed', 'v1', 'index.html'), renderEmbedHtml(config));
    writeFileSync(path.join(stageDir, 'embed', 'v1', 'embed.js'), renderEmbedScript(config));
    writeFileSync(path.join(stageDir, 'manifest.webmanifest'), renderManifest(config));
    writeFileSync(path.join(stageDir, 'robots.txt'), readFileSync(path.join(BASE_WEB_DIR, 'robots.txt'), 'utf8'));
    writeFileSync(path.join(stageDir, 'assets', 'css', 'style.css'), readFileSync(path.join(BASE_WEB_DIR, 'style.css'), 'utf8'));
    writeFileSync(path.join(stageDir, 'assets', 'css', 'theme.css'), renderThemeCss(config.theme));
    writeFileSync(path.join(stageDir, 'assets', 'js', 'app.js'), readFileSync(path.join(BASE_WEB_DIR, 'app.js'), 'utf8'));
    writeFileSync(path.join(stageDir, 'assets', 'site-config.json'), `${JSON.stringify(buildRuntimeConfig(config), null, 2)}\n`);

    // Compute deterministic SW version from all published shell files (including embed files,
    // site-config, theme, HTML, JS, CSS, icons, fonts, and the SW template itself), strictly excluding data.json.
    const shellFiles = listFilesRecursive(stageDir).filter((rel) => rel !== 'robots.txt' && !rel.startsWith('data/'));
    const swTemplate = readFileSync(path.join(BASE_WEB_DIR, 'sw.js'), 'utf8');
    const hash = crypto.createHash('sha256');
    hash.update('sw-template\0');
    hash.update(swTemplate);
    hash.update('\0');
    hash.update(`project:${config.id}\0legacy:${config.legacy_cache_prefix || ''}\0`);
    for (const rel of shellFiles) {
      hash.update(rel);
      hash.update('\0');
      hash.update(readFileSync(path.join(stageDir, rel)));
      hash.update('\0');
    }
    const version = `v-${hash.digest('hex').slice(0, 12)}`;
    const shellList = ['./', 'embed/v1/', ...shellFiles];

    const swReplacements = {
      "'__SW_VERSION__'": JSON.stringify(version),
      "'__SW_PROJECT_ID__'": JSON.stringify(config.id),
      __SW_LEGACY_PROJECT_ID__: JSON.stringify(config.legacy_cache_prefix || null),
      __SW_SHELL__: JSON.stringify(shellList, null, 2),
    };
    const swOutput = swTemplate.replace(
      /'__SW_VERSION__'|'__SW_PROJECT_ID__'|__SW_LEGACY_PROJECT_ID__|__SW_SHELL__/g,
      (token) => swReplacements[token],
    );
    writeFileSync(path.join(stageDir, 'sw.js'), swOutput);

    // Copy data/data.json AFTER hashing so data updates never churn the shell cache version.
    writeFileSync(path.join(stageDir, 'data', 'data.json'), dataBytes);

    // Record builder ownership marker + manifest so repeat builds know every file they created (S6).
    const publishedFiles = listFilesRecursive(stageDir);
    writeFileSync(
      path.join(stageDir, BUILD_MARKER),
      `${JSON.stringify({ generator: 'county-data-site', files: publishedFiles }, null, 2)}\n`,
    );

    // Swap staged directory into outDir cleanly.
    rmSync(resolvedOutDir, { recursive: true, force: true });
    renameSync(stageDir, resolvedOutDir);

    return {
      outDir: resolvedOutDir,
      version,
      emptyData,
      shell: shellList,
      files: listFilesRecursive(resolvedOutDir),
    };
  } catch (err) {
    rmSync(stageDir, { recursive: true, force: true });
    throw err;
  }
}
