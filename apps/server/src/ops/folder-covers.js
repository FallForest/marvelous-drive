import { db } from '../db.js'

/**
 * Folder covers: the one photo a folder card shows instead of its icon.
 *
 * A listing page renders up to 500 folders in one response, so a cover is never
 * resolved by walking the tree in JavaScript: that would be one query per folder
 * plus an unbounded recursive scan of every descendant. Instead the whole page
 * is answered by ONE prepared statement. Each folder gets a small, fixed number
 * of indexed probes over `nodes`:
 *
 *   - its best direct photo (depth 0);
 *   - up to six of its live, visible child folders, then the best photo in each
 *     (depth 1);
 *   - up to six children of each of those, then the best photo in each
 *     (depth 2 — the deepest level a cover may come from).
 *
 * The "one direct photo outranks any descendant" rule is enforced by not even
 * probing deeper for a folder that already produced a photo at a shallower
 * depth, and again by ranking depth first. That is both the intended priority
 * and the reason the common case (a folder with its own picture) costs a single
 * index seek.
 *
 * Visibility is exactly `getNode`/`requireFile` in ../nodes.js — owned by the
 * caller OR in a workspace the caller belongs to — and it is checked separately
 * at every level: the root folder, every intermediate folder, and every
 * candidate photo. A collaborator's photo in a shared workspace is a valid
 * cover; a private row in someone else's drive is never named, not even as an
 * id, because the probe that would return it is filtered at the row.
 *
 * Ordering comes from two partial indexes declared in ../db.js
 * (`nodes_live_photo_cover`, `nodes_live_folder_cover`): equality on
 * `parent_id`, then `updated_at DESC, id ASC`. A tie between photos at the same
 * depth therefore breaks by id — deterministic across runs and restarts.
 */

/**
 * Longest page this helper will accept.
 *
 * The listing route slices the page's folder ids to 500 before calling, so this
 * is a defensive copy of the same bound rather than a new contract: a caller
 * that assembles its own list cannot make one request probe an arbitrary number
 * of folders.
 */
const MAX_FOLDERS = 500

/** Child folders considered per parent; the six most recently updated. */
const CHILD_FOLDER_LIMIT = 6

/** True when the caller may see the node behind `alias` (owner or workspace member). */
const visible = (alias) => `(${alias}.user_id = $user OR EXISTS (
        SELECT 1 FROM memberships m
        WHERE m.user_id = $user AND m.workspace_id = ${alias}.workspace_id
      ))`

/** The name claims HEIC/HEIF — the only test the preview-image route applies. */
const heicName = (alias) =>
  `(lower(${alias}.name) GLOB '*.heic' OR lower(${alias}.name) GLOB '*.heif')`

/** A raster type, which is exactly what the /thumbnail route serves. */
const rasterMime = (alias) => `lower(${alias}.mime) IN ('image/jpeg','image/png','image/webp')`

/**
 * "This row is a photo a serving route will accept".
 *
 * The two routes decide differently, so this mirrors both rather than inventing
 * a rule: `/thumbnail` serves JPEG, PNG and WebP from the stored MIME, and
 * `/preview-image` serves HEIC/HEIF from the NAME and never looks at the MIME.
 * A `.heic` name with a generic stored MIME is therefore a valid cover (the
 * preview route still decodes it), while an `image/heic` row named `photo.png`
 * is not — that is precisely the request the preview route refuses.
 *
 * `blob_hash` non-empty and `size > 0` mean there are bytes to read: an empty
 * file would fail the thumbnail worker on every request, so it is not a cover.
 * Recording it would cost the folder its icon permanently, which is the one
 * thing a cover must never do.
 *
 * The live-file, has-bytes terms are the same ones in the partial index
 * predicate — SQLite only uses a partial index when the query provably implies
 * it — while the MIME/name terms stay in the query so the index never needs
 * rewriting when this list grows.
 */
const photoEligible = (alias) => `${alias}.kind = 'file'
      AND ${alias}.deleted_at IS NULL
      AND ${alias}.blob_hash IS NOT NULL AND ${alias}.blob_hash <> ''
      AND ${alias}.size > 0
      AND (${rasterMime(alias)} OR ${heicName(alias)})
      AND ${visible(alias)}`

/**
 * The MIME the descriptor carries, chosen so the client routes it to a handler
 * that actually accepts this row: the stored raster type when there is one,
 * otherwise the HEIC/HEIF type implied by the name (the preview route only ever
 * looks at the name). `ELSE lower(p.mime)` cannot be reached through the
 * eligibility test; it keeps the column total for SQLite's planner.
 */
const coverMime = (alias) => `CASE
             WHEN ${rasterMime(alias)} THEN lower(${alias}.mime)
             WHEN lower(${alias}.name) GLOB '*.heic' THEN 'image/heic'
             WHEN lower(${alias}.name) GLOB '*.heif' THEN 'image/heif'
             ELSE lower(${alias}.mime)
           END`

/**
 * The newest eligible photo directly inside `parent`, or NULL.
 *
 * `ORDER BY updated_at DESC, id` is the order `nodes_live_photo_cover` stores,
 * so this is one index seek with no sort, and `LIMIT 1` means only the best
 * photo of one folder is considered — never a scan of that folder's files.
 */
const photoProbe = (parent) => `SELECT x.id FROM nodes x
      WHERE x.parent_id = ${parent}
        AND ${photoEligible('x')}
      ORDER BY x.updated_at DESC, x.id ASC
      LIMIT 1`

/**
 * The ids of the six most recently updated live, visible child folders of
 * `parent`, as a JSON array (`[]` when there are none).
 *
 * This is why the statement stays flat enough for SQLite: six separate
 * correlated probes per parent would nest six correlated subqueries inside each
 * of two levels, which trips SQLITE_MAX_EXPR_DEPTH ("subqueries nested too
 * deep") before the second level even compiles. Gathering the ids as JSON in
 * one ordered, limited probe keeps the same index seek and the same "six newest"
 * rule, and `json_each` hands them back as rows.
 *
 * The inner ORDER BY + LIMIT is what makes the array's order the index order,
 * and the aggregate therefore yields exactly the newest six, deterministically.
 */
const childFoldersJson = (parent) => `SELECT COALESCE(json_group_array(id), '[]') FROM (
      SELECT c.id FROM nodes c
        WHERE c.parent_id = ${parent}
          AND c.kind = 'folder'
          AND c.deleted_at IS NULL
          AND ${visible('c')}
        ORDER BY c.updated_at DESC, c.id ASC
        LIMIT ${CHILD_FOLDER_LIMIT})`

/**
 * The page-wide statement.
 *
 * CTEs, in order: the requested ids (parameterised through `json_each`, so one
 * array parameter serves the whole page), the visible live roots, each root's
 * direct photo, the six child folders and their best photos, the six
 * grandchildren and their best photos, and finally one winner per root.
 *
 * A root is only descended into when the shallower level produced nothing, so
 * `candidates` holds at most 1 row for depth 0, 6 for depth 1 and 36 for depth 2
 * per folder. ROW_NUMBER() then picks the same winner the rules describe:
 * shallower first, then most recently updated, then id.
 *
 * The projected columns are deliberately tiny — id, mime, blob hash, version.
 * `name` is read only to tell HEIC/HEIF apart and is never returned: a cover is
 * a thumbnail reference, not a second copy of the tree.
 *
 * Exported so the query plan can be pinned without duplicating (and drifting
 * from) the SQL: SQLite only picks the partial indexes when this exact
 * predicate is present.
 */
const FOLDER_COVER_SQL = `
  WITH requested(id) AS (
    SELECT DISTINCT value FROM json_each($ids)
  ),
  roots(id) AS (
    SELECT n.id FROM nodes n
      WHERE n.id IN (SELECT id FROM requested)
        AND n.kind = 'folder'
        AND n.deleted_at IS NULL
        AND ${visible('n')}
  ),
  root_photo(root_id, photo_id) AS (
    SELECT r.id, (${photoProbe('r.id')}) FROM roots r
  ),
  -- A direct photo always wins, so deeper levels are probed only where there
  -- is none: the common case costs one index seek and nothing more.
  deeper_roots(id) AS (
    SELECT r.id FROM roots r
      WHERE NOT EXISTS (
        SELECT 1 FROM root_photo rp WHERE rp.root_id = r.id AND rp.photo_id IS NOT NULL
      )
  ),
  level1(root_id, folder_id) AS (
    SELECT d.id, child.value
      FROM deeper_roots d
      JOIN json_each((${childFoldersJson('d.id')})) child
  ),
  level1_photo(root_id, photo_id) AS (
    SELECT l.root_id, (${photoProbe('l.folder_id')}) FROM level1 l
  ),
  -- Same rule one level down: a photo found in any child folder is enough.
  level1_deeper(root_id, folder_id) AS (
    SELECT l.root_id, l.folder_id FROM level1 l
      WHERE NOT EXISTS (
        SELECT 1 FROM level1_photo lp
          WHERE lp.root_id = l.root_id AND lp.photo_id IS NOT NULL
      )
  ),
  level2(root_id, folder_id) AS (
    SELECT d.root_id, child.value
      FROM level1_deeper d
      JOIN json_each((${childFoldersJson('d.folder_id')})) child
  ),
  level2_photo(root_id, photo_id) AS (
    SELECT l.root_id, (${photoProbe('l.folder_id')}) FROM level2 l
  ),
  candidates(root_id, depth, photo_id) AS (
    SELECT root_id, 0, photo_id FROM root_photo WHERE photo_id IS NOT NULL
    UNION ALL
    SELECT root_id, 1, photo_id FROM level1_photo WHERE photo_id IS NOT NULL
    UNION ALL
    SELECT root_id, 2, photo_id FROM level2_photo WHERE photo_id IS NOT NULL
  ),
  ranked AS (
    SELECT c.root_id,
           p.id AS photo_id,
           ${coverMime('p')} AS mime,
           p.blob_hash,
           p.version,
           ROW_NUMBER() OVER (
             PARTITION BY c.root_id
             ORDER BY c.depth ASC, p.updated_at DESC, p.id ASC
           ) AS pick
      FROM candidates c
      JOIN nodes p ON p.id = c.photo_id
  )
  SELECT root_id, photo_id, mime, blob_hash, version
    FROM ranked
    WHERE pick = 1`

/**
 * Cover for each folder in `folderIds`, keyed by folder id.
 *
 * Returns `Map<folderId, {id, mime, blobHash, version}>`. A folder with no
 * eligible photo in its first two child levels is simply absent from the map,
 * which is the client's signal to keep its folder icon — the same fallback it
 * already applies when a thumbnail request fails. Ids that do not exist, are
 * not folders, are trashed, or are not visible to `userId` are dropped rather
 * than reported, so a foreign id can neither leak a cover nor reveal whether it
 * exists.
 */
export function folderCovers(userId, folderIds) {
  const covers = new Map()
  if (typeof userId !== 'string' || !userId) return covers
  const ids = []
  if (Array.isArray(folderIds)) {
    const seen = new Set()
    for (const value of folderIds) {
      if (seen.size >= MAX_FOLDERS) break
      if (typeof value !== 'string' || value === '' || seen.has(value)) continue
      seen.add(value)
      ids.push(value)
    }
  }
  if (!ids.length) return covers
  const rows = db.prepare(FOLDER_COVER_SQL).all({ user: userId, ids: JSON.stringify(ids) })
  for (const row of rows) {
    covers.set(row.root_id, {
      id: row.photo_id,
      mime: row.mime,
      blobHash: row.blob_hash,
      version: row.version,
    })
  }
  return covers
}
