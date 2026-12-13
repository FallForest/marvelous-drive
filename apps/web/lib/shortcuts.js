/*
 * shortcuts.js — customizable keyboard shortcuts & single-key switch (WCAG 2.1.4).
 */

const STORAGE_KEY = 'mdrive-shortcuts';
const STORAGE_KEY_BINDINGS = 'mdrive-shortcut-bindings';

export const SHORTCUT_ACTIONS = Object.freeze([
  Object.freeze({ id: 'search', label: '聚焦全局搜索', defaultBinding: '/' }),
  Object.freeze({ id: 'open', label: '打开选中项', defaultBinding: 'Enter' }),
  Object.freeze({ id: 'rename', label: '重命名选中项', defaultBinding: 'F2' }),
  Object.freeze({ id: 'delete', label: '移入回收站', defaultBinding: 'Delete' }),
  Object.freeze({ id: 'downloadArchive', label: '打包下载选中项', defaultBinding: 'Mod+Shift+D' }),
  Object.freeze({ id: 'moveSelected', label: '批量移动选中项', defaultBinding: 'Mod+Shift+M' }),
  Object.freeze({ id: 'refresh', label: '刷新当前列表', defaultBinding: 'R' }),
  Object.freeze({ id: 'settings', label: '打开设置', defaultBinding: '?' }),
]);

const ACTION_MAP = new Map(SHORTCUT_ACTIONS.map((a) => [a.id, a]));

const RESERVED_KEYS = new Set([
  'Escape', 'Esc', 'Tab', 'Control', 'Shift', 'Alt', 'Meta', 'OS',
  'Dead', 'Process', 'Unidentified', 'CapsLock', 'NumLock', 'ScrollLock',
]);

/** Parses the stored preference. Absent (or unreadable) means the default: on. */
export function parseShortcutPreference(raw) {
  return raw !== 'off';
}

let enabled = readStored();
let customBindings = readStoredBindings();
let recordingActive = false;
const listeners = new Set();

function readStored() {
  if (typeof window === 'undefined' || !window.localStorage) return true;
  try {
    return parseShortcutPreference(window.localStorage.getItem(STORAGE_KEY));
  } catch {
    return true;
  }
}

function writeStored() {
  if (typeof window === 'undefined' || !window.localStorage) return;
  try { window.localStorage.setItem(STORAGE_KEY, enabled ? 'on' : 'off'); } catch { /* storage disabled */ }
}

function normalizeKeyToken(rawKey) {
  if (!rawKey || typeof rawKey !== 'string') return null;
  if (rawKey === ' ' || /^space(bar)?$/i.test(rawKey)) return 'Space';
  if (/^del(ete)?$/i.test(rawKey)) return 'Delete';
  if (/^(enter|return)$/i.test(rawKey)) return 'Enter';
  if (/^arrow(up|down|left|right)$/i.test(rawKey)) {
    const dir = rawKey.slice(5);
    return 'Arrow' + dir.charAt(0).toUpperCase() + dir.slice(1).toLowerCase();
  }
  if (/^f([1-9]|1[0-2])$/i.test(rawKey)) return rawKey.toUpperCase();
  if (RESERVED_KEYS.has(rawKey) || /^(escape|esc|tab|control|shift|alt|meta)$/i.test(rawKey)) return null;
  if (rawKey.length === 1) {
    return /^[a-z]$/i.test(rawKey) ? rawKey.toUpperCase() : rawKey;
  }
  return rawKey.charAt(0).toUpperCase() + rawKey.slice(1);
}

/**
 * Normalizes a canonical shortcut string (e.g. "ctrl+shift+d" -> "Mod+Shift+D").
 * Returns '' for explicitly unbound, or null for invalid/reserved keys.
 */
export function normalizeBinding(raw) {
  if (raw === '') return '';
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return '';

  let hasMod = false;
  let hasAlt = false;
  let hasShift = false;
  let keyToken = null;

  if (trimmed === '+') {
    keyToken = '+';
  } else {
    const parts = trimmed.endsWith('++')
      ? [...trimmed.slice(0, -2).split('+').filter(Boolean), '+']
      : trimmed.split('+').filter(Boolean);

    for (let i = 0; i < parts.length; i += 1) {
      const part = parts[i];
      const lower = part.toLowerCase();
      if (i < parts.length - 1) {
        if (lower === 'mod' || lower === 'ctrl' || lower === 'control' || lower === 'meta' || lower === 'cmd' || lower === 'command') {
          hasMod = true;
        } else if (lower === 'alt' || lower === 'option') {
          hasAlt = true;
        } else if (lower === 'shift') {
          hasShift = true;
        } else {
          return null;
        }
      } else {
        keyToken = normalizeKeyToken(part);
      }
    }
  }

  if (!keyToken || RESERVED_KEYS.has(keyToken)) return null;

  const mods = [];
  if (hasMod) mods.push('Mod');
  if (hasAlt) mods.push('Alt');
  if (hasShift) mods.push('Shift');
  return mods.length ? `${mods.join('+')}+${keyToken}` : keyToken;
}

/**
 * Converts a KeyboardEvent into a canonical shortcut string, or null if invalid/reserved.
 */
export function eventToBinding(event) {
  if (!event || typeof event.key !== 'string') return null;
  const rawKey = event.key;
  const key = normalizeKeyToken(rawKey);
  if (!key || RESERVED_KEYS.has(key)) return null;

  const hasMod = !!(event.ctrlKey || event.metaKey);
  const hasAlt = !!event.altKey;
  const isSingleNonLetter = rawKey.length === 1 && !/^[a-z]$/i.test(rawKey);
  const hasShift = !!event.shiftKey && (!isSingleNonLetter || hasMod || hasAlt);

  const mods = [];
  if (hasMod) mods.push('Mod');
  if (hasAlt) mods.push('Alt');
  if (hasShift) mods.push('Shift');
  return mods.length ? `${mods.join('+')}+${key}` : key;
}

function readStoredBindings() {
  if (typeof window === 'undefined' || !window.localStorage) return {};
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY_BINDINGS);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const next = {};
    for (const action of SHORTCUT_ACTIONS) {
      if (Object.prototype.hasOwnProperty.call(parsed, action.id)) {
        const norm = normalizeBinding(parsed[action.id]);
        if (norm !== null && norm !== action.defaultBinding) {
          next[action.id] = norm;
        }
      }
    }
    return next;
  } catch {
    return {};
  }
}

function writeStoredBindings() {
  if (typeof window === 'undefined' || !window.localStorage) return;
  try {
    if (Object.keys(customBindings).length === 0) {
      window.localStorage.removeItem(STORAGE_KEY_BINDINGS);
    } else {
      window.localStorage.setItem(STORAGE_KEY_BINDINGS, JSON.stringify(customBindings));
    }
  } catch { /* storage disabled */ }
}

function notifyChange() {
  for (const fn of listeners) {
    try { fn(); } catch { /* listener error should not break shortcut state */ }
  }
}

/** True when character keys may run their action. */
export function shortcutsEnabled() {
  return enabled;
}

/** Persists the switch and returns the new state. */
export function setShortcutsEnabled(value) {
  enabled = !!value;
  writeStored();
  notifyChange();
  return enabled;
}

/** True when a binding is a single character (or Space) without Mod/Alt modifiers. */
export function isSingleCharBinding(binding) {
  if (!binding || typeof binding !== 'string') return false;
  if (binding.includes('Mod+') || binding.includes('Alt+')) return false;
  const key = binding.startsWith('Shift+') ? binding.slice(6) : binding;
  return key.length === 1 || key === 'Space';
}

function isMacPlatform() {
  if (typeof navigator === 'undefined') return false;
  const p = navigator.platform || navigator.userAgent || '';
  return /Mac|iPhone|iPad|iPod/i.test(p);
}

/** Formats a canonical binding string for display in menus, tooltips, and keycaps. */
export function formatShortcut(binding) {
  if (!binding) return '未设置';
  const mac = isMacPlatform();
  const parts = binding === '+'
    ? ['+']
    : binding.endsWith('++')
      ? [...binding.slice(0, -2).split('+'), '+']
      : binding.split('+');
  const mapped = parts.map((part) => {
    if (part === 'Mod') return mac ? '⌘' : 'Ctrl';
    if (part === 'Alt') return mac ? '⌥' : 'Alt';
    if (part === 'Shift') return mac ? '⇧' : 'Shift';
    if (part === 'Delete') return 'Del';
    if (part === 'Space') return '空格';
    return part;
  });
  return mapped.join(mac ? ' ' : ' + ');
}

/** Returns the active binding string (or '' if unbound) for a given action id. */
export function getShortcutBinding(actionId) {
  const action = ACTION_MAP.get(actionId);
  if (!action) return '';
  if (Object.prototype.hasOwnProperty.call(customBindings, actionId)) {
    return customBindings[actionId];
  }
  return action.defaultBinding;
}

/** Returns a map of { [actionId]: bindingString } for all actions. */
export function getAllShortcutBindings() {
  const out = {};
  for (const action of SHORTCUT_ACTIONS) {
    out[action.id] = getShortcutBinding(action.id);
  }
  return out;
}

/** True when any action differs from its default binding. */
export function hasCustomShortcutBindings() {
  return Object.keys(customBindings).length > 0;
}

/**
 * Sets or unbinds a shortcut for `actionId`.
 * Returns the binding, plus the conflicting action when it is already in use.
 */
export function setShortcutBinding(actionId, binding, { force = false } = {}) {
  const action = ACTION_MAP.get(actionId);
  if (!action) return { ok: false, error: 'unknown_action' };
  const norm = normalizeBinding(binding);
  if (norm === null) return { ok: false, error: 'invalid_binding' };

  if (norm !== '') {
    for (const other of SHORTCUT_ACTIONS) {
      if (other.id === actionId) continue;
      if (getShortcutBinding(other.id) === norm) {
        if (!force) {
          return { ok: false, binding: norm, conflictId: other.id, conflictLabel: other.label };
        }
        if (other.defaultBinding === '') delete customBindings[other.id];
        else customBindings[other.id] = '';
      }
    }
  }

  if (norm === action.defaultBinding) delete customBindings[actionId];
  else customBindings[actionId] = norm;

  writeStoredBindings();
  notifyChange();
  return { ok: true, binding: norm };
}

/** Restores one default subject to the same conflict check as recording it. */
export function resetShortcutBinding(actionId) {
  const action = ACTION_MAP.get(actionId);
  if (!action) return { ok: false, error: 'unknown_action' };
  return setShortcutBinding(actionId, action.defaultBinding);
}

/** Restores all actions to their default bindings. */
export function resetAllShortcutBindings() {
  customBindings = {};
  writeStoredBindings();
  notifyChange();
}

/** True when `event` matches the active binding for `actionId` and is enabled. */
export function matchesShortcut(event, actionId) {
  const binding = getShortcutBinding(actionId);
  if (!binding) return false;
  if (isSingleCharBinding(binding) && !shortcutsEnabled()) return false;
  return eventToBinding(event) === binding;
}

export function isRecordingShortcut() {
  return recordingActive;
}

export function setRecordingShortcut(active) {
  recordingActive = !!active;
}

/** Subscribes to shortcut preference or binding changes; returns an unsubscribe fn. */
export function onShortcutsChange(listener) {
  if (typeof listener !== 'function') return () => {};
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
