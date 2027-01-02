# Fulton & Hickman County Data Page

A one-page website that shows current workforce and community figures for
Fulton County and Hickman County, Kentucky. It is run by the Fulton-Hickman
Counties Economic Development Partnership (EDP) and linked from
[thinkwestky.org](https://thinkwestky.org/).

It exists because hand-typed figures on the main site went years out of date.
Here, a scheduled job pulls the numbers from federal sources once a month,
checks them, and saves them. Nobody retypes anything. Every figure on the page
shows where it came from and what period it covers.

It can be installed as an app on a phone ("Add to Home Screen") and works offline.

- **Live URL:** <https://mpperrusquia-ui.github.io/thinkwestky-data/> (moves to `https://data.thinkwestky.org` once DNS is set up)
- **Hosting:** GitHub Pages (free), published automatically from this repository
- **Cost:** $0. No server, no database, no paid services.
- **Full documentation:** [docs/ThinkWestKYupdate.md](docs/ThinkWestKYupdate.md) covers data sources, validation rules, the data format, operations, and project history in detail. This README is the short handover guide.

---

## Accounts and access

The code, the monthly job, and the hosting all live on the GitHub account
`mpperrusquia-ui`, which maintains the project. API keys are registered to an
email address; an EDP address such as `director@thinkwestky.org` keeps them
recoverable.

| What | Where | Account holder | Notes |
|---|---|---|---|
| Code, monthly job, hosting | GitHub, [`github.com/mpperrusquia-ui/thinkwestky-data`](https://github.com/mpperrusquia-ui/thinkwestky-data) | `mpperrusquia-ui` | Holds the code, the refresh schedule, the API keys (as secrets), and the GitHub Pages site |
| DNS for `data.thinkwestky.org` | Wherever thinkwestky.org's DNS is managed | _fill in_ | One CNAME record: `data` → `mpperrusquia-ui.github.io` |
| BLS API key | [data.bls.gov/registrationEngine](https://data.bls.gov/registrationEngine/) | _fill in_ | Free. Key is emailed to the registering address |
| Census API key | [api.census.gov/data/key_signup.html](https://api.census.gov/data/key_signup.html) | _fill in_ | Free. Key is emailed to the registering address |

To get access: the repo owner (`mpperrusquia-ui`) invites you as a collaborator
(repo → Settings → Collaborators).

---

## How it works

```
                  5th of each month (GitHub Actions)
BLS, Census,  ──► scripts/fetch-data.js ──► checks ──► builds/fulton-hickman/data/data.json ──► commit
Urban/NCES           (base/core + adapters)                                                          │
                                                                                                     ▼
                                               pages.yml runs `npm run build` (base/web + build) ─► _site/ ─► GitHub Pages
                                                                                                     │
                                                                                                     ▼
                                                                     index.html reads /data/data.json in the browser
```

- The project separates an **unbranded reusable base** (`base/`) from **per-site builds** (`builds/`).
- The browser only ever reads `data/data.json` and `assets/site-config.json`. API keys never reach the browser.
- If a federal API is down, the page keeps working with last month's file.

### Files

| Path | What it is |
|---|---|
| `base/core/` | Config loader/validator, HTTP + redaction, validation (`period_type`, bounds, drift, overrides), merging, refresh orchestrator, and static site builder (`_site/`) |
| `base/adapters/` | Modular source adapters: `bls-laus.js`, `bls-qcew.js`, `census-lodes.js`, `census-popest.js`, `census-acs.js`, and `ccd-schools.js` (5-digit FIPS, grouped by state) |
| `base/web/` | Unbranded page template, embed template and loader (`embed/v1/`), renderer (`app.js`), neutral default styles (`style.css`), O2-safe auto-hashed service worker template (`sw.js`), and `robots.txt` |
| `builds/fulton-hickman/` | The EDP build: `config.json`, `assets/` (logo, Montserrat font + OFL license, icons), `data/data.json` (**generated — don't edit by hand**), `data/sites.json` (reserved), `labor-market-area.json`, `validation-overrides.json`, `make-icons.js` |
| `builds/sample/` | Unbranded sample build with fictional counties and synthetic data for testing only (never published) |
| `scripts/fetch-data.js`, `build-site.js` | CLI entry points for refreshing data and assembling `_site/` (defaults to `builds/fulton-hickman`; override with `--build <dir>`) |
| `scripts/fetch-data.test.js`, `sw.test.js` | Unit, adapter, config, builder, brand-leak, and service worker tests (`npm run test:unit`, no Chrome or keys needed) |
| `scripts/browser.test.js` | Real-browser tests (`npm run test:browser`, requires Google Chrome, no keys) |
| `scripts/fixtures/data-2026-12-05.json` | Recorded December 2026 snapshot used by exact-value and browser tests |
| `.github/workflows/refresh.yml` | Monthly schedule (Node 24 actions pinned to verified SHAs): unit tests, fetch, rebase-push, build/publish, and separate alert job |
| `.github/workflows/pages.yml` | Runs `npm run build` into `_site/` and publishes only the EDP site and `/data/data.json` to GitHub Pages |
| `docs/ThinkWestKYupdate.md` | Full project documentation |
| `docs/EMBED.md` | Guide for embedding the tool on another website (snippets, WordPress, CSP) |
| `docs/ADDING-A-SOURCE.md` | Developer guide for adding an optional data source adapter to `base/` |
| `docs/NEW-BUILD.md` | Step-by-step guide for creating and publishing a new county data site from scratch |
| `docs/UPDATING-THE-BASE.md` | How a site updates its pinned `BASE_VERSION` hash, tests it, and rolls back |

---

## What's automated and what isn't

| Figure | Source | Updated |
|---|---|---|
| Labor force, employed, unemployed, unemployment rate (county, latest month) | BLS Local Area Unemployment Statistics | Automatically, monthly |
| Unemployment rate annual averages (county, Kentucky, U.S.) | BLS LAUS | Automatically, monthly |
| Workplace jobs, employers, weekly pay, and private industries | BLS Quarterly Census of Employment and Wages (QCEW, no key) | Automatically, quarterly |
| Workplace commuting (resident vs. outside workers, top home counties) | Census LEHD LODES 8 (no key) | Automatically, yearly (skips download when current) |
| Annual July 1 population estimates, births, deaths, and net migration | Census Population Estimates Program (no key) | Automatically, yearly (replaces all years atomically) |
| Population (5-year ACS average), age, income, poverty, home value, education | Census American Community Survey 5-year | Automatically; the data itself changes once a year (December) |
| School enrollment and teachers | NCES Common Core of Data, via the Urban Institute | Automatically; the data changes about once a year |
| Regional labor market area | BLS LAUS | **Not shown yet.** Waiting on the county list (below) |
| Contact details, branding, wording, counties, sections | `builds/fulton-hickman/config.json` | By hand (rebuilt via `npm run build`) |
| Industrial sites | `builds/fulton-hickman/data/sites.json` | By hand (not yet displayed) |

BLS publishes county figures for a given month about two months later, so the
page in September shows July. The newest month is labeled "preliminary" and
BLS revises it the following month. The refresh picks up the revision automatically.

---

## The monthly refresh

Runs at 12:00 UTC on the 5th of each month. You can also run it any time:
GitHub → **Actions** → **Refresh data** → **Run workflow**.

What it does:

1. Runs the unit tests (`npm run test:unit`, no Chrome required).
2. Fetches and validates **each source independently** (`bls`, `census`, `schools`, and `bls_lma` when enabled).
3. If a source fails to download **or** fails its sanity checks, **only that source** keeps its previous values marked `stale: true` (shown with a yellow **Not updated** tag). Healthy sources still publish and the script exits `2`. It exits `1` (writing nothing) only for a missing API key or when no valid metrics can be written.
4. Checks the numbers before accepting each source:
   - values are finite with full provenance; blank, whitespace, or `null` never becomes `0`
   - never replaces a published figure with an older period (across BLS, Census, and schools)
   - unemployment rates are 0–30%; published rate matches `unemployed ÷ labor_force` within count-rounding bounds; `employed + unemployed === labor_force`; `employed !== unemployed`
   - Census domain bounds, `pct_bachelors_or_higher <= pct_hs_or_higher`, and school bounds/ratio consistency
   - previous-value change limits across BLS, Census, and schools (overrideable once via `config/validation-overrides.json`)
5. Writes top-level `last_checked` on every completed run (`exit 0` or `2`), while keeping `generated` for when figures actually changed. Rebases onto `origin/main` before pushing (up to 3 retries, never force-pushing; fails cleanly on a `data.json` conflict) and triggers `pages.yml`.
6. A separate `alert` job opens or updates one GitHub issue labeled `refresh-failure` whenever either `refresh` or `deploy` ends in anything other than `success` or `skipped` (including timeouts/cancellations), or when any source is stale (`code == 2`), using a redacted log tail.
7. If `last_checked` (or `generated` when absent) is over 45 days old, the page shows a plain notice so visitors know the data may be out of date (online or offline).

### Validation overrides (`builds/fulton-hickman/validation-overrides.json`)

If a legitimate real-world jump trips a previous-value comparison check, add a dated one-time entry to `builds/fulton-hickman/validation-overrides.json` (empty by default):

```json
{
  "overrides": [
    {
      "metric": "fulton.population",
      "period": "2021-2025",
      "value": 9000,
      "reason": "Confirmed boundary change",
      "expires": "2027-06-01"
    }
  ]
}
```

An override skips **only** the previous-value comparison check for that exact `metric`, `period`, and `value` before `expires` (YYYY-MM-DD). It never bypasses range, consistency, or older-period checks.

**Correcting a county FIPS code:** If you fix a mistyped 5-digit `fips` code in `config.json` while keeping the same county `key`, the old and new county's figures will differ sharply. On the next refresh, the previous-value check will safely hold those sources as stale and open an alert issue rather than silently swapping counties. To complete the correction, either add dated entries in `validation-overrides.json` for the expected new figures, or change the county's `key` (or start a fresh `data.json` for that build) so the corrected county is treated as new.

### When the refresh fails

You'll see an open issue titled **Data refresh failed** in the repo's Issues
tab. GitHub also emails repo watchers. The issue links to the run log.

| Symptom in the log | Likely cause | Fix |
|---|---|---|
| `BLS_API_KEY ... not set` | Secret missing or renamed | Add the secret (see "Rotating a key") |
| `BLS: REQUEST_NOT_PROCESSED` / daily threshold | Key expired or over quota | Re-register the key; re-run tomorrow |
| `redirected to .../missing_key.html` | Census key missing or invalid | Replace the Census key |
| `Census: ... no longer means ...` or `expected one S1501 variable` | Census renumbered or relabeled a variable in a new vintage | Update the matching entry in `CENSUS_VARS` in `scripts/fetch-data.js`. Look up the new code in `https://api.census.gov/data/<year>/acs/acs5/variables.json` (or `/subject/variables.json`) |
| `Series does not exist` | BLS changed a series ID (rare) | Check the ID at [data.bls.gov](https://data.bls.gov/dataQuery/find) |
| `Schools: ...` or timeouts on `educationdata.urban.org` | The Urban Institute API is slow or down | Usually fine on re-run. If the API is retired, see "If the schools API goes away" |
| `FAILED <source> validation: ...` | A number failed a sanity or period check | Read the listed problem; healthy sources still published and only the failing source went stale. If a large change is legitimate, add a dated entry in `config/validation-overrides.json` rather than loosening limits |

Once the fix is in, run the workflow manually and close the issue.

A stale value is fine. A wrong value is not. That's why the checks fail the
run instead of publishing something that looks plausible.

---

## Rotating an API key

**Annual BLS renewal:** BLS requires API key registrations to be renewed at least once a year. Set an annual reminder to re-register and update `BLS_API_KEY`.

1. Register for a new key (links in the accounts table). The key arrives by email.
2. GitHub → repo → **Settings** → **Secrets and variables** → **Actions**.
3. Edit `BLS_API_KEY` or `CENSUS_API_KEY` and paste the new value.
4. **Actions** → **Refresh data** → **Run workflow** to confirm it works.

Keys are never stored in the code. For running locally, copy `.env.example` to
`.env` and fill it in. `.env` is excluded from git.

---

## Changing the page

### Add or change a figure or build setting

1. **Counties, comparisons, school districts, colors, wording, header, or sections:** edit `builds/fulton-hickman/config.json` (bad configs are rejected with field-specific messages before fetching or building; source credits, dates, and stale marks can never be hidden).
2. **New upstream series/variables:** add them in `base/adapters/` (`bls-laus.js`, `census-acs.js`, or `ccd-schools.js`) and render them in `base/web/app.js`. Every figure carries an explicit `period_type` (`month`, `year`, `year_range`, or `school_year`).
3. Run `npm test`, then `npm run build` (or `npm run refresh` locally with `.env`).
4. **Service worker version is automatic:** `npm run build` hashes all published shell files and build configuration (excluding `data.json`) into `_site/sw.js`, so returning visitors upgrade automatically without manual version bumps.

Each value in `data.json` looks like this. Every number carries its own source and `period_type`:

```json
"fulton.unemployment_rate": {
  "value": 6.0,
  "unit": "percent",
  "period": "2026-07",
  "period_type": "month",
  "source": "U.S. Bureau of Labor Statistics, Local Area Unemployment Statistics",
  "source_url": "https://www.bls.gov/lau/",
  "stale": false,
  "dataset": "bls",
  "series": "LAUCN210750000000003",
  "note": "preliminary"
}
```

### Contact details

Edit `contact` and `cta` in `builds/fulton-hickman/config.json`.

### Chart colors

Series colors (`theme.chart_colors` in `builds/fulton-hickman/config.json`) were
checked for color-blind separation and contrast. If you change them, keep the
four clearly distinct and keep the U.S. line dashed.

---

## Regional labor market area (not live yet)

The old site cited a "Local Workforce Area" of Fulton, Hickman, and five
bordering Kentucky and Tennessee counties, but never named the five. We won't
guess, because a regional total built on the wrong counties is exactly the error
this project exists to prevent.

To turn it on, once the **West Kentucky Workforce Board** confirms the list:

1. Edit `builds/fulton-hickman/labor-market-area.json`:
   ```json
   {
     "confirmed": true,
     "confirmed_by": "Name, West Kentucky Workforce Board",
     "confirmed_on": "2026-10-15",
     "counties": [
       { "name": "Fulton County", "state": "KY", "fips": "21075" },
       { "name": "Hickman County", "state": "KY", "fips": "21105" }
     ]
   }
   ```
   (Add all seven counties. FIPS codes are listed at census.gov.)
2. Run the refresh. The section appears automatically. Labor force and
   unemployed are summed across the counties, and the rate is calculated from
   those totals, not by averaging county rates.

---

## If the schools API goes away

School figures come from the Urban Institute's free Education Data API, which
repackages federal NCES data. If it's retired, the refresh keeps the last values
(marked stale) and opens an issue. The fallback is to maintain the three
districts by hand in a JSON file with an explicit `as_of` date. NCES district
IDs: Fulton County `2102100`, Fulton Independent `2102070`, Hickman County `2102790`.

---

## Deployment

### GitHub Pages

The site is built and published by `.github/workflows/pages.yml` (repo → Settings →
Pages → Source: **GitHub Actions**). It runs `npm run build` into `_site/` on every
push to `main` and when called by `refresh.yml`. If the build fails, nothing is
published and the alert job opens an issue. Only the built EDP site and `/data/data.json`
are published (`builds/sample/`, `data/sites.json`, `base/`, `scripts/`, and tests are not).

To redeploy by hand: **Actions → Deploy site → Run workflow**.

### Custom domain (`data.thinkwestky.org`)

1. At thinkwestky.org's DNS provider, add a **CNAME** record: name `data`,
   value `mpperrusquia-ui.github.io`.
2. Repo → **Settings → Pages → Custom domain**: enter `data.thinkwestky.org`,
   save, and tick **Enforce HTTPS** once GitHub has issued the certificate
   (usually within an hour).
3. Recommended: verify the domain under your GitHub profile → Settings →
   Pages, so no one else can claim `data.thinkwestky.org` on GitHub.
4. Add a menu link on thinkwestky.org (YOOtheme menu) pointing to the new address.
   Don't embed it in an iframe; iframes behave poorly on phones.

### Run it locally

```
npm test                 # full suite (unit + real Chrome browser tests; needs Chrome, no keys)
npm run test:unit        # unit, builder, brand-leak, and SW tests only (no Chrome, no keys)
npm run test:browser     # real Chrome browser tests only (set CHROME_PATH if needed)
npm run build            # builds builds/fulton-hickman into _site/
cp .env.example .env     # then paste in keys for enabled sources
npm run refresh          # rewrites builds/fulton-hickman/data/data.json
npm run serve            # builds _site/ and serves http://localhost:8080
```

Node 20 or newer. No `npm install` needed; there are no dependencies. Browser tests drive locally installed Google Chrome or Chromium over CDP.

---

## Out of scope (v1)

Site profile PDF generator (planned next, built on this data), drive-time labor
shed maps, incentive calculators, and any changes to the WordPress site.
