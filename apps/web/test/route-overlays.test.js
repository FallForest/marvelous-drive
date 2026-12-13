import assert from 'node:assert/strict'
import { it } from 'node:test'
import { installFakeDom } from './fake-dom.js'
import { closeAllLayers, closeRouteLayers, confirmDialog, dialog, drawer } from '../lib/ui.js'

it('navigation closes preview layers topmost first, leaving a guarded editor untouched', async () => {
  installFakeDom()
  const closed = []
  const preview = drawer({ title: 'Preview', routeScoped: true, onClose: () => closed.push('preview') })
  const details = dialog({ title: 'Details', routeScoped: true, onClose: () => closed.push('details') })
  let guarded = false
  const editor = drawer({ title: 'Editor', beforeClose: () => { guarded = true; return true; } })
  const active = document.activeElement
  assert.ok(editor.el.contains(active))
  assert.equal(closeRouteLayers(), 2)
  assert.deepEqual(closed, ['details', 'preview'])
  assert.equal(preview.scrim.isConnected, false)
  assert.equal(details.scrim.isConnected, false)
  assert.equal(editor.closed, false)
  assert.equal(guarded, false)
  assert.equal(document.activeElement, active)
  assert.equal(closeRouteLayers(), 0)
  await editor.close()
})

it('cancels an unanswered version-restore confirmation on navigation', async () => {
  installFakeDom()
  const pending = confirmDialog({ title: 'Restore?', routeScoped: true })
  assert.equal(closeRouteLayers(), 1)
  assert.equal(await pending, false)
})

it('a route change does not affect dialog close behavior outside the preview scope', () => {
  installFakeDom()
  let closes = 0
  const ordinary = dialog({ title: 'Settings', onClose: () => { closes += 1; } })
  assert.equal(closeRouteLayers(), 0)
  assert.equal(ordinary.closed, false)
  assert.equal(closeAllLayers(), 1)
  assert.equal(ordinary.closed, true)
  assert.equal(closes, 1)
})
