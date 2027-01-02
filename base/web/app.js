// Unbranded county data renderer. Reads assets/site-config.json and data/data.json.
// Zero dependencies. Source credits, dates, and stale markings always show.
(() => {
  'use strict';

  const DEFAULT_COLORS = ['#2f5fb3', '#e0303c', '#16998a', '#c27c0e', '#7b4fa2', '#2e7d32'];
  const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
  const STALE_CHECK_MS = 45 * 24 * 60 * 60 * 1000;
  const ROOT_EL = document.documentElement;
  const BASE = ROOT_EL?.dataset?.base || '';
  const IS_EMBED = ROOT_EL?.dataset?.embed === '1';

  let cfg = { counties: [], comparisons: [], school_districts: [], sections: [], chart_colors: DEFAULT_COLORS, csv_prefix: 'county-data', print_source: '' };
  let data = { metrics: {} };
  let hasLoaded = false;
  const M = (k) => data.metrics[k];

  // ------------------------------------------------------------ formatting

  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

  function safeUrl(u) {
    try {
      const parsed = new URL(String(u));
      return parsed.protocol === 'https:' ? parsed.href : null;
    } catch {
      return null;
    }
  }

  function fmt(m) {
    if (!m || typeof m.value !== 'number' || !Number.isFinite(m.value)) return '—';
    const v = m.value;
    switch (m.unit) {
      case 'percent': return `${v.toFixed(1)}%`;
      case 'dollars': return `$${Math.round(v).toLocaleString('en-US')}`;
      case 'years': return v.toFixed(1);
      case 'ratio': return v.toFixed(1);
      case 'fte': return v.toLocaleString('en-US', { maximumFractionDigits: 1 });
      default: return Math.round(v).toLocaleString('en-US');
    }
  }

  const schoolYear = (p) => String(p ?? '').replace('-', '–');

  // Format a period using explicit period_type first; fall back to pattern only for pre-3A data.
  function fmtPeriod(p, periodType = null) {
    if (p == null) return '';
    const s = String(p);
    if (periodType === 'school_year') return schoolYear(s);
    if (periodType === 'year') return s;
    if (periodType === 'year_range') {
      const m = /^(\d{4})-(\d{4})$/.exec(s);
      return m ? `${m[1]}–${m[2]}` : s;
    }
    if (periodType === 'quarter') {
      const m = /^(\d{4})-Q([1-4])$/.exec(s);
      return m ? `Q${m[2]} ${m[1]}` : s;
    }
    if (periodType === 'month') {
      const m = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(s);
      return m ? `${MONTHS[+m[2] - 1]} ${m[1]}` : s;
    }
    // Legacy fallback for pre-3A snapshots without period_type.
    let m;
    if ((m = /^(\d{4})-Q([1-4])$/.exec(s))) return `Q${m[2]} ${m[1]}`;
    if ((m = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(s))) return `${MONTHS[+m[2] - 1]} ${m[1]}`;
    if ((m = /^(\d{4})-(\d{4})$/.exec(s))) return `${m[1]}–${m[2]}`;
    return s;
  }

  function inferPeriodType(m) {
    if (m?.period_type) return m.period_type;
    if (m?.dataset === 'schools' || m?.unit === 'students' || m?.unit === 'fte' || m?.unit === 'ratio') return 'school_year';
    if (typeof m?.period === 'string') {
      if (/^\d{4}-\d{4}$/.test(m.period)) return 'year_range';
      if (/^\d{4}-Q[1-4]$/.test(m.period)) return 'quarter';
      if (/^\d{4}-(0[1-9]|1[0-2])$/.test(m.period)) return 'month';
      if (/^\d{4}$/.test(m.period)) return 'year';
    }
    return null;
  }

  // A value cell, visibly marked when stale or suppressed for confidentiality.
  function cell(m) {
    if (m && m.disclosed === false) {
      const tag = m.stale ? ' <span class="stale-tag" title="Could not be refreshed from the source at the last update; showing the last good value.">Not updated</span>' : '';
      return `<span class="not-disclosed">Not disclosed</span>${tag}`;
    }
    if (!m || typeof m.value !== 'number' || !Number.isFinite(m.value)) return '<span class="na">Not available</span>';
    const tag = m.stale ? ' <span class="stale-tag" title="Could not be refreshed from the source at the last update; showing the last good value.">Not updated</span>' : '';
    return `<span class="${m.stale ? 'stale' : ''}">${esc(fmt(m))}</span>${tag}`;
  }

  // "As of" line: every distinct source + period among the metrics shown. Always displayed.
  function asOf(metrics, extra = '') {
    const seen = new Map();
    for (const m of metrics.filter(Boolean)) {
      if (!seen.has(m.source)) {
        seen.set(m.source, { source: m.source, url: m.source_url, periods: new Map(), notes: new Set(), stale: false });
      }
      const e = seen.get(m.source);
      const pt = inferPeriodType(m);
      if (m.period != null) e.periods.set(String(m.period), pt);
      if (pt === 'school_year') e.school = true;
      if (m.note === 'preliminary' || m.preliminary === true) e.notes.add('preliminary');
      if (m.stale) e.stale = true;
    }
    if (!seen.size) return '';
    const hasStale = [...seen.values()].some((e) => e.stale);
    const periodText = (e) => {
      const entries = [...e.periods.entries()].sort(([a], [b]) => a.localeCompare(b));
      const ps = entries.map(([p]) => p);
      if (e.school || entries.every(([, t]) => t === 'school_year')) {
        return `${ps.map((p) => schoolYear(p)).join(' and ')} school year${ps.length > 1 ? 's' : ''}`;
      }
      if (ps.length > 1 && entries.every(([p, t]) => t === 'year' || /^\d{4}$/.test(p))) {
        return `${ps[0]}–${ps[ps.length - 1]}`;
      }
      return entries.map(([p, t]) => fmtPeriod(p, t)).join(', ');
    };
    const linkAttrs = IS_EMBED ? ' target="_blank" rel="noopener noreferrer"' : '';
    const parts = [...seen.values()].map((e) => {
      const href = safeUrl(e.url);
      const src = String(e.source ?? '');
      const label = href ? `<a href="${esc(href)}"${linkAttrs}>${esc(src)}</a>` : esc(src);
      const pText = periodText(e);
      const periodPart = src.includes(pText) ? '' : `, ${esc(pText)}`;
      const notesPart = e.notes.size ? ` (${[...e.notes].map((n) => esc(n)).join(', ')})` : '';
      const stalePart = e.stale ? ' <span class="stale-tag">Not updated</span>' : '';
      return `${label}${periodPart}${notesPart}${stalePart}`;
    });
    const staleNote = hasStale ? ' Values marked Not updated could not be refreshed from the source and show the last good figure.' : '';
    return `<p class="asof"><span class="asof-label">Source:</span> ${parts.join('; ')}.${extra ? ` ${esc(extra)}` : ''}${staleNote}</p>`;
  }

  // ------------------------------------------------------------ tables + CSV

  const csvStore = {};
  function table({ id, caption, head, rows, csv, csvName, tableClass = '' }) {
    const thead = `<tr>${head.map((h, i) => `<th scope="col"${i ? ' class="num"' : ''}>${esc(h)}</th>`).join('')}</tr>`;
    const tbody = rows.map((r) =>
      `<tr><th scope="row">${esc(r.label)}${r.sub ? `<span class="sub">${esc(r.sub)}</span>` : ''}</th>${r.cells.map((c) => `<td class="num">${typeof c === 'string' ? esc(c) : (c && typeof c.__rawHtml === 'string' ? c.__rawHtml : cell(c))}</td>`).join('')}</tr>`).join('');
    csvStore[id] = { rows: csv, name: csvName };
    return `<div class="table-block">
      <div class="table-scroll"><table id="${esc(id)}"${tableClass ? ` class="${esc(tableClass)}"` : ''}>
        <caption>${esc(caption)}</caption>
        <thead>${thead}</thead><tbody>${tbody}</tbody>
      </table></div>
      <button type="button" class="btn-csv" data-csv="${esc(id)}">Download CSV</button>
    </div>`;
  }

  function csvField(v) {
    if (typeof v === 'number' && Number.isFinite(v)) return String(v);
    let s = String(v ?? '');
    if (/^[=+\-@\t\r]/.test(s) && !/^-?\d+(\.\d+)?$/.test(s)) s = `'${s}`;
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  }

  function downloadCsv(id) {
    if (!csvStore[id]) return;
    const { rows, name } = csvStore[id];
    const header = ['Geography', 'Measure', 'Value', 'Unit', 'Period', 'Source', 'Source URL', 'Stale'];
    const lines = [header, ...rows.filter((r) => r.m).map(({ geo, measure, m }) =>
      [geo, measure, m.disclosed === false ? 'Not disclosed' : m.value, m.unit, m.period, m.source, m.source_url, m.stale ? 'yes' : 'no'])];
    const blob = new Blob([`${lines.map((l) => l.map((v) => csvField(v)).join(',')).join('\r\n')}\r\n`], { type: 'text/csv;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `${name}.csv`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }

  function countyTable(id, caption, measures, csvName, countyHeaders = null) {
    const counties = cfg.counties || [];
    const rows = measures.map(([k, label]) => ({ label, cells: counties.map((c) => M(`${c.key}.${k}`)) }));
    const csv = measures.flatMap(([k, label]) => counties.map((c) => ({ geo: `${c.name}, ${c.state}`, measure: label, m: M(`${c.key}.${k}`) })));
    return {
      html: table({ id, caption, head: ['', ...(countyHeaders || counties.map((c) => c.name))], rows, csv, csvName }),
      metrics: csv.map((r) => r.m),
    };
  }

  function emptyMessage() {
    return document.getElementById('contact')
      ? '<p class="na">These figures are not available yet. Check back after the next monthly update, or contact us for current numbers.</p>'
      : '<p class="na">These figures are not available yet. Check back after the next monthly update.</p>';
  }

  function buildSeries() {
    const colors = cfg.chart_colors?.length ? cfg.chart_colors : DEFAULT_COLORS;
    const list = [
      ...(cfg.counties || []).map((c) => ({
        key: c.key,
        name: c.short_name || c.name,
        csvName: `${c.name}, ${c.state}`,
        dash: null,
      })),
      ...(cfg.comparisons || []).map((c) => ({
        key: c.key,
        name: c.name,
        csvName: c.csv_name || c.name,
        dash: c.dash || null,
      })),
    ];
    return list.map((s, i) => ({ ...s, color: colors[i % colors.length] }));
  }

  // ------------------------------------------------------------ sections

  function renderWorkforce() {
    const counties = cfg.counties || [];
    const cards = counties.map((c) => {
      const lf = M(`${c.key}.labor_force`);
      const rate = M(`${c.key}.unemployment_rate`);
      if (!lf && !rate) return '';
      const pMetric = lf || rate;
      return `<div class="card">
        <h3>${esc(c.name)}</h3>
        <dl>
          <div><dt>Labor force</dt><dd>${cell(lf)}</dd></div>
          <div><dt>Unemployment rate</dt><dd>${cell(rate)}</dd></div>
        </dl>
        ${pMetric?.period ? `<p class="card-period">${esc(fmtPeriod(pMetric.period, inferPeriodType(pMetric)))}${pMetric.note === 'preliminary' ? ', preliminary' : ''}</p>` : ''}
      </div>`;
    }).join('');
    if (!cards) return emptyMessage();
    const wfMetrics = counties.map((c) => M(`${c.key}.labor_force`) || M(`${c.key}.unemployment_rate`) || null);
    const distinctWfPeriods = new Set(wfMetrics.map((m) => m?.period).filter(Boolean));
    const countyHeaders = distinctWfPeriods.size > 1
      ? counties.map((c, i) => (wfMetrics[i]?.period ? `${c.name} (${fmtPeriod(wfMetrics[i].period, inferPeriodType(wfMetrics[i]))})` : c.name))
      : null;
    const t = countyTable('t-workforce', 'Labor force, latest month', [
      ['labor_force', 'Labor force'],
      ['employed', 'Employed'],
      ['unemployed', 'Unemployed'],
      ['unemployment_rate', 'Unemployment rate'],
    ], `${cfg.csv_prefix || 'county'}-labor-force`, countyHeaders);
    return `<div class="cards">${cards}</div>${t.html}${asOf(t.metrics, 'Not seasonally adjusted. By place of residence.')}`;
  }

  function historyYears(series) {
    const years = new Set();
    for (const s of series) {
      const prefix = `${s.key}.unemployment_rate_annual.`;
      for (const k of Object.keys(data.metrics)) {
        if (!k.startsWith(prefix)) continue;
        const yr = k.slice(prefix.length);
        if (/^\d{4}$/.test(yr)) years.add(yr);
      }
    }
    return [...years].sort();
  }

  function renderHistory() {
    const series = buildSeries();
    const years = historyYears(series);
    if (!years.length) return emptyMessage();
    const get = (s, y) => M(`${s}.unemployment_rate_annual.${y}`);
    const rows = years.map((y) => ({ label: y, cells: series.map((s) => get(s.key, y)) }));
    const csv = years.flatMap((y) => series.map((s) => ({ geo: s.csvName, measure: 'Unemployment rate, annual average', m: get(s.key, y) })));
    const html = table({
      id: 't-history',
      caption: 'Unemployment rate, annual average',
      head: ['Year', ...series.map((s) => s.name)],
      rows,
      csv,
      csvName: 'unemployment-rate-annual',
      tableClass: `cols-${series.length}`,
    });
    return `${chart(years, series, get)}${html}${asOf(csv.map((r) => r.m), 'Annual averages, not seasonally adjusted.')}`;
  }

  function renderRegion() {
    const lf = M('lma.labor_force');
    if (!lf) return null;
    const rows = [
      { label: 'Labor force', cells: [lf] },
      { label: 'Unemployed', cells: [M('lma.unemployed')] },
      { label: 'Unemployment rate', cells: [M('lma.unemployment_rate')] },
    ];
    const csv = [['labor_force', 'Labor force'], ['unemployed', 'Unemployed'], ['unemployment_rate', 'Unemployment rate']]
      .map(([k, label]) => ({ geo: 'Labor market area', measure: label, m: M(`lma.${k}`) }));
    return `<p>${esc(lf.note || '')}. The rate is calculated from the combined totals.</p>
      ${table({ id: 't-region', caption: 'Labor market area, latest month', head: ['', 'Labor market area'], rows, csv, csvName: 'labor-market-area' })}
      ${asOf(csv.map((r) => r.m), 'Not seasonally adjusted.')}`;
  }

  function renderJobs() {
    const counties = cfg.counties || [];
    const hasAny = counties.some((c) => M(`${c.key}.qcew_jobs`) || M(`${c.key}.qcew_establishments`) || M(`${c.key}.qcew_avg_weekly_wage`));
    if (!hasAny) return null;

    const firstJobs = counties.map((c) => M(`${c.key}.qcew_jobs`)).find(Boolean);
    const quarterLabel = firstJobs?.period ? fmtPeriod(firstJobs.period, 'quarter') : '';
    const monthNote = firstJobs?.note ? ` (${firstJobs.note.replace(/\s+workplace jobs$/i, '')})` : '';

    const totals = countyTable(
      't-jobs-totals',
      `All covered workplaces (private and government)${quarterLabel ? `, ${quarterLabel}` : ''}`,
      [
        ['qcew_establishments', 'Employers (establishments)'],
        ['qcew_jobs', `Jobs located in county${monthNote}`],
        ['qcew_avg_weekly_wage', 'Average weekly pay'],
      ],
      `${cfg.csv_prefix || 'county'}-jobs-wages`,
    );

    // Collect private-sector supersectors present for any county (own_code=5 only).
    const indMap = new Map();
    for (const c of counties) {
      const prefix = `${c.key}.qcew_ind.`;
      for (const [k, m] of Object.entries(data.metrics)) {
        if (!k.startsWith(prefix) || !k.endsWith('.jobs')) continue;
        const code = k.slice(prefix.length, -'.jobs'.length);
        if (!indMap.has(code)) indMap.set(code, m.industry || code);
      }
    }
    const indEntries = [...indMap.entries()].sort(([a], [b]) => a.localeCompare(b));
    const indBlocks = [];
    const indMetrics = [];
    if (indEntries.length) {
      const single = counties.length === 1;
      for (const c of counties) {
        const countyEntries = indEntries.filter(([code]) => M(`${c.key}.qcew_ind.${code}.jobs`) || M(`${c.key}.qcew_ind.${code}.avg_weekly_wage`));
        if (!countyEntries.length) continue;
        const rows = countyEntries.map(([code, title]) => ({
          label: title,
          cells: [M(`${c.key}.qcew_ind.${code}.jobs`), M(`${c.key}.qcew_ind.${code}.avg_weekly_wage`)],
        }));
        const csv = countyEntries.flatMap(([code, title]) => [
          { geo: `${c.name}, ${c.state}`, measure: `Private ${title} — Jobs`, m: M(`${c.key}.qcew_ind.${code}.jobs`) },
          { geo: `${c.name}, ${c.state}`, measure: `Private ${title} — Average weekly pay`, m: M(`${c.key}.qcew_ind.${code}.avg_weekly_wage`) },
        ]);
        indMetrics.push(...csv.map((r) => r.m));
        indBlocks.push(table({
          id: single ? 't-jobs-industry' : `t-jobs-industry-${c.key}`,
          caption: single
            ? `Private-sector jobs and pay by industry (excludes government)${quarterLabel ? `, ${quarterLabel}` : ''}`
            : `Private-sector jobs and pay by industry — ${c.name} (excludes government)${quarterLabel ? `, ${quarterLabel}` : ''}`,
          head: ['Private-sector industry', `Jobs${monthNote}`, 'Avg. weekly pay'],
          rows,
          csv,
          csvName: single
            ? `${cfg.csv_prefix || 'county'}-jobs-by-industry`
            : `${cfg.csv_prefix || 'county'}-jobs-by-industry-${c.key}`,
          tableClass: 'table-industry',
        }));
      }
    }
    const indHtml = indBlocks.join('\n');

    return `<p class="section-note">Jobs located at workplaces inside the county. This differs from the resident labor force in Workforce above because workers may commute across county lines or hold more than one job.</p>
      ${totals.html}
      ${indHtml}
      ${asOf([...totals.metrics, ...indMetrics], 'Totals cover all private and government employers subject to unemployment insurance. The industry table covers private-sector employers only (BLS ownership code 5). Figures marked Not disclosed are suppressed by BLS for confidentiality and are not summed.')}`;
  }

  function renderCommuting() {
    const counties = cfg.counties || [];
    const hasAny = counties.some((c) => M(`${c.key}.lodes_jobs_total`));
    if (!hasAny) return null;

    const firstTot = counties.map((c) => M(`${c.key}.lodes_jobs_total`)).find(Boolean);
    const yrLabel = firstTot?.period ? fmtPeriod(firstTot.period, 'year') : '';

    const summary = countyTable(
      't-commuting',
      `Where workers who hold jobs in the county live (estimates${yrLabel ? `, ${yrLabel}` : ''})`,
      [
        ['lodes_jobs_total', 'Total jobs located in county'],
        ['lodes_jobs_residents', 'Held by county residents'],
        ['lodes_jobs_in_commuters', 'Held by workers living outside the county'],
      ],
      `${cfg.csv_prefix || 'county'}-commuting`,
    );

    const inflowBlocks = [];
    const inflowMetrics = [];
    for (const c of counties) {
      const inflows = [];
      for (let rank = 1; rank <= 5; rank++) {
        const m = M(`${c.key}.lodes_inflow.${rank}`);
        if (m) inflows.push(m);
      }
      if (!inflows.length) continue;
      inflowMetrics.push(...inflows);
      const rows = inflows.map((m) => ({
        label: m.home_name || m.home_fips || 'Other county',
        cells: [m],
      }));
      const csv = inflows.map((m) => ({
        geo: `${c.name}, ${c.state}`,
        measure: `In-commuting workers from ${m.home_name || m.home_fips}`,
        m,
      }));
      inflowBlocks.push(table({
        id: `t-commuting-${c.key}`,
        caption: `Top home counties of outside workers employed in ${c.name} (estimates${yrLabel ? `, ${yrLabel}` : ''})`,
        head: ['Worker home county', 'Jobs (est.)'],
        rows,
        csv,
        csvName: `${cfg.csv_prefix || 'county'}-commuting-${c.key}`,
      }));
    }

    return `<p class="section-note">Estimates of where people who hold jobs located inside the county live (all jobs). This measures jobs located in the county, not residents who work elsewhere. Totals differ from Jobs and wages above because the two federal sources cover different years and slightly different sets of jobs.</p>
      ${summary.html}
      ${inflowBlocks.join('\n')}
      ${asOf([...summary.metrics, ...inflowMetrics], 'Figures are Census Bureau estimates for jobs located in the county (in-state and out-of-state worker homes combined). Out-commuting of residents to other counties is not shown.')}`;
  }

  function cellSigned(m) {
    if (m && m.disclosed === false) return cell(m);
    if (!m || typeof m.value !== 'number' || !Number.isFinite(m.value)) return '<span class="na">Not available</span>';
    const v = Math.round(m.value);
    const formatted = v > 0 ? `+${v.toLocaleString('en-US')}` : v.toLocaleString('en-US');
    const tag = m.stale ? ' <span class="stale-tag" title="Could not be refreshed from the source at the last update; showing the last good value.">Not updated</span>' : '';
    return `<span class="${m.stale ? 'stale' : ''}">${esc(formatted)}</span>${tag}`;
  }

  function renderPopulation() {
    const counties = cfg.counties || [];
    const yearsSet = new Set();
    for (const c of counties) {
      const prefix = `${c.key}.popest.`;
      for (const k of Object.keys(data.metrics)) {
        if (!k.startsWith(prefix)) continue;
        const yr = k.slice(prefix.length);
        if (/^\d{4}$/.test(yr)) yearsSet.add(yr);
      }
    }
    const years = [...yearsSet].sort();
    if (!years.length) return null;

    const latestYr = years[years.length - 1];
    const yearRows = years.map((yr) => ({
      label: yr,
      cells: counties.map((c) => M(`${c.key}.popest.${yr}`)),
    }));
    const yearCsv = years.flatMap((yr) => counties.map((c) => ({
      geo: `${c.name}, ${c.state}`,
      measure: 'Annual population estimate (July 1)',
      m: M(`${c.key}.popest.${yr}`),
    })));
    const yearTableHtml = table({
      id: 't-popest-years',
      caption: `Annual population estimates, July 1 (${years[0]}–${latestYr})`,
      head: ['Year', ...counties.map((c) => c.name)],
      rows: yearRows,
      csv: yearCsv,
      csvName: `${cfg.csv_prefix || 'county'}-population-estimates`,
    });

    const compMeasures = [
      ['popest_births', 'Births', false],
      ['popest_deaths', 'Deaths', false],
      ['popest_net_migration', 'Net migration', true],
    ];
    const hasComp = counties.some((c) => compMeasures.some(([f]) => M(`${c.key}.${f}`)));
    let compHtml = '';
    const compMetrics = [];
    if (hasComp) {
      const compRows = compMeasures.map(([f, label, signed]) => ({
        label,
        cells: counties.map((c) => {
          const m = M(`${c.key}.${f}`);
          return signed ? { __rawHtml: cellSigned(m) } : m;
        }),
      }));
      const compCsv = compMeasures.flatMap(([f, label]) => counties.map((c) => ({
        geo: `${c.name}, ${c.state}`,
        measure: `${label} (${latestYr} estimate period)`,
        m: M(`${c.key}.${f}`),
      })));
      compMetrics.push(...compCsv.map((r) => r.m));
      compHtml = table({
        id: 't-popest-components',
        caption: `Components of population change (${latestYr})`,
        head: ['', ...counties.map((c) => c.name)],
        rows: compRows,
        csv: compCsv,
        csvName: `${cfg.csv_prefix || 'county'}-population-components`,
      });
    }

    return `<p class="section-note">Annual July 1 population estimates from the Census Population Estimates Program. Each new annual release revises every year back to 2020. These single-year July 1 figures differ from the 5-year American Community Survey average in Demographics below.</p>
      ${yearTableHtml}
      ${compHtml}
      ${asOf([...yearCsv.map((r) => r.m), ...compMetrics], 'Single-year July 1 estimates; each release revises all prior years back to 2020.')}`;
  }

  function renderDemographics() {
    const hasPopest = (cfg.counties || []).some((c) => Object.keys(data.metrics).some((k) => k.startsWith(`${c.key}.popest.`)));
    const t = countyTable('t-demographics', 'Population, income, housing, and education', [
      ['population', hasPopest ? 'Population (ACS 5-year average)' : 'Population'],
      ['median_age', 'Median age (years)'],
      ['median_household_income', 'Median household income'],
      ['per_capita_income', 'Per capita income'],
      ['poverty_rate', 'Persons below poverty level'],
      ['median_home_value', 'Median value, owner-occupied home'],
      ['pct_hs_or_higher', 'High school graduate or higher (age 25+)'],
      ['pct_bachelors_or_higher', "Bachelor's degree or higher (age 25+)"],
    ], `${cfg.csv_prefix || 'county'}-demographics`);
    if (!t.metrics.some(Boolean)) return emptyMessage();
    return `${t.html}${asOf(t.metrics, 'Five-year estimates describe the whole period, not a single year. Dollar figures are inflation-adjusted to the final year.')}`;
  }

  function renderSchools() {
    const districts = cfg.school_districts || [];
    const get = (d, k) => M(`schools.${d.key}.${k}`);
    if (!districts.some((d) => get(d, 'enrollment'))) return emptyMessage();
    const rows = districts.map((d) => {
      const e = get(d, 'enrollment');
      return {
        label: d.name.replace(/ Schools$/, ''),
        sub: e ? `${fmtPeriod(e.period, 'school_year')} school year` : '',
        cells: [e, get(d, 'teachers_fte'), get(d, 'student_teacher_ratio')],
      };
    });
    const csv = districts.flatMap((d) => [
      ['enrollment', 'Enrollment'], ['teachers_fte', 'Teachers (FTE)'], ['student_teacher_ratio', 'Students per teacher'],
    ].map(([k, label]) => ({ geo: `${d.name} (${d.county} County, ${d.state})`, measure: label, m: get(d, k) })));
    const html = table({
      id: 't-schools',
      caption: 'Public school districts',
      head: ['District', 'Students enrolled', 'Teachers (FTE)', 'Students per teacher'],
      rows,
      csv,
      csvName: 'school-districts',
    });
    return `${html}${asOf(csv.map((r) => r.m), 'Students per teacher is enrollment divided by full-time-equivalent teachers.')}`;
  }

  // ------------------------------------------------------------ chart

  function chart(years, series, get) {
    const avail = document.querySelector('[data-render="history"]')?.clientWidth || 640;
    const W = Math.round(Math.max(300, Math.min(640, avail)));
    const H = W < 500 ? 240 : 300;
    const last = years.length - 1;
    const endVals = series.map((s) => ({ s, v: get(s.key, years[last])?.value }))
      .filter((l) => typeof l.v === 'number' && Number.isFinite(l.v));
    const maxEndChars = Math.max(0, ...endVals.map((l) => `${l.s.name} ${l.v.toFixed(1)}%`.length));
    const pad = { t: 16, r: Math.max(126, Math.ceil(maxEndChars * 7.6) + 12), b: 32, l: 36 };
    const vals = years.flatMap((y) => series.map((s) => get(s.key, y)?.value)).filter((v) => typeof v === 'number' && Number.isFinite(v));
    if (!vals.length) return '';
    const yMax = Math.max(2, Math.ceil(Math.max(...vals) / 2) * 2);
    const x = (i) => pad.l + (years.length === 1 ? 0 : (i * (W - pad.l - pad.r)) / (years.length - 1));
    const y = (v) => pad.t + (1 - v / yMax) * (H - pad.t - pad.b);

    let grid = '';
    for (let v = 0; v <= yMax; v += yMax > 8 ? 4 : 2) {
      grid += `<line class="grid${v === 0 ? ' base' : ''}" x1="${pad.l}" x2="${W - pad.r}" y1="${y(v)}" y2="${y(v)}"/>
        <text class="tick" x="${pad.l - 8}" y="${y(v) + 4}" text-anchor="end">${v}%</text>`;
    }
    const scale = Math.min(1, avail / W);
    const stepPx = years.length > 1 ? ((W - pad.l - pad.r) / (years.length - 1)) * scale : W - pad.l - pad.r;
    const minTickPx = 38;
    const stride = stepPx >= minTickPx ? 1 : Math.max(2, Math.ceil(minTickPx / Math.max(1, stepPx)));
    const tickIndices = [];
    for (let i = 0; i < years.length; i++) {
      if (i === 0 || i === last) {
        tickIndices.push(i);
      } else if (i % stride === 0) {
        const prevIdx = tickIndices[tickIndices.length - 1];
        if ((i - prevIdx) * stepPx >= minTickPx && (last - i) * stepPx >= minTickPx) {
          tickIndices.push(i);
        }
      }
    }
    const xTicks = tickIndices.map((i) => `<text class="tick" x="${x(i)}" y="${H - 10}" text-anchor="middle">${esc(years[i])}</text>`).join('');

    const lines = series.map((s) => {
      const pts = years.map((yr, i) => [x(i), get(s.key, yr)?.value]).filter(([, v]) => typeof v === 'number' && Number.isFinite(v));
      if (!pts.length) return '';
      const d = pts.map(([px, v], i) => `${i ? 'L' : 'M'}${px.toFixed(1)},${y(v).toFixed(1)}`).join('');
      const dots = pts.map(([px, v]) => `<circle cx="${px}" cy="${y(v)}" r="4" fill="${esc(s.color)}"/>`).join('');
      return `<g class="series"><path d="${d}" stroke="${esc(s.color)}"${s.dash ? ` stroke-dasharray="${esc(s.dash)}"` : ''}/>${dots}</g>`;
    }).join('');

    const labels = endVals
      .map((l) => ({ ...l, ly: y(l.v) }))
      .sort((a, b) => a.ly - b.ly);
    for (let i = 1; i < labels.length; i++) labels[i].ly = Math.max(labels[i].ly, labels[i - 1].ly + 15);
    const overflow = labels.length ? labels[labels.length - 1].ly - (H - pad.b) : 0;
    if (overflow > 0) labels.forEach((l) => (l.ly -= overflow));
    const topOverflow = labels.length ? pad.t - labels[0].ly : 0;
    if (topOverflow > 0) labels.forEach((l) => (l.ly += topOverflow));
    const endLabels = labels.map((l) => `<text class="end-label" x="${x(last) + 10}" y="${l.ly + 4}">${esc(l.s.name)} ${l.v.toFixed(1)}%</text>`).join('');

    const first = years[0], lastYr = years[last];
    const summary = series.map((s) => {
      const a = get(s.key, first)?.value, b = get(s.key, lastYr)?.value;
      return typeof a === 'number' && Number.isFinite(a) && typeof b === 'number' && Number.isFinite(b)
        ? `${s.name} ${a.toFixed(1)}% in ${first} and ${b.toFixed(1)}% in ${lastYr}` : '';
    }).filter(Boolean).join('; ');

    const legend = series.map((s) => `<li><svg width="22" height="10" aria-hidden="true"><line x1="1" x2="21" y1="5" y2="5" stroke="${esc(s.color)}" stroke-width="2.5"${s.dash ? ' stroke-dasharray="4 3"' : ''}/></svg>${esc(s.name)}</li>`).join('');

    return `<figure class="chart" data-years='${esc(JSON.stringify(years))}' data-w="${W}" data-l="${pad.l}" data-r="${pad.r}">
      <ul class="legend" aria-hidden="true">${legend}</ul>
      <div class="chart-box">
        <svg class="plot" viewBox="0 0 ${W} ${H}" role="img" aria-labelledby="chart-title chart-desc" preserveAspectRatio="xMidYMid meet">
          <title id="chart-title">Annual unemployment rate, ${esc(first)}–${esc(lastYr)}</title>
          <desc id="chart-desc">Line chart. ${esc(summary)}. Every value is in the table below.</desc>
          ${grid}${xTicks}
          <line class="crosshair" x1="0" x2="0" y1="${pad.t}" y2="${H - pad.b}" visibility="hidden"/>
          ${lines}${endLabels}
          <rect class="hit" x="${pad.l - 20}" y="0" width="${W - pad.l - pad.r + 40}" height="${H}" fill="transparent"/>
        </svg>
        <div class="tooltip" role="presentation" hidden></div>
      </div>
      <figcaption>Annual average unemployment rate. Values in the table below.</figcaption>
    </figure>`;
  }

  function wireChart(root, series, get) {
    if (!root) return;
    const fig = root.querySelector('figure.chart');
    if (!fig) return;
    const years = JSON.parse(fig.dataset.years);
    const svg = fig.querySelector('svg.plot');
    const tip = fig.querySelector('.tooltip');
    const cross = svg.querySelector('.crosshair');
    const hit = svg.querySelector('.hit');
    const W = +fig.dataset.w, padL = +fig.dataset.l, padR = +fig.dataset.r;
    const xAt = (i) => padL + (years.length === 1 ? 0 : (i * (W - padL - padR)) / (years.length - 1));

    const show = (clientX) => {
      const ctm = svg.getScreenCTM();
      if (!ctm) return;
      const pt = svg.createSVGPoint();
      pt.x = clientX;
      const sx = pt.matrixTransform(ctm.inverse()).x;
      let i = years.length <= 1 ? 0 : Math.round(((sx - padL) / (W - padL - padR)) * (years.length - 1));
      i = Math.max(0, Math.min(years.length - 1, i));
      cross.setAttribute('x1', xAt(i));
      cross.setAttribute('x2', xAt(i));
      cross.setAttribute('visibility', 'visible');
      tip.textContent = '';
      const heading = document.createElement('strong');
      heading.textContent = String(years[i]);
      tip.appendChild(heading);
      for (const s of series) {
        const m = get(s.key, years[i]);
        const row = document.createElement('span');
        const swatch = document.createElement('i');
        swatch.style.backgroundColor = s.color;
        const val = document.createElement('b');
        val.textContent = m && typeof m.value === 'number' && Number.isFinite(m.value) ? `${m.value.toFixed(1)}%` : '—';
        row.append(swatch, document.createTextNode(s.name), val);
        tip.appendChild(row);
      }
      tip.hidden = false;
      const box = fig.querySelector('.chart-box').getBoundingClientRect();
      const px = (xAt(i) / W) * box.width;
      const left = px + tip.offsetWidth + 16 > box.width ? px - tip.offsetWidth - 12 : px + 12;
      tip.style.left = `${Math.max(0, left)}px`;
    };
    const hide = () => {
      tip.hidden = true;
      cross.setAttribute('visibility', 'hidden');
    };
    hit.addEventListener('pointermove', (e) => show(e.clientX));
    hit.addEventListener('pointerdown', (e) => show(e.clientX));
    hit.addEventListener('pointerleave', hide);
    if (window.__closeChartTip) document.removeEventListener('pointerdown', window.__closeChartTip);
    window.__closeChartTip = (e) => { if (!fig.contains(e.target)) hide(); };
    document.addEventListener('pointerdown', window.__closeChartTip);
  }

  // ------------------------------------------------------------ render

  function render() {
    const sections = {
      workforce: renderWorkforce,
      history: renderHistory,
      region: renderRegion,
      jobs: renderJobs,
      commuting: renderCommuting,
      population: renderPopulation,
      demographics: renderDemographics,
      schools: renderSchools,
    };
    const optionalSections = new Set(['region', 'jobs', 'commuting', 'population']);
    const optionalSourceIds = { jobs: 'src-qcew', commuting: 'src-lodes', population: 'src-popest' };
    for (const [name, fn] of Object.entries(sections)) {
      const el = document.querySelector(`[data-render="${name}"]`);
      if (!el) continue;
      const html = fn();
      if (optionalSections.has(name)) {
        const secEl = document.getElementById(name);
        const tocEl = document.getElementById(`toc-${name}`);
        const srcEl = optionalSourceIds[name] ? document.getElementById(optionalSourceIds[name]) : null;
        if (secEl) secEl.hidden = !html;
        if (tocEl) tocEl.hidden = !html;
        if (srcEl) srcEl.hidden = !html;
      }
      el.innerHTML = html || '';
    }
    const histEl = document.querySelector('[data-render="history"]');
    if (histEl) wireChart(histEl, buildSeries(), (s, y) => M(`${s}.unemployment_rate_annual.${y}`));

    const updated = document.getElementById('updated');
    const d = data.generated ? new Date(data.generated) : null;
    if (updated) {
      if (d && !Number.isNaN(d.getTime())) {
        updated.textContent = `Data last refreshed ${d.toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric', timeZone: 'UTC' })}.`;
      } else {
        updated.textContent = '';
      }
    }
    const notice = document.getElementById('stale-notice');
    if (notice) {
      const checkedRaw = data.last_checked || data.generated;
      const checkedDate = checkedRaw ? new Date(checkedRaw) : null;
      const isOld = checkedDate && !Number.isNaN(checkedDate.getTime())
        && (Date.now() - checkedDate.getTime()) > STALE_CHECK_MS;
      if (isOld) {
        const label = checkedDate.toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric', timeZone: 'UTC' });
        notice.textContent = `These figures were last checked on ${label} (more than 45 days ago). If you are online, the monthly update may have missed a run; if you are viewing a saved copy offline, reconnect to check for newer figures.`;
        notice.hidden = false;
      } else {
        notice.textContent = '';
        notice.hidden = true;
      }
    }
    const acsEl = document.getElementById('acs-vintage');
    if (acsEl) {
      const acs = (cfg.counties || []).map((c) => M(`${c.key}.population`)).find(Boolean) || null;
      acsEl.textContent = acs ? `, ${fmtPeriod(acs.period, inferPeriodType(acs))}` : '';
    }
    applyEmbedSection();
    scheduleHeightReport();
    scrollToInitialHash();
  }

  let didInitialHashScroll = false;
  function scrollToInitialHash() {
    if (IS_EMBED || didInitialHashScroll || !hasLoaded || !location.hash || location.hash.length < 2) return;
    let id = '';
    try {
      id = decodeURIComponent(location.hash.slice(1));
    } catch {
      return;
    }
    const target = id ? document.getElementById(id) : null;
    if (target && !target.hidden) {
      didInitialHashScroll = true;
      target.scrollIntoView({ behavior: 'auto', block: 'start' });
    }
  }

  function applyEmbedSection() {
    if (!IS_EMBED) return;
    const wrap = document.querySelector('main > .wrap');
    if (!wrap) return;
    const prevErr = document.getElementById('embed-error');
    if (prevErr) prevErr.remove();

    const toc = document.getElementById('embed-toc');
    const allSections = [...wrap.querySelectorAll('section[id]')];
    const hasRegion = Boolean(M('lma.labor_force'));
    const optionalHidden = (s) => {
      if (s.id === 'region') return !hasRegion;
      if (s.id === 'jobs' || s.id === 'commuting' || s.id === 'population') return !s.querySelector(`[data-render="${s.id}"]`)?.innerHTML;
      return false;
    };
    const availableSections = allSections.filter((s) => !optionalHidden(s));
    const availableIds = availableSections.map((s) => s.id);

    const raw = new URLSearchParams(location.search).get('section');
    const requested = raw != null ? raw.trim() : '';
    const requestedKey = requested.toLowerCase();

    if (requested) {
      if (toc) toc.hidden = true;
      for (const ctaEl of wrap.querySelectorAll('.cta')) ctaEl.hidden = true;
      if (availableIds.includes(requestedKey)) {
        for (const s of allSections) s.hidden = s.id !== requestedKey;
      } else {
        for (const s of allSections) s.hidden = true;
        const msg = document.createElement('section');
        msg.id = 'embed-error';
        msg.className = 'embed-message';
        msg.setAttribute('role', 'status');
        const p = document.createElement('p');
        p.textContent = availableIds.length
          ? `The section “${requested}” is not available. Available sections: ${availableIds.join(', ')}.`
          : `The section “${requested}” is not available.`;
        msg.appendChild(p);
        wrap.appendChild(msg);
      }
    } else {
      for (const ctaEl of wrap.querySelectorAll('.cta')) ctaEl.hidden = false;
      for (const s of allSections) {
        s.hidden = optionalHidden(s);
      }
      if (toc) toc.hidden = availableSections.length < 2;
    }
  }

  let lastSentHeight = 0;
  let heightTimer = 0;
  function reportHeight() {
    heightTimer = 0;
    if (!IS_EMBED || !window.parent || window.parent === window) return;
    const box = document.getElementById('embed-root') || document.body;
    if (!box) return;
    const h = Math.ceil(box.getBoundingClientRect().height);
    if (!Number.isFinite(h) || h <= 0 || h === lastSentHeight) return;
    lastSentHeight = h;
    window.parent.postMessage({ type: 'county-data-resize', height: h }, '*');
  }
  function scheduleHeightReport() {
    if (!IS_EMBED || heightTimer) return;
    // Use setTimeout instead of requestAnimationFrame so below-the-fold cross-origin
    // iframes still measure and report their height before being scrolled into view.
    heightTimer = setTimeout(reportHeight, 0);
  }

  let configReady = null;
  function loadSiteConfig() {
    if (!configReady) {
      configReady = fetch(`${BASE}assets/site-config.json`)
        .then((r) => (r.ok ? r.json() : null))
        .then((next) => { if (next && typeof next === 'object') cfg = next; })
        .catch(() => {});
    }
    return configReady;
  }

  async function load() {
    await loadSiteConfig();
    try {
      const res = await fetch(`${BASE}data/data.json`, { cache: 'no-cache' });
      if (!res.ok) throw new Error(res.status);
      const next = await res.json();
      if (!next || typeof next !== 'object' || Array.isArray(next)
        || !next.metrics || typeof next.metrics !== 'object' || Array.isArray(next.metrics)
        || Object.keys(next.metrics).length === 0) {
        throw new Error('Invalid data payload');
      }
      data = next;
      hasLoaded = true;
    } catch {
      if (hasLoaded) return;
      data = { metrics: {} };
    }
    render();
  }

  document.addEventListener('click', (e) => {
    const b = e.target.closest('[data-csv]');
    if (b) {
      downloadCsv(b.dataset.csv);
      return;
    }
    if (IS_EMBED && e.isTrusted && window.parent && window.parent !== window) {
      const link = e.target.closest('a[href^="#"]');
      if (link) {
        const id = link.getAttribute('href').slice(1);
        const target = id ? document.getElementById(id) : null;
        const canScrollSelf = document.documentElement.scrollHeight > window.innerHeight + 2;
        if (target && !target.hidden && !canScrollSelf) {
          link.focus({ preventScroll: true });
          const top = Math.max(0, Math.round(target.getBoundingClientRect().top + window.scrollY));
          window.parent.postMessage({ type: 'county-data-scroll', top }, '*');
        }
      }
    }
  });

  try {
    if ('serviceWorker' in navigator && navigator.serviceWorker) {
      navigator.serviceWorker.register(`${BASE}sw.js`).catch(() => {});
      navigator.serviceWorker.addEventListener('message', (e) => {
        if (e.data?.type === 'data-updated') load();
      });
    }
  } catch {
    // Restricted sandboxed iframes (without allow-same-origin) throw SecurityError
    // when accessing navigator.serviceWorker; continue loading figures without SW.
  }

  if (IS_EMBED && typeof ResizeObserver === 'function') {
    const box = document.getElementById('embed-root') || document.body;
    if (box) new ResizeObserver(() => scheduleHeightReport()).observe(box);
  }
  if (IS_EMBED && document.fonts && document.fonts.ready) {
    document.fonts.ready.then(() => scheduleHeightReport()).catch(() => {});
  }

  window.addEventListener('beforeprint', () => {
    const footer = document.querySelector('.site-footer');
    if (!footer) return;
    const dateStr = new Date().toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' });
    footer.dataset.printed = cfg.print_source
      ? `Printed ${dateStr} ${cfg.print_source}`
      : `Printed ${dateStr}.`;
  });

  let lastWidth = null;
  function syncChartWidth() {
    lastWidth = document.querySelector('[data-render="history"]')?.clientWidth || 0;
  }
  window.addEventListener('resize', () => {
    const el = document.querySelector('[data-render="history"]');
    const w = el?.clientWidth || 0;
    if (lastWidth === null) { lastWidth = w; return; }
    if (Math.abs(w - lastWidth) < 24) return;
    lastWidth = w;
    clearTimeout(window.__chartTimer);
    window.__chartTimer = setTimeout(() => {
      if (!el) return;
      el.innerHTML = renderHistory() || '';
      wireChart(el, buildSeries(), (s, y) => M(`${s}.unemployment_rate_annual.${y}`));
      scheduleHeightReport();
    }, 150);
  });

  load().then(syncChartWidth);
})();
