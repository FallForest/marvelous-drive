import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { after, before, describe, it } from 'node:test'
import { startServer, uniqueEmail } from './helpers.js'

let app
let api
let token

before(async () => {
  app = await startServer()
  api = app.client
  const reg = await api('POST', '/api/v1/auth/register', {
    body: { email: uniqueEmail(), password: 'chunk reliability password' },
  })
  assert.equal(reg.status, 201, reg.text)
  token = reg.json.token
})

after(async () => {
  await app.close()
  app.cleanup()
})

const auth = (extra = {}) => ({ token, ...extra })

describe('chunked upload reliability', () => {
  it('handles idempotent chunk retries and concurrent chunks cleanly without leaving .part files', async () => {
    const chunkSize = 64 * 1024
    const chunk0 = Buffer.alloc(chunkSize, 0x41)
    const chunk1 = Buffer.alloc(chunkSize, 0x42)
    const chunk2 = Buffer.alloc(12345, 0x43)
    const full = Buffer.concat([chunk0, chunk1, chunk2])
    const sha256 = createHash('sha256').update(full).digest('hex')

    const created = await api('POST', '/api/v1/uploads/sessions', auth({
      body: { name: 'reliable.bin', size: full.length, chunkSize, sha256 },
    }))
    assert.equal(created.status, 201, created.text)
    const id = created.json.upload.id

    // Upload chunks 0 and 1 concurrently.
    const [r0, r1] = await Promise.all([
      api('PUT', `/api/v1/uploads/sessions/${id}/chunks/0`, auth({
        raw: true, body: chunk0, headers: { 'content-type': 'application/octet-stream' },
      })),
      api('PUT', `/api/v1/uploads/sessions/${id}/chunks/1`, auth({
        raw: true, body: chunk1, headers: { 'content-type': 'application/octet-stream' },
      })),
    ])
    assert.equal(r0.status, 200, r0.text)
    assert.equal(r1.status, 200, r1.text)

    // Idempotent retry of chunk 0 with full body must drain cleanly and answer 200.
    const retry0 = await api('PUT', `/api/v1/uploads/sessions/${id}/chunks/0`, auth({
      raw: true, body: chunk0, headers: { 'content-type': 'application/octet-stream' },
    }))
    assert.equal(retry0.status, 200, retry0.text)
    assert.deepEqual(retry0.json.upload.receivedChunks, [0, 1])

    // Upload final short chunk and complete.
    const r2 = await api('PUT', `/api/v1/uploads/sessions/${id}/chunks/2`, auth({
      raw: true, body: chunk2, headers: { 'content-type': 'application/octet-stream' },
    }))
    assert.equal(r2.status, 200, r2.text)

    const completed = await api('POST', `/api/v1/uploads/sessions/${id}/complete`, auth({ body: {} }))
    assert.equal(completed.status, 201, completed.text)
    assert.equal(completed.json.node.size, full.length)

    // Verify downloaded bytes match and no .part files remain in tmpDir.
    const downloaded = await fetch(`http://127.0.0.1:${app.port}/api/v1/files/${completed.json.node.id}/content`, {
      headers: { authorization: `Bearer ${token}` },
    })
    assert.equal(downloaded.status, 200)
    const bytes = Buffer.from(await downloaded.arrayBuffer())
    assert.equal(createHash('sha256').update(bytes).digest('hex'), sha256)

    const tmpFiles = await readdir(join(app.dataDir, 'tmp')).catch(() => [])
    assert.equal(tmpFiles.some((name) => name.endsWith('.part')), false, 'no leftover .part files: ' + tmpFiles.join(', '))
  })

  it('cleans up .part temp files when a simple upload aborts mid-stream', async () => {
    const controller = new AbortController()
    const body = new ReadableStream({
      start(c) {
        c.enqueue(new Uint8Array(1024))
        setTimeout(() => controller.abort(), 20)
      },
    })
    await assert.rejects(
      fetch(`http://127.0.0.1:${app.port}/api/v1/uploads?name=aborted-simple.bin`, {
        method: 'PUT',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/octet-stream' },
        body,
        duplex: 'half',
        signal: controller.signal,
      }),
    )
    await new Promise((r) => setTimeout(r, 50))
    const tmpFiles = await readdir(join(app.dataDir, 'tmp')).catch(() => [])
    assert.equal(tmpFiles.some((name) => name.endsWith('.part')), false, 'no leftover .part files after abort')
  })

  it('sets Connection: close on HTTP/1.1 chunk upload when ?fresh=1 is requested', async () => {
    const chunk = Buffer.alloc(64 * 1024, 9)
    const created = await api('POST', '/api/v1/uploads/sessions', auth({
      body: { name: 'fresh-conn.bin', size: chunk.length, chunkSize: 64 * 1024 },
    }))
    assert.equal(created.status, 201, created.text)
    const res = await fetch(`http://127.0.0.1:${app.port}/api/v1/uploads/sessions/${created.json.upload.id}/chunks/0?fresh=1`, {
      method: 'PUT',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/octet-stream' },
      body: chunk,
    })
    assert.equal(res.status, 200)
    assert.equal(res.headers.get('connection'), 'close')
    await res.arrayBuffer()
  })
})
