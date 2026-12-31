# Embedding County Data on Your Website

You can show live federal workforce, demographic, and school figures on any web
page by pasting two lines of HTML. The figures update automatically every month
from federal sources, and every table keeps its source credits, dates, and
**Not updated** notices.

Replace `SITE` with the web address of the published data page (for example,
`https://mpperrusquia-ui.github.io/thinkwestky-data`, no trailing slash) and
`BUILD_ID` with the site's build ID (for example, `thinkwestky`).

---

## 1. Recommended snippet (auto-sizing)

Paste these two lines wherever you want the data to appear on your page:

```html
<div data-county-data="BUILD_ID"></div>
<script src="https://SITE/embed/v1/embed.js" async></script>
```

For the Fulton & Hickman County page, the snippet is:

```html
<div data-county-data="thinkwestky"></div>
<script src="https://mpperrusquia-ui.github.io/thinkwestky-data/embed/v1/embed.js" async></script>
```

*(Putting the build ID in `data-county-data="..."` lets two different county
builds appear on the same web page without mixing up their data. Leaving the
value blank — `<div data-county-data></div>` — still works when a page shows
only one build. Note: if the build ID is misspelled or does not match the
loaded script, nothing will appear on the page.)*

**What this does:**

- Fits the width of your page or column on phones, tablets, and desktops.
- Automatically grows and shrinks to match its content, with no inner scrollbar.
- Keeps your website's styles and the data display separate so neither can break the other.
- Adds no global JavaScript names, no cookies, and no visitor tracking.
- Opens external links in a new tab safely; links inside the embed stay inside the embed.
- Works offline after a first visit where the browser allows it.

### Show just one section

Add `data-section="..."` to display a single topic:

```html
<div data-county-data="BUILD_ID" data-section="workforce"></div>
<script src="https://SITE/embed/v1/embed.js" async></script>
```

### Available section names

| `data-section` value | What it shows |
|---|---|
| *(omitted)* | Every section turned on for this site |
| `workforce` | Latest monthly labor force, employed, unemployed, and unemployment rate |
| `history` | Multi-year annual unemployment rate chart and comparison table |
| `demographics` | Census population, age, income, poverty, housing value, and education |
| `schools` | Public school district enrollment, teachers (FTE), and student-teacher ratios |
| `contact` | Contact details *(only available if the site's configuration turns contact on for embeds)* |

If you ask for a section name that doesn't exist or isn't enabled, the embed
shows a short message listing the available sections instead of a blank box.

### Showing more than one embed on a page

You can put as many `<div data-county-data>` blocks on one page as you like —
even the same section twice. You only need to include the `<script>` tag once
(though pasting it more than once is harmless and will not create duplicate
embeds):

```html
<div data-county-data="BUILD_ID" data-section="workforce"></div>
<div data-county-data="BUILD_ID" data-section="schools"></div>
<script src="https://SITE/embed/v1/embed.js" async></script>
```

Snippets added to the page dynamically after it finishes loading (for example,
inside tabs or single-page apps) are detected and mounted automatically.

---

## 2. Plain iframe snippet (for websites that block scripts)

If your website platform strips `<script>` tags or your security policy blocks
third-party scripts, paste this plain `<iframe>` instead:

```html
<iframe
  src="https://SITE/embed/v1/"
  title="County Data"
  width="100%"
  height="1200"
  loading="lazy"
  style="border: 0; max-width: 100%;">
</iframe>
```

To show only one section, add `?section=NAME` to the `src` address and pick a
`height` from the table below (for example, `height="920"` for `workforce` on a
wide page, or `height="1400"` to avoid scrolling on narrow phones):

```html
<iframe
  src="https://SITE/embed/v1/?section=workforce"
  title="County Data — Workforce"
  width="100%"
  height="920"
  loading="lazy"
  style="border: 0; max-width: 100%;">
</iframe>
```

### Suggested plain iframe heights (two-county build)

| `src` path | Typical height on desktop (1,280 px) | Typical height on phone (360 px) | Suggested `height` |
|---|---|---|---|
| `embed/v1/` (all sections) | ~3,170 px | ~3,870 px | `1200` *(scrollable)* or `3200` |
| `embed/v1/?section=workforce` | ~890 px | ~1,370 px | `920` *(or `1400` on narrow columns)* |
| `embed/v1/?section=history` | ~1,440 px | ~1,405 px | `1460` |
| `embed/v1/?section=demographics` | ~910 px | ~1,365 px | `940` *(or `1400` on narrow columns)* |
| `embed/v1/?section=schools` | ~735 px | ~1,140 px | `760` *(or `1160` on narrow columns)* |

Set `title` to a clear description of the data (for example,
`"Fulton & Hickman County Data — Workforce"`). Because this fallback does not
run the loader script, its height is fixed and visitors can scroll inside the
frame if the content is taller than the height you choose.

**Note on the `sandbox` attribute:** If your site adds a `sandbox` attribute to
the `<iframe>`, include at least `allow-scripts` so the page can load its
figures, and add `allow-same-origin` if you want offline support or if the tool
is hosted on a server without CORS headers (GitHub Pages sends CORS headers, so
figures still load under `sandbox="allow-scripts"` alone, without offline
caching).

---

## 3. Adding it to WordPress

1. Open the page or post in the WordPress Block Editor.
2. Click **+** to add a block and choose **Custom HTML**.
3. Paste the recommended snippet (Section 1 above) into the Custom HTML block,
   replacing `SITE` with your data page's web address.
4. Click **Preview** to verify the tables and chart appear and resize cleanly.
5. Click **Save** or **Update**.

**If WordPress removes the `<script>` tag when you save:** Some WordPress roles
(such as Author or Editor on multisite installs) and lower-tier WordPress.com
plans automatically strip `<script>` tags for security. Either ask a site
Administrator to paste the recommended snippet, or use the **plain iframe
snippet** in Section 2 instead.

*(In the Classic Editor, switch from the **Visual** tab to the **Text** tab
before pasting.)*

---

## 4. Content Security Policy (CSP) requirements

If your website sends a `Content-Security-Policy` header, allow the tool's
origin (for example, `https://mpperrusquia-ui.github.io`) in these two
directives:

- **For the recommended snippet (Section 1):**
  - `script-src`: allow `https://SITE-ORIGIN` (so `embed.js` can load)
  - `frame-src`: allow `https://SITE-ORIGIN` (so the embedded `<iframe>` can load)
  - You do **not** need `'unsafe-inline'` in `script-src` or `style-src`. The
    loader runs from an external script and sets frame dimensions through the
    DOM rather than inline `style` attributes.
- **For the plain iframe snippet (Section 2):**
  - `frame-src`: allow `https://SITE-ORIGIN` (no `script-src` change needed;
    `script-src 'none'` works).

Example header:

```text
Content-Security-Policy: script-src 'self' https://mpperrusquia-ui.github.io; frame-src 'self' https://mpperrusquia-ui.github.io;
```

---

## 5. For site maintainers: embed branding options

By default, `embed/v1/` uses the build's colors and fonts, always shows source
credits, dates, stale marks, and the 45-day notice, and leaves off the page
header, logo, and contact section so it blends into partner websites.

If a specific build wants its header/logo or contact section inside embeds, set
the optional `embed` block in that build's `config.json`:

```json
"embed": {
  "header": true,
  "contact": true
}
```
