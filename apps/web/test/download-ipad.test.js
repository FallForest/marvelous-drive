import assert from 'node:assert/strict'
import { describe, it, beforeEach, afterEach } from 'node:test'
import { installFakeDom } from './fake-dom.js'
import { isIOSOrIPadOS, saveBlob } from '../lib/api.js'
import { createDownloadCenter } from '../lib/downloads.js'

installFakeDom()

beforeEach(() => {
  installFakeDom()
})

describe('isIOSOrIPadOS', () => {
  it('detects iPad, iPhone, and iPadOS 13+ desktop-class Safari UAs', () => {
    assert.equal(isIOSOrIPadOS({ userAgent: 'Mozilla/5.0 (iPad; CPU OS 16_0 like Mac OS X)', platform: 'iPad', maxTouchPoints: 5 }), true)
    assert.equal(isIOSOrIPadOS({ userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)', platform: 'iPhone', maxTouchPoints: 5 }), true)
    assert.equal(isIOSOrIPadOS({
      userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15',
      platform: 'MacIntel',
      maxTouchPoints: 5,
    }), true)
  })

  it('returns false for desktop macOS, Windows, Android, and missing navigator', () => {
    assert.equal(isIOSOrIPadOS(null), false)
    assert.equal(isIOSOrIPadOS({
      userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Safari/605.1.15',
      platform: 'MacIntel',
      maxTouchPoints: 0,
    }), false)
    assert.equal(isIOSOrIPadOS({
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/125.0.0.0',
      platform: 'Win32',
      maxTouchPoints: 10,
    }), false)
    assert.equal(isIOSOrIPadOS({
      userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/125.0.0.0',
      platform: 'Linux armv81',
      maxTouchPoints: 5,
    }), false)
  })
})

describe('saveBlob', () => {
  let origCreateObjectURL
  let origRevokeObjectURL

  beforeEach(() => {
    origCreateObjectURL = URL.createObjectURL
    origRevokeObjectURL = URL.revokeObjectURL
  })
  afterEach(() => {
    URL.createObjectURL = origCreateObjectURL
    URL.revokeObjectURL = origRevokeObjectURL
  })

  it('forces application/octet-stream so iPadOS/Safari does not open PDFs inline', () => {
    let capturedBlob = null
    let clickedLink = null
    URL.createObjectURL = (blob) => {
      capturedBlob = blob
      return 'blob:fake-pdf'
    }
    URL.revokeObjectURL = () => {}
    const origCreate = document.createElement.bind(document)
    document.createElement = (tag) => {
      const el = origCreate(tag)
      if (tag === 'a') el.click = () => { clickedLink = el }
      return el
    }

    const pdf = new Blob(['%PDF-1.7 sample'], { type: 'application/pdf' })
    saveBlob(pdf, 'report.pdf')

    assert.ok(capturedBlob instanceof Blob)
    assert.equal(capturedBlob.type, 'application/octet-stream')
    assert.equal(capturedBlob.size, pdf.size)
    assert.ok(clickedLink)
    assert.equal(clickedLink.download, 'report.pdf')
  })
})

describe('createDownloadCenter preferNativeDownloads (iOS/iPadOS)', () => {
  it('routes small PDFs via download-ticket with forceOctet instead of fetchBlob/saveBlob', async () => {
    let fetchCalls = 0
    let saveCalls = 0
    const handoffs = []
    const requests = []
    const center = createDownloadCenter({
      privateLargeDownloads: true,
      preferNativeDownloads: true,
      fetchBlob: async () => { fetchCalls += 1; return new Blob(['x']) },
      saveBlob: async () => { saveCalls += 1 },
      request: async (path, opts) => {
        requests.push({ path, body: opts && opts.body })
        return { ticket: 'tok-pdf-1' }
      },
      openHandoff: (ticket, filename, options) => {
        handoffs.push({ ticket, filename, options })
      },
    })

    const handle = center.start({
      node: { id: 'pdf-1', name: 'slides.pdf', size: 1024 * 1024 },
      name: 'slides.pdf',
      kind: 'file',
    })
    const result = await handle.done

    assert.equal(result.state, 'done')
    assert.equal(fetchCalls, 0, 'iPadOS must not buffer small PDFs in JS memory')
    assert.equal(saveCalls, 0, 'iPadOS must not trigger blob: anchor clicks')
    assert.deepEqual(requests, [{ path: '/download-ticket', body: { kind: 'file', id: 'pdf-1' } }])
    assert.deepEqual(handoffs, [{ ticket: 'tok-pdf-1', filename: 'slides.pdf', options: { forceOctet: true } }])
  })

  it('keeps fetchBlob + saveBlob when preferNativeDownloads is false', async () => {
    let fetchCalls = 0
    let saveCalls = 0
    let handoffCalls = 0
    const center = createDownloadCenter({
      privateLargeDownloads: true,
      preferNativeDownloads: false,
      fetchBlob: async () => { fetchCalls += 1; return new Blob(['%PDF-1.7'], { type: 'application/pdf' }) },
      saveBlob: async () => { saveCalls += 1 },
      openHandoff: () => { handoffCalls += 1 },
    })

    const handle = center.start({
      node: { id: 'pdf-2', name: 'notes.pdf', size: 512 },
      name: 'notes.pdf',
      kind: 'file',
    })
    const result = await handle.done

    assert.equal(result.state, 'done')
    assert.equal(fetchCalls, 1)
    assert.equal(saveCalls, 1)
    assert.equal(handoffCalls, 0)
  })
})
