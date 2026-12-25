import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { startServer, uniqueEmail } from './helpers.js'

let app
let api
let ownerToken
let ownerUser
let memberToken
let memberEmail

before(async () => {
  app = await startServer()
  api = app.client
  const ownerReg = await api('POST', '/api/v1/auth/register', {
    body: { email: uniqueEmail(), password: 'owner password 123', name: 'Owner' },
  })
  assert.equal(ownerReg.status, 201)
  ownerToken = ownerReg.json.token
  ownerUser = ownerReg.json.user

  memberEmail = uniqueEmail()
  const memberReg = await api('POST', '/api/v1/auth/register', {
    body: { email: memberEmail, password: 'member password 123', name: 'Member' },
  })
  assert.equal(memberReg.status, 201)
  memberToken = memberReg.json.token
})

after(async () => {
  await app.close()
  app.cleanup()
})

const auth = (token, extra = {}) => ({ token, ...extra })

async function makeFolder(token, name, parentId, workspaceId) {
  const res = await api('POST', '/api/v1/nodes', auth(token, {
    body: { name, kind: 'folder', parentId, ...(workspaceId ? { workspaceId } : {}) },
  }))
  assert.equal(res.status, 201, res.text)
  return res.json.node
}

async function makeFile(token, name, parentId, body = name, workspaceId) {
  const params = new URLSearchParams({ name })
  if (parentId) params.set('parentId', parentId)
  if (workspaceId) params.set('workspaceId', workspaceId)
  const res = await api('PUT', '/api/v1/uploads?' + params, auth(token, {
    raw: true,
    body,
    headers: { 'content-type': 'text/plain' },
  }))
  assert.equal(res.status, 201, res.text)
  return res.json.node
}

describe('P0 copy hardening', () => {
  it('preserves file extensions on duplicate and rejects self/descendant/trashed copies', async () => {
    const file = await makeFile(ownerToken, 'note.txt', null, 'hello')
    const dup = await api('POST', `/api/v1/nodes/${file.id}/copy`, auth(ownerToken, { body: {} }))
    assert.equal(dup.status, 201)
    assert.equal(dup.json.node.name, 'note (1).txt')

    const parent = await makeFolder(ownerToken, 'copy-src')
    const child = await makeFolder(ownerToken, 'copy-child', parent.id)
    const selfCopy = await api('POST', `/api/v1/nodes/${parent.id}/copy`, auth(ownerToken, { body: { parentId: parent.id } }))
    assert.equal(selfCopy.status, 400)
    assert.equal(selfCopy.json.error.code, 'INVALID_PARENT')

    const descCopy = await api('POST', `/api/v1/nodes/${parent.id}/copy`, auth(ownerToken, { body: { parentId: child.id } }))
    assert.equal(descCopy.status, 400)
    assert.equal(descCopy.json.error.code, 'INVALID_PARENT')

    const del = await api('DELETE', `/api/v1/nodes/${file.id}`, auth(ownerToken))
    assert.equal(del.status, 200)
    const trashedCopy = await api('POST', `/api/v1/nodes/${file.id}/copy`, auth(ownerToken, { body: {} }))
    assert.equal(trashedCopy.status, 404)

    const audit = await api('GET', '/api/v1/audit?action=copy&limit=10', auth(ownerToken))
    assert.equal(audit.status, 200)
    assert.ok(audit.json.entries.some((entry) => entry.nodeId === dup.json.node.id))
  })
})

describe('P0 empty trash and restore all', () => {
  it('restores multi-batch parent and child items and empties the trash cleanly', async () => {
    const folder = await makeFolder(ownerToken, 'trash-parent')
    const child = await makeFile(ownerToken, 'trash-child.txt', folder.id, 'child-data')
    const standalone = await makeFile(ownerToken, 'trash-solo.txt', null, 'solo-data')

    // Delete child first (separate batch), then parent, then standalone
    assert.equal((await api('DELETE', `/api/v1/nodes/${child.id}`, auth(ownerToken))).status, 200)
    assert.equal((await api('DELETE', `/api/v1/nodes/${folder.id}`, auth(ownerToken))).status, 200)
    assert.equal((await api('DELETE', `/api/v1/nodes/${standalone.id}`, auth(ownerToken))).status, 200)

    const restoreAll = await api('POST', '/api/v1/trash/restore', auth(ownerToken, { body: {} }))
    assert.equal(restoreAll.status, 200)
    assert.ok(restoreAll.json.restored >= 3)
    assert.equal(restoreAll.json.failed, 0)

    const trashAfterRestore = await api('GET', '/api/v1/nodes?trash=1', auth(ownerToken))
    assert.equal(trashAfterRestore.json.nodes.length, 0)

    // Trash again and empty completely
    assert.equal((await api('DELETE', `/api/v1/nodes/${folder.id}`, auth(ownerToken))).status, 200)
    assert.equal((await api('DELETE', `/api/v1/nodes/${standalone.id}`, auth(ownerToken))).status, 200)

    const emptied = await api('DELETE', '/api/v1/trash', auth(ownerToken))
    assert.equal(emptied.status, 200)
    assert.ok(emptied.json.purged >= 3)

    const trashAfterEmpty = await api('GET', '/api/v1/nodes?trash=1', auth(ownerToken))
    assert.equal(trashAfterEmpty.json.nodes.length, 0)
  })
})

describe('P0 auth config, password change, and session revocation', () => {
  it('exposes auth/config, changes password and invalidates old tokens', async () => {
    const cfg = await api('GET', '/api/v1/auth/config')
    assert.equal(cfg.status, 200)
    assert.equal(cfg.json.allowRegister, true)

    const tempEmail = uniqueEmail()
    const reg = await api('POST', '/api/v1/auth/register', {
      body: { email: tempEmail, password: 'initial-password-1', name: 'Temp' },
    })
    assert.equal(reg.status, 201)
    const oldToken = reg.json.token

    const badPw = await api('POST', '/api/v1/me/password', auth(oldToken, {
      body: { currentPassword: 'wrong-password', newPassword: 'updated-password-2' },
    }))
    assert.equal(badPw.status, 401)

    const changed = await api('POST', '/api/v1/me/password', auth(oldToken, {
      body: { currentPassword: 'initial-password-1', newPassword: 'updated-password-2' },
    }))
    assert.equal(changed.status, 200)
    assert.ok(changed.json.token)
    const newToken = changed.json.token

    // Old token is invalidated
    const staleMe = await api('GET', '/api/v1/me', auth(oldToken))
    assert.equal(staleMe.status, 401)

    // New token works, and revokeSessions rotates it again
    const freshMe = await api('GET', '/api/v1/me', auth(newToken))
    assert.equal(freshMe.status, 200)

    const revoked = await api('POST', '/api/v1/me/sessions/revoke', auth(newToken, { body: {} }))
    assert.equal(revoked.status, 200)
    assert.ok(revoked.json.token)
    assert.equal((await api('GET', '/api/v1/me', auth(newToken))).status, 401)
    assert.equal((await api('GET', '/api/v1/me', auth(revoked.json.token))).status, 200)
  })
})

describe('P0 shared workspace root writes and scoped search', () => {
  it('lets an invited member create, upload, copy, and search at the shared workspace root', async () => {
    const invite = await api('POST', '/api/v1/workspace/members', auth(ownerToken, {
      body: { email: memberEmail, role: 'member' },
    }))
    assert.equal(invite.status, 201)

    const wsId = ownerUser.workspace.id
    const memberWs = await api('GET', '/api/v1/workspaces', auth(memberToken))
    assert.equal(memberWs.status, 200)
    assert.ok(memberWs.json.workspaces.some((ws) => ws.id === wsId))

    const sharedFolder = await makeFolder(memberToken, 'member-root-dir', null, wsId)
    const sharedFile = await makeFile(memberToken, 'shared-note.txt', null, 'shared root content', wsId)
    const copied = await api('POST', `/api/v1/nodes/${sharedFile.id}/copy`, auth(memberToken, {
      body: { parentId: null, workspaceId: wsId },
    }))
    assert.equal(copied.status, 201)
    assert.equal(copied.json.node.name, 'shared-note (1).txt')

    const ownerListing = await api('GET', `/api/v1/nodes?workspace=${wsId}`, auth(ownerToken))
    assert.equal(ownerListing.status, 200)
    const names = ownerListing.json.nodes.map((n) => n.name)
    assert.ok(names.includes(sharedFolder.name))
    assert.ok(names.includes('shared-note.txt'))
    assert.ok(names.includes('shared-note (1).txt'))

    const scopedSearch = await api('GET', `/api/v1/search?q=shared-note&workspace=${wsId}`, auth(memberToken))
    assert.equal(scopedSearch.status, 200)
    assert.ok(scopedSearch.json.results.some((n) => n.id === sharedFile.id))

    const membersView = await api('GET', `/api/v1/workspace/members?workspace=${wsId}`, auth(memberToken))
    assert.equal(membersView.status, 200)
    assert.equal(membersView.json.workspace.id, wsId)
  })
})
