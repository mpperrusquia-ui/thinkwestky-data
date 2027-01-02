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
- The **5-digit county FIPS codes** for your counties (from Census.gov — 2-digit
  state FIPS + 3-digit county FIPS, e.g. `18043` for Floyd County, Indiana)
- **Keyless sources** (work immediately with no sign-up or API key):
  - **Jobs and wages (`bls_qcew`)** — BLS Quarterly Census of Employment and Wages
  - **Commuting (`census_lodes`)** — Census LEHD LODES 8 origin-destination files
  - **Population estimates (`census_popest`)** — Census Population Estimates Program
  - **Schools (`ccd_schools`)** — NCES Common Core of Data via Urban Institute
    (needs official 7-digit district `leaid` IDs from Step 3 below)
- **Optional keyed sources** (free keys required only if you turn them on):
  - **Labor force (`bls_laus`)**: verified BLS series IDs (Step 3) + free **BLS
    API key** from <https://data.bls.gov/registrationEngine/>
  - **Demographics (`census_acs`)**: free **Census API key** from
    <https://api.census.gov/data/key_signup.html> (click the email activation
    link before using it)

---

## Step 1: Copy the starter files into a new empty folder

First, make sure you have a local copy of the base repository beside the folder
where you will create your site. If you do not have one yet, clone it:

```bash
git clone https://github.com/mpperrusquia-ui/thinkwestky-data.git thinkwestky-data
```

Now create your new site folder **beside** (not inside) `thinkwestky-data`,
initialize Git, and copy all files from `thinkwestky-data/starter/` (including
hidden files like `.gitignore`, `.env.example`, and `.github/`):

```bash
mkdir my-county-data
cd my-county-data
git init -b main
cp -R ../thinkwestky-data/starter/. .
```

That gives you the complete starter layout (with **no copy of the base code**):

```text
my-county-data/
  README.md
  package.json
  .gitignore                       # ignores _site/, .base/, .env, refresh.log
  .env.example                     # template for optional local API keys
  build/
    config.json                    # complete starter config — edit in Step 4
    validation-overrides.json      # empty by default: { "overrides": [] }
  scripts/
    run-base.mjs                   # runs the pinned base's build/refresh scripts
    test-build.js                  # validates your config, overrides, data, workflows
  .github/
    workflows/
      refresh.yml                  # monthly fetch, tests, commit, deploy, alerts
      pages.yml                    # builds _site/ and publishes to GitHub Pages
```

*(If your local copy of `thinkwestky-data` is in another path, replace
`../thinkwestky-data` with that path in the commands below.)*

---

## Step 2: Pin one exact base version (`BASE_VERSION`)

Save the full 40-character commit hash of the base release you want to use as
the only line in `BASE_VERSION`:

```bash
git -C ../thinkwestky-data rev-parse HEAD > BASE_VERSION
cat BASE_VERSION
```

Verify that `BASE_VERSION` prints one 40-character lowercase hexadecimal hash
(for example, `44135115a091f61d59f91cc179fc1e4653413bea`).

Your GitHub Actions workflows download `mpperrusquia-ui/thinkwestky-data` at
that exact hash into `.base/`. For local work, pass `BASE_DIR=../thinkwestky-data`
so commands use your local copy without downloading from GitHub.

---

## Step 3: Verify your county codes, school districts, and (if used) BLS series IDs

Never invent or guess an agency ID:

1. **County 5-digit FIPS codes:**
   Look up your county in the official Census county reference file:
   `https://www2.census.gov/geo/docs/reference/codes2020/national_county2020.txt`
   Each line is `STATE|STATEFP|COUNTYFP|COUNTYNS|COUNTYNAME|CLASSFP|FUNCSTAT`.
   Your 5-digit `fips` is `STATEFP` + `COUNTYFP` (e.g., `18` + `043` = `18043`).
2. **School districts (`ccd_schools`, only if turning on `schools` — no key needed):**
   Fetch your state's directory (replace `18` with your 2-digit state FIPS, and
   `18043` with your 5-digit county FIPS):
   ```bash
   curl -fsSL "https://educationdata.urban.org/api/v1/school-districts/ccd/directory/2024/?fips=18" \
     | node -e '
       const j = JSON.parse(require("fs").readFileSync(0, "utf8"));
       const rows = j.results.filter(r => String(r.county_code) === "18043" && r.agency_type === 1);
       console.log(JSON.stringify(rows.map(r => ({ leaid: String(r.leaid), name: r.lea_name, county_code: r.county_code })), null, 2));
     '
   ```
   Use `agency_type === 1` (regular public school districts, excluding regional
   offices and special education or career cooperatives). Note in your README
   that cross-county districts are assigned by NCES `county_code` (the county of
   the district's administrative office).
3. **BLS LAUS series IDs (only if turning on `bls_laus` — no key needed to verify):**
   Counties follow `LAUCN<5-digit-FIPS>00000000<measure>` (`03` unemployment
   rate, `04` unemployed, `05` employed, `06` labor force) and states follow
   `LAUST<2-digit-state-FIPS>0000000000003`. Confirm every ID against the free
   BLS v1 endpoint before putting it in `config.json`:
   ```bash
   curl -fsSL -X POST -H "Content-Type: application/json" \
     "https://api.bls.gov/publicAPI/v1/timeseries/data/" \
     -d '{"seriesid":["LAUCN180430000000003","LAUST180000000000003","LNU04000000"],"startyear":"2025","endyear":"2026"}'
   ```
   Check that `"status": "REQUEST_SUCCEEDED"` and `"message": []` (no `"does not exist"`).

---

## Step 4: Edit `build/config.json`

`starter/build/config.json` starts as a valid placeholder so you can see the
exact shape. Replace its contents with your own county (and **remove**
`"sample_notice"` once you put in real county codes).

Here is a complete example for a one-county site using the **four keyless
sources** (jobs, commuting, population estimates, and schools — no API keys
needed):

```json
{
  "id": "floyd-county-in",
  "counties": [
    {
      "key": "floyd",
      "name": "Floyd County",
      "short_name": "Floyd Co.",
      "state": "IN",
      "fips": "18043"
    }
  ],
  "comparisons": [],
  "school_districts": [
    {
      "key": "new_albany_floyd",
      "name": "New Albany-Floyd Co Con Sch",
      "county": "Floyd",
      "state": "IN",
      "state_fips": "18",
      "leaid": "1807410"
    }
  ],
  "sources": {
    "bls_laus": false,
    "bls_qcew": true,
    "census_lodes": true,
    "census_popest": true,
    "census_acs": false,
    "ccd_schools": true
  },
  "sections": [
    "jobs",
    "commuting",
    "population",
    "schools"
  ],
  "page": {
    "title": "Floyd County, Indiana — County Data",
    "heading": "Floyd County, Indiana",
    "description": "Public federal jobs, commuting, population, and school figures for Floyd County, Indiana.",
    "lede": "Public federal data for Floyd County, Indiana, updated automatically each month."
  },
  "header": {
    "enabled": false
  }
}
```

Key fields to customize:

- **`id`**: unique lowercase slug (letters, digits, hyphens, underscores). Keeps
  offline caches and embeds separate from every other county data site.
- **`counties`**: one or more counties with lowercase `key`, display `name`,
  `short_name`, 2-letter `state`, and 5-digit `fips`.
- **`sources`** and **`sections`**: every section you list must have its
  matching source set to `true`:
  - `workforce` / `history` → `bls_laus: true` (also add `comparisons` with
    state and U.S. series IDs, plus `page.bls_source_note`)
  - `jobs` → `bls_qcew: true`
  - `commuting` → `census_lodes: true`
  - `population` → `census_popest: true`
  - `demographics` → `census_acs: true`
  - `schools` → `ccd_schools: true` (also list your verified `school_districts`)
- **`header`**: leave `{ "enabled": false }` for the plain unbranded default
  look (no logo, no custom font, no contact section).
- **`build/validation-overrides.json`**: keep `{ "overrides": [] }` unless you
  later need to approve a one-time large real-world change.

---

## Step 5: Test, preview, and run your first refresh locally

1. **Validate your configuration, overrides, and workflows (offline, no keys):**
   ```bash
   BASE_DIR=../thinkwestky-data npm test
   ```
   All 4 tests should pass. If a field in `build/config.json` has a typo or
   wrong code, the test prints the exact field name and problem.

2. **Preview the site structure before any data exists:**
   A brand-new site has no `build/data/data.json` yet. Use `build:preview`
   (which passes `--allow-empty-data`) so you can inspect the layout and wording
   without hand-writing a data file:
   ```bash
   BASE_DIR=../thinkwestky-data npm run build:preview
   python3 -m http.server 8080 --directory _site
   ```
   Open `http://localhost:8080` in your browser, then stop the server (`Ctrl+C`).
   *(Normal `npm run build` and GitHub Pages publishing intentionally fail if
   `build/data/data.json` is missing so a live site can never be overwritten
   with empty data.)*

3. **Run a real data refresh locally:**
   - If you enabled `bls_laus` or `census_acs`, copy `.env.example` to `.env`,
     paste your keys (never commit `.env`), and load them into your shell:
     ```bash
     set -a && source .env && set +a
     ```
   - If you only enabled keyless sources (`bls_qcew`, `census_lodes`,
     `census_popest`, `ccd_schools`), no `.env` is needed at all.
   ```bash
   BASE_DIR=../thinkwestky-data npm run refresh
   BASE_DIR=../thinkwestky-data npm test
   BASE_DIR=../thinkwestky-data npm run build
   ```
   Inspect `build/data/data.json` or run `BASE_DIR=../thinkwestky-data npm run serve`
   and open `http://localhost:8080` to verify your real figures.

---

## Step 6: Publish on GitHub Pages

1. **Commit your files and push to a new GitHub repository:**
   ```bash
   git add .
   git commit -m "Initial county data site"
   git remote add origin https://github.com/<your-github-username>/<repo-name>.git
   git push -u origin main
   ```
   **Note about the first push:** If you pushed before running a local refresh
   (so `build/data/data.json` does not exist yet), the automatic **Deploy site**
   workflow will run and **fail with "Data file not found"**. That is expected
   — it is a safety check preventing an empty site from being published. Once
   you run **Refresh data** in Step 6.5 below, both workflows turn green.
2. **Add API key secrets** (skip this step if you only use keyless sources):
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
- **Annual BLS key renewal:** If you enabled `bls_laus`, BLS requires API keys
  to be renewed once a year. Set a yearly calendar reminder to register a new
  key and update `BLS_API_KEY`.
- **Correcting a county FIPS code:** If you later fix a mistyped 5-digit FIPS
  code while keeping the same county `key`, the previous-value check will hold
  the source stale until you approve the expected new values once in
  `build/validation-overrides.json` or start from a fresh `data.json`.
- **Updating the base:** See [UPDATING-THE-BASE.md](UPDATING-THE-BASE.md).
