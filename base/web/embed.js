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
  const SECTION_TITLES = Object.assign(Object.create(null), {
    workforce: 'Workforce',
    history: 'Unemployment history',
    region: 'Labor market area',
    jobs: 'Jobs and wages',
    commuting: 'Commuting',
    population: 'Population estimates',
    demographics: 'Demographics',
    schools: 'Schools',
    contact: 'Contact',
  });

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

  const ownedFrames = new WeakSet();
  const lastHeights = new WeakMap();
  let listening = false;

  function findOwnedIframe(sourceWindow) {
    const iframes = document.querySelectorAll('[data-county-data-mounted="1"] > iframe');
    for (let i = 0; i < iframes.length; i++) {
      const f = iframes[i];
      if (ownedFrames.has(f) && f.contentWindow === sourceWindow) return f;
    }
    return null;
  }

  function onMessage(e) {
    if (e.origin !== expectedOrigin) return;
    if (!e.source) return;
    const d = e.data;
    if (!d || typeof d !== 'object' || Array.isArray(d)) return;
    if (d.type !== 'county-data-resize' && d.type !== 'county-data-scroll') return;

    const iframe = findOwnedIframe(e.source);
    if (!iframe) return;

    if (d.type === 'county-data-resize') {
      const h = d.height;
      if (typeof h !== 'number' || !Number.isFinite(h)) return;
      if (h < MIN_HEIGHT || h > MAX_HEIGHT) return;
      const px = Math.ceil(h);
      if (px === lastHeights.get(iframe) && iframe.style.height === `${px}px`) return;
      lastHeights.set(iframe, px);
      iframe.style.setProperty('height', `${px}px`, 'important');
      return;
    }

    if (d.type === 'county-data-scroll') {
      if (document.activeElement !== iframe) return;
      if (navigator.userActivation && !navigator.userActivation.isActive) return;
      const top = d.top;
      const maxTop = Math.max(iframe.clientHeight, iframe.offsetHeight);
      if (typeof top !== 'number' || !Number.isFinite(top) || top < 0 || top > maxTop) return;
      const rect = iframe.getBoundingClientRect();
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
    el.style.setProperty('display', 'block', 'important');
    el.style.setProperty('min-width', '0', 'important');
    el.style.setProperty('flex', '1 1 auto', 'important');
    el.style.setProperty('align-self', 'stretch', 'important');
    el.style.setProperty('box-sizing', 'border-box', 'important');

    const rawSection = (el.getAttribute('data-section') || '').trim();
    const url = new URL(embedBase.href);
    if (rawSection) url.searchParams.set('section', rawSection);

    const key = rawSection.toLowerCase();
    const sectionLabel = rawSection && Object.prototype.hasOwnProperty.call(SECTION_TITLES, key) ? SECTION_TITLES[key] : '';
    const iframe = document.createElement('iframe');
    iframe.src = url.href;
    iframe.title = sectionLabel ? `${DEFAULT_TITLE} — ${sectionLabel}` : DEFAULT_TITLE;
    // Set styles via CSSOM with !important so partner rules cannot cut off, squeeze, or misplace
    // the embed, while still working under strict host CSP style-src 'self' without unsafe-inline.
    iframe.style.setProperty('display', 'block', 'important');
    iframe.style.setProperty('position', 'static', 'important');
    iframe.style.setProperty('float', 'none', 'important');
    iframe.style.setProperty('width', '100%', 'important');
    iframe.style.setProperty('max-width', '100%', 'important');
    iframe.style.setProperty('min-width', '0', 'important');
    iframe.style.setProperty('height', '260px', 'important');
    iframe.style.setProperty('min-height', '0', 'important');
    iframe.style.setProperty('max-height', 'none', 'important');
    iframe.style.setProperty('border', '0', 'important');
    iframe.style.setProperty('margin', '0', 'important');
    iframe.style.setProperty('padding', '0', 'important');
    iframe.style.setProperty('box-sizing', 'border-box', 'important');
    iframe.style.setProperty('background', 'transparent', 'important');
    iframe.style.setProperty('overflow', 'hidden', 'important');
    iframe.style.setProperty('vertical-align', 'bottom', 'important');

    el.textContent = '';
    el.appendChild(iframe);
    ownedFrames.add(iframe);
    lastHeights.set(iframe, 260);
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
