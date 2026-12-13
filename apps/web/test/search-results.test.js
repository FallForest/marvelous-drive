import assert from 'node:assert/strict'
import { it } from 'node:test'
import { installFakeDom } from './fake-dom.js'
import { buildContext } from '../lib/context.js'
import { renderFileList } from '../lib/files.js'
import { visibleNodes } from '../lib/views.js'
import { selectionInRows } from '../lib/state.js'
import { store } from '../lib/session.js'

for (const view of ['list', 'grid']) {
  it('uses the displayed ' + view + ' order for Shift selection and gallery navigation in search', () => {
    installFakeDom()
    const hits = [
      { id: 'c', kind: 'file', name: 'C.png', size: 20 },
      { id: 'a', kind: 'file', name: 'A.png', size: 30 },
      { id: 'b', kind: 'file', name: 'B.png', size: 10 },
      { id: 'd', kind: 'file', name: 'D.png', size: 40 },
    ]
    store.set({
      route: { name: 'search', query: 'png' }, searchResults: hits,
      sortKey: 'size', sortDir: 'desc', view,
      selection: new Set(), anchorId: null, serverSorted: false,
    })
    const ctx = buildContext([], null)
    const list = renderFileList({ ...ctx, state: { ...ctx.state, nodes: hits } })
    const rows = list.querySelectorAll(view === 'list' ? '.frow' : '.gcard')
    const ids = [...rows].map((row) => row.dataset.id)
    assert.deepEqual(ids, ['d', 'a', 'c', 'b'])
    rows[1].emit('click', { ctrlKey: true })
    rows[3].emit('click', { shiftKey: true })
    assert.deepEqual([...store.state.selection].sort(), ids.slice(1).sort())
    assert.deepEqual(visibleNodes().map((row) => row.id), ids)
    assert.deepEqual(hits.map((row) => row.id), ['c', 'a', 'b', 'd'])
  })
}

it('drops hidden folders from batch actions while keeping selected rows in pick order', () => {
  const picked = new Set(['last', 'sidebar-only', 'first'])
  const rows = [{ id: 'first' }, { id: 'other' }, { id: 'last' }]
  assert.deepEqual([...selectionInRows(picked, rows)], ['last', 'first'])
  assert.equal(selectionInRows(picked, []).size, 0)
  assert.equal(selectionInRows(null, rows).size, 0)
})
