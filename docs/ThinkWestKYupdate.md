# ThinkWestKY Update: County Data PWA

Complete documentation for the Fulton & Hickman County data page built for the
Fulton-Hickman Counties Economic Development Partnership (thinkwestky.org).

*Last updated: December 30, 2026*

> **Official version:** this document is kept in the project's GitHub repository at
> **[github.com/mpperrusquia-ui/thinkwestky-data/blob/main/docs/ThinkWestKYupdate.md](https://github.com/mpperrusquia-ui/thinkwestky-data/blob/main/docs/ThinkWestKYupdate.md)**.
> Copies stored elsewhere (such as on a NAS) may be out of date; the GitHub copy is the one that's maintained.

**Quick links**

| | |
|---|---|
| Live app | <https://mpperrusquia-ui.github.io/thinkwestky-data/> |
| Source code | <https://github.com/mpperrusquia-ui/thinkwestky-data> |
| This document on GitHub | <https://github.com/mpperrusquia-ui/thinkwestky-data/blob/main/docs/ThinkWestKYupdate.md> |
| Short handover README | <https://github.com/mpperrusquia-ui/thinkwestky-data#readme> |
| Monthly job runs | <https://github.com/mpperrusquia-ui/thinkwestky-data/actions> |
| Failure alerts (issues) | <https://github.com/mpperrusquia-ui/thinkwestky-data/issues> |
| Current data file | <https://github.com/mpperrusquia-ui/thinkwestky-data/blob/main/data/data.json> |

---

## Contents

1. [Summary](#1-summary)
2. [Current status](#2-current-status)
3. [Where everything lives](#3-where-everything-lives)
4. [What the page shows](#4-what-the-page-shows)
5. [How it works](#5-how-it-works)
6. [Data sources in detail](#6-data-sources-in-detail)
7. [The monthly refresh](#7-the-monthly-refresh)
8. [Validation rules](#8-validation-rules)
9. [data.json format](#9-datajson-format)
10. [The web page and PWA](#10-the-web-page-and-pwa)
11. [Hosting and deployment](#11-hosting-and-deployment)
12. [Repository layout](#12-repository-layout)
13. [Accounts, keys, and secrets](#13-accounts-keys-and-secrets)
14. [Operations runbook](#14-operations-runbook)
15. [Making changes](#15-making-changes)
16. [Regional labor market area (pending)](#16-regional-labor-market-area-pending)
17. [Integrating with thinkwestky.org (on hold)](#17-integrating-with-thinkwestkyorg-on-hold)
18. [Corrections made to the original spec](#18-corrections-made-to-the-original-spec)
19. [Project history](#19-project-history)
20. [Known limitations and open items](#20-known-limitations-and-open-items)
21. [Out of scope for v1](#21-out-of-scope-for-v1)

---

## 1. Summary

thinkwestky.org listed workforce and demographic figures that were typed in by
hand and had fallen years out of date. The workforce table cited November 2021
and the industry chart cited 2013. It also showed a regional "unemployed" count
identical to the "employed" count, a clear data-entry error.

This project replaces hand-typed numbers with a small web app that:

- **pulls the figures from federal agencies automatically** every month (BLS,
  Census Bureau, and NCES),
- **checks every number** before publishing and refuses to publish anything
  that doesn't add up,
- **shows the source and date beside every figure**,
- **works on phones first**, prints cleanly, and lets visitors download any
  table as a spreadsheet (CSV),
- **installs on a phone like an app** and works offline (a Progressive Web App,
  or PWA),
- **costs nothing to run**: no server, no database, no paid services.

---

## 2. Current status

| Item | Status |
|---|---|
| Web app | ✅ Live at <https://mpperrusquia-ui.github.io/thinkwestky-data/> |
| Monthly data refresh | ✅ Running automatically on the 5th. October, November, and December 2026 runs all succeeded |
| Latest data | October 2026 labor figures, 2020–2024 Census estimates, 2024–25 school year |
| Stale or failed figures | None. All 57 figures are fresh |
| Failure alerts | ✅ Working (tested in September; the one issue was resolved and closed) |
| Offline / install as app | ✅ Working on the live site |
| Regional labor market area | ⏸ Built but switched off, waiting on the county list (section 16) |
| thinkwestky.org integration | ⏸ On hold by choice (section 17) |
| Custom address `data.thinkwestky.org` | ⏸ Not set up (part of the integration) |

**Current headline figures (October 2026, preliminary):**

| | Labor force | Unemployment rate | Population (2020–2024) |
|---|---|---|---|
| Fulton County | 2,554 | 5.0% | 6,409 |
| Hickman County | 1,861 | 4.5% | 4,439 |

---

## 3. Where everything lives

| What | Where |
|---|---|
| Live app | <https://mpperrusquia-ui.github.io/thinkwestky-data/> |
| Source code | <https://github.com/mpperrusquia-ui/thinkwestky-data> (public) |
| Monthly job and history | GitHub → repo → **Actions** tab |
| Failure alerts | GitHub → repo → **Issues** tab (label `refresh-failure`) |
| This document | [`docs/ThinkWestKYupdate.md`](https://github.com/mpperrusquia-ui/thinkwestky-data/blob/main/docs/ThinkWestKYupdate.md) in the repo (official copy) |
| Short handover guide | [`README.md`](https://github.com/mpperrusquia-ui/thinkwestky-data#readme) in the repo |

The GitHub account `mpperrusquia-ui` (Marc Perrusquia) owns the code, the
monthly job, the API keys (stored as encrypted secrets), and the hosting.

---

## 4. What the page shows

A single scrolling page with these sections:

1. **Workforce**: labor force and unemployment rate for each county, latest
   month, as large figure cards, plus a table with labor force, employed,
   unemployed, and rate.
2. **Contact banner**: a prominent blue box with the EDP's email and phone,
   placed right after the headline figures.
3. **Unemployment history**: annual average unemployment rate for the last six
   complete years, for Fulton, Hickman, Kentucky, and the U.S., as a line
   chart and a table.
4. **Regional labor market area**: hidden until the county list is confirmed
   (section 16).
5. **Demographics**: population, median age, median household income, per
   capita income, poverty rate, median home value, high school graduate or
   higher, and bachelor's degree or higher, for both counties side by side.
6. **Schools**: enrollment, teachers (full-time equivalent), and students per
   teacher for Fulton County Schools, Fulton Independent Schools, and Hickman
   County Schools.
7. **Contact**: `director@thinkwestky.org`, 270-970-2170, and a link back to
   thinkwestky.org.
8. **Sources footer**: every agency the data comes from, with links and
   citation wording.

**On every table and figure:**

- A **"Source:" line** naming the agency, with a link, and the period covered.
- A yellow **"Not updated"** tag on any figure that couldn't be refreshed and
  is showing the previous value.
- A **Download CSV** button. The CSV has one row per figure with geography,
  measure, value, unit, period, source, source URL, and a stale flag.

**Also:**

- **Print layout**: printing produces a clean handout. Buttons and navigation
  are hidden, and source links print with their full web addresses.
- **Chart**: drawn by hand in SVG (no charting library). Hover or tap for exact
  values. It includes a text description for screen readers, and every value
  is also in the table below it.
- **Accessibility**: real HTML tables with captions and headers, a "skip to
  content" link, visible keyboard focus, and charts with text alternatives.
- **Search engines**: indexing is allowed (`robots.txt` permits crawling), and
  the page has a meta description.
- **No tracking**: no analytics, no cookies, no third-party scripts or fonts
  loaded from other sites.

---

## 5. How it works

```
          5th of each month (GitHub Actions, scheduled)
                           │
   BLS API ──┐             ▼
 Census API ─┼──► scripts/fetch-data.js ──► validation ──► data/data.json
  Urban/NCES ┘          (Node.js)            checks          (committed to git)
                                                                 │
                                                                 ▼
                                        pages.yml publishes the site to GitHub Pages
                                                                 │
                                                                 ▼
                     Visitor's browser loads index.html, which reads data/data.json
```

Key design decisions, all from the original spec:

- **No backend.** The site is plain static files (HTML, CSS, JavaScript, and
  one JSON data file). There's no server program and no database.
- **Data is fetched in the build pipeline, never in the browser.** API keys stay
  in GitHub's encrypted secrets and never reach visitors. If a federal API is
  down, visitors still see last month's data.
- **One data file.** The page reads only `data/data.json`. Every figure in it
  carries its own source, period, and stale flag.
- **No dependencies.** The fetch script uses only Node.js built-ins, and the
  page uses no frameworks or libraries. Total JavaScript is about 21 KB.

---

## 6. Data sources in detail

All IDs and variable codes below were checked against each agency's own API
before being used.

### 6.1 U.S. Bureau of Labor Statistics: Local Area Unemployment Statistics (LAUS)

- **API:** `https://api.bls.gov/publicAPI/v2/timeseries/data/` (version 2, POST,
  registered key required)
- **Citation:** "U.S. Bureau of Labor Statistics, Local Area Unemployment Statistics"
- **Series format (county):** `LAUCN` + 5-digit county FIPS + `00000000` (eight
  zeros) + measure code
- **Measure codes:** `03` unemployment rate, `04` unemployed, `05` employed,
  `06` labor force
- **County FIPS:** Fulton `21075`, Hickman `21105`

| Series ID | Meaning |
|---|---|
| `LAUCN210750000000003` | Fulton County unemployment rate |
| `LAUCN210750000000004` | Fulton County unemployed |
| `LAUCN210750000000005` | Fulton County employed |
| `LAUCN210750000000006` | Fulton County labor force |
| `LAUCN211050000000003` | Hickman County unemployment rate |
| `LAUCN211050000000004` | Hickman County unemployed |
| `LAUCN211050000000005` | Hickman County employed |
| `LAUCN211050000000006` | Hickman County labor force |
| `LAUST210000000000003` | Kentucky unemployment rate (not seasonally adjusted) |
| `LNU04000000` | U.S. unemployment rate (not seasonally adjusted) |

- **Annual averages** are requested with `annualaverage: true`. BLS returns them
  as period `M13` of the monthly series. There is no separate annual series ID.
- **Latest month** is the newest month present for all four measures of a county.
- **History** is the six most recent years with an annual average for all four
  rate series (Fulton, Hickman, Kentucky, U.S.).
- **Timing:** BLS publishes county data for a month about two months later, so
  the page in December shows October. The newest month is marked
  "preliminary"; BLS revises it the next month and the refresh picks that up.
- **Gaps:** BLS publishes "-" for months it didn't collect (October 2025 has
  none because of the federal shutdown). The script skips those.
- All county, state, and U.S. figures are **not seasonally adjusted**, so they
  are comparable with each other.

### 6.2 U.S. Census Bureau: American Community Survey 5-Year Estimates

- **API:** `https://api.census.gov/data/{year}/acs/acs5` (base tables) and
  `.../acs5/subject` (subject tables). A key is now **required**: requests
  without one are redirected to an error page.
- **Geography:** `for=county:075,105&in=state:21`
- **Vintage:** detected automatically. The script reads the Census catalog
  (`https://api.census.gov/data.json`) and uses the newest year available for
  both base and subject tables. It's currently **2024** (covering 2020–2024).
  The 2025 release is expected around December 2026, and the script will switch
  to it automatically.
- **Citation:** "U.S. Census Bureau, American Community Survey 5-Year
  Estimates, 2020–2024" (linked to the readable ACS page at
  `https://www.census.gov/programs-surveys/acs`)

| Figure | Variable (2024) | Notes |
|---|---|---|
| Total population | `B01003_001E` | |
| Median age | `B01002_001E` | |
| Median household income | `B19013_001E` | Inflation-adjusted to the final year |
| Per capita income | `B19301_001E` | Inflation-adjusted to the final year |
| Median value, owner-occupied housing | `B25077_001E` | |
| Persons below poverty level | `B17001_002E` ÷ `B17001_001E` | Calculated as a percent |
| High school graduate or higher (age 25+) | `S1501_C02_014E` | Subject table |
| Bachelor's degree or higher (age 25+) | `S1501_C02_015E` | Subject table |

**Variables are matched by label, not trusted by code.** Census renumbers
subject-table columns between years. On each run the script downloads that
year's `variables.json` and confirms each code still carries the expected label
text. For the two education figures, it searches table S1501 for the exact
label. If any check fails, Census is marked stale and an alert is raised, and
nothing wrong is published.

Census uses large negative numbers (such as -666666666) to mean "no estimate".
The script treats those as failures, never as values.

### 6.3 NCES Common Core of Data, via the Urban Institute Education Data API

- **API:** `https://educationdata.urban.org/api/v1/school-districts/ccd/directory/{year}/?fips=21`
  (free, no key — one request per state and year, then filtered to our three districts)
- NCES has no clean API of its own. The Urban Institute republishes NCES data
  through this API.
- **Districts (NCES IDs):** Fulton County `2102100`, Fulton Independent
  `2102070`, Hickman County `2102790`
- **Year:** the script tries the current year and works backward up to six
  years, using the newest populated year (404 or empty years fall back to the
  year before, subject to the older-period guard). Urban's `year` is the fall
  of the school year (2024 = 2024–25). A configured district missing from a
  populated state reply fails the schools source.
- **Figures:** `enrollment`, `teachers_total_fte` (accepting numeric strings),
  and students per teacher (enrollment ÷ teachers, calculated).
- **User-Agent:** the API blocks requests identifying as Node.js's default
  `node`. The script sends
  `thinkwestky-data-refresh/1.0 (+https://github.com/mpperrusquia-ui/thinkwestky-data)`.
- **Timeouts:** per-request timeout of 60 seconds and a 5-minute total source
  budget (well under the 60-minute job timeout); `3xx`/`4xx` responses (except
  `429`) are not retried.
- **Citation:** "NCES Common Core of Data, via Urban Institute Education Data Portal"

---

## 7. The monthly refresh

**Schedule:** `.github/workflows/refresh.yml`, cron `0 12 5 * *` (12:00 UTC on
the 5th). It can also be started by hand from the Actions tab. GitHub sometimes
delays scheduled runs during busy periods, so a run may land later in the day
or a few days late.

**Steps:**

1. Check out the code and set up Node.js 24 (all workflow actions are pinned to verified Node 24 40-character commit SHAs with least-privilege per-job permissions).
2. Run the unit tests (`npm run test:unit`, no Chrome required). Browser tests (`npm test`) run locally before merging.
3. Run `scripts/fetch-data.js` (invoking `base/core/refresh.js` and the enabled adapters in `base/adapters/`) with `BLS_API_KEY` and `CENSUS_API_KEY` from secrets (API keys are required only for sources enabled in the build's `config.json`).
4. Commit `builds/fulton-hickman/data/data.json` as "Refresh data (YYYY-MM-DD)" and push, rebasing onto `origin/main` with up to 3 retries on push rejection (never force-pushing; fails cleanly on a `data.json` conflict).
5. Scrub API keys from `refresh.log` before exporting a redacted log tail.
6. Call `pages.yml`, which runs `npm run build` (`base/core/build.js`) into `_site/` and publishes the EDP site and `/data/data.json` to GitHub Pages.
7. A separate `alert` job (`needs: [refresh, deploy]`, with `GH_REPO` set so `gh` works without a checkout) opens or updates one GitHub issue labeled `refresh-failure` if either `refresh` or `deploy` (including a failed build) ends in anything other than `success` or `skipped`, or when any source is stale (`code == 2`).

**Script exit codes:**

| Code | Meaning | What happens |
|---|---|---|
| 0 | All sources fresh | `data.json` written with updated `last_checked`; committed; published |
| 1 | Hard failure: keys missing, or nothing valid can be written | **Nothing written**; `alert` job opens issue |
| 2 | Partial: at least one source failed download or sanity checks | Healthy sources written fresh; failing source keeps old values with `stale: true`; `last_checked` updated; committed; `alert` job opens issue |

**Stale handling.** Each figure is tagged with its dataset (`bls`, `census`,
`schools`, `bls_lma`). Sources are fetched and validated independently. If a
source fails to download **or** fails validation (including an older-period
rollback), only that source carries forward its previous values with `stale: true`
while healthy sources still publish. A blank, a zero, or a guess is never written.

**`last_checked` and no-change runs.** Every completed run (`exit 0` or `2`)
updates top-level `last_checked` in `data/data.json`, commits, and publishes —
even when no figures changed (`generated` stays at the time figures last
changed). This also retries a failed publish on the next run. If `last_checked`
(or `generated` when absent) is over 45 days old, the page displays a plain
notice that holds both online and offline.

---

## 8. Validation rules

Implemented in `sanityCheck()` in `scripts/fetch-data.js` and run per dataset
before merging into `data.json`:

- Every value is a finite number with a period, source, and source URL. Blank, whitespace, or `null` is rejected and never coerced to `0`; BLS periods accept only `M01`–`M13`.
- **No period rollbacks:** a published figure is never replaced with an earlier period (compared by period type across BLS months/annual windows, Census ranges, and school years).
- **Domain bounds:** unemployment rates `0–30%`, percentages `0–100%`, population `50–50,000,000`, median age `15–75`, median household income `$10,000–$500,000`, per capita income `$5,000–$300,000`, median home value `$15,000–$5,000,000`, positive school enrollment/teachers, and student-teacher ratio `3–40` matching `enrollment ÷ teachers`.
- **Education invariant:** `pct_bachelors_or_higher <= pct_hs_or_higher`.
- **Labor completeness & consistency:** no `NaN` or missing parts can pass; `employed + unemployed === labor_force`; `employed !== unemployed`; published rate matches `unemployed ÷ labor_force` within count-based rounding bounds.
- **Previous-value drift limits:** labor force ±50%, population ±25%, median age ±15%, incomes/home value ±40%, poverty/education ±15 percentage points, school enrollment/teachers ±50% (allowing Fulton Independent's 29→18 teacher change), school ratio ±75% (allowing 10.1→16.3), annual unemployment revisions ±2 points.
- **One-time overrides (`config/validation-overrides.json`):** empty by default. An entry (`metric`, `period`, exact `value`, `reason`, `expires` YYYY-MM-DD) skips **only** the previous-value drift check before expiry, never range, consistency, or older-period checks.

**Tests:**
- `npm run test:unit`: offline unit and service worker tests (`scripts/fetch-data.test.js`, `scripts/sw.test.js`), no Chrome or API keys needed. Runs before every monthly refresh.
- `npm test`: full suite including real-Chrome CDP tests (`scripts/browser.test.js`, requires locally installed Google Chrome or Chromium, no API keys or external network). Exact-value and browser tests use `scripts/fixtures/data-2026-12-05.json`.

---

## 9. data.json format

```json
{
  "generated": "2026-12-05T19:54:44Z",
  "last_checked": "2027-01-05T18:00:00Z",
  "metrics": {
    "fulton.unemployment_rate": {
      "value": 5.0,
      "unit": "percent",
      "period": "2026-10",
      "source": "U.S. Bureau of Labor Statistics, Local Area Unemployment Statistics",
      "source_url": "https://www.bls.gov/lau/",
      "stale": false,
      "dataset": "bls",
      "series": "LAUCN210750000000003",
      "note": "preliminary"
    }
  }
}
```

| Field | Meaning |
|---|---|
| `value` | The number |
| `unit` | `percent`, `persons`, `dollars`, `years`, `students`, `fte`, or `ratio` |
| `period`, `period_type` | `YYYY-MM` (`month`), `YYYY` (`year`), `YYYY-YYYY` (`year_range`), or `YYYY-YY` (`school_year`). Explicit `period_type` prevents misformatting school years as months. |
| `source`, `source_url` | Citation text and link shown on the page |
| `stale` | `true` if this value couldn't be refreshed on the last run |
| `dataset` | Which fetch it belongs to (`bls`, `census`, `schools`, `bls_lma`) |
| `series` | The exact upstream series ID or variable code, for traceability |
| `note` | Optional, e.g. `preliminary`, or the county list for the regional area |

**Metric names (57 total):**

- `fulton.*` / `hickman.*`: `labor_force`, `employed`, `unemployed`,
  `unemployment_rate`, `population`, `median_age`, `median_household_income`,
  `per_capita_income`, `poverty_rate`, `median_home_value`,
  `pct_hs_or_higher`, `pct_bachelors_or_higher`
- `{fulton|hickman|kentucky|us}.unemployment_rate_annual.{YYYY}`: six years each
- `schools.{fulton_county|fulton_independent|hickman_county}.{enrollment|teachers_fte|student_teacher_ratio}`
- `lma.{labor_force|unemployed|unemployment_rate}`: only when the regional
  area is enabled

---

## 10. The web page and PWA

**Files:** `index.html` (structure), `assets/css/style.css` (screen and print
styles), `assets/js/app.js` (rendering, CSV export, chart).

**Rendering.** `app.js` fetches `data/data.json` and builds each section. A
section with no data shows a polite "not available yet" message instead of
breaking. The chart is redrawn at the screen's real width so its labels stay
readable on phones, and again when the phone rotates.

**Branding & accessibility.** EDP navy `#1a428a`, darker red `#c8202b` for the
"Contact us" button (meeting WCAG AA contrast) with `#f5333f` retained for
decorative accents, white keyboard focus outlines on the navy banner, 44 px
minimum touch targets, the EDP logo (copied from thinkwestky.org), and the
Montserrat font for headings. The font is stored in the project rather than
loaded from Google; its license is in `assets/fonts/OFL.txt`.

**Security & embedding.** `index.html` declares a Content Security Policy
without `unsafe-inline` (tooltip colors are set through DOM style properties,
HTML/SVG strings are escaped, and only `https:` source links are rendered). It
omits `frame-ancestors` so the page can be embedded in an iframe on another
site. CSV exports neutralize spreadsheet formula prefixes while preserving real
negative numbers.

**Chart colors** (checked for color-blind separation and contrast): Fulton
`#2f5fb3` (blue), Hickman `#e0303c` (red), Kentucky `#16998a` (teal), U.S.
`#c27c0e` (gold, dashed).

**What makes it a PWA:**

| Piece | File | Role |
|---|---|---|
| Web app manifest | `manifest.webmanifest` | Name, icons (192, 512, maskable 512), full-screen display, navy theme color |
| Service worker | `sw.js` | Caches the page so it works offline |
| Icons | `assets/icons/` | Navy tile with the EDP hexagon mark, generated by `scripts/make-icons.js` |

**Service worker caching:**

- **App shell** (HTML, CSS, JS, `site-config.json`, logo, font, icons): *cache-first* under
  O2-safe delimiter-separated cache names (`<id>::<scope>::shell::<hash>`, `<id>::<scope>::data`)
  so similar paths such as `/a/` and `/a-test/` never collide. Pre-caching bypasses the browser
  HTTP cache (`cache: 'reload'`) on install.
- **Automatic version hashing:** `npm run build` computes a deterministic SHA-256 version hash
  over all published shell files and build configuration (excluding `data.json`) and writes it
  into `_site/sw.js`. Returning `v3` visitors upgrade cleanly and old legacy caches for the exact
  scope are removed by exact name.
- **data.json**: *stale-while-revalidate* (seeded on install so offline works
  after a single visit). Shown instantly from the cache, checked for a newer
  copy in the background; empty or non-JSON responses (such as captive portals)
  are rejected so the last good copy is kept. If a newer copy arrives, the open
  page re-renders automatically.
- No push notifications, and no "install this app" prompts.

**Installing on a phone:**

- **iPhone:** open the link in Safari → Share → **Add to Home Screen**
- **Android:** open it in Chrome → ⋮ menu → **Install app**

---

## 11. Hosting and deployment

- **Host:** GitHub Pages (free), with source set to **GitHub Actions**.
- **Workflow:** `.github/workflows/pages.yml`. Runs on every push to `main`,
  on demand, and when called by `refresh.yml`.
- **Only public files are published:** `index.html`, `manifest.webmanifest`,
  `sw.js`, `robots.txt`, `assets/`, and `data/data.json`. Scripts, fixtures,
  config, `data/sites.json`, tests, and the README aren't on the live site.
- **Address:** `https://mpperrusquia-ui.github.io/thinkwestky-data/`. The part
  after `.io/` is **case-sensitive**. Typing it with capitals, without `-ui`, or
  with only the domain gives a 404. Share the link rather than having people
  type it.
- **Bandwidth:** GitHub Pages allows about 100 GB a month, far more than this
  site needs.

**Why GitHub Pages rather than Cloudflare Pages** (which the spec named first):
it keeps the code, the monthly job, and the hosting under one account, needs no
second account, and the spec lists it as acceptable. Self-hosting was
considered and rejected: it would mean running a server around the clock, which
contradicts the spec's no-server, free-hosting, low-maintenance requirements.

---

## 12. Repository layout

```
thinkwestky-data/
├── base/
│   ├── core/                      Unbranded config validator, HTTP/redaction, validation, merge, refresh, site builder
│   ├── adapters/                  bls-laus.js, census-acs.js (5-digit FIPS, grouped by state), ccd-schools.js
│   └── web/                       Unbranded template.html, app.js, style.css, sw.js template, robots.txt
├── builds/
│   ├── fulton-hickman/            EDP build: config.json, assets/ (logo, Montserrat + OFL, icons),
│   │                              data/data.json (GENERATED), data/sites.json, labor-market-area.json,
│   │                              validation-overrides.json, make-icons.js
│   └── sample/                    Unbranded sample build with fictional places/figures (tests only; never published)
├── scripts/
│   ├── fetch-data.js              CLI wrapper for refreshing a build's data/data.json
│   ├── build-site.js              CLI wrapper for assembling _site/
│   ├── fetch-data.test.js         Offline unit, adapter, config, and workflow tests
│   ├── sw.test.js                 Offline SW, builder, O2, auto-hash, and brand-leak tests
│   ├── browser.test.js            Real-Chrome CDP browser tests (no keys/network)
│   └── fixtures/
│       └── data-2026-12-05.json   Recorded snapshot used by exact-value & browser tests
├── docs/ThinkWestKYupdate.md      This full documentation
├── package.json                   npm scripts: build, refresh, test, test:unit, test:browser, serve (no dependencies)
├── README.md                      Short handover guide
├── .env.example                   Template for local API keys
├── .gitignore                     Keeps .env and _site/ out of git
└── .github/workflows/
    ├── refresh.yml                Monthly job (Node 24): test → fetch → commit → publish → alert
    └── pages.yml                  Builds _site/ via npm run build and publishes to GitHub Pages
```

---

## 13. Accounts, keys, and secrets

| What | Where | Holder | Notes |
|---|---|---|---|
| Code, monthly job, hosting | GitHub `mpperrusquia-ui/thinkwestky-data` | Marc Perrusquia (`mpperrusquia-ui`) | Public repository |
| BLS API key | Registered at data.bls.gov/registrationEngine | Registering email | GitHub secret `BLS_API_KEY`. Free, 500 requests/day |
| Census API key | Registered at api.census.gov/data/key_signup.html | Registering email | GitHub secret `CENSUS_API_KEY`. Free; must be activated by email link |
| Domain thinkwestky.org | GoDaddy (DNS at `ns17/ns18.domaincontrol.com`) | EDP | Needed only for the custom address |

- **Keys never appear in the code or on the site.** In GitHub they're
  encrypted repository secrets. For local runs they go in a `.env` file, which
  git ignores.
- If either key is missing, the script stops with a clear message. It never
  falls back to unregistered requests and never prompts for a key.
- **Annual BLS key renewal:** BLS FAQ states registration must be renewed at
  least annually. Set a yearly reminder to re-register and update `BLS_API_KEY`
  (section 14.3). Both keys are read-only keys for public data, so a leaked
  key's worst case is someone using up the daily request limit.

---

## 14. Operations runbook

### 14.1 Run the refresh by hand

GitHub → repo → **Actions** → **Refresh data** → **Run workflow**. Or in Terminal:

```bash
gh workflow run refresh.yml -R mpperrusquia-ui/thinkwestky-data
```

### 14.2 Republish the site without new data

**Actions** → **Deploy site** → **Run workflow**, or:

```bash
gh workflow run pages.yml -R mpperrusquia-ui/thinkwestky-data
```

### 14.3 Rotate an API key

1. Register for a new key (links in section 13). It arrives by email; for
   Census, click the activation link.
2. Optionally test a Census key in a browser:
   `https://api.census.gov/data/2024/acs/acs5?get=NAME&for=county:075&in=state:21&key=YOURKEY`.
   A working key returns a short list mentioning "Fulton County, Kentucky".
3. In Terminal, run one of these and paste the key when prompted (the input
   is hidden):
   ```bash
   gh secret set BLS_API_KEY -R mpperrusquia-ui/thinkwestky-data
   ```
   ```bash
   gh secret set CENSUS_API_KEY -R mpperrusquia-ui/thinkwestky-data
   ```
4. Run the refresh by hand (14.1) to confirm it works.

### 14.4 When the refresh fails

An issue titled **Data refresh failed** appears in the repo's Issues tab, and
GitHub emails repo watchers. The issue links to the run log.

| Symptom in the log | Likely cause | Fix |
|---|---|---|
| `BLS_API_KEY ... not set` | Secret missing or renamed | Re-add the secret (14.3) |
| `BLS: REQUEST_NOT_PROCESSED` / daily threshold | Key expired or over quota | Re-register; re-run the next day |
| `redirected to .../missing_key.html` or `invalid_key.html` | Census key missing, not activated, or mistyped | Activate, test (14.3 step 2), re-set |
| `Census: ... no longer means ...` or `expected one S1501 variable` | Census renumbered or relabeled a variable in a new year | Look up the new code in `https://api.census.gov/data/<year>/acs/acs5/variables.json` (or `/subject/variables.json`) and update `CENSUS_VARS` in `scripts/fetch-data.js` |
| `Series does not exist` | BLS changed a series ID (rare) | Check at data.bls.gov |
| `Schools: ... HTTP 403` | Urban API blocking the request | Check the User-Agent is still set (section 6.3) |
| `Schools: ...` timeouts | Urban API slow or down | Re-run later. If the API is retired, see 20 |
| `Sanity check failed` | A number looked wrong | Read the listed problem. Don't loosen the check without knowing why it tripped |

After fixing: run the refresh by hand, confirm it succeeds, and close the issue.

**Stale is acceptable; wrong is not.** A source that fails shows last month's
figure with a "Not updated" tag. A figure that fails a check is never published.

### 14.5 Run it on your own computer

```bash
cd ~/thinkwestky-data
npm test                 # full suite (unit + Chrome browser tests; no keys)
npm run test:unit        # unit and SW tests without Chrome
npm run test:browser     # Chrome CDP browser tests only
cp .env.example .env     # then put both keys in .env
npm run refresh          # rewrites data/data.json
npm run serve            # http://localhost:8080
```

Needs Node.js 20 or newer, plus Google Chrome or Chromium for `npm test` / `npm run test:browser`. There's nothing to install (no dependencies).

---

## 15. Making changes

### Add or change a figure

1. **Fetch it:** add the series ID or variable in `scripts/fetch-data.js`.
   - BLS county series: `LAUCN` + FIPS + `00000000` + measure code.
   - Census: add an entry to `CENSUS_VARS` with the code **and the exact label
     text** from `variables.json`.
2. **Show it:** add a row in the matching `render…` function in
   `assets/js/app.js`. Rows look like `['metric_name', 'Label on page']`.
3. Run `npm test`, then a refresh.
4. **Bump `VERSION` in `sw.js`** if you changed HTML, CSS, or JS.
5. Commit and push. The site republishes automatically.

### Change contact details or wording

Edit `index.html` (the contact section and the blue contact banner), bump
`VERSION` in `sw.js`, then commit and push.

### Regenerate icons

```bash
node scripts/make-icons.js
```

### Change chart colors

Edit `SERIES` in `assets/js/app.js`. Keep the four colors clearly distinct and
keep the U.S. line dashed, so the lines can be told apart without color.

---

## 16. Regional labor market area (pending)

The old site cited a "Local Workforce Area" of Fulton, Hickman, and five
bordering Kentucky and Tennessee counties, but never named the five. The spec
forbids guessing: a regional figure built on the wrong counties is the kind of
error this project exists to prevent.

**What's built:** the code sums labor force and unemployed across the listed
counties and calculates the rate from those totals, never by averaging county
rates. It's tested and waiting.

**To switch it on,** once the West Kentucky Workforce Board confirms the list:

1. Edit `config/labor-market-area.json`:
   ```json
   {
     "confirmed": true,
     "confirmed_by": "Name, West Kentucky Workforce Board",
     "confirmed_on": "YYYY-MM-DD",
     "counties": [
       { "name": "Fulton County", "state": "KY", "fips": "21075" },
       { "name": "Hickman County", "state": "KY", "fips": "21105" }
     ]
   }
   ```
   List all seven counties with their 5-digit FIPS codes.
2. Commit, push, and run the refresh. The section and its menu link appear
   automatically.

---

## 17. Integrating with thinkwestky.org (on hold)

Deliberately postponed so the PWA could be finished first. Nothing on
thinkwestky.org or its DNS has been changed.

**Option 1 (recommended): its own address, `data.thinkwestky.org`.** This
works the same way the EDP's Sites map links out to
`thinkwestky.giswebtechguru.com`.

1. In GoDaddy (My Products → thinkwestky.org → DNS → Add record), add a
   **CNAME** record with name `data` and value `mpperrusquia-ui.github.io`.
2. In GitHub (repo → Settings → Pages → Custom domain), enter
   `data.thinkwestky.org`, save, and tick **Enforce HTTPS** once the
   certificate is issued (usually within an hour). **Do this only after the
   DNS record exists**, or the current github.io address stops working.
3. Recommended: verify the domain (GitHub profile → Settings → Pages → Add a
   domain → `thinkwestky.org`). It gives you a TXT record to add in GoDaddy,
   which stops anyone else from claiming the address on GitHub.
4. Add a "County Data" menu link on the WordPress site (YOOtheme menu)
   pointing to `https://data.thinkwestky.org`.

**Option 2: menu link only.** Point a menu link at the current github.io
address. It can be done in minutes, but the address is long and not branded.

**Option 3 (not recommended): embedding in an iframe.** The site's YOOtheme
theme handles iframes poorly on phones, which undercuts the main purpose.

A plain-language summary and integration explanation for the EDP was drafted
in September 2026.

---

## 18. Corrections made to the original spec

The spec required checking every ID and code against the agencies' APIs. These
mismatches turned up and were corrected:

| Spec said | Reality | Resolution |
|---|---|---|
| Kentucky annual average series `LAUST210000000000003A` | Doesn't exist (BLS: "Series does not exist") | Use `LAUST210000000000003` with `annualaverage: true`; annual values are period `M13` |
| County series = FIPS + `0000000` (7 zeros) + measure | IDs use **8 zeros**, as in the spec's own table | Formula corrected |
| `S1501_C02_014E` = bachelor's or higher | In 2024 it's **high school or higher**. Bachelor's is `S1501_C02_015E` | Education variables now matched by label |
| `S1501_C02_009E` = high school or higher | It's high school graduate **only** | Not used; `S1501_C02_014E` used instead |
| Census key optional | Now **required** for data requests | Key registered and stored as a secret |
| U.S. comparison rate (no ID given) | | `LNU04000000`, not seasonally adjusted, to match county data |
| Deploy to Cloudflare Pages | | Moved to GitHub Pages at the owner's request (section 11) |

Other discoveries:

- BLS has no October 2025 county data (federal shutdown). The script skips gaps.
- The Urban Institute API blocks Node.js's default User-Agent. Fixed with a
  descriptive one.
- The Urban Institute API was confirmed to carry all three districts with
  current years, so schools are automated rather than maintained by hand.

---

## 19. Project history

| Date (2026) | Event |
|---|---|
| Sep 25 | Built from the spec. API IDs and codes verified; spec errors found and fixed. Initial commit |
| Sep 25 | Browser check: fixed a chart crash and the phone layout (tables, chart text, source lines) |
| Sep 25 | Repo published on GitHub (`mpperrusquia-ui`, public). Keys added as secrets |
| Sep 25 | First automated runs. BLS OK; schools failed (User-Agent blocked, fixed); Census key invalid |
| Sep 26 | Census key re-set. All sources fetched; failure issue closed |
| Sep 27 | Font license added |
| Sep 28 | Moved hosting to GitHub Pages; site live. Offline mode confirmed on the live site |
| Sep 28 | thinkwestky.org integration put on hold; summary email drafted for the EDP |
| Oct–Dec | Monthly scheduled refreshes succeeded and republished the site automatically |
| Dec 26 | This document written |

**Commits on `main` (newest first):** monthly "Refresh data" commits (Dec 5,
Nov 5, Oct), "Host on GitHub Pages", "Include SIL Open Font License…",
"Send a descriptive User-Agent…", "README: record GitHub account…", "Fix chart
crash and mobile layout…", "Add Fulton & Hickman County data page (PWA)".

---

## 20. Known limitations and open items

- **Regional labor market area** waits on the county list from the West
  Kentucky Workforce Board (section 16).
- **Custom domain and website link** are on hold (section 17).
- **Single maintainer.** The repo is on Marc's personal GitHub account. If
  someone else needs to help, invite them as a collaborator (repo → Settings →
  Collaborators).
- **Upstream dependency risk.** If the Urban Institute retires its API, school
  figures go stale (still shown, marked "Not updated") and an issue opens. The
  fallback is a hand-maintained JSON file with an `as_of` date for the three
  districts.
- **Census renumbering.** Each December's new release may relabel variables.
  The label checks catch it and raise an alert; the fix is one line per
  variable (14.4).
- **Scheduled-run timing.** GitHub can delay cron runs, sometimes by days.
- **`sites.json`** exists but is empty and not displayed. It's reserved for the
  site profile phase.
- **Optional enhancements discussed:** more app-like phone navigation (bottom
  tabs, an offline/old-data notice, a share button), a distinct app name and
  icon, Kentucky comparisons on more figures, more trend charts, and a
  catch-all redirect for mistyped github.io addresses.

---

## 21. Out of scope for v1

Per the spec: the site profile PDF generator (planned as the next phase, built
on this data), drive-time labor shed maps, incentive calculators (Kentucky
incentives are negotiated case by case), and any write access to the
WordPress site.
