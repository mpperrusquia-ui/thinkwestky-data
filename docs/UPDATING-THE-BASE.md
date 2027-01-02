# Updating a Site to a Newer Base Version

Every county data site pins **one exact commit** of the base repository
(`mpperrusquia-ui/thinkwestky-data`) in a single file at the root of the site's
repository:

```text
BASE_VERSION
```

Updating the base means changing that one 40-character commit hash, testing the
site against the new base, and committing the change. Nothing in the base code
is copied into your repository, and rolling back is just as quick.

---

## Step 1: Check what changed in the new base version

Before updating:

1. Open the base repository's commit log or release notes between your current
   `BASE_VERSION` hash and the newer commit hash.
2. Check whether any configuration field names changed or new optional sources
   were added.

---

## Step 2: Update `BASE_VERSION` on a test branch

From your build repository folder:

```bash
git checkout -b update-base
```

Replace the 40-character hash inside `BASE_VERSION` with the new base commit
hash (no extra spaces or extra lines):

```bash
printf '%s\n' '<NEW_40_CHAR_BASE_HASH>' > BASE_VERSION
```

---

## Step 3: Test locally before publishing

If you have a local clone of the base repository checked out at the new commit,
point `BASE_DIR` at it (or let `scripts/run-base.mjs` check out the exact hash
from GitHub into `.base/`):

```bash
# Option A: test against a local clone of the base repo at the new hash
BASE_DIR=/path/to/thinkwestky-data npm test
BASE_DIR=/path/to/thinkwestky-data npm run build

# Option B: fetch the exact pinned hash from GitHub into .base/ and test
rm -rf .base
npm run build
npm test
```

Verify:

1. **`npm test` passes with zero failures** — this validates your `config.json`,
   `validation-overrides.json`, and existing `build/data/data.json` against the
   new base rules.
2. **`npm run build` succeeds** and prints a new automatic service worker hash
   (returning visitors will upgrade cleanly without manual version bumps).
3. **Preview `_site/` in a browser:**
   ```bash
   python3 -m http.server 8080 --directory _site
   ```
   Check the page on desktop and phone widths (320 px and 1,280 px), test a CSV
   download, check print preview, and open `http://localhost:8080/embed/v1/` if
   other sites embed your data.

---

## Step 4: Publish the update

Once everything looks right:

```bash
git add BASE_VERSION
git commit -m "Update base to <short-hash>"
git checkout main
git merge --ff-only update-base
git push origin main
```

GitHub Actions (`pages.yml`) automatically builds `_site/` using the new
`BASE_VERSION` and publishes it to GitHub Pages.

---

## Step 5: Going back (rolling back)

If anything looks wrong after updating — locally or after publishing — you can
return to the previous base version without touching your data:

- **Before committing:**
  ```bash
  git checkout -- BASE_VERSION
  rm -rf .base
  npm run build && npm test
  ```
- **After committing or after publishing on GitHub:**
  First pull the latest changes so you keep any monthly data refreshes that
  have landed on `main`, then put the previous 40-character base commit hash
  back into `BASE_VERSION`, test, commit only `BASE_VERSION`, and push:
  ```bash
  git checkout main
  git pull --ff-only origin main
  printf '%s\n' '<PREVIOUS_40_CHAR_BASE_HASH>' > BASE_VERSION
  rm -rf .base
  npm run build && npm test
  git add BASE_VERSION
  git commit -m "Roll back base to <short-hash>"
  git push origin main
  ```
  *(Do not run `git revert HEAD` — if a monthly `"Refresh data"` commit has
  landed since the base update, reverting the latest commit would undo your
  new data instead of the base version.)*

  `pages.yml` rebuilds `_site/` from the previous base hash, generates its
  previous service worker version, and republishes automatically. Your
  `build/data/data.json` is never lost during a base rollback.
