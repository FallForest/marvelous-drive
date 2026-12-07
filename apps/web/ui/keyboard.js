/*
 * keyboard.js — Global keyboard shortcuts & input modality tracking.
 * Extracted from app.js with explicit dependency callbacks.
 */

import {
  matchesShortcut,
  isRecordingShortcut,
  getAllShortcutBindings,
  eventToBinding,
} from '../lib/shortcuts.js';

export function installKeyboardShortcuts(handlers) {
  if (typeof document === 'undefined') return;

  document.addEventListener('pointerdown', () => { handlers.setKeyboardNav(false); }, true);
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Tab' || event.key === 'Enter' || event.key === ' '
      || event.key.startsWith('Arrow') || event.key === 'Home' || event.key === 'End') {
      handlers.setKeyboardNav(true);
    }
  }, true);

  document.addEventListener('keydown', (event) => {
    if (isRecordingShortcut()) return;
    if (event.defaultPrevented) return;
    const target = event.target;
    const typing = !!(target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA'
      || target.tagName === 'SELECT' || target.isContentEditable));

    if (event.key === 'Escape') {
      if (handlers.closeTopLayer()) { event.preventDefault(); return; }
      if (handlers.closeNavIfOpen()) { event.preventDefault(); return; }
      if (handlers.clearSelectionIfAny()) { event.preventDefault(); }
      return;
    }

    if (!handlers.isSignedIn() || typing) return;
    if (target && target.closest && target.closest('button, a[href], [role="dialog"], [role="menu"], .drawer')) return;

    if (matchesShortcut(event, 'search')) {
      event.preventDefault();
      if (typeof event.stopPropagation === 'function') event.stopPropagation();
      handlers.focusSearch();
      return;
    }

    // Standard Mod+K fallback for search unless another action claimed Mod+K
    if (eventToBinding(event) === 'Mod+K') {
      const bindings = getAllShortcutBindings();
      const claimedByOther = Object.entries(bindings).some(([id, b]) => id !== 'search' && b === 'Mod+K');
      if (!claimedByOther) {
        event.preventDefault();
        handlers.focusSearch();
        return;
      }
    }

    if (matchesShortcut(event, 'settings')) {
      if (typeof handlers.openSettings === 'function') {
        event.preventDefault();
        handlers.openSettings();
      }
      return;
    }

    const selected = handlers.selectedNodes();
    if (matchesShortcut(event, 'open') && selected.length === 1) {
      event.preventDefault();
      handlers.openNode(selected[0]);
      return;
    }
    if (matchesShortcut(event, 'downloadArchive')) {
      event.preventDefault();
      handlers.downloadArchive();
      return;
    }
    if (matchesShortcut(event, 'moveSelected') && selected.length) {
      event.preventDefault();
      handlers.moveSelected(selected);
      return;
    }
    if (matchesShortcut(event, 'delete') && selected.length) {
      event.preventDefault();
      handlers.deleteSelected(selected);
      return;
    }
    if (matchesShortcut(event, 'rename') && selected.length === 1) {
      event.preventDefault();
      handlers.renameNode(selected[0]);
      return;
    }
    if (matchesShortcut(event, 'refresh')) {
      event.preventDefault();
      handlers.refresh();
    }
  });
}
