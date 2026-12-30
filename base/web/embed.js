// Embed loader (v1). Zero dependencies, zero globals, zero trackers or cookies.
// Finds its own base URL from its script tag, mounts an isolated iframe inside
// each [data-county-data] element (including elements added dynamically after
// load), and resizes each iframe strictly from verified height messages sent
// by that exact frame and origin.
(() => {
  'use strict';

  const BUILD_ID = '__EMBED_ID__';
  const DEFAULT_TITLE = '__EMBED_HEADING__';
  const MIN_HEIGHT = 40;
  const MAX_HEIGHT = 20000;
  const SECTION_TITLES = {
    workforce: 'Workforce',
    history: 'Unemployment history',
    demographics: 'Demographics',
    schools: 'Schools',
    region: 'Labor market area',
    contact: 'Contact',
  };

  function findScriptEl() {
    if (document.currentScript && document.currentScript.src) {
      return document.currentScript;
    }
    const scripts = document.querySelectorAll('script[src]');
    for (let i = scripts.length - 1; i >= 0; i--) {
      if (/\/embed\/v1\/embed\.js(?:[?#]|$)/.test(scripts[i].src)) return scripts[i];
    }
    return null;
  }

  const scriptEl = findScriptEl();
  if (!scriptEl || !scriptEl.src) return;

  let embedBase;
  try {
    embedBase = new URL('./', scriptEl.src);
  } catch {
    return;
  }
  const expectedOrigin = embedBase.origin;

  const frames = [];
  let listening = false;

  function onMessage(e) {
    if (e.origin !== expectedOrigin) return;
    if (!e.source) return;
    const d = e.data;
    if (!d || typeof d !== 'object' || Array.isArray(d)) return;
    if (d.type !== 'county-data-resize' && d.type !== 'county-data-scroll') return;

    let entry = null;
    for (let i = frames.length - 1; i >= 0; i--) {
      const f = frames[i];
      if (!f.iframe.isConnected) {
        frames.splice(i, 1);
        continue;
      }
      if (f.iframe.contentWindow === e.source) {
        entry = f;
        break;
      }
    }
    if (!entry) return;

    if (d.type === 'county-data-resize') {
      const h = d.height;
      if (typeof h !== 'number' || !Number.isFinite(h)) return;
      if (h < MIN_HEIGHT || h > MAX_HEIGHT) return;
      const px = Math.ceil(h);
      if (px === entry.lastHeight) return;
      entry.lastHeight = px;
      entry.iframe.style.height = `${px}px`;
      return;
    }

    if (d.type === 'county-data-scroll') {
      if (document.activeElement !== entry.iframe) return;
      if (navigator.userActivation && !navigator.userActivation.isActive) return;
      const top = d.top;
      const maxTop = Math.max(entry.iframe.clientHeight, entry.iframe.offsetHeight);
      if (typeof top !== 'number' || !Number.isFinite(top) || top < 0 || top > maxTop) return;
      const rect = entry.iframe.getBoundingClientRect();
      const targetY = Math.max(0, Math.round(window.scrollY + rect.top + top));
      window.scrollTo({ top: targetY, behavior: 'auto' });
    }
  }

  function ensureListener() {
    if (listening) return;
    listening = true;
    window.addEventListener('message', onMessage);
  }

  function mount(el) {
    if (!el || el.nodeType !== 1) return;
    if (!el.hasAttribute('data-county-data')) return;
    const targetId = (el.getAttribute('data-county-data') || '').trim();
    if (targetId && targetId !== BUILD_ID) return;
    if (el.getAttribute('data-county-data-mounted') === '1') return;
    el.setAttribute('data-county-data-mounted', '1');
    if (typeof getComputedStyle === 'function' && getComputedStyle(el).display === 'inline') {
      el.style.display = 'block';
    }

    const rawSection = (el.getAttribute('data-section') || '').trim();
    const url = new URL(embedBase.href);
    if (rawSection) url.searchParams.set('section', rawSection);

    const sectionLabel = rawSection ? (SECTION_TITLES[rawSection.toLowerCase()] || rawSection) : '';
    const iframe = document.createElement('iframe');
    iframe.src = url.href;
    iframe.title = sectionLabel ? `${DEFAULT_TITLE} — ${sectionLabel}` : DEFAULT_TITLE;
    // Set styles via CSSOM so strict host CSP style-src 'self' works without unsafe-inline.
    iframe.style.display = 'block';
    iframe.style.width = '100%';
    iframe.style.maxWidth = '100%';
    iframe.style.minWidth = '0';
    iframe.style.height = '260px';
    iframe.style.border = '0';
    iframe.style.margin = '0';
    iframe.style.padding = '0';
    iframe.style.boxSizing = 'border-box';
    iframe.style.background = 'transparent';
    iframe.style.overflow = 'hidden';

    el.textContent = '';
    el.appendChild(iframe);
    frames.push({ iframe, lastHeight: 260 });
    ensureListener();
  }

  function mountAll(root) {
    if (!root) return;
    if (root.nodeType === 1 && root.hasAttribute('data-county-data')) mount(root);
    if (typeof root.querySelectorAll === 'function') {
      const nodes = root.querySelectorAll('[data-county-data]:not([data-county-data-mounted])');
      for (let i = 0; i < nodes.length; i++) mount(nodes[i]);
    }
  }

  mountAll(document);
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => mountAll(document), { once: true });
  }

  if (typeof MutationObserver === 'function' && document.documentElement) {
    const observer = new MutationObserver((mutations) => {
      for (let i = 0; i < mutations.length; i++) {
        const added = mutations[i].addedNodes;
        for (let j = 0; j < added.length; j++) {
          if (added[j].nodeType === 1) mountAll(added[j]);
        }
      }
    });
    observer.observe(document.documentElement, { childList: true, subtree: true });
  }
})();
