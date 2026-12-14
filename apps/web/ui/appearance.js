/*
 * appearance.js — iOS 27 Appearance & Liquid Glass state persistence.
 *
 * Persists user preference for:
 *   - Theme mode ('auto' | 'light' | 'dark')
 *   - iOS 27 Liquid Glass Opacity slider (0 = ultra clear → 1 = fully tinted)
 *   - Glass preset ('regular' = iOS 27 default | 'regular-26' = iOS 26 clear)
 */

import { applyGlassPreset, setGlassOpacity } from './liquid-glass.js';

const KEY_THEME = 'mdrive-theme';
const KEY_OPACITY = 'mdrive-lg-opacity';
const KEY_STYLE = 'mdrive-lg-style';
const KEY_REDUCED_TRANSPARENCY = 'mdrive-reduced-transparency';
const DEFAULT_OPACITY = 0.6;

function readStorage(key, fallback) {
  try {
    const v = localStorage.getItem(key);
    return v == null ? fallback : v;
  } catch {
    return fallback;
  }
}

function writeStorage(key, value) {
  try { localStorage.setItem(key, String(value)); } catch { /* storage disabled */ }
}

export function getThemeMode() {
  const mode = readStorage(KEY_THEME, 'auto');
  return mode === 'light' || mode === 'dark' ? mode : 'auto';
}

export function setThemeMode(mode) {
  const next = mode === 'light' || mode === 'dark' ? mode : 'auto';
  writeStorage(KEY_THEME, next);
  if (typeof document !== 'undefined' && document.documentElement) {
    if (next === 'auto') document.documentElement.removeAttribute('data-theme');
    else document.documentElement.setAttribute('data-theme', next);
  }
  return next;
}

export function getOpacityPref() {
  const raw = parseFloat(readStorage(KEY_OPACITY, String(DEFAULT_OPACITY)));
  return Number.isFinite(raw) ? Math.max(0, Math.min(1, raw)) : DEFAULT_OPACITY;
}

export function setOpacityPref(t) {
  const clamped = setGlassOpacity(t);
  writeStorage(KEY_OPACITY, clamped.toFixed(2));
  return clamped;
}

export function getGlassStyle() {
  return readStorage(KEY_STYLE, 'regular') === 'regular-26' ? 'regular-26' : 'regular';
}

export function setGlassStyle(style) {
  const next = style === 'regular-26' ? 'regular-26' : 'regular';
  writeStorage(KEY_STYLE, next);
  applyGlassPreset(next);
  return next;
}

export function getReducedTransparencyPref() {
  return readStorage(KEY_REDUCED_TRANSPARENCY, '0') === '1';
}

export function setReducedTransparencyPref(enabled) {
  const next = Boolean(enabled);
  writeStorage(KEY_REDUCED_TRANSPARENCY, next ? '1' : '0');
  if (typeof document !== 'undefined' && document.documentElement) {
    if (next) document.documentElement.setAttribute('data-reduced-transparency', 'true');
    else document.documentElement.removeAttribute('data-reduced-transparency');
  }
  return next;
}

export function initAppearance() {
  if (typeof document !== 'undefined' && document.documentElement && typeof navigator !== 'undefined') {
    const plat = (navigator.userAgentData && navigator.userAgentData.platform) || navigator.userAgent || '';
    if (/Win/i.test(plat) && document.documentElement.classList) {
      document.documentElement.classList.add('is-windows');
    }
  }
  setThemeMode(getThemeMode());
  setGlassOpacity(getOpacityPref());
  applyGlassPreset(getGlassStyle());
  setReducedTransparencyPref(getReducedTransparencyPref());
}
