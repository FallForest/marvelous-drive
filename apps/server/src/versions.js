import { db, nowIso } from './db.js'
import { retainBlob } from './storage/blobs.js'
import { randomId } from './security.js'

/**
 * Version history for file content.
 *
 * A version row owns its own reference in the blob store, so discarding the
 * current bytes never deletes history. `recordVersion` is the only place that
 * inserts rows, which keeps the refcounting honest.
 */

export function recordVersion(node, userId) {
  if (!node || !node.blob_hash) return
  retainBlob(node.blob_hash)
  db.prepare('INSERT INTO node_versions(id,node_id,version,blob_hash,size,mime,created_by,created_at) VALUES (?,?,?,?,?,?,?,?)')
    .run(randomId(), node.id, node.version, node.blob_hash, node.size, node.mime, userId, nowIso())
}

export const listVersions = (nodeId) => db.prepare('SELECT * FROM node_versions WHERE node_id=? ORDER BY version DESC').all(nodeId)
