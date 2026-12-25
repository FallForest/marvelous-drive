import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { startServer, uniqueEmail } from './helpers.js'

let app
let api
let token

before(async () => {
  app = await startServer()
  api = app.client
  const reg = await api('POST', '/api/v1/auth/register', {
    body: { email: uniqueEmail(), password: 'share octet password' },
  })
  assert.equal(reg.status, 201, reg.text)
  token = reg.json.token
})

after(async () => {
  await app.close()
  app.cleanup()
})

describe('public share octet=1 download override', () => {
  it('forces application/octet-stream for attachment downloads when octet=1 is set', async () => {
    const folder = await api('POST', '/api/v1/nodes', { token, body: { name: 'docs', kind: 'folder' } })
    const pdf = await api('PUT', '/api/v1/uploads?name=handout.pdf&parentId=' + folder.json.node.id, {
      token,
      raw: true,
      body: '%PDF-1.4\n%%EOF\n',
      headers: { 'content-type': 'application/pdf' },
    })
    assert.equal(pdf.status, 201)

    const fileShare = await api('POST', `/api/v1/nodes/${pdf.json.node.id}/share`, {
      token,
      body: { permission: 'downloader' },
    })
    const fTok = fileShare.json.share.token

    const standard = await api('GET', `/api/v1/shared/${fTok}/content`)
    assert.equal(standard.status, 200)
    assert.equal(standard.headers.get('content-type'), 'application/pdf')

    const forced = await api('GET', `/api/v1/shared/${fTok}/content?octet=1`)
    assert.equal(forced.status, 200)
    assert.equal(forced.headers.get('content-type'), 'application/octet-stream')
    assert.match(forced.headers.get('content-disposition'), /^attachment; filename="handout\.pdf"/)

    const folderShare = await api('POST', `/api/v1/nodes/${folder.json.node.id}/share`, {
      token,
      body: { permission: 'downloader' },
    })
    const dTok = folderShare.json.share.token

    const childForced = await api('GET', `/api/v1/shared/${dTok}/file/${pdf.json.node.id}?octet=1`)
    assert.equal(childForced.status, 200)
    assert.equal(childForced.headers.get('content-type'), 'application/octet-stream')

    const childInline = await api('GET', `/api/v1/shared/${dTok}/file/${pdf.json.node.id}?inline=1&octet=1`)
    assert.equal(childInline.status, 200)
    assert.equal(childInline.headers.get('content-type'), 'application/pdf')
  })

  it('throttles wrong share password guesses without counting empty lock-probe requests', async () => {
    const up = await api('PUT', '/api/v1/uploads?name=secret.txt', {
      token, raw: true, body: 'top secret', headers: { 'content-type': 'text/plain' },
    })
    assert.equal(up.status, 201)
    const share = await api('POST', `/api/v1/nodes/${up.json.node.id}/share`, {
      token, body: { permission: 'downloader', password: 'correct horse' },
    })
    const shareToken = share.json.share.token

    for (let i = 0; i < 3; i++) {
      const probe = await api('GET', `/api/v1/shared/${shareToken}`)
      assert.equal(probe.status, 401)
      assert.equal(probe.json.error.code, 'SHARE_LOCKED')
    }

    for (let attempt = 0; attempt < 10; attempt++) {
      const wrong = await api('GET', `/api/v1/shared/${shareToken}?password=wrong-${attempt}`)
      assert.equal(wrong.status, 401)
    }
    const blocked = await api('GET', `/api/v1/shared/${shareToken}?password=correct+horse`)
    assert.equal(blocked.status, 429)
    assert.equal(blocked.json.error.code, 'RATE_LIMITED')
    assert.ok(Number(blocked.headers.get('retry-after')) > 0)
  })
})
