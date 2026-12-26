import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { onUnauthorized, request, setToken } from '../lib/api.js'
import { clearThumbnailCache } from '../lib/files.js'

describe('web audit fixes', () => {
  it('does not expire session on 401 INVALID_CREDENTIALS or expireOn401: false', async () => {
    let expiredCalls = 0
    const origFetch = globalThis.fetch
    const origWindow = globalThis.window
    globalThis.window = { location: { origin: 'http://localhost' } }

    setToken('tok-123')
    const off = onUnauthorized(() => { expiredCalls += 1 })

    try {
      globalThis.fetch = async () => new Response(
        JSON.stringify({ error: { code: 'INVALID_CREDENTIALS', message: 'Wrong password' } }),
        { status: 401, headers: { 'content-type': 'application/json' } },
      )
      await assert.rejects(
        () => request('/api/v1/me/password', { method: 'POST', body: {} }),
        (err) => err.code === 'INVALID_CREDENTIALS' && err.status === 401,
      )
      assert.equal(expiredCalls, 0)

      globalThis.fetch = async () => new Response(
        JSON.stringify({ error: { code: 'UNAUTHENTICATED', message: 'Expired' } }),
        { status: 401, headers: { 'content-type': 'application/json' } },
      )
      await assert.rejects(
        () => request('/api/v1/me', { expireOn401: false }),
        (err) => err.code === 'UNAUTHENTICATED' && err.status === 401,
      )
      assert.equal(expiredCalls, 0)

      await assert.rejects(
        () => request('/api/v1/me'),
        (err) => err.code === 'UNAUTHENTICATED' && err.status === 401,
      )
      assert.equal(expiredCalls, 1)
    } finally {
      off()
      setToken('')
      globalThis.fetch = origFetch
      globalThis.window = origWindow
    }
  })

  it('exports clearThumbnailCache and clears without throwing', () => {
    assert.equal(typeof clearThumbnailCache, 'function')
    clearThumbnailCache()
  })
})
