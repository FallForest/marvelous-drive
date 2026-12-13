#!/usr/bin/env node
/**
 * Storage-surface check: the parts of the "storing things" story only a browser
 * can prove — the folder ZIP entry in the row menu, the storage breakdown in the
 * sidebar footer, and the archive actually being produced.
 *
 *   node scripts/storage-check.mjs [--server URL]
 */

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { readZip } from '../apps/server/src/text/zip-read.js'
import { serverUrl, runBrowserCheck, signUpInPage, sleep } from './lib/browser.mjs'

const server = serverUrl()

process.exit(await runBrowserCheck({ title: 'Storage surface check', network: true }, async (page, check) => {
  await page.navigate(server + '/', { settle: 1300 })
  const session = await signUpInPage(page, { prefix: 'storage', password: 'storage check password' })
  check('signed in', typeof session.token === 'string' && session.token.length > 20)

  const downloadPath = page.downloadDirectory()
  const downloads = []
  const completed = new Set()
  const onEvent = page.onEvent.bind(page)
  page.onEvent = (event) => {
    if (event.method === 'Browser.downloadWillBegin') downloads.push(event.params)
    if (event.method === 'Browser.downloadProgress' && event.params.state === 'completed') completed.add(event.params.guid)
    return onEvent(event)
  }
  await page.send('Browser.setDownloadBehavior', { behavior: 'allowAndName', downloadPath, eventsEnabled: true })

  const seeded = await page.run(async () => {
    const token = localStorage.getItem('mdrive-token')
    const headers = { authorization: 'Bearer ' + token }
    const post = (path, payload) => fetch(path, {
      method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify(payload),
    })
    const folder = await (await post('/api/v1/nodes', { name: '报告', kind: 'folder' })).json()
    const put = (query, payload, type) => fetch('/api/v1/uploads?' + query, {
      method: 'PUT', headers: { ...headers, 'content-type': type }, body: payload,
    })
    await put('parentId=' + folder.node.id + '&name=slides.pptx', new Uint8Array(2000), 'application/octet-stream')
    await put('name=chart.png', new Uint8Array(4000), 'image/png')
    const notes = await (await put('name=notes.md', '# notes', 'text/markdown')).json()
    return { folder: folder.node.id, notes: notes.node.id }
  })
  check('seed data created', typeof seeded.folder === 'string')

  await page.reload({ settle: 2000 })

  const sidebarText = await page.evaluate("document.querySelector('.storage') ? document.querySelector('.storage').innerText : ''")
  check('sidebar shows the breakdown', /文档|图片/.test(sidebarText), JSON.stringify(sidebarText))
  const kindCount = await page.evaluate("document.querySelectorAll('.storage-kinds span').length")
  check('breakdown lists at most three kinds', kindCount > 0 && kindCount <= 3, String(kindCount))

  const opened = await page.run((folderId) => {
    const row = Array.from(document.querySelectorAll('[data-id]')).find((element) => element.getAttribute('data-id') === folderId)
    if (!row) return 'row missing'
    const more = row.querySelector('[data-action="more"]')
    if (!more) return 'menu button missing'
    more.click()
    return 'ok'
  }, seeded.folder)
  check('folder row menu opens', opened === 'ok', opened)
  await sleep(400)

  const menuLabels = await page.evaluate("Array.from(document.querySelectorAll('.menu-item')).map((node) => node.innerText.trim())")
  check('menu offers "下载为 ZIP"', menuLabels.some((label) => /下载为 ZIP/.test(label)), JSON.stringify(menuLabels))

  // Download selected through the actual batch control. A folder must not
  // disappear merely because a flat file sits next to it in the selection.
  await page.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 })
  await page.waitFor("!document.querySelector('.menu')")
  const downloadSelection = async (ids) => {
    const preceding = downloads.length
    const point = await page.run((selection) => {
      for (const id of selection) document.querySelector('.frow[data-id="' + id + '"] .pick').click()
      const button = document.querySelector('.sel-bar [aria-label="下载所选项目"]')
      const rect = button.getBoundingClientRect()
      return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 }
    }, ids)
    await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...point, button: 'left', clickCount: 1 })
    await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...point, button: 'left', clickCount: 1 })
    const started = Date.now()
    let item
    while (Date.now() - started < 10000) {
      item = downloads.slice(preceding).find((download) => completed.has(download.guid))
      if (item) break
      await sleep(100)
    }
    await page.run(() => document.querySelector('.sel-bar .sel-close').click())
    await page.waitFor("!document.querySelector('.sel-bar')")
    return item && { name: item.suggestedFilename, bytes: readFileSync(join(downloadPath, item.guid)) }
  }
  const folderOnly = await downloadSelection([seeded.folder])
  const folderZip = folderOnly?.name.endsWith('.zip') ? readZip(folderOnly.bytes) : undefined
  check('downloading a selected folder saves a ZIP with its child',
    folderZip?.get('报告/slides.pptx')?.equals(Buffer.alloc(2000)) === true && !folderZip.has('notes.md'),
    folderOnly?.name || 'no download')
  const mixed = await downloadSelection([seeded.folder, seeded.notes])
  const mixedZip = mixed?.name.endsWith('.zip') ? readZip(mixed.bytes) : undefined
  check('a mixed selection saves the selected file and the folder contents in one ZIP',
    mixedZip?.get('notes.md')?.toString('utf8') === '# notes'
    && mixedZip.get('报告/slides.pptx')?.equals(Buffer.alloc(2000)) === true && !mixedZip.has('chart.png'),
    mixed?.name || 'no download')

  const fileOnly = await downloadSelection([seeded.notes])
  check('selecting only a file still saves it separately rather than packaging a ZIP',
    fileOnly?.name === 'notes.md' && fileOnly.bytes.toString('utf8') === '# notes',
    fileOnly?.name || 'no download')

  // The API also handles direct requests with a mixed selection.
  const selection = await page.run(async () => {
    const token = localStorage.getItem('mdrive-token')
    const headers = { authorization: 'Bearer ' + token }
    const nodes = await fetch('/api/v1/nodes', { headers }).then((response) => response.json())
    const folder = nodes.nodes.find((node) => node.kind === 'folder')
    const file = nodes.nodes.find((node) => node.kind === 'file')
    const response = await fetch('/api/v1/nodes/archive', {
      method: 'POST', headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ ids: [folder.id, file.id] }),
    })
    const payload = await response.json()
    return { status: response.status, name: payload.node && payload.node.name, size: payload.node && payload.node.size }
  })
  check('selection archive is created', selection.status === 201 && /^selection-2-items\.zip$/.test(selection.name || ''), JSON.stringify(selection))
  check('selection archive has bytes', (selection.size || 0) > 0, String(selection.size))

  const archive = await page.run(async () => {
    const token = localStorage.getItem('mdrive-token')
    const nodes = await fetch('/api/v1/nodes', { headers: { authorization: 'Bearer ' + token } }).then((response) => response.json())
    const folder = nodes.nodes.find((node) => node.kind === 'folder' && node.name === '报告')
    const response = await fetch('/api/v1/nodes/' + folder.id + '/archive', {
      method: 'POST', headers: { authorization: 'Bearer ' + token },
    })
    const payload = await response.json()
    return { status: response.status, name: payload.node && payload.node.name, size: payload.node && payload.node.size }
  })
  check('folder archive is created', archive.status === 201 && /\.zip$/.test(archive.name || ''), JSON.stringify(archive))

  await page.shot('storage-surface')
  check('no console errors', page.consoleErrors.length === 0, page.consoleErrors.slice(0, 2).join(' | '))
}))
