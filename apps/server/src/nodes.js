import { db, nowIso, transaction } from './db.js'
import { fail } from './http.js'
import { randomId } from './security.js'
import { recordVersion } from './versions.js'
import { resolveMime } from './mime.js'
import { assertWithinQuota } from './ops/quota.js'
import { removeFromIndex } from './ops/search-index.js'
import { releaseBlob } from './storage/blobs.js'
import { requireWorkspaceMember, requireWorkspaceWriter, workspaceFor } from './workspaces.js'

/**
 * The node tree: folders and files, one tree per account.
 *
 * Every helper here returns plain JSON (`nodeJson`) so the API, the CLI and
 * the web client all speak one shape.
 */

const NAME_LIMIT = 255
const FORBIDDEN_NAME = /[\\/\u0000-\u001f]/

export function nodeJson(row, extra = {}) {
  return {
    id: row.id,
    name: row.name,
    kind: row.kind,
    parentId: row.parent_id ?? null,
    size: row.size,
    // Repaired against the extension on the way out: rows written before the
    // MIME table existed (or by a client that sent no type at all) still say
    // application/octet-stream, which costs the file its icon and its preview
    // without a migration or a re-upload.
    mime: resolveMime(row.name, row.mime),
    version: row.version,
    starred: Boolean(row.starred),
    blobHash: row.blob_hash ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    deletedAt: row.deleted_at ?? null,
    ...extra,
  }
}

export function normalizeName(value) {
  const name = String(value ?? '').trim().replace(/\s+/g, ' ')
  if (!name) throw fail(400, 'INVALID_INPUT', 'A name is required.')
  if (name.length > NAME_LIMIT) throw fail(400, 'INVALID_INPUT', `Names are limited to ${NAME_LIMIT} characters.`)
  if (name === '.' || name === '..') throw fail(400, 'INVALID_INPUT', 'This name is reserved.')
  if (FORBIDDEN_NAME.test(name)) throw fail(400, 'INVALID_INPUT', 'Names cannot contain "/" or control characters.')
  return name
}

/**
 * A node the caller may see.
 *
 * Owned by them, or owned by someone in a workspace they belong to. The second
 * half is what makes a shared drive work; without it every account is an island
 * and the memberships table would be decoration.
 */
export const getNode = (userId, id) => db.prepare(`SELECT n.* FROM nodes n
  WHERE n.id=? AND (
    n.user_id=?
    OR EXISTS (SELECT 1 FROM memberships m WHERE m.user_id=? AND m.workspace_id=n.workspace_id)
  )`).get(id, userId, userId) || null

export function requireNode(userId, id) {
  const row = getNode(userId, id)
  if (!row) throw fail(404, 'NOT_FOUND', 'File or folder was not found.')
  return row
}

/** Requires read-write access (owner, or workspace admin/member — never viewer). */
export function requireWritableNode(userId, id) {
  const row = requireNode(userId, id)
  if (row.user_id !== userId) {
    requireWorkspaceWriter(userId, row.workspace_id)
  }
  return row
}

function requireFolder(userId, id) {
  if (!id) return null
  const row = requireNode(userId, id)
  if (row.deleted_at) throw fail(404, 'NOT_FOUND', 'Folder was not found.')
  if (row.kind !== 'folder') throw fail(400, 'NOT_FOLDER', 'The parent must be a folder.')
  return row
}

export function requireFile(userId, id) {
  const row = requireNode(userId, id)
  if (row.deleted_at) throw fail(404, 'NOT_FOUND', 'File was not found.')
  if (row.kind !== 'file') throw fail(400, 'NOT_A_FILE', 'This operation requires a file.')
  return row
}

/**
 * The live node called `name` in `parentId` that the caller's namespace already
 * holds, or null.
 *
 * One query for assertNameFree, uniqueName and restore, so the three can never
 * disagree about what "already exists" means: inside a folder that is every
 * live sibling the folder's workspace can see; at the root it is the caller's
 * own namespace, which is why restore passes the row's owner when a member
 * restores someone else's root node.
 */
function nameClash(userId, parentId, name, exceptId, workspaceId = null) {
  if (!parentId && workspaceId) {
    return db.prepare(`SELECT id FROM nodes n
      WHERE parent_id IS NULL AND workspace_id=? AND name=? AND deleted_at IS NULL AND id<>?
        AND EXISTS (SELECT 1 FROM memberships m WHERE m.user_id=? AND m.workspace_id=n.workspace_id)`)
      .get(workspaceId, name, exceptId || '', userId) || null
  }
  return db.prepare(`SELECT id FROM nodes n
    WHERE IFNULL(parent_id,'')=IFNULL(?,'') AND name=? AND deleted_at IS NULL AND id<>?
      AND (user_id=? OR (? IS NOT NULL AND EXISTS (SELECT 1 FROM memberships m WHERE m.user_id=? AND m.workspace_id=n.workspace_id)))`)
    .get(parentId ?? null, name, exceptId || '', userId, parentId ?? null, userId) || null
}

function assertNameFree(userId, parentId, name, exceptId, workspaceId = null) {
  if (nameClash(userId, parentId, name, exceptId, workspaceId)) {
    throw fail(409, 'CONFLICT', `"${name}" already exists in this folder.`)
  }
}

/** Checks if `candidateId` is inside `ancestorId`'s subtree across shared workspace visibility. */
export function isVisibleDescendant(userId, candidateId, ancestorId) {
  if (!candidateId || !ancestorId) return false
  const rows = db.prepare(`WITH RECURSIVE sub(id) AS (
      SELECT n.id FROM nodes n
        WHERE n.id=? AND (n.user_id=? OR EXISTS (SELECT 1 FROM memberships m WHERE m.user_id=? AND m.workspace_id=n.workspace_id))
      UNION
      SELECT n.id FROM nodes n JOIN sub s ON n.parent_id=s.id
        WHERE n.user_id=? OR EXISTS (SELECT 1 FROM memberships m WHERE m.user_id=? AND m.workspace_id=n.workspace_id)
    ) SELECT id FROM sub`).all(ancestorId, userId, userId, userId, userId)
  return rows.some((row) => row.id === candidateId)
}

export function createNode(userId, { name, kind = 'file', parentId = null, mime = null, size = 0, blobHash = null, workspaceId = null }) {
  const cleanName = normalizeName(name)
  if (kind !== 'file' && kind !== 'folder') throw fail(400, 'INVALID_INPUT', 'kind must be "file" or "folder".')
  if (parentId) requireFolder(userId, parentId)
  let targetWorkspaceId
  if (parentId) {
    const parent = requireFolder(userId, parentId)
    targetWorkspaceId = parent.workspace_id
    if (parent.user_id !== userId) requireWorkspaceWriter(userId, targetWorkspaceId)
  } else if (workspaceId) {
    requireWorkspaceWriter(userId, workspaceId)
    targetWorkspaceId = workspaceId
  } else {
    targetWorkspaceId = (workspaceFor(userId) || {}).id
  }
  if (!targetWorkspaceId) throw fail(500, 'INTERNAL_ERROR', 'The account has no workspace.')
  assertNameFree(userId, parentId ?? null, cleanName, '', parentId ? null : targetWorkspaceId)
  const timestamp = nowIso()
  const id = randomId()
  db.prepare(`INSERT INTO nodes(id,user_id,workspace_id,parent_id,name,kind,size,mime,version,starred,blob_hash,created_at,updated_at)
              VALUES (?,?,?,?,?,?,?,?,1,0,?,?,?)`)
    .run(id, userId, targetWorkspaceId, parentId ?? null, cleanName, kind, kind === 'folder' ? 0 : size, kind === 'folder' ? null : (mime || 'application/octet-stream'), blobHash, timestamp, timestamp)
  return getNode(userId, id)
}

const CONFLICT_STRATEGIES = new Set(['overwrite', 'rename', 'skip'])

/**
 * Validates the `onConflict` knob shared by the three upload entry points.
 *
 * `overwrite` is the historical behaviour (same name → new version), so an
 * absent value keeps every existing client working unchanged.
 */
export function normalizeConflictStrategy(value) {
  const strategy = value === undefined || value === null || value === '' ? 'overwrite' : String(value).trim().toLowerCase()
  if (!CONFLICT_STRATEGIES.has(strategy)) {
    throw fail(400, 'INVALID_INPUT', 'onConflict must be "overwrite", "rename" or "skip".')
  }
  return strategy
}

/**
 * The live file called `name` inside `parentId`, or null.
 *
 * Visible-to-the-caller, not owned-by: in a shared folder the member's upload must
 * find the owner's file of the same name, or the tree would grow two entries that
 * look identical in the UI.
 */
export function findFileByName(userId, parentId, name, workspaceId = null) {
  if (!parentId && workspaceId) {
    return db.prepare(`SELECT n.* FROM nodes n
      WHERE n.parent_id IS NULL AND n.workspace_id=? AND n.name=? AND n.kind='file' AND n.deleted_at IS NULL
        AND EXISTS (SELECT 1 FROM memberships m WHERE m.user_id=? AND m.workspace_id=n.workspace_id)`)
      .get(workspaceId, name, userId) || null
  }
  return db.prepare(`SELECT n.* FROM nodes n
    WHERE IFNULL(n.parent_id,'')=IFNULL(?,'') AND n.name=? AND n.kind='file' AND n.deleted_at IS NULL
      AND (n.user_id=? OR (? IS NOT NULL AND EXISTS (SELECT 1 FROM memberships m WHERE m.user_id=? AND m.workspace_id=n.workspace_id)))`)
    .get(parentId ?? null, name, userId, parentId ?? null, userId) || null
}

/** Optional optimistic guard; version zero means the target did not exist. */
export function uploadConditions(input) {
  const raw = input.expectedVersion
  const expectedVersion = raw === null || raw === undefined ? undefined : Number(raw)
  if (expectedVersion !== undefined && (String(raw).trim() === '' || !Number.isSafeInteger(expectedVersion) || expectedVersion < 0)) {
    throw fail(400, 'INVALID_INPUT', 'expectedVersion must be a non-negative integer.')
  }
  const expectedNodeId = input.expectedNodeId == null ? undefined : String(input.expectedNodeId)
  return { expectedVersion, expectedNodeId }
}

/**
 * Creates or resolves a file at `parentId/name`.
 *
 * `onConflict` decides what happens when a live file already owns that name:
 *
 * - `overwrite` (default): replace the bytes and append a version, which is how
 *   desktop sync clients behave. Returns `previousBlob` for the caller to drop.
 * - `rename`: keep both, storing the new bytes under `name (1).ext`.
 * - `skip`: touch nothing and hand back the existing node.
 *
 * A `skip` result carries no `previousBlob`: the caller still owns whatever
 * blob it prepared for this request and has to release it itself.
 */
export function upsertFile(userId, { name, parentId = null, mime, size, blobHash, onConflict = 'overwrite', expectedVersion, expectedNodeId, workspaceId = null }) {
  const strategy = normalizeConflictStrategy(onConflict)
  const cleanName = normalizeName(name)
  if (parentId) requireFolder(userId, parentId)
  const effectiveWs = parentId ? null : workspaceId
  const existing = findFileByName(userId, parentId ?? null, cleanName, effectiveWs)
  if (strategy === 'overwrite' && expectedVersion !== undefined && (
    (existing ? existing.version : 0) !== expectedVersion || (expectedNodeId && existing?.id !== expectedNodeId)
  )) {
    throw fail(409, 'VERSION_CONFLICT', 'This file has changed since the upload was checked. Reload before uploading again.')
  }
  if (!existing) {
    const row = createNode(userId, { name: cleanName, kind: 'file', parentId, mime, size, blobHash, workspaceId: effectiveWs })
    return { node: row, created: true, onConflict: strategy }
  }
  if (existing.user_id !== userId) requireWorkspaceWriter(userId, existing.workspace_id)
  if (strategy === 'skip') {
    return { node: getNode(userId, existing.id), created: false, skipped: true, onConflict: strategy }
  }
  if (strategy === 'rename') {
    const renamedName = uniqueName(userId, parentId ?? null, cleanName, { keepExtension: true, workspaceId: effectiveWs })
    const row = createNode(userId, { name: renamedName, kind: 'file', parentId, mime, size, blobHash, workspaceId: effectiveWs })
    return { node: row, created: true, renamedFrom: cleanName, onConflict: strategy }
  }
  // Re-sending identical content is a no-op, not another history version.
  if (existing.blob_hash === blobHash && existing.size === size) {
    return { node: existing, created: false, skipped: true, unchanged: true, onConflict: strategy }
  }
  const timestamp = nowIso()
  recordVersion(existing, userId)
  db.prepare('UPDATE nodes SET size=?, mime=?, blob_hash=?, version=version+1, updated_at=? WHERE id=?')
    .run(size, mime || 'application/octet-stream', blobHash, timestamp, existing.id)
  return { node: getNode(userId, existing.id), created: false, previousBlob: existing.blob_hash, onConflict: strategy }
}

export function updateNode(userId, id, { name, parentId, expectedVersion }) {
  const row = requireWritableNode(userId, id)
  if (row.deleted_at) throw fail(404, 'NOT_FOUND', 'File or folder was not found.')
  if (expectedVersion !== undefined && expectedVersion !== null && Number(expectedVersion) !== row.version) {
    throw fail(409, 'VERSION_CONFLICT', `Node is at version ${row.version}; reload and retry.`)
  }
  const nextName = name === undefined ? row.name : normalizeName(name)
  let nextParent = row.parent_id
  if (parentId !== undefined) {
    nextParent = parentId === null ? null : parentId
    if (nextParent === id) throw fail(400, 'INVALID_PARENT', 'A folder cannot be moved into itself.')
    if (nextParent) {
      const targetFolder = requireFolder(userId, nextParent)
      if (targetFolder.workspace_id !== row.workspace_id) {
        throw fail(400, 'INVALID_PARENT', 'Cannot move items across workspaces.')
      }
      if (isVisibleDescendant(userId, nextParent, id)) throw fail(400, 'INVALID_PARENT', 'A folder cannot be moved inside one of its descendants.')
    }
  }
  if (nextName !== row.name || nextParent !== row.parent_id) {
    assertNameFree(userId, nextParent, nextName, id, nextParent ? null : row.workspace_id)
    // A metadata change is still a mutation of the node, so the revision moves
    // and a writer that started from the old revision gets 409 next time.
    db.prepare('UPDATE nodes SET name=?, parent_id=?, version=version+1, updated_at=? WHERE id=?')
      .run(nextName, nextParent ?? null, nowIso(), id)
  }
  return getNode(userId, id)
}

/**
 * Soft-deletes `id` and every live descendant, as one labelled batch.
 *
 * The recursive walk only follows live edges inside the root's workspace, so an
 * independently trashed child (and its whole branch) is neither retagged nor
 * counted, and a subtree is never walked across a workspace boundary. One
 * statement does the whole update and RETURNING reports the rows that really
 * changed, which is what the route audits and de-indexes.
 */
export function trashNode(userId, id) {
  const row = requireWritableNode(userId, id)
  if (row.deleted_at) throw fail(404, 'NOT_FOUND', 'File or folder was not found.')
  const timestamp = nowIso()
  // A random id, not the timestamp: two deletions started in the same
  // millisecond are still two different batches, and restore can say so.
  const batchId = randomId()
  const rows = db.prepare(`WITH RECURSIVE sub(id) AS (
      SELECT n.id FROM nodes n
        WHERE n.id=? AND n.workspace_id IS ? AND n.deleted_at IS NULL
      UNION
      -- Join direction is the plan: walk from the recursive parent set into the
      -- parent-id index once, instead of rescanning the workspace per level.
      SELECT n.id FROM sub s CROSS JOIN nodes n ON n.parent_id=s.id
        WHERE n.workspace_id IS ? AND n.deleted_at IS NULL
    )
    UPDATE nodes SET deleted_at=?, updated_at=?, trash_batch_id=?
      WHERE id IN (SELECT id FROM sub) AND deleted_at IS NULL
    RETURNING id`).all(id, row.workspace_id, row.workspace_id, timestamp, timestamp, batchId)
  return rows.map((updated) => updated.id)
}

/**
 * A duplicate report is a snapshot. Revalidate the two owned, live files
 * under the same write transaction that sends the extra copy to the trash.
 */
export function trashDuplicateNode(userId, id, { keeperId, expectedHash } = {}) {
  if (typeof keeperId !== 'string' || !keeperId || keeperId === id
    || typeof expectedHash !== 'string' || !/^[0-9a-f]{64}$/.test(expectedHash)) {
    throw fail(400, 'INVALID_INPUT', 'A distinct keeper and the duplicate report hash are required.')
  }
  return transaction(() => {
    // Same ownership scope as the duplicate report. Every mismatch returns
    // one conflict without revealing what changed or who owns a missing row.
    const { matched } = db.prepare(`SELECT COUNT(*) AS matched FROM nodes
      WHERE user_id=? AND id IN (?,?) AND kind='file' AND deleted_at IS NULL AND blob_hash=?`)
      .get(userId, id, keeperId, expectedHash)
    if (matched !== 2) throw fail(409, 'DUPLICATE_CHANGED', 'The two files are no longer copies in this report.')
    return trashNode(userId, id)
  })
}

/**
 * Restores `id` and the trashed descendants that belong to its deletion batch.
 *
 * The batch is the operation, not the time: a child that was deleted on its own
 * earlier carries another batch id (or, for rows older than the column, another
 * `deleted_at`) and is not touched — restore never walks across it into rows
 * that were trashed later. Legacy rows have no batch id, so connected rows with
 * the same original `deleted_at` stand in for it; nothing is backfilled.
 *
 * Root and descendants are restored in one transaction, and the exact rows are
 * returned so the route can reindex only the files that actually came back.
 *
 * The name a restored node takes is resolved in the caller-visible namespace of
 * its folder — the same one `assertNameFree`/`uniqueName` enforce, so a shared
 * folder cannot end up with two identical-looking names. At the root that
 * namespace is the row owner's, not the caller's: a member restoring someone
 * else's root node must rename against *that* drive, or the restore would either
 * collide with the owner's existing file or silently steal a name the owner can
 * see and the member cannot.
 */
export function restoreNode(userId, id) {
  const row = requireWritableNode(userId, id)
  if (!row.deleted_at) throw fail(404, 'NOT_FOUND', 'This item is not in the trash.')
  const parent = row.parent_id ? getNode(userId, row.parent_id) : null
  if (parent && parent.deleted_at) throw fail(400, 'INVALID_PARENT', 'Restore the parent folder first.')
  const groupSql = row.trash_batch_id ? 'n.trash_batch_id=?' : 'n.trash_batch_id IS NULL AND n.deleted_at=?'
  const groupValue = row.trash_batch_id ?? row.deleted_at
  const timestamp = nowIso()
  // Lookup and mutation sit in the same transaction: a sibling created between
  // them must not be able to claim the name we just checked.
  return transaction(() => {
    const namespaceUserId = row.parent_id ? userId : row.user_id
    const rootWs = row.parent_id ? null : row.workspace_id
    let name = row.name
    if (nameClash(namespaceUserId, row.parent_id, name, id, rootWs)) {
      name = uniqueName(namespaceUserId, row.parent_id, `${name} (restored)`, { workspaceId: rootWs })
    }
    const incomingBytes = db.prepare(`WITH RECURSIVE sub(id) AS (
        SELECT ?
        UNION
        SELECT n.id FROM sub s CROSS JOIN nodes n INDEXED BY nodes_trashed_parent_batch ON n.parent_id=s.id
          WHERE n.workspace_id IS ? AND n.deleted_at IS NOT NULL AND ${groupSql}
      ) SELECT COALESCE(SUM(n.size), 0) AS total FROM sub JOIN nodes n ON n.id=sub.id WHERE n.kind='file' AND n.user_id=?`)
      .get(id, row.workspace_id, groupValue, row.user_id)?.total || 0
    assertWithinQuota(row.user_id, incomingBytes)
    // RETURNING * hands back the rows themselves, so the route gets the actual
    // blobs/versions to reindex without a getNode per id.
    const descendants = db.prepare(`WITH RECURSIVE sub(id) AS (
        SELECT n.id FROM nodes n INDEXED BY nodes_trashed_parent_batch
          WHERE n.parent_id=? AND n.workspace_id IS ? AND n.deleted_at IS NOT NULL AND ${groupSql}
        UNION
        -- Forced index: legacy equal-timestamp rows fall back to a workspace
        -- range scan, so recurse parent-first through the partial index instead.
        SELECT n.id FROM sub s CROSS JOIN nodes n INDEXED BY nodes_trashed_parent_batch ON n.parent_id=s.id
          WHERE n.workspace_id IS ? AND n.deleted_at IS NOT NULL AND ${groupSql}
      )
      UPDATE nodes SET deleted_at=NULL, trash_batch_id=NULL, updated_at=?
        WHERE id IN (SELECT id FROM sub)
      RETURNING *`).all(id, row.workspace_id, groupValue, row.workspace_id, groupValue, timestamp)
    const root = db.prepare('UPDATE nodes SET deleted_at=NULL, trash_batch_id=NULL, name=?, version=version+1, updated_at=? WHERE id=? RETURNING *')
      .get(name, timestamp, id)
    return { root, files: [root, ...descendants].filter((restored) => restored.kind === 'file'), restoredCount: 1 + descendants.length }
  })
}

/**
 * Atomically purges trashed nodes (single subtree or entire trash scope) in one
 * transaction, collecting every deleted node/version blob hash before releasing
 * them after commit so concurrent purges/restores can never underflow blobs.refs.
 */
export async function purgeTrashNodes(userId, { nodeIds = null, workspaceId = null, isAdmin = false } = {}) {
  const result = transaction(() => {
    let seedIds = []
    if (Array.isArray(nodeIds)) {
      seedIds = [...new Set(nodeIds.filter(Boolean))]
    } else if (workspaceId) {
      seedIds = (isAdmin
        ? db.prepare('SELECT id FROM nodes WHERE workspace_id=? AND deleted_at IS NOT NULL').all(workspaceId)
        : db.prepare('SELECT id FROM nodes WHERE workspace_id=? AND user_id=? AND deleted_at IS NOT NULL').all(workspaceId, userId)
      ).map((r) => r.id)
    } else {
      seedIds = db.prepare('SELECT id FROM nodes WHERE user_id=? AND deleted_at IS NOT NULL').all(userId).map((r) => r.id)
    }
    if (!seedIds.length) return { ids: [], blobs: [], bytes: 0 }

    const allIds = db.prepare(`WITH RECURSIVE sub(id) AS (
        SELECT id FROM nodes WHERE id IN (${seedIds.map(() => '?').join(',')}) AND deleted_at IS NOT NULL
        UNION
        SELECT n.id FROM nodes n JOIN sub s ON n.parent_id=s.id
      ) SELECT id FROM sub`).all(...seedIds).map((r) => r.id)
    if (!allIds.length) return { ids: [], blobs: [], bytes: 0 }

    const placeholders = allIds.map(() => '?').join(',')
    const versionBlobs = db.prepare(`SELECT blob_hash FROM node_versions WHERE node_id IN (${placeholders})`)
      .all(...allIds).map((r) => r.blob_hash).filter(Boolean)
    const deletedRows = db.prepare(`SELECT id, blob_hash, size FROM nodes WHERE id IN (${placeholders}) AND deleted_at IS NOT NULL`)
      .all(...allIds)
    db.prepare(`DELETE FROM node_versions WHERE node_id IN (${placeholders})`).run(...allIds)
    db.prepare(`DELETE FROM nodes WHERE id IN (${placeholders}) AND deleted_at IS NOT NULL`).run(...allIds)
    const nodeBlobs = deletedRows.map((r) => r.blob_hash).filter(Boolean)
    const bytes = deletedRows.reduce((sum, r) => sum + (r.size || 0), 0)
    return {
      ids: deletedRows.map((r) => r.id),
      blobs: [...versionBlobs, ...nodeBlobs],
      bytes,
    }
  })

  let freed = 0
  for (const hash of result.blobs) {
    if (await releaseBlob(hash)) freed += 1
  }
  for (const id of result.ids) removeFromIndex(id)
  return { purged: result.ids.length, bytes: result.bytes, blobs: freed }
}

/** Splits `x.txt` into `x` + `.txt`; a dotfile or a long tail stays whole. */
function splitExtension(name) {
  const dot = name.lastIndexOf('.')
  if (dot <= 0 || dot === name.length - 1) return { stem: name, ext: '' }
  const ext = name.slice(dot)
  if (ext.length > 17 || /\s/.test(ext)) return { stem: name, ext: '' }
  return { stem: name.slice(0, dot), ext }
}

/**
 * Appends " (1)", " (2)"… until the name is free inside the folder.
 *
 * With `keepExtension` the counter goes before the extension — `x (1).txt`
 * instead of `x.txt (1)` — which is what a rename-on-conflict upload should
 * produce; the default form is kept for restore/copy callers.
 */
export function uniqueName(userId, parentId, candidate, { keepExtension = false, workspaceId = null } = {}) {
  const { stem, ext } = keepExtension ? splitExtension(candidate) : { stem: candidate, ext: '' }
  const base = stem.replace(/ \(\d+\)$/, '')
  let name = candidate
  let counter = 1
  // eslint-disable-next-line no-constant-condition
  while (true) {
    // Same namespace as assertNameFree (and restore): a shared folder must not
    // grow two "x.txt".
    if (!nameClash(userId, parentId, name, '', parentId ? null : workspaceId)) return name
    const suffix = ` (${counter++})`
    name = base.slice(0, NAME_LIMIT - suffix.length - ext.length) + suffix + ext
  }
}

export function childrenCount(userId, id) {
  const row = db.prepare(`SELECT COUNT(*) AS total FROM nodes
    WHERE parent_id=? AND deleted_at IS NULL
      AND (user_id=? OR EXISTS (SELECT 1 FROM memberships m WHERE m.user_id=? AND m.workspace_id=nodes.workspace_id))`)
    .get(id, userId, userId)
  return row ? row.total : 0
}

/** Folder ids from the root down to `id`, for breadcrumbs. */
export function pathTo(userId, id) {
  const chain = []
  let current = id ? getNode(userId, id) : null
  let guard = 0
  while (current && guard++ < 256) {
    chain.unshift({ id: current.id, name: current.name, kind: current.kind })
    current = current.parent_id ? getNode(userId, current.parent_id) : null
  }
  return chain
}
