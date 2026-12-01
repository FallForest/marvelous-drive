import assert from 'node:assert/strict'
import { describe, it, beforeEach } from 'node:test'
import {
  ROW_ACTION, rowAction, openKind, isSelectionClick, isRepeatClick, noteOpen, resetClickGuard,
} from '../lib/row-action.js'

/**
 * The click model is a rule, not a detail: a plain click acts, the checkbox and
 * the modifier keys select. These tests pin the rule so a future "let's add a
 * dblclick" cannot quietly bring Explorer back.
 */

const folder = { id: 'f1', kind: 'folder', name: '项目' }
const file = { id: 'n1', kind: 'file', name: '说明.md' }
const otherFile = { id: 'n2', kind: 'file', name: '预算.md' }

/** A pointer click: detail > 0 and finite coordinates, like Chrome sends. */
const click = (detail, x, y) => ({ detail, clientX: x, clientY: y })

describe('rowAction', () => {
  it('opens in the drive, in starred and in search', () => {
    for (const route of ['drive', 'starred', 'search']) {
      assert.equal(rowAction(route, folder), ROW_ACTION.OPEN)
      assert.equal(rowAction(route, file), ROW_ACTION.OPEN)
    }
  })

  it('only selects in the trash', () => {
    assert.equal(rowAction('trash', folder), ROW_ACTION.SELECT)
    assert.equal(rowAction('trash', file), ROW_ACTION.SELECT)
  })

  it('selects when there is no node', () => {
    assert.equal(rowAction('drive', null), ROW_ACTION.SELECT)
  })
})

describe('openKind', () => {
  it('navigates folders and previews files', () => {
    assert.equal(openKind(folder), 'folder')
    assert.equal(openKind(file), 'preview')
    assert.equal(openKind(null), 'preview')
  })
})

describe('isSelectionClick', () => {
  it('treats ctrl, cmd and shift as selection', () => {
    assert.equal(isSelectionClick({ ctrlKey: true }), true)
    assert.equal(isSelectionClick({ metaKey: true }), true)
    assert.equal(isSelectionClick({ shiftKey: true }), true)
  })

  it('treats a bare click as an action', () => {
    assert.equal(isSelectionClick({}), false)
    assert.equal(isSelectionClick(undefined), false)
  })
})

describe('double-click echo', () => {
  beforeEach(() => resetClickGuard())

  it('swallows the second press of a real double click', () => {
    noteOpen(file, click(1, 320, 240), 1000)
    assert.equal(isRepeatClick(file, click(2, 321, 241), null, 1100), true)
  })

  it('treats a detail 2 press as a double click however late it lands', () => {
    noteOpen(file, click(1, 320, 240), 1000)
    // A fresh detail 1 press is let through once the fallback window has passed.
    assert.equal(isRepeatClick(file, click(1, 320, 240), null, 1400), false)
    assert.equal(isRepeatClick(file, click(1, 320, 240), null, 5000), false)
    // detail > 1 is the browser's own continuous-click verdict: no app-side cap.
    assert.equal(isRepeatClick(file, click(2, 320, 240), null, 1400), true)
    assert.equal(isRepeatClick(file, click(2, 320, 240), null, 5000), true)
  })

  it('lets a click on another row at another place through', () => {
    noteOpen(file, click(1, 320, 240), 1000)
    // The reported bug: click A, Escape, click B 18ms later. Different file,
    // different row, and detail is 1 because it is a fresh press.
    assert.equal(isRepeatClick(otherFile, click(1, 320, 316), null, 1018), false)
    assert.equal(isRepeatClick(folder, click(1, 180, 120), null, 1018), false)
  })

  it('lets a click on the same row at another place through', () => {
    noteOpen(file, click(1, 320, 240), 1000)
    assert.equal(isRepeatClick(file, click(1, 620, 240), null, 1018), false)
    assert.equal(isRepeatClick(file, click(2, 320, 240 + 40), null, 1018), false)
  })

  it('does not swallow a same-id pointer press that is not a double click', () => {
    noteOpen(file, click(1, 320, 240), 1000)
    assert.equal(isRepeatClick(file, click(1, 320, 240), null, 1100), false)
  })

  it('protects the rebuilt row under the pointer after a folder opens', () => {
    noteOpen(folder, click(1, 300, 200), 1000)
    // The rows were re-created: the echo is a detail 1 click on whatever row is
    // now under the same point inside the folder that just opened.
    assert.equal(isRepeatClick(otherFile, click(1, 302, 198), folder.id, 1050), true)
    // A double click's second press lands on the rebuilt page too.
    assert.equal(isRepeatClick(otherFile, click(2, 300, 200), folder.id, 1050), true)
  })

  it('resets the folder protection once another folder is entered', () => {
    noteOpen(folder, click(1, 300, 200), 1000)
    assert.equal(isRepeatClick(otherFile, click(1, 300, 200), 'other-folder', 1050), false)
    assert.equal(isRepeatClick(otherFile, click(1, 300, 200), null, 1050), false)
  })

  it('keeps the folder protection for detail 1 only inside the echo window', () => {
    noteOpen(folder, click(1, 300, 200), 1000)
    // detail 1 is the fallback: inside the window it is the rebuilt-row echo...
    assert.equal(isRepeatClick(otherFile, click(1, 300, 200), folder.id, 1000 + 319), true)
    // ...and beyond it the app can no longer tell, so it lets the press through.
    assert.equal(isRepeatClick(otherFile, click(1, 300, 200), folder.id, 1000 + 320), false)
    assert.equal(isRepeatClick(otherFile, click(1, 300, 200), folder.id, 1447), false)
    // detail 2 in the folder the click opened is still the double click, no cap.
    assert.equal(isRepeatClick(otherFile, click(2, 300, 200), folder.id, 1447), true)
    assert.equal(isRepeatClick(otherFile, click(2, 300, 200), folder.id, 5000), true)
  })

  it('does not swallow a non-pointer activation', () => {
    noteOpen(folder, click(1, 300, 200), 1000)
    // Enter on a row, a scripted .click(), or a click with no coordinates: none
    // of these is the echo of a physical press.
    assert.equal(isRepeatClick(otherFile, { detail: 0, clientX: 0, clientY: 0 }, folder.id, 1050), false)
    assert.equal(isRepeatClick(otherFile, { detail: 0 }, folder.id, 1050), false)
    assert.equal(isRepeatClick(otherFile, { detail: 1 }, folder.id, 1050), false)
    assert.equal(isRepeatClick(otherFile, { detail: 1, clientX: NaN, clientY: 200 }, folder.id, 1050), false)
    assert.equal(isRepeatClick(otherFile, null, folder.id, 1050), false)
  })

  it('forgets a record that came from no real pointer', () => {
    noteOpen(file, click(1, 320, 240), 1000)
    noteOpen(file, { detail: 0 }, 1010)
    assert.equal(isRepeatClick(file, click(2, 320, 240), null, 1020), false)
    // A node with no id has nothing to match on, so it clears the old record.
    noteOpen(file, click(1, 320, 240), 1030)
    noteOpen({ kind: 'file' }, click(1, 320, 240), 1040)
    assert.equal(isRepeatClick(file, click(2, 320, 240), null, 1050), false)
  })
})
