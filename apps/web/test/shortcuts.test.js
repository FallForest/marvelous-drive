import assert from 'node:assert/strict'
import { beforeEach, describe, it } from 'node:test'

/**
 * The single-character shortcut switch (WCAG 2.1.4) and customizable bindings.
 */

const storage = new Map()
globalThis.window = {
  localStorage: {
    getItem: (key) => (storage.has(key) ? storage.get(key) : null),
    setItem: (key, value) => { storage.set(key, String(value)) },
    removeItem: (key) => { storage.delete(key) },
  },
}

const {
  SHORTCUT_ACTIONS,
  parseShortcutPreference,
  setShortcutsEnabled,
  shortcutsEnabled,
  normalizeBinding,
  eventToBinding,
  isSingleCharBinding,
  formatShortcut,
  getShortcutBinding,
  hasCustomShortcutBindings,
  setShortcutBinding,
  resetShortcutBinding,
  resetAllShortcutBindings,
  matchesShortcut,
  onShortcutsChange,
} = await import('../lib/shortcuts.js')

beforeEach(() => {
  storage.clear()
  setShortcutsEnabled(true)
  resetAllShortcutBindings()
})

describe('shortcut preference', () => {
  it('treats an absent or unreadable value as the default: enabled', () => {
    assert.equal(parseShortcutPreference(null), true)
    assert.equal(parseShortcutPreference(undefined), true)
    assert.equal(parseShortcutPreference('on'), true)
    assert.equal(parseShortcutPreference(''), true)
    assert.equal(parseShortcutPreference('off'), false)
  })

  it('persists the switch across reads', () => {
    setShortcutsEnabled(false)
    assert.equal(storage.get('mdrive-shortcuts'), 'off')
    assert.equal(shortcutsEnabled(), false)
    setShortcutsEnabled(true)
    assert.equal(storage.get('mdrive-shortcuts'), 'on')
    assert.equal(shortcutsEnabled(), true)
  })

  it('coerces anything truthy to enabled and anything falsy to disabled', () => {
    assert.equal(setShortcutsEnabled(0), false)
    assert.equal(setShortcutsEnabled('yes'), true)
  })
})

describe('customizable shortcut bindings', () => {
  it('exposes the 8 customizable actions with sensible defaults', () => {
    assert.equal(SHORTCUT_ACTIONS.length, 8)
    assert.equal(getShortcutBinding('search'), '/')
    assert.equal(getShortcutBinding('rename'), 'F2')
    assert.equal(getShortcutBinding('downloadArchive'), 'Mod+Shift+D')
    assert.equal(hasCustomShortcutBindings(), false)
  })

  it('converts KeyboardEvents into canonical bindings without double-prefixing shifted symbols', () => {
    assert.equal(eventToBinding({ key: '?', shiftKey: true }), '?')
    assert.equal(eventToBinding({ key: '/', shiftKey: false }), '/')
    assert.equal(eventToBinding({ key: 'd', ctrlKey: true, shiftKey: true }), 'Mod+Shift+D')
    assert.equal(eventToBinding({ key: 'F2' }), 'F2')
    assert.equal(eventToBinding({ key: ' ' }), 'Space')
    assert.equal(eventToBinding({ key: 'Escape' }), null)
    assert.equal(eventToBinding({ key: 'Tab' }), null)
    assert.equal(eventToBinding({ key: 'Shift', shiftKey: true }), null)
    assert.equal(normalizeBinding('ctrl+alt+r'), 'Mod+Alt+R')
  })

  it('distinguishes single-character shortcuts from modifier chords', () => {
    assert.equal(isSingleCharBinding('/'), true)
    assert.equal(isSingleCharBinding('?'), true)
    assert.equal(isSingleCharBinding('R'), true)
    assert.equal(isSingleCharBinding('Space'), true)
    assert.equal(isSingleCharBinding('Mod+Shift+D'), false)
    assert.equal(isSingleCharBinding('Alt+R'), false)
    assert.equal(isSingleCharBinding('F2'), false)
  })

  it('formats bindings cleanly for display', () => {
    assert.equal(formatShortcut(''), '未设置')
    assert.equal(formatShortcut('Delete'), 'Del')
    assert.equal(formatShortcut('Space'), '空格')
  })

  it('persists custom bindings, detects conflicts, and supports force override & reset', () => {
    const res1 = setShortcutBinding('refresh', 'Alt+R')
    assert.equal(res1.ok, true)
    assert.equal(getShortcutBinding('refresh'), 'Alt+R')
    assert.equal(hasCustomShortcutBindings(), true)
    assert.ok(storage.get('mdrive-shortcut-bindings').includes('Alt+R'))

    // Conflict with 'rename' (default F2)
    const conflict = setShortcutBinding('refresh', 'F2')
    assert.equal(conflict.ok, false)
    assert.equal(conflict.conflictId, 'rename')

    // Force override clears conflicting action and assigns F2 to refresh
    const forced = setShortcutBinding('refresh', 'F2', { force: true })
    assert.equal(forced.ok, true)
    assert.equal(getShortcutBinding('refresh'), 'F2')
    assert.equal(getShortcutBinding('rename'), '')

    resetShortcutBinding('refresh')
    assert.equal(getShortcutBinding('refresh'), 'R')
    resetAllShortcutBindings()
    assert.equal(getShortcutBinding('rename'), 'F2')
    assert.equal(hasCustomShortcutBindings(), false)
  })

  it('asks before restoring a default that is now assigned to another action', () => {
    setShortcutBinding('refresh', 'F2', { force: true })
    const before = storage.get('mdrive-shortcut-bindings')
    const conflict = resetShortcutBinding('rename')
    assert.equal(conflict.ok, false)
    assert.equal(conflict.conflictId, 'refresh')
    assert.equal(conflict.binding, 'F2')
    assert.equal(getShortcutBinding('rename'), '')
    assert.equal(getShortcutBinding('refresh'), 'F2')
    assert.equal(storage.get('mdrive-shortcut-bindings'), before)

    assert.equal(setShortcutBinding('rename', conflict.binding, { force: true }).ok, true)
    assert.equal(getShortcutBinding('rename'), 'F2')
    assert.equal(getShortcutBinding('refresh'), '')
    assert.equal(matchesShortcut({ key: 'F2' }, 'rename'), true)
    assert.equal(matchesShortcut({ key: 'F2' }, 'refresh'), false)
  })

  it('matchesShortcut respects single-key toggle for custom single-char keys while keeping chords active', () => {
    setShortcutBinding('refresh', 'K')
    setShortcutBinding('rename', 'Alt+N')
    assert.equal(matchesShortcut({ key: 'k' }, 'refresh'), true)
    assert.equal(matchesShortcut({ key: 'n', altKey: true }, 'rename'), true)

    setShortcutsEnabled(false)
    assert.equal(matchesShortcut({ key: 'k' }, 'refresh'), false)
    assert.equal(matchesShortcut({ key: 'n', altKey: true }, 'rename'), true)
  })

  it('notifies subscribers on binding changes and supports unsubscribe', () => {
    let count = 0
    const off = onShortcutsChange(() => { count += 1 })
    setShortcutBinding('refresh', 'Alt+R')
    assert.equal(count, 1)
    off()
    resetAllShortcutBindings()
    assert.equal(count, 1)
  })
})
