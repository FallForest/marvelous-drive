#!/usr/bin/env node
/**
 * Feature surface check: the parts of the 0.3/0.4 UI that only a real browser can
 * prove — thumbnails in the list, the batch selection bar (download / move /
 * delete), draggable rows, and the duplicates drawer.
 *
 *   node scripts/feature-check.mjs [--server URL]
 */

import { serverUrl, runBrowserCheck, sleep } from './lib/browser.mjs'

const server = serverUrl()

process.exit(await runBrowserCheck({ title: 'Feature surface check' }, async (page, check) => {
  await page.navigate(server + '/?t=' + Date.now(), { settle: 1300 })

  const seeded = await page.run(async () => {
    const email = 'v2-' + Date.now() + '@example.com'
    const body = JSON.stringify({ email, password: 'feature check' })
    const json = { 'content-type': 'application/json' }
    await fetch('/api/v1/auth/register', { method: 'POST', headers: json, body })
    const login = await fetch('/api/v1/auth/login', { method: 'POST', headers: json, body }).then((r) => r.json())
    const headers = { authorization: 'Bearer ' + login.token }
    const post = (path, payload) => fetch(path, {
      method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify(payload),
    }).then((r) => r.json())
    const folder = await post('/api/v1/nodes', { name: '目标', kind: 'folder' })
    // A 1x1 PNG: the smallest thing the server will accept as an image thumbnail.
    const png = Uint8Array.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a,0,0,0,0x0d,0x49,0x48,0x44,0x52,0,0,0,1,0,0,0,1,8,6,0,0,0,0x1f,0x15,0xc4,0x89,0,0,0,0x0a,0x49,0x44,0x41,0x54,0x78,0x9c,0x63,0,1,0,0,5,0,1,0x0d,0x0a,0x2d,0xb4,0,0,0,0,0x49,0x45,0x4e,0x44,0xae,0x42,0x60,0x82])
    const put = (name, type, payload) => fetch('/api/v1/uploads?name=' + encodeURIComponent(name), {
      method: 'PUT', headers: { ...headers, 'content-type': type }, body: payload,
    })
    await put('shot.png', 'image/png', png)
    await put('dupA.txt', 'text/plain', 'identical content')
    await put('dupB.txt', 'text/plain', 'identical content')
    await put('dupC.txt', 'text/plain', 'identical content')
    localStorage.setItem('mdrive-token', login.token)
    return { folder: folder.node.id }
  })
  check('seed data created', typeof seeded.folder === 'string', JSON.stringify(seeded))

  await page.navigate(server + '/?t=' + Date.now(), { settle: 2200 })

  const rows = await page.evaluate("document.querySelectorAll('[data-id]').length")
  check('rows rendered', rows >= 3, String(rows))

  const thumbs = await page.evaluate("document.querySelectorAll('.thumb, .row-thumb, .frow img').length")
  check('image row shows a thumbnail', thumbs >= 1, String(thumbs))

  // A plain click opens now, so selection is driven by the row checkbox — the
  // gesture the UI actually offers (lib/row-action.js).
  await page.run(() => {
    const boxes = Array.from(document.querySelectorAll('[data-id] .pick'))
    boxes[0].click()
    boxes[1].click()
  })
  await sleep(400)

  const bar = await page.evaluate("(document.querySelector('.sel-bar') || {}).innerText || ''")
  check('selection bar appears', /已选择 2 项/.test(bar), JSON.stringify(bar))
  check('batch move button present', /移动/.test(bar), JSON.stringify(bar))

  const draggable = await page.evaluate("Array.from(document.querySelectorAll('[data-id]')).filter((n) => n.getAttribute('draggable') === 'true').length")
  check('rows are draggable', draggable >= 3, String(draggable))

  await page.run(() => document.querySelector('.topbar [aria-label="设置"]').click())
  await page.waitFor("document.querySelector('.settings-tab[data-tab=system]')")
  await page.run(() => document.querySelector('.settings-tab[data-tab=system]').click())
  const cleanup = await page.run(() => [...document.querySelectorAll('.settings-row')].find((row) => row.textContent === '重复文件清理')?.textContent)
  check('workspace settings offer duplicate cleanup', cleanup === '重复文件清理')
  await page.run(() => [...document.querySelectorAll('.settings-row')].find((row) => row.textContent === '重复文件清理').click())
  await page.waitFor("document.querySelector('.duplicates-drawer .dup-group')")
  const dup = await page.evaluate("document.querySelector('.duplicates-drawer').innerText")
  check('duplicates drawer lists three copies', /3 个文件/.test(dup), JSON.stringify(dup.slice(0, 140)))
  await page.shot('duplicates')

  const ids = await page.run(async () => {
    const headers = { authorization: 'Bearer ' + localStorage.getItem('mdrive-token') }
    const response = await fetch('/api/v1/storage/duplicates', { headers })
    return (await response.json()).groups[0].nodes.map((item) => item.id)
  })
  await page.run(() => [...document.querySelectorAll('.dup-group button')].find((button) => button.textContent === '只保留第一个').click())
  await page.waitFor("document.querySelector('.dialog:not(.is-closing) .btn-danger')")
  const changed = await page.run(async (id) => {
    const headers = { authorization: 'Bearer ' + localStorage.getItem('mdrive-token'), 'content-type': 'text/plain' }
    const response = await fetch('/api/v1/files/' + id + '/content', { method: 'PUT', headers, body: 'new working content' })
    return response.ok
  }, ids[1])
  check('a copy is edited while the cleanup confirmation is open', changed)
  await page.run(() => document.querySelector('.dialog:not(.is-closing) .btn-danger').click())
  await page.waitFor("document.querySelector('.toast.is-warning')?.textContent.includes('已移除 1 个副本')")
  const result = await page.run(async (wanted) => {
    const headers = { authorization: 'Bearer ' + localStorage.getItem('mdrive-token') }
    const read = async (id) => (await (await fetch('/api/v1/nodes/' + id, { headers })).json()).node
    const [keeper, changed, duplicate] = await Promise.all(wanted.map(read))
    const edit = await (await fetch('/api/v1/files/' + changed.id + '/content', { headers })).text()
    return { keeper: keeper.deletedAt, edited: changed.deletedAt, duplicate: duplicate.deletedAt, edit,
      message: document.querySelector('.toast.is-warning').innerText }
  }, ids)
  check('cleanup keeps the original and the changed copy, recycling only the true duplicate',
    !result.keeper && !result.edited && !!result.duplicate && result.edit === 'new working content', JSON.stringify(result))
  check('the cleanup report counts one recycled file and one skipped file',
    result.message.includes('已移除 1 个副本') && result.message.includes('跳过 1 个'), result.message)
  await page.waitFor("!document.querySelector('.duplicates-drawer .dup-group')")
  const errors = page.consoleErrors.slice()
  const conflict = errors.findIndex((line) => /409 \(Conflict\)/.test(line))
  if (conflict >= 0) errors.splice(conflict, 1)
  check('no unexpected console errors', errors.length === 0, errors.slice(0, 2).join(' | '))
}))
