#!/usr/bin/env node
/**
 * Version history check: the drawer a file with history shows, and the two
 * actions it offers. The button must not appear on a v1 file at all.
 *
 *   node scripts/versions-check.mjs [--server URL]
 */

import { serverUrl, runBrowserCheck, signUpInPage, sleep } from './lib/browser.mjs'

const server = serverUrl()
const password = 'version check'

process.exit(await runBrowserCheck({ title: 'Version history check', network: false }, async (page, check) => {
  await page.navigate(server + '/?t=' + Date.now(), { settle: 1300 })

  const session = await signUpInPage(page, { prefix: 'ver', password })

  // Three writes to one node: two of them land in history.
  const seeded = await page.run(async (name) => {
    const token = localStorage.getItem('mdrive-token')
    const headers = { authorization: 'Bearer ' + token }
    const first = await fetch('/api/v1/uploads?name=' + encodeURIComponent(name), {
      method: 'PUT', headers: { ...headers, 'content-type': 'text/plain' }, body: 'first version',
    }).then((response) => response.json())
    for (const body of ['second version', 'third version']) {
      await fetch('/api/v1/files/' + first.node.id + '/content', {
        method: 'PUT', headers: { ...headers, 'content-type': 'text/plain' }, body,
      })
    }
    return { id: first.node.id }
  }, 'draft.txt')
  check('three versions written', typeof seeded.id === 'string', JSON.stringify(seeded))

  await page.navigate(server + '/?t=' + Date.now(), { settle: 2200 })
  await openRow(page, seeded.id)
  await sleep(1800)

  const footer = await visibleFooter(page)
  check('preview offers 历史版本', footer.some((text) => /历史版本/.test(text)), JSON.stringify(footer))

  await page.run(() => {
    const button = Array.from(document.querySelectorAll('.drawer-foot button')).find((node) => /历史版本/.test(node.innerText))
    if (button) button.click()
  })
  await sleep(1600)

  const rows = await page.evaluate("Array.from(document.querySelectorAll('.version-row')).map((r) => r.innerText.replace(/\\s+/g, ' ').trim())")
  check('history lists two older versions', rows.length === 2, JSON.stringify(rows))
  check('rows show v1 and v2', rows.some((text) => /v1/.test(text)) && rows.some((text) => /v2/.test(text)), JSON.stringify(rows))
  check('rows offer download and restore', rows.every((text) => /下载/.test(text) && /恢复/.test(text)), JSON.stringify(rows))

  // An editor may save again while the confirmation is open. The first
  // restore must fail without changing the file; only a new confirmation
  // against the refreshed history can proceed.
  const chooseRestore = async (version) => {
    await page.run((label) => {
      const row = [...document.querySelectorAll('.version-row')].find((item) => item.querySelector('.version-tag').textContent === label)
      ;[...row.querySelectorAll('button')].find((button) => button.textContent === '恢复').click()
    }, 'v' + version)
    await page.waitFor("document.querySelector('.dialog:not(.is-closing) .btn-primary')")
  }
  const confirm = () => page.run(() => document.querySelector('.dialog:not(.is-closing) .btn-primary').click())
  await page.run(() => {
    const fetchOriginal = window.fetch.bind(window)
    window.__versionRestoreCalls = []
    window.fetch = async (path, init) => {
      const isRestore = init?.method === 'POST' && String(path).endsWith('/restore')
      const response = await fetchOriginal(path, init)
      if (isRestore) window.__versionRestoreCalls.push({ expected: JSON.parse(init.body).expectedVersion, status: response.status })
      return response
    }
  })
  await chooseRestore(1)
  const newer = 'fourth version, saved elsewhere'
  const written = await page.run(async (id, text) => {
    const headers = { authorization: 'Bearer ' + localStorage.getItem('mdrive-token'), 'content-type': 'text/plain' }
    const response = await fetch('/api/v1/files/' + id + '/content', { method: 'PUT', headers, body: text })
    return response.ok && (await response.json()).node.version === 4
  }, seeded.id, newer)
  check('a concurrent edit creates v4 after the confirmation was shown', written)
  await confirm()
  await page.waitFor("window.__versionRestoreCalls[0]?.status === 409")
  await page.waitFor("Array.from(document.querySelectorAll('.version-tag')).some((tag) => tag.textContent === 'v3')")
  const callsAfterConflict = await page.evaluate('window.__versionRestoreCalls')
  const readFile = (suffix) => page.run(async (id, rest) => {
    const headers = { authorization: 'Bearer ' + localStorage.getItem('mdrive-token') }
    return (await fetch('/api/v1/files/' + id + rest, { headers })).text()
  }, seeded.id, suffix)
  check('a conflict keeps v4 intact, refreshes history, and never retries the write automatically',
    callsAfterConflict.length === 1 && callsAfterConflict[0].expected === 3 && await readFile('/content') === newer)

  await chooseRestore(1)
  check('the new confirmation explicitly says v4 will be kept in history',
    await page.evaluate("document.querySelector('.dialog:not(.is-closing)').innerText.includes('当前 v4')"))
  await confirm()
  await page.waitFor("window.__versionRestoreCalls[1]?.status === 200")
  await page.waitFor("document.querySelector('.preview-drawer .preview-text')?.textContent === 'first version'")
  const saved = JSON.parse(await readFile('/versions'))
  const oldCurrent = saved.versions.find((entry) => entry.version === 4)
  check('explicit retry restores v1 as v5 and retains the complete v4 bytes',
    await page.evaluate('window.__versionRestoreCalls[1].expected === 4')
    && saved.currentVersion === 5 && await readFile('/content') === 'first version'
    && !!oldCurrent && await readFile('/versions/' + oldCurrent.id + '/content') === newer)

  // A file with no history must not advertise the button.
  await page.evaluate("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))")
  await sleep(500)
  const fresh = await page.run(async () => {
    const token = localStorage.getItem('mdrive-token')
    const response = await fetch('/api/v1/uploads?name=fresh.txt', {
      method: 'PUT', headers: { authorization: 'Bearer ' + token, 'content-type': 'text/plain' }, body: 'only one version',
    })
    return (await response.json()).node.id
  })
  await page.navigate(server + '/?t=' + Date.now(), { settle: 2000 })
  await openRow(page, fresh)
  await sleep(1500)

  const freshFooter = await visibleFooter(page)
  check('a v1 file does not offer 历史版本', !freshFooter.some((text) => /历史版本/.test(text)), JSON.stringify(freshFooter))
  await page.evaluate("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))")
  await sleep(400)

  await page.shot('versions')
  const errors = page.consoleErrors.slice()
  // The browser may log the verified optimistic conflict as a resource error.
  const conflictLog = errors.findIndex((line) => /409 \(Conflict\)/.test(line))
  if (conflictLog >= 0) errors.splice(conflictLog, 1)
  check('no unexpected console errors', errors.length === 0, errors.slice(0, 2).join(' | '))
  void session
}))

/**
 * The drawer's footer buttons that a person can actually see.
 *
 * `innerText` still returns the text of a `display:none` element, so a
 * "the button is gone" assertion written against it silently passes for a
 * button that is merely hidden — and would fail the moment a hidden-but-present
 * button is the correct design (it is here: the footer keeps the slot and toggles
 * visibility as you arrow between pictures).
 */
async function visibleFooter(page) {
  return page.run(() => Array.from(document.querySelectorAll('.drawer-foot button'))
    .filter((button) => button.offsetParent !== null && getComputedStyle(button).display !== 'none')
    .map((button) => button.textContent.replace(/\s+/g, ' ').trim()))
}

/** Clicks the row for one node id; a plain click opens the drawer (lib/row-action.js). */
async function openRow(page, nodeId) {
  return page.run((id) => {
    const row = Array.from(document.querySelectorAll('[data-id]')).find((element) => element.getAttribute('data-id') === id)
    if (row) row.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    return Boolean(row)
  }, nodeId)
}