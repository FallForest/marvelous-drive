import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { installFakeDom } from './fake-dom.js'
import { buildIndex } from '../lib/state.js'
import { chooseFolder } from '../lib/move.js'
import { nodePagePath, createRouteData } from '../lib/route-data.js'
import { renderSelectionBar } from '../ui/chrome.js'
import { openSettingsDialog } from '../ui/settings.js'
import { renderAuth } from '../lib/auth.js'
import { api } from '../lib/api.js'

function withFakeEnv(fn) {
  const prevDoc = globalThis.document
  const prevWin = globalThis.window
  const prevRaf = globalThis.requestAnimationFrame
  const prevStorage = globalThis.localStorage
  const store = new Map()
  const dom = installFakeDom()
  const proto = Object.getPrototypeOf(dom.document.createElement('div'))
  if (!proto.replaceChildren) {
    proto.replaceChildren = function replaceChildren(...nodes) {
      this.textContent = ''
      for (const n of nodes) if (n) this.appendChild(n)
    }
  }
  if (!('childElementCount' in proto)) {
    Object.defineProperty(proto, 'childElementCount', { get() { return this.children.length }, configurable: true })
  }
  globalThis.localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => { store.set(k, String(v)) },
    removeItem: (k) => { store.delete(k) },
  }
  try {
    return fn(dom)
  } finally {
    globalThis.document = prevDoc
    globalThis.window = prevWin
    globalThis.requestAnimationFrame = prevRaf
    globalThis.localStorage = prevStorage
  }
}

describe('P0 web features', () => {
  it('chooseFolder in copy mode enables the current parent folder while blocking self/descendants', () => {
    withFakeEnv((dom) => {
      const folderA = { id: 'f-a', name: 'Folder A', kind: 'folder', parentId: null }
      const folderB = { id: 'f-b', name: 'Folder B', kind: 'folder', parentId: 'f-a' }
      const file1 = { id: 'n-1', name: 'doc.txt', kind: 'file', parentId: 'f-a' }
      const index = buildIndex([folderA, folderB, file1])

      const pickPromise = chooseFolder({ index, nodes: [file1], mode: 'copy', confirmLabel: '复制', rootLabel: '我的云盘' })
      const currentOption = dom.document.querySelector('[data-folder-id="f-a"]')
      assert.ok(currentOption)
      assert.equal(currentOption.disabled, false)
      const confirmBtn = Array.from(dom.document.querySelectorAll('button')).find((b) => b.textContent === '复制')
      assert.ok(confirmBtn)
      confirmBtn.emit('click')
      return pickPromise.then((picked) => assert.equal(picked, 'f-a'))
    })
  })

  it('nodePagePath and createRouteData forward workspaceId only when provided', async () => {
    const bare = nodePagePath({ name: 'drive', folderId: null })
    assert.equal(bare.includes('workspace='), false)

    const scoped = nodePagePath({ name: 'drive', folderId: null }, { workspaceId: 'ws-123' })
    assert.ok(scoped.includes('workspace=ws-123'))

    const calls = []
    const mockApi = {
      get: async (path) => {
        calls.push(path)
        return { nodes: [], stats: {} }
      },
    }
    const rd = createRouteData(mockApi)
    await rd.load({ name: 'drive', folderId: null }, { workspaceId: 'ws-123' })
    assert.ok(calls.some((p) => p.includes('/nodes?') && p.includes('workspace=ws-123')))
    assert.ok(calls.some((p) => p === '/nodes?kind=folder&workspace=ws-123'))
  })

  it('renderSelectionBar includes 复制到… when onCopy is provided', () => {
    withFakeEnv(() => {
      const withoutCopy = renderSelectionBar({
        nodes: [{ id: '1', name: 'a.txt', kind: 'file' }],
        count: 1,
        inTrash: false,
        onRestore: () => {},
        onDownload: () => {},
        onMove: () => {},
        onDelete: () => {},
        onClear: () => {},
      })
      assert.equal(withoutCopy.querySelector('[aria-label="将所选项目复制到…"]'), null)

      const withCopy = renderSelectionBar({
        nodes: [{ id: '1', name: 'a.txt', kind: 'file' }],
        count: 1,
        inTrash: false,
        onRestore: () => {},
        onDownload: () => {},
        onMove: () => {},
        onCopy: () => {},
        onDelete: () => {},
        onClear: () => {},
      })
      assert.ok(withCopy.querySelector('[aria-label="将所选项目复制到…"]'))
    })
  })

  it('renderAuth hides registration toggle when allowRegister is false', async () => {
    await withFakeEnv(async (dom) => {
      const prevGet = api.get
      api.get = async () => ({ allowRegister: false })
      try {
        const root = dom.document.createElement('div')
        dom.document.body.appendChild(root)
        const handle = renderAuth(root, { allowRegister: false })
        const toggle = root.querySelector('.auth-foot .btn-link')
        assert.ok(toggle)
        assert.equal(toggle.hidden, true)
        handle.destroy()
      } finally {
        api.get = prevGet
      }
    })
  })

  it('openSettingsDialog keeps 4 tabs and renders account security rows in system tab', () => {
    withFakeEnv((dom) => {
      const dlg = openSettingsDialog({
        user: { id: 1, email: 'user@example.com', name: 'Tester' },
        onEditProfile: () => {},
        onChangePassword: () => {},
        onRevokeSessions: () => {},
      })
      const tabs = dom.document.querySelectorAll('.settings-rail [role="tab"]')
      assert.equal(tabs.length, 4)

      const sysTab = dom.document.querySelector('.settings-rail [data-tab="system"]')
      sysTab.emit('click')
      const labels = Array.from(dom.document.querySelectorAll('.settings-pane .settings-row-label')).map((el) => el.textContent)
      assert.ok(labels.includes('显示名称'))
      assert.equal(dom.document.querySelector('.settings-pane .settings-row-val')?.textContent, 'Tester')
      assert.ok(labels.includes('修改密码'))
      assert.ok(labels.includes('退出其他设备'))
      dlg.close()
    })
  })
})
