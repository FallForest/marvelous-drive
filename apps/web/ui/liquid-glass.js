/*
 * liquid-glass.js — thin ES facade over vendored `window.LiquidGlass`
 * (`apps/web/vendor/liquid-glass/liquid-glass.js`), combined with
 * `./spring.js` and `./controls.js`.
 */

import { bindPressable as bindFallbackPressable, bindSegmented, bindSlider, bindSwitch } from './controls.js';

export { reducedMotion, createSpring, rubberband, project } from './spring.js';

const mounted = new Set();

function engine() {
  return typeof globalThis !== 'undefined' && globalThis.LiquidGlass ? globalThis.LiquidGlass : null;
}

export function pruneDisconnectedGlass() {
  for (const el of [...mounted]) {
    if (!el || el.isConnected === false) {
      unmountGlass(el);
    }
  }
}

export function mountGlass(el) {
  if (!el || el._lg || typeof document === 'undefined' || !document.body) return el;
  pruneDisconnectedGlass();
  const lg = engine();
  if (lg && typeof lg.mount === 'function') {
    lg.mount(el);
  }
  mounted.add(el);
  return el;
}

export function unmountGlass(el) {
  if (!el) return;
  const lg = engine();
  if (lg && typeof lg.unmount === 'function') {
    try { lg.unmount(el); } catch { /* noop */ }
  } else if (el._lg) {
    try { el._lg.ro?.disconnect(); } catch { /* noop */ }
    try { el._lg.mo?.disconnect(); } catch { /* noop */ }
    try { el._lg.filter?.remove(); } catch { /* noop */ }
    if (el.style) {
      el.style.backdropFilter = '';
      el.style.webkitBackdropFilter = '';
    }
    delete el._lg;
  }
  mounted.delete(el);
}

function refreshAllGlass() {
  pruneDisconnectedGlass();
  const lg = engine();
  if (lg && typeof lg.refreshAll === 'function') {
    lg.refreshAll();
    return;
  }
  for (const el of mounted) {
    if (el && el._lg && typeof el._lg.rebuild === 'function') el._lg.rebuild();
  }
}

export function setGlassOpacity(value) {
  const t = Math.max(0, Math.min(1, Number(value) || 0));
  const lg = engine();
  if (lg && typeof lg.setOpacity === 'function') {
    lg.setOpacity(t);
  }
  if (typeof document !== 'undefined' && document.documentElement && document.documentElement.style) {
    document.documentElement.style.setProperty('--lg-opacity', String(t));
  }
  refreshAllGlass();
  return t;
}

export function applyGlassPreset(preset) {
  if (typeof document === 'undefined' || !document.querySelectorAll) return;
  const value = preset === 'regular-26' ? 'regular-26' : 'regular';
  for (const el of document.querySelectorAll('.lg-glass')) {
    if (el.getAttribute('data-lg') === 'prominent' || el.getAttribute('data-lg') === 'clear') continue;
    el.setAttribute('data-lg', value);
  }
  refreshAllGlass();
}

export function bindPressable(el) {
  if (!el) return el;
  const lg = engine();
  if (lg && typeof lg.bindPressable === 'function') {
    return lg.bindPressable(el);
  }
  return bindFallbackPressable(el);
}

export function createMorph(el, opts) {
  const lg = engine();
  if (lg && typeof lg.createMorph === 'function') {
    return lg.createMorph(el, opts);
  }
  return null;
}

export function menuFrame(el) {
  const lg = engine();
  if (lg && typeof lg.menuFrame === 'function') {
    return lg.menuFrame(el);
  }
  if (!el || !el.getBoundingClientRect) return { left: 0, top: 0, width: 1, height: 1, radius: 0 };
  const rect = el.getBoundingClientRect();
  return {
    left: rect.left || 0,
    top: rect.top || 0,
    width: Math.max(1, rect.width || 0),
    height: Math.max(1, rect.height || 0),
    radius: 18,
  };
}

export function mountAllGlass(root) {
  if (typeof document === 'undefined') return;
  pruneDisconnectedGlass();
  const scope = root || document;
  if (!scope.querySelectorAll) return;
  for (const el of scope.querySelectorAll('.lg-glass')) {
    if (!el._lg) mountGlass(el);
  }
  for (const el of scope.querySelectorAll('.lg-pressable')) {
    bindPressable(el);
  }
  for (const el of scope.querySelectorAll('.segmented')) {
    bindSegmented(el);
  }
  for (const el of scope.querySelectorAll('.lg-switch')) {
    bindSwitch(el);
  }
  for (const el of scope.querySelectorAll('.lg-slider')) {
    bindSlider(el);
  }
  const lg = engine();
  if (lg && typeof lg.createPillTrack === 'function') {
    for (const track of scope.querySelectorAll('.top-nav-track')) {
      const pill = track.querySelector('.lg-pill-indicator');
      if (!pill || track._lgPill) continue;
      const btns = Array.from(track.querySelectorAll('button'));
      const activeIdx = Math.max(0, btns.findIndex((b) => b.getAttribute('aria-current') === 'page'));
      track._lgPill = lg.createPillTrack(track, pill, { activeIndex: activeIdx, draggable: false });
    }
  }
}
