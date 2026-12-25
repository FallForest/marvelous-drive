import { userFromRequest } from '../auth.js'
import { HttpError, fail, sendBlob, sendJson } from '../http.js'
import { resolveMime } from '../mime.js'
import { requireFile } from '../nodes.js'
import { touchBlob } from '../ops/access-log.js'
import { closeArchiveDownload, openArchiveDownload } from '../ops/archive-downloads.js'
import { signDownloadTicket, verifyDownloadTicket } from '../security.js'
import { backend } from '../storage/backend.js'

/**
 * Short-lived tickets for attachment downloads opened by native clients.
 *
 * A browser can send `Authorization` on an `<a download>` only if it fetches the
 * bytes itself; the OS download manager and a native client get a bare URL. This
 * route mints a scoped capability for that one URL instead of putting a bearer
 * token in it:
 *
 *   POST /api/v1/download-ticket   (normal session auth, JSON {kind,id})
 *     -> {ticket}
 *   GET  /api/v1/download-ticket?t=<ticket>
 *     -> the bytes, as an attachment
 *
 * The signed `pdf-preview` kind gets its own pair of URLs, because it answers a
 * different question — "let the browser's PDF reader stream this document" — and
 * must never be interchangeable with a download capability:
 *
 *   POST /api/v1/pdf-preview-ticket   (normal session auth, JSON {id})
 *     -> {ticket}   only for a live, readable, application/pdf file
 *   GET  /api/v1/pdf-preview-ticket?t=<ticket>
 *     -> the same blob, inline as application/pdf, with Range and HEAD
 *
 * Neither GET accepts a bearer token: the ticket is the whole capability, and
 * each request re-derives the target's live permission and exact bytes.
 *
 * The ticket lives in the query, not the path, because the request log records
 * the pathname only.
 *
 * The ticket names a target and the exact blob hash minted for it. It is not a
 * session: `GET` never authenticates with it as one, and every `GET` re-derives
 * the target's *live* permission from the ticket's own user id. A ticket that
 * pointed at bytes which have since been replaced is rejected rather than
 * serving the new content under an old name, and file/archive ids that are not
 * visible to that user are indistinguishable from an expired ticket.
 *
 * Errors on `GET` are uniform (`404 DOWNLOAD_TICKET_UNAVAILABLE`) whether the
 * ticket is malformed, expired, or its permission was revoked. The one mint-time
 * code that is preserved is `ARCHIVE_DOWNLOAD_UNAVAILABLE`: the web client keys
 * "this temporary ZIP is gone, package it again" off that code. The PDF preview
 * route reuses the same uniform 404 code, so a ticket of one kind presented to
 * the other route is indistinguishable from any other unusable ticket.
 */

/** A ticket body is two short strings; nothing here needs a megabyte. */
const BODY_LIMIT = 16 * 1024

/** Longest target id accepted; real ids are UUIDs. */
const ID_MAX = 128

const UNAVAILABLE_MESSAGE = 'This download link is invalid or has expired. Request a new one.'

/** The single response a rejected `GET` may produce. */
const unavailable = () => fail(404, 'DOWNLOAD_TICKET_UNAVAILABLE', UNAVAILABLE_MESSAGE)

/**
 * Validates a ticket target id.
 *
 * Only an id is accepted — never a path or a URL — so the route cannot be used
 * to make the server open an arbitrary file. Slashes and control characters are
 * refused outright rather than left to a downstream lookup.
 */
function ticketId(value, raise) {
  if (typeof value !== 'string') raise(400, 'INVALID_INPUT', 'id must be a string.')
  const id = value.trim()
  if (!id || id.length > ID_MAX) raise(400, 'INVALID_INPUT', `id must be 1 to ${ID_MAX} characters.`)
  if (/[\\/\u0000-\u001f\u007f]/.test(id)) raise(400, 'INVALID_INPUT', 'id must be a target id, not a path.')
  return id
}

/**
 * Sends the ticket's exact bytes through the current backend.
 *
 * `sendBlob` already stats the blob and throws a 404 `HttpError` when it is
 * gone; the caller's catch turns that into the same uniform response, so no
 * second metadata lookup is issued here (which matters for a remote backend).
 * It also provides Range, HEAD and the real attachment filename.
 */
async function sendTicketBlob(ctx, hash, mime, filename) {
  await sendBlob(ctx.req, ctx.res, backend, hash, {
    mime,
    download: true,
    filename,
    headers: { 'cache-control': 'private, no-store' },
  })
}

/**
 * The PDF answer to a preview ticket.
 *
 * Deliberately not `download: true`: the browser's reader has to receive the
 * document inline, as `application/pdf`, or it either saves it or shows a blank
 * frame. `sendBlob` still provides HEAD, byte ranges and the RFC 5987 UTF-8
 * filename, which is the whole point — the drawer hands the file over instead of
 * buffering it first.
 */
async function sendPdfPreviewBlob(ctx, hash, filename) {
  await sendBlob(ctx.req, ctx.res, backend, hash, {
    mime: 'application/pdf',
    // Inline, but with the real name: a document the reader decides to save
    // keeps the name the user gave it, UTF-8-safe via sendBlob's encoder.
    inline: true,
    filename,
    headers: { 'cache-control': 'private, no-store' },
  })
}

/**
 * True only for a live, readable target whose *current* MIME resolves to PDF.
 *
 * The extension is consulted through the same `resolveMime(name, mime)` the
 * upload path uses, so a `.pdf` stored as octet-stream is still a PDF and a
 * `.txt` that merely claims `application/pdf` is not. That check runs on both
 * mint and every GET, so a file rewritten to another format stops being served
 * by an old ticket even before its hash changes.
 */
function readablePdf(userId, id) {
  const row = requireFile(userId, id)
  if (!row.blob_hash) throw fail(404, 'NOT_FOUND', 'This file has no content yet.')
  if (resolveMime(row.name, row.mime) !== 'application/pdf') {
    throw fail(415, 'UNSUPPORTED_MEDIA_TYPE', 'Only PDF documents can be opened in the preview reader.')
  }
  return row
}

const PDF_PREVIEW_MESSAGE = 'This preview link is invalid or has expired. Reopen the document.'
const pdfUnavailable = () => fail(404, 'DOWNLOAD_TICKET_UNAVAILABLE', PDF_PREVIEW_MESSAGE)

const MEDIA_PREVIEW_MESSAGE = 'This media preview link is invalid or has expired. Reopen the file.'
const mediaUnavailable = () => fail(404, 'DOWNLOAD_TICKET_UNAVAILABLE', MEDIA_PREVIEW_MESSAGE)

function readableMedia(userId, id) {
  const row = requireFile(userId, id)
  if (!row.blob_hash) throw fail(404, 'NOT_FOUND', 'This file has no content yet.')
  const mime = resolveMime(row.name, row.mime)
  if (!mime.startsWith('video/') && !mime.startsWith('audio/')) {
    throw fail(415, 'UNSUPPORTED_MEDIA_TYPE', 'Only audio and video files can be streamed in the media player.')
  }
  return { row, mime }
}

async function sendMediaPreviewBlob(ctx, hash, mime, filename) {
  await sendBlob(ctx.req, ctx.res, backend, hash, {
    mime,
    inline: true,
    filename,
    headers: { 'cache-control': 'private, no-store' },
  })
}

export function registerDownloadTicketRoutes(router) {
  /**
   * Mints a ticket for a target the caller may read *right now*.
   *
   * The blob hash is always resolved from live state — never from the body — so
   * a caller cannot point a ticket at bytes it was not granted, and a later
   * content change invalidates the ticket instead of redirecting it.
   */
  router.post('/api/v1/download-ticket', async (ctx) => {
    const user = userFromRequest(ctx.req, ctx.url)
    const input = await ctx.json(BODY_LIMIT)
    // Reject anything that is not a JSON object before any property read: a
    // `null` or array body would otherwise crash on `input.kind`.
    if (input === null || typeof input !== 'object' || Array.isArray(input)) {
      ctx.fail(400, 'INVALID_INPUT', 'Request body must be a JSON object.')
    }
    const kind = input.kind
    if (kind !== 'file' && kind !== 'archive') {
      ctx.fail(400, 'INVALID_INPUT', 'kind must be "file" or "archive".')
    }
    const id = ticketId(input.id, ctx.fail)
    let hash
    if (kind === 'file') {
      const row = requireFile(user.id, id)
      if (!row.blob_hash) ctx.fail(404, 'NOT_FOUND', 'This file has no content yet.')
      hash = row.blob_hash
    } else {
      // The registry is the permission check for a temporary archive, and its
      // failure stays `ARCHIVE_DOWNLOAD_UNAVAILABLE` so the browser can offer a
      // repackage. Opening counts a reader, so it is closed on every exit.
      const row = await openArchiveDownload(user.id, id)
      try {
        hash = row.blob_hash
        if (!hash) {
          ctx.fail(404, 'ARCHIVE_DOWNLOAD_UNAVAILABLE', 'The temporary archive is no longer available. Package it again.')
        }
      } finally {
        // Minting is not a download: dropping the reader immediately is what
        // lets the TTL reclaim the row. Cleanup failures must not turn a ticket
        // that is already valid into an error, so they are logged anonymously.
        try {
          await closeArchiveDownload(row.id)
        } catch {
          console.error('[download-ticket] archive cleanup failed')
        }
      }
    }
    const ticket = signDownloadTicket({ userId: user.id, kind, id, hash })
    sendJson(ctx.res, 200, { ticket }, { 'cache-control': 'no-store' })
  })

  /**
   * Serves one ticket.
   *
   * There is deliberately no `userFromRequest` call here: `GET` accepts only the
   * ticket and never a raw bearer token in the query string. Permission is
   * re-derived from the ticket's `userId` against the live target, and the bytes
   * served are the hash embedded in the ticket, not whatever the target points
   * at now.
   */
  router.get('/api/v1/download-ticket', async (ctx) => {
    // Mark the whole response uncacheable before any verification step, so a
    // rejected or expired ticket is never cached by a proxy or the client.
    ctx.res.setHeader?.('cache-control', 'private, no-store')
    const claims = verifyDownloadTicket(ctx.url.searchParams.get('t') ?? '')
    const forceOctet = ctx.url.searchParams.get('octet') === '1'
    try {
      if (!claims) throw unavailable()
      if (claims.kind === 'archive') {
        const row = await openArchiveDownload(claims.userId, claims.id)
        try {
          if (row.blob_hash !== claims.hash) throw unavailable()
          await sendTicketBlob(ctx, claims.hash, forceOctet ? 'application/octet-stream' : 'application/zip', row.name)
        } finally {
          // Native handoff does not release the row: the TTL reclaims it, and a
          // release here would break a resumed download. Only the reader is
          // dropped, on every exit including a client that hung up.
          try {
            await closeArchiveDownload(row.id)
          } catch {
            console.error('[download-ticket] archive cleanup failed')
          }
        }
        return
      }
      if (claims.kind !== 'file') throw unavailable()
      const row = requireFile(claims.userId, claims.id)
      if (!row.blob_hash || row.blob_hash !== claims.hash) throw unavailable()
      // Same read signal as /files/:id/content, so a native download counts for
      // cold/hot tiering; archives have their own access bookkeeping.
      touchBlob(row.blob_hash)
      await sendTicketBlob(ctx, claims.hash, forceOctet ? 'application/octet-stream' : (row.mime || 'application/octet-stream'), row.name)
    } catch (error) {
      // Invalid, expired, revoked and replaced targets all look alike. A stream
      // that already wrote headers cannot be relabelled, so only pre-header
      // failures are rewritten; anything else is a real server error.
      if (error instanceof HttpError && !ctx.res.headersSent) throw unavailable()
      throw error
    }
  })

  /**
   * Mints the one capability the PDF reader needs: a same-origin URL it can put
   * in an `<iframe src>` without a bearer header.
   *
   * Only `{id}` is read from the body. The hash and the MIME are both resolved
   * from live state here, so a caller cannot point the ticket at bytes it may
   * not read or dress a non-PDF up as one. A PDF that is not currently readable
   * by this user never gets a ticket.
   */
  router.post('/api/v1/pdf-preview-ticket', async (ctx) => {
    const user = userFromRequest(ctx.req, ctx.url)
    const input = await ctx.json(BODY_LIMIT)
    if (input === null || typeof input !== 'object' || Array.isArray(input)) {
      ctx.fail(400, 'INVALID_INPUT', 'Request body must be a JSON object.')
    }
    const id = ticketId(input.id, ctx.fail)
    // The authorization AND the "is this a PDF" answer, in one live read.
    const row = readablePdf(user.id, id)
    const ticket = signDownloadTicket({ userId: user.id, kind: 'pdf-preview', id: row.id, hash: row.blob_hash })
    sendJson(ctx.res, 200, { ticket }, { 'cache-control': 'no-store' })
  })

  /**
   * Streams the ticketed PDF to the browser's reader, inline.
   *
   * GET and HEAD share this handler; the router maps HEAD onto a GET route, and
   * `sendBlob` answers it with headers only. Every request — including a Range
   * resume — re-checks the caller's live permission, the current resolved MIME
   * and the exact blob hash, so a revoked file, a replaced file or a rewritten
   * format all end in the same uniform 404.
   *
   * This route does not render anything itself: it lets the browser's own PDF
   * viewer fetch the document progressively, ranges included. Whether that
   * viewer exists, and how much of the file it paints before the rest arrives,
   * is the browser's business.
   */
  router.get('/api/v1/pdf-preview-ticket', async (ctx) => {
    ctx.res.setHeader?.('cache-control', 'private, no-store')
    const claims = verifyDownloadTicket(ctx.url.searchParams.get('t') ?? '')
    try {
      // A download/archive ticket is a different capability: it must not open
      // the preview reader, exactly as a preview ticket must not download.
      if (!claims || claims.kind !== 'pdf-preview') throw pdfUnavailable()
      const row = readablePdf(claims.userId, claims.id)
      if (!row.blob_hash || row.blob_hash !== claims.hash) throw pdfUnavailable()
      // Same read signal as /files/:id/content, so opening the reader counts for
      // cold/hot tiering just like a download does.
      touchBlob(row.blob_hash)
      await sendPdfPreviewBlob(ctx, claims.hash, row.name)
    } catch (error) {
      // Both the "not a PDF any more" 415 and the "not there any more" 404 are
      // rewritten: the response must not tell a ticket holder which failure it
      // was. Only a stream that already wrote headers is left alone.
      if (error instanceof HttpError && !ctx.res.headersSent) throw pdfUnavailable()
      throw error
    }
  })

  router.post('/api/v1/media-preview-ticket', async (ctx) => {
    const user = userFromRequest(ctx.req, ctx.url)
    const input = await ctx.json(BODY_LIMIT)
    if (input === null || typeof input !== 'object' || Array.isArray(input)) {
      ctx.fail(400, 'INVALID_INPUT', 'Request body must be a JSON object.')
    }
    const id = ticketId(input.id, ctx.fail)
    const { row } = readableMedia(user.id, id)
    const ticket = signDownloadTicket({ userId: user.id, kind: 'media-preview', id: row.id, hash: row.blob_hash })
    sendJson(ctx.res, 200, { ticket }, { 'cache-control': 'no-store' })
  })

  router.get('/api/v1/media-preview-ticket', async (ctx) => {
    ctx.res.setHeader?.('cache-control', 'private, no-store')
    const claims = verifyDownloadTicket(ctx.url.searchParams.get('t') ?? '')
    try {
      if (!claims || claims.kind !== 'media-preview') throw mediaUnavailable()
      const { row, mime } = readableMedia(claims.userId, claims.id)
      if (!row.blob_hash || row.blob_hash !== claims.hash) throw mediaUnavailable()
      touchBlob(row.blob_hash)
      await sendMediaPreviewBlob(ctx, claims.hash, mime, row.name)
    } catch (error) {
      if (error instanceof HttpError && !ctx.res.headersSent) throw mediaUnavailable()
      throw error
    }
  })
}
