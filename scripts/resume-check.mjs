import { runBrowserCheck, signUpInPage, sleep, serverUrl } from '../scripts/lib/browser.mjs'

/**
 * Resume after a reload, end to end.
 *
 * Proves the three things the feature is made of: the session survives the
 * page, boot claims it, and the row can actually finish the upload — with the
 * bytes already on the server never sent again.
 */
const server = serverUrl()

process.exit(await runBrowserCheck({ title: 'Resume check' }, async (page, check) => {
  await page.send('DOM.enable')
  await page.send('Network.enable')
  await page.navigate(server + '/', { settle: 1300 })
  const session = await signUpInPage(page, { prefix: 'resume', password: 'resume check password' })
  check('signed in', Boolean(session.token))
  await page.reload({ settle: 2200 })
  await page.waitFor("document.getElementById('shell')", { timeout: 20000, label: 'shell mounted' })

  // Seed exactly one accepted chunk; timing must not decide which part of the
  // selected file needs to be sent. Two full chunks plus a non-empty tail.
  const seedPartial = (name, withHash = true) => page.run(async (filename, includeHash) => {
    const { sha256 } = await import('/lib/upload.js')
    const chunkSize = 8 * 1024 * 1024
    const bytes = new Uint8Array(2 * chunkSize + 5)
    bytes[0] = 1
    bytes[bytes.length - 1] = 2
    const hash = await sha256(bytes.buffer)
    const auth = { authorization: 'Bearer ' + localStorage.getItem('mdrive-token') }
    const make = await fetch('/api/v1/uploads/sessions', {
      method: 'POST', headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify({ name: filename, size: bytes.length, sha256: includeHash ? hash : undefined, chunkSize }),
    })
    if (!make.ok) throw new Error('could not open test session: ' + make.status)
    const { upload } = await make.json()
    const first = await fetch('/api/v1/uploads/sessions/' + upload.id + '/chunks/0', {
      method: 'PUT', headers: auth, body: bytes.subarray(0, chunkSize),
    })
    if (!first.ok) throw new Error('could not store the first test chunk: ' + first.status)
    return { sessionId: upload.id, hash, size: bytes.length }
  }, name, withHash)
  const prepared = await seedPartial('resume-me.bin')
  check('a session holds exactly one chunk before reload', Boolean(prepared.sessionId))

  // The reload that used to throw the session away.
  await page.reload({ settle: 2400 })
  await page.waitFor("document.getElementById('shell')", { timeout: 20000, label: 'shell mounted again' })
  await sleep(1200)

  const row = await page.run(() => {
    const items = Array.from(document.querySelectorAll('.qitem.is-resumable'))
    return items.map((node) => node.innerText.replace(/\s+/g, ' ').trim())
  })
  check('boot claims the live session', row.length === 1, JSON.stringify(row))
  check('the row says how much is already stored', /已传 \d+%/.test(row[0] || ''), JSON.stringify(row))

  const listSessions = () => page.run(async () => {
    const token = localStorage.getItem('mdrive-token')
    const payload = await fetch('/api/v1/uploads/sessions', { headers: { authorization: 'Bearer ' + token } }).then((r) => r.json())
    return payload.uploads.map((entry) => ({ id: entry.id, received: entry.receivedChunks.length, total: entry.totalChunks }))
  })
  const listed = await listSessions()
  check('the server still holds the session and its first chunk',
    listed.some((entry) => entry.id === prepared.sessionId && entry.received === 1), JSON.stringify(listed))

  // Headless Chrome gets synthetic files at the real browser picker boundary.
  // The wrong file even has the original name and size — only the bytes differ.
  const choose = (wrong) => page.run((id, size, changed) => {
    const row = document.querySelector('[data-id="resume-' + id + '"]')
    if (!row) return false
    const oldInputs = new Set(document.querySelectorAll('input[type=file]'))
    row.querySelector('button[aria-label^="继续 "]').click()
    const input = Array.from(document.querySelectorAll('input[type=file]')).find((node) => !oldInputs.has(node))
    if (!input) return false
    const bytes = new Uint8Array(size)
    bytes[0] = 1
    bytes[bytes.length - 1] = changed ? 3 : 2
    const selection = new DataTransfer()
    selection.items.add(new File([bytes], 'resume-me.bin'))
    input.files = selection.files
    input.dispatchEvent(new Event('change', { bubbles: true }))
    return true
  }, prepared.sessionId, prepared.size, wrong)
  const chunkBase = '/uploads/sessions/' + prepared.sessionId + '/chunks/'
  const wrongStart = page.networkRequests.length
  check('Continue opens the real file picker', await choose(true))
  await page.waitFor(`document.querySelector('.qitem.is-error') || Array.from(document.querySelectorAll('.toast')).some((n) => n.innerText.includes('文件内容不匹配'))`,
    { timeout: 20000, label: 'wrong-file outcome' })
  const wrongRequests = page.networkRequests.slice(wrongStart).filter((url) => url.includes(chunkBase))
  const parked = (await listSessions()).find((entry) => entry.id === prepared.sessionId)
  const stillOffered = await page.evaluate('Boolean(document.querySelector(".qitem.is-resumable"))')
  check('choosing a same-size wrong file sends no chunks and preserves the resume row',
    wrongRequests.length === 0 && parked?.received === 1 && stillOffered,
    JSON.stringify({ wrongRequests, parked, stillOffered }))
  if (stillOffered) {
    const correctStart = page.networkRequests.length
    check('the original file can be chosen without restarting', await choose(false))
    await page.waitFor("document.querySelector('.qitem.is-done')", { timeout: 20000, label: 'resume completed' })
    const chunkIndexes = page.networkRequests.slice(correctStart)
      .filter((url) => url.includes(chunkBase))
      .map((url) => Number(new URL(url).pathname.split('/').at(-1))).sort((a, b) => a - b)
    check('resume sends only the missing chunks', String(chunkIndexes) === '1,2', JSON.stringify(chunkIndexes))
    const digest = await page.run(async () => {
      const { sha256 } = await import('/lib/upload.js')
      const headers = { authorization: 'Bearer ' + localStorage.getItem('mdrive-token') }
      const listing = await fetch('/api/v1/nodes', { headers }).then((r) => r.json())
      const file = listing.nodes.find((entry) => entry.name === 'resume-me.bin')
      if (!file) return ''
      const content = await fetch('/api/v1/files/' + file.id + '/content', { headers })
      return content.ok ? sha256(await content.arrayBuffer()) : ''
    })
    check('the downloaded file is byte-identical to the original', digest === prepared.hash, JSON.stringify(digest))
  } else {
    check('the original file can be chosen without restarting', false, 'upload session was lost')
  }

  // A legacy partial upload without a saved digest has no safe way to prove
  // the original bytes. Do not touch it until the user explicitly discards.
  const legacy = await seedPartial('discard-me.bin', false)
  await page.reload()
  await page.waitFor("document.querySelector('.qitem.is-resumable .qname')?.textContent === 'discard-me.bin'",
    { timeout: 20000, label: 'discard fixture is ready' })
  await page.run(() => document.querySelector('.qitem.is-resumable button[aria-label^="继续 "]').click())
  await page.waitFor(`Array.from(document.querySelectorAll('.toast')).some((n) => n.innerText.includes('未记录文件校验值'))`,
    { timeout: 12000, label: 'legacy resume explains why a fresh upload is needed' })
  check('a hashless partial upload is left untouched until explicitly discarded',
    (await listSessions()).some((entry) => entry.id === legacy.sessionId && entry.received === 1))
  await page.run(() => {
    const row = document.querySelector('.qitem.is-resumable')
    const buttons = row ? Array.from(row.querySelectorAll('button')) : []
    const discard = buttons[buttons.length - 1]
    if (discard) discard.click()
  })
  await sleep(1200)
  const after = await page.run(async () => {
    const token = localStorage.getItem('mdrive-token')
    const payload = await fetch('/api/v1/uploads/sessions', { headers: { authorization: 'Bearer ' + token } }).then((r) => r.json())
    return payload.uploads.length
  })
  check('discard frees the server session', after === 0, String(after))
  check('no console errors', page.consoleErrors.length === 0, page.consoleErrors.slice(0, 2).join(' | '))
}))
