# Adding a New Data Source

This guide walks through adding an optional data source to the reusable base
(`base/`), based on how BLS QCEW (`bls-qcew.js`), Census LEHD LODES 8
(`census-lodes.js`), and Census Population Estimates (`census-popest.js`) were
built.

Every source in this project is **optional** (turned on per build in
`config.json`), **isolated** (one source failing never blocks another), and
**zero-dependency** (plain Node.js 20+ built-ins only).

---

## 1. Verify the agency file and schema first

Before writing code:

1. Download a real sample file from the agency's official API or bulk CSV
   endpoint (never scrape HTML pages, and never invent IDs or column names).
2. Check:
   - **Authentication:** does it need an API key? Only require an env var in
     `base/core/refresh.js` when `config.sources.<flag>` is `true`.
   - **Character encoding:** some Census CSVs (such as Population Estimates) are
     Windows-1252 / Latin-1 rather than UTF-8. Decode raw bytes with
     `new TextDecoder('windows-1252')` when needed.
   - **Suppression / confidentiality flags:** e.g. BLS QCEW uses
     `disclosure_code === 'N'` and writes `0` in suppressed employment/wage
     columns. Never store `0` for suppressed data — store
     `{ value: null, disclosed: false }` and display `"Not disclosed"`.
   - **Lag and 404s:** quarterly and annual releases lag behind the calendar
     year (especially in January). Treat `404` on an unpublished candidate
     period as normal and step backward to the newest published period.
   - **File size:** if files are large (such as ~10 MB LODES `.csv.gz` files),
     stream with `zlib.createGunzip()` + `readline` inside the monthly job, and
     probe with `HEAD` to skip downloading when the saved period is already the
     newest. Never read raw agency files in the browser.
3. Save a small, clearly labeled recorded excerpt under `scripts/fixtures/` so
   every unit test runs completely offline without keys or network access.

---

## 2. Create one adapter in `base/adapters/`

Add a single file, `base/adapters/<agency>-<dataset>.js`, exporting:

- Pure parsing / metric-building functions (`parse...` / `build...`) that take
  downloaded text/streams and return flat metrics built with `metric(...)` from
  `base/core/http.js`.
- An async fetcher (`fetch...`) using `fetchJson` or `fetchBuffer` (which handle
  timeouts, bounded retries on 429/5xx only, `Content-Length` truncation checks,
  and secret redaction).
- Every returned metric MUST include:
  - `value` (finite number, or `null` ONLY alongside `disclosed: false`)
  - `unit`, `period`, `period_type` (`month`, `quarter`, `year`, `year_range`,
    or `school_year`)
  - `source` (human-readable agency name), `source_url` (readable `https://`
    page, not raw JSON/CSV), `stale: false`, and a unique `dataset` key
  - Counties matched by full 5-digit FIPS (`county.fips`), never 3-digit codes.

Check required columns explicitly and throw a clear error if any column is
missing or a download is empty or truncated.

**Partial missing counties or districts (H1):** If one configured county or
school district is absent from an otherwise valid agency reply, do **not** fail
the whole source. Update the counties or districts that are present, record each
missing entity in `metrics[PARTIAL_MISSING]` (`{ keyPrefix, label, reason }`
using `PARTIAL_MISSING` from `base/core/http.js`), and throw only when **all**
configured counties or districts are missing (or when a schema/network/truncation
error affects the file itself). `runRefresh()` keeps prior figures for only the
missing entity marked `stale: true`, logs its name, exits `2`, and opens an
alert issue while healthy counties stay fresh.

---

## 3. Wire configuration, validation, and the refresh job

1. **`base/core/config.js`:**
   - Add the source flag to `knownSources` (defaulting to off when omitted).
   - Add the section name to `VALID_SECTIONS` and map it to its source flag in
     `SECTION_REQUIRED_SOURCE` (so enabling the section without the source is
     rejected).
   - Add any new default bounds or drift limits to `DEFAULT_VALIDATION` and min/max
     pairs.
2. **`base/core/validate.js`:**
   - If the source introduces a new `period_type`, add it to `VALID_PERIOD_TYPES`
     and `parsePeriod()`.
   - Add domain bounds (never skipped by overrides), cross-field consistency
     checks (e.g. `residents + in_commuters === total`), vintage/period rollback
     protection, and previous-value drift checks (overrideable once via
     `validation-overrides.json`).
3. **`base/core/refresh.js`:**
   - Import the adapter, wire it into `sources`, and call
     `if (config.sources.<flag> && sources.<dataset>) await run('<dataset>', sources.<dataset>);`.
   - `run()` automatically validates each dataset independently; if it fails,
     `merge()` preserves its previous metrics marked `stale: true` while healthy
     sources still publish (exit `2`).

---

## 4. Wire the builder, renderer, and embed

1. **`base/core/build.js`:**
   - Add the TOC entry (`id="toc-<section>" hidden`), `<section id="<section>" hidden>`,
     and footer source `<li>` (`id="src-<dataset>" hidden`). Keeping new optional
     sections hidden when their metrics are absent ensures existing sites look
     identical until the first refresh populates `data.json`.
   - Never hardcode build names, counties, or branding anywhere in `base/`.
2. **`base/web/app.js`:**
   - Add `render<Section>()` returning `null` when no metrics exist for the
     dataset, or returning clearly labeled tables, CSV downloads (`table()`),
     and `asOf()` source/date/stale lines.
   - Register the section in `render()`'s `sections`, `optionalSections`, and
     `optionalSourceIds`, and in `applyEmbedSection()`'s `optionalHidden`.
   - Distinguish figures that measure different things (for example, jobs
     located at workplaces vs. residents in the labor force, or single-year
     July 1 population estimates vs. 5-year ACS survey averages).
3. **`base/web/embed.js`:**
   - Add `<section>: '<Accessible title>'` to `SECTION_TITLES` so
     `data-section="<section>"` works in embeds with a clear iframe `title`.

---

## 5. Test thoroughly (offline, no keys)

Add unit tests in `scripts/fetch-data.test.js` covering:

- Recorded agency data matching verified agency figures
- Suppressed/hidden values (never `0`), one county missing (isolates only that
  county as stale/absent with exit `2` while healthy counties stay fresh), all
  counties missing (fails whole source), wrong/missing column, empty reply,
  truncated download, `404` (including January lag), `500`, timeout
- Older period/vintage rejected, newer period/vintage accepted, extreme values
  and big swings rejected, and source failure isolated as stale without blocking
  other sources
- Zero API key required if the source is keyless

Add browser tests in `scripts/browser.test.js` covering:

- Desktop and phone widths (320, 375, 768, 1280 px), CSV download, print view,
  embed (`data-section`), stale tags, long county/industry names, and 1-county
  plus sample builds
- Turning the new source off produces zero visual or data changes compared to
  before.

Update `docs/EMBED.md` with the new section name and plain iframe height.
