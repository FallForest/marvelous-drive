import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { startServer, uniqueEmail } from './helpers.js'

let app
let api
let ownerToken
let ownerUser
let secondToken
let secondEmail
let viewerToken
let viewerEmail

before(async () => {
  app = await startServer()
  api = app.client

  const ownerReg = await api('POST', '/api/v1/auth/register', {
    body: { email: uniqueEmail(), password: 'owner password 123', name: 'Owner' },
  })
  assert.equal(ownerReg.status, 201)
  ownerToken = ownerReg.json.token
  ownerUser = ownerReg.json.user

  secondEmail = uniqueEmail()
  const secondReg = await api('POST', '/api/v1/auth/register', {
    body: { email: secondEmail, password: 'second password 123', name: 'Member' },
  })
  assert.equal(secondReg.status, 201)
  secondToken = secondReg.json.token

  viewerEmail = uniqueEmail()
  const viewerReg = await api('POST', '/api/v1/auth/register', {
    body: { email: viewerEmail, password: 'viewer password 123', name: 'Viewer' },
  })
  assert.equal(viewerReg.status, 201)
  viewerToken = viewerReg.json.token
})

after(async () => {
  await app.close()
})

describe('audit fixes: admin gating and input validation', () => {
  it('forbids non-owner users from admin-only endpoints', async () => {
    const sweep = await api('POST', '/api/v1/trash/sweep', { token: secondToken })
    assert.equal(sweep.status, 403)

    const quarantine = await api('POST', '/api/v1/maintenance/blobs/quarantine', {
      token: secondToken,
      body: { hashes: ['a'.repeat(64)] },
    })
    assert.equal(quarantine.status, 403)

    const update = await api('POST', '/api/v1/system/update', { token: secondToken })
    assert.equal(update.status, 403)
  })

  it('rejects invalid sha256 hashes on blob quarantine', async () => {
    const res = await api('POST', '/api/v1/maintenance/blobs/quarantine', {
      token: ownerToken,
      body: { hashes: ['../etc/passwd'] },
    })
    assert.equal(res.status, 400)
  })

  it('returns 400 for malformed URI encoding in route params or X-File-Name', async () => {
    const badParam = await api('GET', '/api/v1/nodes/%E0%A4%A', { token: ownerToken })
    assert.equal(badParam.status, 400)

    const badHeader = await fetch(`http://127.0.0.1:${app.port}/api/v1/uploads`, {
      method: 'PUT',
      headers: {
        authorization: `Bearer ${ownerToken}`,
        'x-file-name': '%E0%A4%A',
        'content-type': 'text/plain',
      },
      body: 'hello',
    })
    assert.equal(badHeader.status, 400)
  })
})

describe('audit fixes: password rate-limit and share validation', () => {
  it('returns 401 INVALID_CREDENTIALS and rate-limits repeated wrong currentPassword attempts', async () => {
    for (let i = 0; i < 10; i++) {
      const res = await api('POST', '/api/v1/me/password', {
        token: secondToken,
        body: { currentPassword: 'wrong-password', newPassword: 'new password 1234' },
      })
      assert.equal(res.status, 401)
      assert.equal(res.json.error.code, 'INVALID_CREDENTIALS')
    }
    const throttled = await api('POST', '/api/v1/me/password', {
      token: secondToken,
      body: { currentPassword: 'wrong-password', newPassword: 'new password 1234' },
    })
    assert.equal(throttled.status, 429)
    assert.equal(throttled.json.error.code, 'RATE_LIMITED')
  })

  it('validates password and expiresInDays on POST /api/v1/nodes/:id/share', async () => {
    const upload = await fetch(`http://127.0.0.1:${app.port}/api/v1/uploads?name=share-val.txt`, {
      method: 'PUT',
      headers: { authorization: `Bearer ${ownerToken}`, 'content-type': 'text/plain' },
      body: 'share validation',
    })
    assert.equal(upload.status, 201)
    const file = (await upload.json()).node

    const badDays = await api('POST', `/api/v1/nodes/${file.id}/share`, {
      token: ownerToken,
      body: { expiresInDays: -5 },
    })
    assert.equal(badDays.status, 400)

    const badPw = await api('POST', `/api/v1/nodes/${file.id}/share`, {
      token: ownerToken,
      body: { password: 12345 },
    })
    assert.equal(badPw.status, 400)

    const scryptPw = await api('POST', `/api/v1/nodes/${file.id}/share`, {
      token: ownerToken,
      body: { password: 'scrypt:fake:hash' },
    })
    assert.equal(scryptPw.status, 400)
  })
})

describe('audit fixes: inline CSP sandbox, bounded text, and viewer permissions', () => {
  it('sets CSP sandbox on inline content and streams bounded /text', async () => {
    const upload = await fetch(`http://127.0.0.1:${app.port}/api/v1/uploads?name=page.html`, {
      method: 'PUT',
      headers: { authorization: `Bearer ${ownerToken}`, 'content-type': 'text/html' },
      body: '<html><script>alert(1)</script>0123456789abcdefghijklmnopqrstuvwxyz</html>',
    })
    assert.equal(upload.status, 201)
    const file = (await upload.json()).node

    const inlineRes = await fetch(`http://127.0.0.1:${app.port}/api/v1/files/${file.id}/content`, {
      headers: { authorization: `Bearer ${ownerToken}` },
    })
    assert.equal(inlineRes.status, 200)
    assert.equal(inlineRes.headers.get('content-security-policy'), 'sandbox')
    await inlineRes.arrayBuffer()

    const dlRes = await fetch(`http://127.0.0.1:${app.port}/api/v1/files/${file.id}/content?download=1`, {
      headers: { authorization: `Bearer ${ownerToken}` },
    })
    assert.equal(dlRes.status, 200)
    assert.equal(dlRes.headers.get('content-security-policy'), null)
    assert.match(dlRes.headers.get('content-disposition') || '', /^attachment/)
    await dlRes.arrayBuffer()

    const textRes = await api('GET', `/api/v1/files/${file.id}/text?limit=12`, { token: ownerToken })
    assert.equal(textRes.status, 200)
    assert.equal(textRes.json.truncated, true)
    assert.equal(textRes.json.text, '<html><scrip')
  })

  it('enforces viewer read-only permissions and rejects cross-workspace moves', async () => {
    const addMember = await api('POST', '/api/v1/workspace/members', {
      token: ownerToken,
      body: { email: secondEmail, role: 'member' },
    })
    assert.equal(addMember.status, 201)

    const addViewer = await api('POST', '/api/v1/workspace/members', {
      token: ownerToken,
      body: { email: viewerEmail, role: 'viewer' },
    })
    assert.equal(addViewer.status, 201)

    const wsId = ownerUser.workspace.id
    const folderRes = await api('POST', '/api/v1/nodes', {
      token: ownerToken,
      body: { name: 'SharedFolder', kind: 'folder', workspaceId: wsId },
    })
    assert.equal(folderRes.status, 201, folderRes.text)
    const folder = folderRes.json.node

    const upRes = await fetch(`http://127.0.0.1:${app.port}/api/v1/uploads?name=shared.txt&parentId=${folder.id}`, {
      method: 'PUT',
      headers: { authorization: `Bearer ${ownerToken}`, 'content-type': 'text/plain' },
      body: 'v1 content',
    })
    assert.equal(upRes.status, 201)
    const file = (await upRes.json()).node

    // Viewer is denied all write operations
    assert.equal((await api('POST', '/api/v1/nodes', {
      token: viewerToken,
      body: { name: 'Blocked', kind: 'folder', parentId: folder.id },
    })).status, 403)
    assert.equal((await api('PUT', `/api/v1/nodes/${file.id}`, {
      token: viewerToken,
      body: { name: 'hacked.txt' },
    })).status, 403)
    assert.equal((await api('DELETE', `/api/v1/nodes/${file.id}`, { token: viewerToken })).status, 403)
    assert.equal((await api('POST', `/api/v1/nodes/${file.id}/copy`, {
      token: viewerToken,
      body: { parentId: folder.id },
    })).status, 403)
    assert.equal((await api('POST', `/api/v1/nodes/${file.id}/share`, {
      token: viewerToken,
      body: {},
    })).status, 403)
    const viewerPut = await fetch(`http://127.0.0.1:${app.port}/api/v1/files/${file.id}/content`, {
      method: 'PUT',
      headers: { authorization: `Bearer ${viewerToken}`, 'content-type': 'text/plain' },
      body: 'blocked',
    })
    assert.equal(viewerPut.status, 403)

    // Member can write, but cannot move a personal node into owner's shared folder
    const personalFolder = await api('POST', '/api/v1/nodes', {
      token: secondToken,
      body: { name: 'PersonalFolder', kind: 'folder' },
    })
    assert.equal(personalFolder.status, 201)
    const crossMove = await api('PUT', `/api/v1/nodes/${personalFolder.json.node.id}`, {
      token: secondToken,
      body: { parentId: folder.id },
    })
    assert.equal(crossMove.status, 400)
  })
})
