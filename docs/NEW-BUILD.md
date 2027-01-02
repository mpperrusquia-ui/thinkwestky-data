# Starting a New County Data Site

This guide walks you from an empty folder to a live, automatically updating
county data website on GitHub Pages. It is written for someone who is careful
with files and instructions and does not need to be a programmer.

Every site has **its own repository** holding only its configuration, assets,
data, and workflows. It **never copies the base code** — instead, a single file
(`BASE_VERSION`) pins one exact commit of the public base repository
(`mpperrusquia-ui/thinkwestky-data`).

---

## What you need before starting

- A free **GitHub account**
- **Node.js 20 or newer** installed on your computer (for testing locally)
- **Git** installed on your computer
- The **5-digit county FIPS codes** for your counties (from Census.gov)
- If you turn on **Labor force (`bls_laus`)**:
  - Verified BLS series IDs for each county and state comparison (check with the
    free keyless BLS v1 API below — never guess a series ID)
  - A free **BLS API key** from <https://data.bls.gov/registrationEngine/>
- If you turn on **Demographics (`census_acs`)**:
  - A free **Census API key** from <https://api.census.gov/data/key_signup.html>
    (click the activation link in the email they send before using it)
- If you turn on **Schools (`ccd_schools`)**:
  - Official 7-digit NCES district IDs (`leaid`) and names from the Urban
    Institute CCD directory API for your state
- **Jobs and wages (`bls_qcew`)**, **Commuting (`census_lodes`)**, and
  **Population estimates (`census_popest`)** need **no API key**.

---

## Step 1: Create your repository folder

Create a new folder **beside** (not inside) any copy of the base repository:

```bash
mkdir my-county-data
cd my-county-data
git init -b main
```

Create this layout:

```text
my-county-data/
  BASE_VERSION                     # one line: full 40-character base commit hash
  README.md
  package.json
  .gitignore
  build/
    config.json                    # your counties, sources, sections, wording, colors
    validation-overrides.json      # empty by default: { "overrides": [] }
    assets/                        # optional: your logo, icons, custom font
    data/                          # populated automatically by the refresh job
  scripts/
    run-base.mjs                   # tiny runner that resolves local BASE_DIR or .base/
    test-build.js                  # validates YOUR config, overrides, and data.json
  .github/
    workflows/
      refresh.yml                  # monthly data fetch, tests, commit, deploy, alerts
      pages.yml                    # builds _site/ and publishes to GitHub Pages
```

Put `_site/`, `.base/`, and `.env` in `.gitignore` so temporary build output,
downloaded base files, and local API keys are never committed.

---

## Step 2: Pin one exact base version (`BASE_VERSION`)

Find the full 40-character commit hash of the base release you want to use, and
save it as the only line in `BASE_VERSION`:

```text
<40-character-commit-hash>
```

Your workflows download `https://github.com/mpperrusquia-ui/thinkwestky-data`
at that exact hash into `.base/`. For local work without downloading from
GitHub, set `BASE_DIR=/path/to/thinkwestky-data` before running commands.

---

## Step 3: Verify your county codes, BLS series IDs, and school districts

Never invent or assume an agency ID:

1. **BLS LAUS series IDs (no key needed):**
   Counties follow `LAUCN<5-digit-FIPS>00000000<measure>` (`03` rate, `04`
   unemployed, `05` employed, `06` labor force) and states follow
   `LAUST<2-digit-state-FIPS>0000000000003`. Confirm every ID against the free
   BLS v1 endpoint:
   ```bash
   curl -fsSL -X POST -H "Content-Type: application/json" \
     "https://api.bls.gov/publicAPI/v1/timeseries/data/" \
     -d '{"seriesid":["LAUCN170570000000003","LAUST170000000000003","LNU04000000"],"startyear":"2025","endyear":"2026"}'
   ```
   Check that `"status": "REQUEST_SUCCEEDED"` and `"message": []` (no `"does not exist"`).
2. **School districts (`ccd_schools`, no key needed):**
   Download your state's directory (replace `17` with your 2-digit state FIPS):
   `https://educationdata.urban.org/api/v1/school-districts/ccd/directory/2024/?fips=17`
   Filter to your counties' 5-digit `county_code` and `agency_type === 1`
   (regular public school districts, excluding regional offices and special
   education/career cooperatives). Note in your README how cross-county
   districts are assigned (by NCES `county_code`, the county of the district's
   administrative office).

---

## Step 4: Write `build/config.json` and `build/validation-overrides.json`

Create `build/validation-overrides.json`:

```json
{
  "overrides": []
}
```

Create `build/config.json` with:

- A unique `"id"` (lowercase letters, digits, hyphens — e.g. `"illinois-demo"`).
  A unique `id` keeps offline caches and multi-build embeds completely separate
  from every other county site (even if two sites both include a county named
  `"Fulton County"`).
- Your `"counties"` list (`key`, `name`, `short_name`, 2-letter `state`, 5-digit `fips`).
- Your `"comparisons"` (state + U.S. BLS series IDs) and `"school_districts"`.
- `"sources"`: set each source you want to `true` (`bls_laus`, `bls_qcew`,
  `census_lodes`, `census_popest`, `census_acs`, `ccd_schools`). Every source is
  optional; API keys are required only for `bls_laus` and `census_acs`.
- `"sections"`: list the sections you want displayed (`workforce`, `history`,
  `jobs`, `commuting`, `population`, `demographics`, `schools`, and optionally
  `contact`).
- `"page"`: title, heading, description, lede, and `"bls_source_note"`.
- `"header": { "enabled": false }` for the plain unbranded default look (no
  logo, no custom font, no contact section).

---

## Step 5: Test and preview locally before the first refresh

Validate your configuration and run your build's test suite:

```bash
BASE_DIR=/path/to/thinkwestky-data npm test
```

A brand-new build has no `build/data/data.json` yet. Preview the site structure
and wording without hand-writing a data file using `--allow-empty-data`:

```bash
BASE_DIR=/path/to/thinkwestky-data npm run build:preview
python3 -m http.server 8080 --directory _site
```

Open `http://localhost:8080` to verify your heading, description, and plain look.
*(Normal builds — including GitHub Pages publishing — omit `--allow-empty-data`
so an existing live site can never be overwritten with empty data if `data.json`
is missing.)*

To test a real refresh locally (without committing API keys):

1. If you use `bls_laus` or `census_acs`, copy `.env.example` to `.env` and
   paste your keys. Never commit `.env`.
2. Run:
   ```bash
   BASE_DIR=/path/to/thinkwestky-data npm run refresh
   BASE_DIR=/path/to/thinkwestky-data npm test
   BASE_DIR=/path/to/thinkwestky-data npm run build
   ```
   *(If you only enabled keyless sources, `npm run refresh` works with no `.env`
   at all.)*

---

## Step 6: Publish on GitHub Pages

1. Create a new repository on GitHub (e.g. `my-county-data`) and push your
   `main` branch.
2. **Add API key secrets** (only for sources you turned on):
   - Go to **Settings → Secrets and variables → Actions → New repository secret**.
   - Add `BLS_API_KEY` (if `bls_laus` is `true`).
   - Add `CENSUS_API_KEY` (if `census_acs` is `true`).
3. **Turn on GitHub Pages:**
   - Go to **Settings → Pages**.
   - Under **Build and deployment → Source**, choose **GitHub Actions**.
4. **Watch the repository so failure alerts reach your inbox:**
   - Click the **Watch** button at the top right of your repository on GitHub.
   - Choose **All Activity** (or **Custom → Issues**).
   - **Important:** Without watching the repository, GitHub still opens a
     `refresh-failure` issue when a monthly update fails, **but sends no email**.
5. **Run the first refresh:**
   - Go to **Actions → Refresh data → Run workflow**.
   - Wait for both **Refresh data** and **Deploy site** to turn green.
   - Visit `https://<your-github-username>.github.io/<repo-name>/` to see your
     live site.

---

## Ongoing care

- **Automatic updates:** `refresh.yml` runs on the 5th of each month. If one
  source or one county is temporarily unavailable, healthy sources and counties
  still publish, missing figures keep their previous values marked **Not updated**,
  and an alert issue opens.
- **Annual BLS key renewal:** BLS requires API keys to be renewed once a year.
  Set a yearly calendar reminder to register a new key and update `BLS_API_KEY`.
- **Correcting a county FIPS code:** If you later fix a mistyped 5-digit FIPS
  code while keeping the same county `key`, the previous-value check will hold
  the source stale until you approve the expected new values once in
  `build/validation-overrides.json` or start from a fresh `data.json`.
- **Updating the base:** See [UPDATING-THE-BASE.md](UPDATING-THE-BASE.md).
