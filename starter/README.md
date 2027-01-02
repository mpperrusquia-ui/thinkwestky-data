# County Data Site

Static county data website built from public federal data and pinned to one
exact commit of the base repository (`BASE_VERSION`).

## Quick commands

- Validate configuration, overrides, data, and workflows (no keys, no Chrome):
  ```bash
  npm test
  ```
- Preview the site structure before the first data refresh:
  ```bash
  npm run build:preview
  python3 -m http.server 8080 --directory _site
  ```
- Refresh `build/data/data.json` locally (set `BLS_API_KEY` / `CENSUS_API_KEY`
  in `.env` only if you turned on `bls_laus` or `census_acs`):
  ```bash
  npm run refresh
  npm test
  npm run build
  ```

For local work without downloading the base from GitHub, prefix commands with
`BASE_DIR=/path/to/base-repo`.

## Updating the base

See `docs/UPDATING-THE-BASE.md` in the base repository.
