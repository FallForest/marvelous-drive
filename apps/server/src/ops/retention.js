import { readdir, rm, stat, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { db, nowIso } from '../db.js'
import { config } from '../config.js'
import { releaseBlob } from '../storage/blobs.js'
import { dropVersions } from '../versions.js'
import { pruneAudit } from './audit.js'
import { sweepArchiveDownloads } from './archive-downloads.js'

/**
 * Trash retention.
 *
 * The trash is a safety net, not storage: a node that has been deleted for
 * longer than `trashRetentionDays` is purged, its subtree with it, and the blobs
 * that lose their last reference are removed from disk.
 *
 * Purging is deliberately conservative about references: a blob is only unlinked
 * after the SQL deletes succeeded and its refcount reached zero, so a crash
 * halfway leaves a file with no rows (an orphan the next scrub can reclaim)
 * rather than a row pointing at a missing file.
 */

const DAY_MS = 24 * 60 * 60 * 1000

/** Descendant ids of `id`, including itself. */
function subtreeIds(userId, id) {
  return db.prepare(`WITH RECURSIVE sub(id) AS (
      SELECT id FROM nodes WHERE id=? AND user_id=?
      UNION ALL
      SELECT n.id FROM nodes n JOIN sub s ON n.parent_id=s.id
    ) SELECT id FROM sub`).all(id, userId).map((row) => row.id)
}

/**
 * Permanently deletes `ids` (and their subtrees) for one user.
 *
 * Returns how many nodes and bytes were removed. Safe to call with an empty
 * list; safe to call repeatedly.
 */
async function purgeNodes(userId, ids) {
  if (!ids.length) return { nodes: 0, bytes: 0, blobs: 0 }
  const all = new Set()
  for (const id of ids) for (const child of subtreeIds(userId, id)) all.add(child)
  const targets = [...all]
  const placeholders = targets.map(() => '?').join(',')

  const nodeBlobs = db.prepare(`SELECT blob_hash, size FROM nodes WHERE id IN (${placeholders}) AND blob_hash IS NOT NULL`).all(...targets)
  const bytes = nodeBlobs.reduce((total, row) => total + (row.size || 0), 0)

  // Versions own their own references, so they have to be released too.
  await dropVersions(targets)
  db.prepare(`DELETE FROM nodes WHERE id IN (${placeholders})`).run(...targets)

  let freed = 0
  for (const row of nodeBlobs) {
    // One node row owns one reference. `releaseBlob` serializes against an
    // adoption of the same hash, so a purge cannot race a concurrent upload
    // into leaving a row that points at deleted bytes.
    if (await releaseBlob(row.blob_hash)) freed += 1
  }
  return { nodes: targets.length, bytes, blobs: freed }
}

/**
 * Purges everything past the retention window, for every account.
 *
 * Called on boot (so a long-running instance catches up after downtime) and by
 * the maintenance route. Returns a per-run summary for the log.
 */
export async function sweepExpiredTrash(now = Date.now()) {
  // 0 disables trash auto-purge (the UI promises exactly that). Anything
  // non-finite is treated the same way rather than becoming a 1970 cutoff.
  // Only the cutoff and this SELECT are gated: audit pruning, expired upload
  // sessions and temporary archive downloads still run on the same timer.
  const trashPurgeEnabled = Number.isFinite(config.trashRetentionDays) && config.trashRetentionDays > 0
  const cutoff = trashPurgeEnabled
    ? new Date(now - config.trashRetentionDays * DAY_MS).toISOString()
    : null
  const roots = trashPurgeEnabled ? db.prepare(`SELECT id, user_id FROM nodes
    WHERE deleted_at IS NOT NULL AND deleted_at < ?
      AND (parent_id IS NULL OR parent_id NOT IN (SELECT id FROM nodes WHERE deleted_at IS NOT NULL))`).all(cutoff) : []
  let nodes = 0
  let bytes = 0
  let blobs = 0
  for (const row of roots) {
    const result = await purgeNodes(row.user_id, [row.id])
    nodes += result.nodes
    bytes += result.bytes
    blobs += result.blobs
  }
  // The audit log has its own window; pruning it here keeps one timer for all
  // housekeeping instead of a second scheduler nobody remembers.
  const audit = pruneAudit(now)
  const sessions = await sweepExpiredSessions(now)
  const staleTempFiles = await sweepStaleTempFiles(now)
  // Expired archive downloads are reaped on the same clock as the rest. The
  // sweep always returns { removed, failed }; the summary keeps the count and
  // the failure count as plain numbers so callers never re-derive them.
  const { removed: archiveDownloads, failed: archiveDownloadErrors } = await sweepArchiveDownloads(now)
  return {
    roots: roots.length, nodes, bytes, blobs, cutoff, at: nowIso(),
    auditRemoved: audit.removed,
    sessions: sessions.sessions, orphanSessions: sessions.orphans,
    staleTempFiles,
    archiveDownloads,
    archiveDownloadFailures: archiveDownloadErrors.length,
  }
}

/** Where a resumable upload session keeps its chunk files. */
const sessionDirFor = (id) => join(config.tmpDir, 'sessions', id)

/**
 * Drops upload sessions that expired while nobody was looking.
 *
 * Expiry used to be purely lazy: `requireSession` deletes a row the moment a
 * client touches it, so a session that is abandoned and never resumed kept its
 * row *and* its chunk directory forever. On a drive that people actually use
 * that is gigabytes of dead temp files, and no timer ever noticed. The TTL is
 * 24 h, so this runs on the same hourly clock as the trash sweep.
 *
 * Two kinds of garbage are removed, and the second one is why a plain
 * `DELETE WHERE expires_at < now` is not enough:
 *   - rows past their TTL;
 *   - session directories with no row at all (a crash between INSERT and mkdir,
 *     or a delete that removed the row and died before the unlink).
 */
async function sweepExpiredSessions(now = Date.now()) {
  const cutoff = new Date(now).toISOString()
  const expired = db.prepare('SELECT id FROM upload_sessions WHERE expires_at<=?').all(cutoff)
  for (const row of expired) {
    db.prepare('DELETE FROM upload_sessions WHERE id=?').run(row.id)
    await rm(sessionDirFor(row.id), { recursive: true, force: true }).catch(() => {})
  }

  // Directories left behind by a row that is already gone.
  let orphans = 0
  const root = join(config.tmpDir, 'sessions')
  for (const name of await readdir(root).catch(() => [])) {
    const live = db.prepare('SELECT 1 AS present FROM upload_sessions WHERE id=?').get(name)
    if (live) continue
    await rm(join(root, name), { recursive: true, force: true }).catch(() => {})
    orphans += 1
  }
  return { sessions: expired.length, orphans }
}

/** Removes abandoned `.part` temp files in `data/tmp` older than 24 hours. */
async function sweepStaleTempFiles(now = Date.now()) {
  const cutoffMs = now - DAY_MS
  const entries = await readdir(config.tmpDir, { withFileTypes: true }).catch(() => [])
  let removed = 0
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.part')) continue
    const target = join(config.tmpDir, entry.name)
    const info = await stat(target).catch(() => null)
    if (!info || info.mtimeMs > cutoffMs) continue
    await unlink(target).catch(() => {})
    removed += 1
  }
  return removed
}
