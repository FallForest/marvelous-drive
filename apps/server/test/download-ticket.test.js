import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { startServer, uniqueEmail } from './helpers.js'

/**
 * Native download tickets.
 *
 * A browser download manager gets a bare URL, so the server mints a short-lived
 * capability for one target and serves it from `GET ...?t=`. The properties that
 * make that safe are the ones asserted here: minting needs a session and a live
 * permission, the ticket is useless as a login credential, it names exact bytes
 * rather than "whatever the file points at now", and a temporary archive ticket
 * survives being retried but not being released or expired.
 *
 * Expiry is exercised with the real signing code and a temporarily mocked clock,
 * so the test never waits out the ten-minute TTL.
 */

let app
let api
let owner
let ownerId
let strangerToken
let strangerId
let db
let signDownloadTicket
let verifyDownloadTicket

before(async () => {
  app = await startServer()
  api = app.client
  owner = (await api('POST', '/api/v1/auth/register', {
    body: { email: uniqueEmail(), password: 'ticket owner password' },
  })).json
  ownerId = owner.user.id
  const stranger = (await api('POST', '/api/v1/auth/register', {
    body: { email: uniqueEmail(), password: 'ticket stranger password' },
  })).json
  strangerToken = stranger.token
  strangerId = stranger.user.id
  // Imported after startServer(): security.js resolves the data directory and
  // loads the signing secret at module load.
  ;({ db } = await import('../src/db.js'))
  ;({ signDownloadTicket, verifyDownloadTicket } = await import('../src/security.js'))
})

after(async () => {
  await app.close()
  app.cleanup()
})

const auth = (extra = {}) => ({ token: owner.token, ...extra })

async function uploadFile(name, content) {
  const response = await api('PUT', '/api/v1/uploads?name=' + encodeURIComponent(name), auth({
    raw: true,
    body: content,
    headers: { 'content-type': 'text/plain' },
  }))
  assert.equal(response.status, 201, response.text)
  return response.json.node
}

async function folder(name) {
  const response = await api('POST', '/api/v1/nodes', auth({ body: { name, kind: 'folder' } }))
  assert.equal(response.status, 201, response.text)
  return response.json.node
}

/** Builds a temporary ZIP carrier for `name` and returns it with its ticket. */
async function temporaryArchive(name) {
  const fixture = await folder(name)
  await uploadFile(name + '-note.txt', 'archive bytes for ' + name)
  const built = await api('POST', '/api/v1/nodes/archive?temporary=1', auth({ body: { ids: [fixture.id] } }))
  assert.equal(built.status, 201, built.text)
  assert.equal(built.json.node.temporary, true)
  return built.json.node
}

async function mint(kind, id, token = owner.token) {
  const response = await api('POST', '/api/v1/download-ticket', { token, body: { kind, id } })
  assert.equal(response.status, 200, response.text)
  assert.equal(typeof response.json.ticket, 'string')
  assert.equal(response.headers.get('cache-control'), 'no-store')
  return response.json.ticket
}

const ticketPath = (ticket) => '/api/v1/download-ticket?t=' + encodeURIComponent(ticket)

/**
 * A few hundred bytes that are a real PDF as far as the route's MIME gate is
 * concerned, without pulling a fixture file into the repository.
 */
const PDF_BYTES = Buffer.from(
  '%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n' +
  '2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n' +
  '3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]>>endobj\n' +
  'trailer<</Root 1 0 R>>\n%%EOF\n',
  'latin1',
)

async function uploadPdf(name = 'preview-fixture.pdf') {
  const response = await api('PUT', '/api/v1/uploads?name=' + encodeURIComponent(name), auth({
    raw: true,
    body: PDF_BYTES,
    headers: { 'content-type': 'application/pdf' },
  }))
  assert.equal(response.status, 201, response.text)
  assert.equal(response.json.node.mime, 'application/pdf')
  return response.json.node
}

const previewPath = (ticket) => '/api/v1/pdf-preview-ticket?t=' + encodeURIComponent(ticket)

async function mintPreview(id, token = owner.token) {
  const response = await api('POST', '/api/v1/pdf-preview-ticket', { token, body: { id } })
  assert.equal(response.status, 200, response.text)
  assert.equal(typeof response.json.ticket, 'string')
  assert.equal(response.headers.get('cache-control'), 'no-store')
  return response.json.ticket
}

/** A fetch reader that keeps the raw bytes, for bodies a JSON helper would mangle. */
async function raw(method, path, { token, headers = {} } = {}) {
  const init = { method, headers: { ...headers } }
  if (token) init.headers.authorization = `Bearer ${token}`
  const response = await fetch(`http://127.0.0.1:${app.port}${path}`, init)
  const bytes = Buffer.from(await response.arrayBuffer())
  const text = bytes.toString('utf8')
  let json = null
  try { json = text ? JSON.parse(text) : null } catch { json = null }
  return { status: response.status, headers: response.headers, bytes, text, json }
}

describe('native download tickets', () => {
  it('requires a session to mint and never mints another account\'s target', async () => {
    const file = await uploadFile('ticket-auth.txt', 'not yours')

    const anonymous = await api('POST', '/api/v1/download-ticket', { body: { kind: 'file', id: file.id } })
    assert.equal(anonymous.status, 401, anonymous.text)
    assert.equal(anonymous.json.error.code, 'UNAUTHENTICATED')

    const stolen = await api('POST', '/api/v1/download-ticket', {
      token: strangerToken,
      body: { kind: 'file', id: file.id },
    })
    assert.equal(stolen.status, 404, 'another account must not mint a ticket for this file')
    assert.equal(stolen.json.ticket, undefined)

    const badKind = await api('POST', '/api/v1/download-ticket', auth({ body: { kind: 'folder', id: file.id } }))
    assert.equal(badKind.status, 400, badKind.text)
  })

  it('serves the exact bytes without a bearer, with an attachment name and no-store cache', async () => {
    const content = 'ticket bytes α ✓ 0123456789'
    const file = await uploadFile('ticket-note.txt', content)
    const ticket = await mint('file', file.id)

    const response = await raw('GET', ticketPath(ticket))
    assert.equal(response.status, 200, response.text)
    assert.equal(response.text, content)
    assert.deepEqual(response.bytes, Buffer.from(content, 'utf8'))
    assert.match(response.headers.get('content-type'), /^text\/plain/)
    assert.match(response.headers.get('content-disposition'), /^attachment; filename="ticket-note\.txt"/)
    const cache = response.headers.get('cache-control')
    assert.equal(cache, 'private, no-store', 'a capability URL must never be stored by a shared cache')
    assert.ok(!/public/i.test(cache))
    assert.equal(response.headers.get('accept-ranges'), 'bytes')
  })

  it('answers HEAD from the same ticket without a bearer', async () => {
    const content = 'head-able ticket payload'
    const file = await uploadFile('ticket-head.txt', content)
    const ticket = await mint('file', file.id)

    const response = await raw('HEAD', ticketPath(ticket))
    assert.equal(response.status, 200)
    assert.equal(response.bytes.length, 0, 'HEAD must not send a body')
    assert.equal(Number(response.headers.get('content-length')), Buffer.byteLength(content))
    assert.match(response.headers.get('content-disposition'), /^attachment; filename="ticket-head\.txt"/)
    assert.equal(response.headers.get('cache-control'), 'private, no-store')
  })

  it('returns 206 and exactly the requested byte range', async () => {
    const content = '0123456789abcdefghij'
    const file = await uploadFile('ticket-range.txt', content)
    const ticket = await mint('file', file.id)

    const ranged = await raw('GET', ticketPath(ticket), { headers: { range: 'bytes=4-9' } })
    assert.equal(ranged.status, 206, ranged.text)
    assert.equal(ranged.text, content.slice(4, 10))
    assert.equal(ranged.headers.get('content-range'), `bytes 4-9/${content.length}`)
    assert.equal(Number(ranged.headers.get('content-length')), 6)
    assert.equal(ranged.headers.get('cache-control'), 'private, no-store')

    const suffix = await raw('GET', ticketPath(ticket), { headers: { range: 'bytes=-4' } })
    assert.equal(suffix.status, 206)
    assert.equal(suffix.text, content.slice(-4))
  })

  it('rejects tampered tickets and an expired ticket signed by the real code', async () => {
    const content = 'tamper and expire'
    const file = await uploadFile('ticket-tamper.txt', content)
    const ticket = await mint('file', file.id)
    assert.equal((await raw('GET', ticketPath(ticket))).status, 200)

    const [body, signature] = ticket.split('.')
    // Flip a character in the middle of each segment: base64url's final character
    // can carry only padding bits, so editing the last one may decode unchanged.
    const flip = (text, index) => text.slice(0, index) + (text[index] === 'A' ? 'B' : 'A') + text.slice(index + 1)
    const tampered = flip(body, 10) + '.' + signature
    assert.equal((await raw('GET', ticketPath(tampered))).status, 404, 'a changed body must not verify')
    const brokenSignature = body + '.' + flip(signature, 10)
    assert.equal((await raw('GET', ticketPath(brokenSignature))).status, 404, 'a changed signature must not verify')

    // Re-pointing the signed payload at another account, keeping the old
    // signature, is the attack the HMAC exists to stop.
    const claims = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'))
    const forgedBody = Buffer.from(JSON.stringify({ ...claims, userId: strangerId }), 'utf8').toString('base64url')
    const forged = await raw('GET', ticketPath(forgedBody + '.' + signature))
    assert.equal(forged.status, 404)
    assert.equal(forged.json.error.code, 'DOWNLOAD_TICKET_UNAVAILABLE')

    // Real cryptographic expiry: sign while the clock is past the TTL, then read
    // with the real clock. No ten-minute sleep and no hand-built token.
    const realNow = Date.now
    let expired
    try {
      Date.now = () => realNow() - 11 * 60 * 1000
      expired = signDownloadTicket({ userId: ownerId, kind: 'file', id: file.id, hash: file.blobHash })
    } finally {
      Date.now = realNow
    }
    assert.equal(verifyDownloadTicket(expired), null, 'the TTL is enforced during verification')
    const response = await raw('GET', ticketPath(expired))
    assert.equal(response.status, 404, 'an expired ticket is indistinguishable from an invalid one')
    assert.equal(response.json.error.code, 'DOWNLOAD_TICKET_UNAVAILABLE')

    const garbage = await raw('GET', ticketPath('not-a-ticket'))
    assert.equal(garbage.status, 404)
    assert.equal((await raw('GET', '/api/v1/download-ticket')).status, 404)
  })

  it('is never accepted as general authentication', async () => {
    const file = await uploadFile('ticket-not-auth.txt', 'capability only')
    const ticket = await mint('file', file.id)
    // Sanity: the capability itself works.
    assert.equal((await raw('GET', ticketPath(ticket))).status, 200)

    const asBearer = await api('GET', '/api/v1/me', { token: ticket })
    assert.equal(asBearer.status, 401, 'a ticket must not authenticate an API call')
    assert.equal(asBearer.json.error.code, 'UNAUTHENTICATED')

    const asQuery = await api('GET', '/api/v1/me?token=' + encodeURIComponent(ticket))
    assert.equal(asQuery.status, 401, 'a ticket in the token query must not authenticate either')

    // The reverse direction too: a session is not a download capability. The
    // route ignores the Authorization header and the `token` query entirely.
    const withBearerNoTicket = await raw('GET', '/api/v1/download-ticket', { token: owner.token })
    assert.equal(withBearerNoTicket.status, 404)
    assert.equal(withBearerNoTicket.json.error.code, 'DOWNLOAD_TICKET_UNAVAILABLE')
    const withSessionQuery = await raw('GET', '/api/v1/download-ticket?token=' + encodeURIComponent(owner.token))
    assert.equal(withSessionQuery.status, 404)
  })

  it('refuses a ticket after the file version changes', async () => {
    const file = await uploadFile('ticket-version.txt', 'first revision')
    const ticket = await mint('file', file.id)
    assert.equal((await raw('GET', ticketPath(ticket))).text, 'first revision')

    const replaced = await api('PUT', `/api/v1/files/${file.id}/content`, auth({
      raw: true,
      body: 'second revision',
      headers: { 'content-type': 'text/plain' },
    }))
    assert.equal(replaced.status, 200, replaced.text)
    assert.equal(replaced.json.node.version, file.version + 1)

    const stale = await raw('GET', ticketPath(ticket))
    assert.equal(stale.status, 404, 'the ticket names old bytes, not the file')
    assert.equal(stale.json.error.code, 'DOWNLOAD_TICKET_UNAVAILABLE')

    // The new bytes are reachable with a fresh ticket, so the refusal was the
    // hash binding rather than a broken file.
    const fresh = await mint('file', file.id)
    assert.equal((await raw('GET', ticketPath(fresh))).text, 'second revision')
  })

  it('keeps a temporary archive ticket retryable, then 404s after release', async () => {
    const carrier = await temporaryArchive('ticket-retry-fixture')
    const ticket = await mint('archive', carrier.id)

    // HEAD and a resumed range must both leave the registry row in place: native
    // handoff does not release it, or the next attempt would find nothing.
    const head = await raw('HEAD', ticketPath(ticket))
    assert.equal(head.status, 200)
    assert.equal(Number(head.headers.get('content-length')), carrier.size)
    assert.equal(head.headers.get('cache-control'), 'private, no-store')

    const ranged = await raw('GET', ticketPath(ticket), { headers: { range: 'bytes=0-1' } })
    assert.equal(ranged.status, 206)
    assert.equal(ranged.text.slice(0, 2), 'PK')

    const first = await raw('GET', ticketPath(ticket))
    assert.equal(first.status, 200, 'the archive is retryable after a partial read')
    assert.match(first.headers.get('content-type'), /^application\/zip/)
    assert.match(first.headers.get('content-disposition'), /^attachment; filename="ticket-retry-fixture\.zip"/)
    assert.equal(first.bytes.length, carrier.size)
    assert.equal(first.text.slice(0, 2), 'PK')

    const retried = await raw('GET', ticketPath(ticket))
    assert.equal(retried.status, 200, 'a second full attempt still sees the same blob')
    assert.deepEqual(retried.bytes, first.bytes)

    const released = await api('DELETE', `/api/v1/archive-downloads/${carrier.id}`, auth())
    assert.equal(released.status, 200, released.text)

    const gone = await raw('GET', ticketPath(ticket))
    assert.equal(gone.status, 404)
    assert.equal(gone.json.error.code, 'DOWNLOAD_TICKET_UNAVAILABLE')
  })

  it('404s an archive ticket once its registry row expires', async () => {
    const carrier = await temporaryArchive('ticket-expiry-fixture')
    const ticket = await mint('archive', carrier.id)

    // Expiry is the registry's 24 h TTL; move that row's deadline instead of
    // waiting, which is exactly the state the sweep and the open-check see.
    db.prepare('UPDATE archive_downloads SET expires_at=? WHERE id=?')
      .run(new Date(Date.now() - 1000).toISOString(), carrier.id)

    const expired = await raw('GET', ticketPath(ticket))
    assert.equal(expired.status, 404)
    assert.equal(expired.json.error.code, 'DOWNLOAD_TICKET_UNAVAILABLE')

    const remint = await api('POST', '/api/v1/download-ticket', auth({ body: { kind: 'archive', id: carrier.id } }))
    assert.equal(remint.status, 404)
    assert.equal(remint.json.error.code, 'ARCHIVE_DOWNLOAD_UNAVAILABLE', 'the browser keys repackaging off this code')
  })
})

/**
 * PDF preview tickets.
 *
 * The preview reader is a different capability from a download: it is minted for
 * one PDF by id, served inline with no bearer, lives 30 minutes, and is refused
 * by the download route (and vice versa). The rest of these files is already
 * covered above; only the preview-specific contract is asserted here.
 */
describe('pdf preview tickets', () => {
  it('mints only for an authenticated, own, PDF target', async () => {
    const pdf = await uploadPdf('preview-gate.pdf')

    const anonymous = await api('POST', '/api/v1/pdf-preview-ticket', { body: { id: pdf.id } })
    assert.equal(anonymous.status, 401, anonymous.text)
    assert.equal(anonymous.json.error.code, 'UNAUTHENTICATED')

    const foreign = await api('POST', '/api/v1/pdf-preview-ticket', {
      token: strangerToken,
      body: { id: pdf.id },
    })
    assert.equal(foreign.status, 404, 'another account must not preview this file')
    assert.equal(foreign.json.ticket, undefined)

    const text = await uploadFile('preview-not-pdf.txt', 'plain text is not a document')
    const rejected = await api('POST', '/api/v1/pdf-preview-ticket', auth({ body: { id: text.id } }))
    assert.equal(rejected.status, 415, rejected.text)
    assert.equal(rejected.json.ticket, undefined)

    // A PDF that is readable does mint, and the mint response is uncacheable.
    const ticket = await mintPreview(pdf.id)
    assert.ok(ticket.length > 32)
    const served = await raw('GET', previewPath(ticket))
    assert.equal(served.status, 200, served.text)
    assert.deepEqual(served.bytes, PDF_BYTES)
  })

  it('serves inline PDF bytes with no bearer, a Range, and HEAD headers', async () => {
    const pdf = await uploadPdf('preview-inline.pdf')
    const ticket = await mintPreview(pdf.id)

    const response = await raw('GET', previewPath(ticket))
    assert.equal(response.status, 200, response.text)
    assert.deepEqual(response.bytes, PDF_BYTES)
    assert.equal(response.headers.get('content-type'), 'application/pdf')
    const disposition = response.headers.get('content-disposition')
    assert.match(disposition, /^inline;/, 'the reader must paint it, not save it')
    assert.match(disposition, /preview-inline\.pdf/)
    assert.equal(response.headers.get('cache-control'), 'private, no-store')

    const ranged = await raw('GET', previewPath(ticket), { headers: { range: 'bytes=0-3' } })
    assert.equal(ranged.status, 206, ranged.text)
    assert.deepEqual(ranged.bytes, PDF_BYTES.subarray(0, 4))
    assert.equal(ranged.headers.get('content-range'), `bytes 0-3/${PDF_BYTES.length}`)
    assert.equal(Number(ranged.headers.get('content-length')), 4)

    const head = await raw('HEAD', previewPath(ticket))
    assert.equal(head.status, 200)
    assert.equal(head.bytes.length, 0, 'HEAD must not send a body')
    assert.equal(Number(head.headers.get('content-length')), PDF_BYTES.length)
    assert.equal(head.headers.get('content-type'), 'application/pdf')
    assert.equal(head.headers.get('cache-control'), 'private, no-store')

    // A bearer token is not a substitute for the ticket on this route.
    const bearerOnly = await raw('GET', '/api/v1/pdf-preview-ticket', { token: owner.token })
    assert.equal(bearerOnly.status, 404)
  })

  it('refuses to trade a download ticket for a preview, or the reverse', async () => {
    const pdf = await uploadPdf('preview-kind-split.pdf')
    const downloadTicket = await mint('file', pdf.id)
    const previewTicket = await mintPreview(pdf.id)

    const downloadOnPreview = await raw('GET', previewPath(downloadTicket))
    assert.equal(downloadOnPreview.status, 404, 'a download capability must not open the reader')
    assert.equal(downloadOnPreview.json.error.code, 'DOWNLOAD_TICKET_UNAVAILABLE')

    const previewOnDownload = await raw('GET', ticketPath(previewTicket))
    assert.equal(previewOnDownload.status, 404, 'a preview capability must not download')
    assert.equal(previewOnDownload.json.error.code, 'DOWNLOAD_TICKET_UNAVAILABLE')

    // Each ticket still works on its own route, so the split is the kind, not a
    // broken ticket.
    assert.equal((await raw('GET', previewPath(previewTicket))).status, 200)
    assert.equal((await raw('GET', ticketPath(downloadTicket))).status, 200)
  })

  it('dies with the file, and its 30 minutes outlive a download ticket', async () => {
    const replaced = await uploadPdf('preview-replace.pdf')
    const replacedTicket = await mintPreview(replaced.id)
    const swapped = await api('PUT', `/api/v1/files/${replaced.id}/content`, auth({
      raw: true,
      body: PDF_BYTES.subarray(0, 40),
      headers: { 'content-type': 'application/pdf' },
    }))
    assert.equal(swapped.status, 200, swapped.text)
    assert.equal((await raw('GET', previewPath(replacedTicket))).status, 404, 'the ticket names the old bytes')
    assert.equal((await raw('GET', previewPath(await mintPreview(replaced.id)))).status, 200)

    const deleted = await uploadPdf('preview-deleted.pdf')
    const deletedTicket = await mintPreview(deleted.id)
    assert.equal((await raw('GET', previewPath(deletedTicket))).status, 200)
    await api('DELETE', '/api/v1/nodes/' + deleted.id, auth())
    assert.equal((await raw('GET', previewPath(deletedTicket))).status, 404)

    // Unsharing a workspace file revokes the member's ticket without touching the
    // file itself.
    const shared = await uploadPdf('preview-unshared.pdf')
    const another = (await api('POST', '/api/v1/auth/register', {
      body: { email: uniqueEmail(), password: 'preview stranger password' },
    })).json
    await api('POST', '/api/v1/workspace/members', auth({ body: { email: another.user.email } }))
    const memberTicket = await mintPreview(shared.id, another.token)
    assert.equal((await raw('GET', previewPath(memberTicket))).status, 200)
    await api('DELETE', '/api/v1/workspace/members/' + another.user.id, auth())
    assert.equal((await raw('GET', previewPath(memberTicket))).status, 404, 'membership was the permission')

    // Lifetime: sign at the real clock, then read with a clock past 30 minutes but
    // inside 40. The fixture's hash is resolved from live state, exactly as mint
    // does, so only the TTL differs from a route-minted ticket.
    const ttlPdf = await uploadPdf('preview-ttl.pdf')
    const live = (await api('GET', '/api/v1/nodes/' + ttlPdf.id, auth())).json.node
    const realNow = Date.now
    let stale
    try {
      Date.now = () => realNow() - 31 * 60 * 1000
      stale = signDownloadTicket({ userId: ownerId, kind: 'pdf-preview', id: live.id, hash: live.blobHash })
    } finally {
      Date.now = realNow
    }
    assert.equal(verifyDownloadTicket(stale), null, 'a preview ticket expires after 30 minutes')
    assert.equal((await raw('GET', previewPath(stale))).status, 404)

    // Same age, different kind: the 10-minute download TTL is unchanged.
    const downloadStale = (() => {
      let ticket
      try {
        Date.now = () => realNow() - 11 * 60 * 1000
        ticket = signDownloadTicket({ userId: ownerId, kind: 'file', id: live.id, hash: live.blobHash })
      } finally {
        Date.now = realNow
      }
      return ticket
    })()
    assert.equal((await raw('GET', ticketPath(downloadStale))).status, 404)
  })

  it('overrides Content-Type to application/octet-stream when octet=1 is requested', async () => {
    const pdf = await uploadPdf('ipad-report.pdf')
    const ticket = await mint('file', pdf.id)

    const standard = await raw('GET', ticketPath(ticket))
    assert.equal(standard.status, 200, standard.text)
    assert.equal(standard.headers.get('content-type'), 'application/pdf')
    assert.match(standard.headers.get('content-disposition'), /^attachment; filename="ipad-report\.pdf"/)

    assert.equal((await raw('GET', ticketPath(ticket) + '&octet=1')).status, 200)
    const forced = await raw('GET', ticketPath(ticket) + '&octet=1')
    assert.equal(forced.status, 200, forced.text)
    assert.deepEqual(forced.bytes, PDF_BYTES)
    assert.equal(forced.headers.get('content-type'), 'application/octet-stream')
    assert.match(forced.headers.get('content-disposition'), /^attachment; filename="ipad-report\.pdf"/)
    assert.equal(forced.headers.get('x-content-type-options'), 'nosniff')
  })
})

describe('media preview tickets', () => {
  const VIDEO_BYTES = Buffer.from('00000018667479706d703432000000006d70343269736f6d', 'hex')
  const AUDIO_BYTES = Buffer.from('49443303000000000000fffb900000000000000000000000', 'hex')
  const mediaPath = (ticket) => '/api/v1/media-preview-ticket?t=' + encodeURIComponent(ticket)

  async function mintMedia(id, token = owner.token) {
    const response = await api('POST', '/api/v1/media-preview-ticket', { token, body: { id } })
    assert.equal(response.status, 200, response.text)
    assert.equal(typeof response.json.ticket, 'string')
    assert.equal(response.headers.get('cache-control'), 'no-store')
    return response.json.ticket
  }

  async function uploadMedia(name, bytes, contentType) {
    const response = await api('PUT', '/api/v1/uploads?name=' + encodeURIComponent(name), auth({
      raw: true,
      body: bytes,
      headers: { 'content-type': contentType },
    }))
    assert.equal(response.status, 201, response.text)
    return response.json.node
  }

  it('mints only for authenticated, readable audio/video files and serves inline with Range and HEAD', async () => {
    const video = await uploadMedia('clip.mp4', VIDEO_BYTES, 'video/mp4')
    const audio = await uploadMedia('track.mp3', AUDIO_BYTES, 'audio/mpeg')
    const pdf = await uploadPdf('not-media.pdf')

    const anon = await api('POST', '/api/v1/media-preview-ticket', { body: { id: video.id } })
    assert.equal(anon.status, 401)

    const foreign = await api('POST', '/api/v1/media-preview-ticket', { token: strangerToken, body: { id: video.id } })
    assert.equal(foreign.status, 404)

    const rejected = await api('POST', '/api/v1/media-preview-ticket', auth({ body: { id: pdf.id } }))
    assert.equal(rejected.status, 415)

    const vTicket = await mintMedia(video.id)
    const full = await raw('GET', mediaPath(vTicket))
    assert.equal(full.status, 200)
    assert.deepEqual(full.bytes, VIDEO_BYTES)
    assert.equal(full.headers.get('content-type'), 'video/mp4')
    assert.match(full.headers.get('content-disposition'), /^inline;/)
    assert.equal(full.headers.get('cache-control'), 'private, no-store')

    const ranged = await raw('GET', mediaPath(vTicket), { headers: { range: 'bytes=0-3' } })
    assert.equal(ranged.status, 206)
    assert.deepEqual(ranged.bytes, VIDEO_BYTES.subarray(0, 4))

    const head = await raw('HEAD', mediaPath(vTicket))
    assert.equal(head.status, 200)
    assert.equal(Number(head.headers.get('content-length')), VIDEO_BYTES.length)

    const aTicket = await mintMedia(audio.id)
    const audioRes = await raw('GET', mediaPath(aTicket))
    assert.equal(audioRes.status, 200)
    assert.equal(audioRes.headers.get('content-type'), 'audio/mpeg')

    assert.equal((await raw('GET', '/api/v1/media-preview-ticket', { token: owner.token })).status, 404)
  })

  it('isolates media-preview tickets from download and pdf-preview tickets and invalidates on replace/delete', async () => {
    const video = await uploadMedia('isolated.mp4', VIDEO_BYTES, 'video/mp4')
    const mTicket = await mintMedia(video.id)
    const dTicket = await mint('file', video.id)

    assert.equal((await raw('GET', ticketPath(mTicket))).status, 404)
    assert.equal((await raw('GET', previewPath(mTicket))).status, 404)
    assert.equal((await raw('GET', mediaPath(dTicket))).status, 404)

    await api('PUT', `/api/v1/files/${video.id}/content`, auth({
      raw: true,
      body: VIDEO_BYTES.subarray(0, 12),
      headers: { 'content-type': 'video/mp4' },
    }))
    assert.equal((await raw('GET', mediaPath(mTicket))).status, 404)

    const freshTicket = await mintMedia(video.id)
    assert.equal((await raw('GET', mediaPath(freshTicket))).status, 200)
    await api('DELETE', '/api/v1/nodes/' + video.id, auth())
    assert.equal((await raw('GET', mediaPath(freshTicket))).status, 404)
  })
})
