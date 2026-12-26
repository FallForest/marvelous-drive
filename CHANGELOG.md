# Changelog

All notable changes to Marvelous Drive are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project adheres
to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.33.4] - 2026-12-26

### Fixed
- Restored iPadOS upload throughput by using 2 MiB chunks, 2 parallel `fetch()` lanes, and HTTP keep-alive on the happy path while stepping down to 1 lane and `freshConnection` on error.
- Pre-computed `sha256` for all resumable upload sessions (using `crypto.subtle` up to 16 MiB and 2 MiB-slice `sha256Stream` with a 30s `readBlobBuffer` timeout above 16 MiB) so resuming never fails with missing checksum errors.
- Scaled per-chunk `fetch` timeouts (`fetchTimeoutFor(bytes)`, 25s–120s), fixed resumed transfer speed baselines (`transferStartedAt` / `transferBaseBytes`), aligned Transfer Settings default hints/reset with `defaultUploadLimit()`, and added a `window` `focus` 600ms cancel fallback in `pickResumeFile()`.

## [0.33.3] - 2026-12-26

### Fixed

- **iOS/iPadOS `fetch()` chunk transport, 512 KiB chunks, and HTTP/1.1 `?fresh=1` socket reset** (`apps/web/lib/api.js`, `apps/web/lib/upload.js`, `apps/web/lib/upload-stats.js`, `apps/server/src/routes/uploads.js`, `apps/web/test/upload-stall.test.js`, `apps/server/test/upload-chunk-reliability.test.js`).
  Switched iOS/iPadOS raw uploads in `putRaw()` from `XMLHttpRequest` to `fetch()` with `ArrayBuffer` payloads, `512 KiB` chunk/simple thresholds, and automatic XHR → `fetch()` + `?fresh=1` fallback after any stall on desktop; closed HTTP/1.1 chunk responses with `Connection: close` when `?fresh=1` is requested; surfaced `"自动重连中"` in queue status while auto-retrying.

## [0.33.2] - 2026-12-26

### Fixed

- **iPadOS / iOS Safari upload stall elimination** (`apps/web/lib/api.js`, `apps/web/lib/sha256.js`, `apps/web/lib/upload.js`, `apps/web/lib/transfer-settings.js`, `apps/web/lib/uploads.js`, `apps/web/lib/upload-queue.js`, `apps/web/test/upload-stall.test.js`).
  Materialized `<= 4 MiB` upload chunks to `ArrayBuffer` via abort/timeout-guarded `readBlobBuffer()` on iOS/iPadOS to avoid WebKit Blob/FileProvider IPC hangs; enabled an iOS/iPadOS transfer profile (`1 MiB` simple-upload threshold, `1 MiB` chunks, single-lane sequential chunks, default concurrency `1`, skipping pre-hash above `32 MiB`); added `2s` XHR heartbeat checks, background-resume instant recovery (`visibilitychange` / `pageshow` / `focus`), native `xhr.timeout`, `cache: 'no-store'` on API `fetch`, and preflight `timeoutMs`; preserved existing upload sessions across transient `GET /uploads/sessions/:id` errors, treated `409 UPLOAD_FINALIZING` as retryable, and bounded offline retry waits.

## [0.33.1] - 2026-12-26

### Added

- **Configurable admin emails and proxy trust** (`apps/server/src/config.js`, `apps/server/src/admin.js`, `apps/server/src/index.js`, `apps/server/src/routes/auth.js`).
  Added optional `DRIVE_ADMIN_EMAILS` allowlist for workspace owner/admin gating and `DRIVE_TRUST_PROXY` to control whether `X-Forwarded-For` is trusted for client IP rate limiting.

### Fixed

- **Upload stall elimination & chunk reliability** (`apps/web/lib/upload.js`, `apps/web/lib/sha256.js`, `apps/server/src/routes/uploads.js`, `apps/server/src/http.js`, `apps/server/src/index.js`).
  Added `putRaw` upload watchdogs, 2 MiB chunks, adaptive single-lane step-down with wedged sibling abort, `/complete` timeout & lost-complete recovery, worker SHA-256 stall timeout, concurrent `/complete` finalization guard, MIME preservation across sessions, and server keep-alive / idle timeout hardening.
- **Server security, RBAC & integrity hardening** (`apps/server/src/`).
  Enforced workspace owner/admin checks on maintenance, update, and sweep routes; enforced read-only `viewer` role and rejected cross-workspace moves; scoped `nodes_unique_name` to `workspace_id`; added `Content-Security-Policy: sandbox` on inline file and version responses; streamed bounded `/files/:id/text`; transactionalized registration and version restore; unified atomic trash purge (`purgeTrashNodes`); added password-change rate limiting, bounded rate-limit buckets, PDF inflate output limits, SHA-256 quarantine validation, share parameter validation, and safe URI decoding.
- **Storage backends & cluster hardening** (`apps/server/src/storage/`, `apps/server/src/routes/cluster.js`, `apps/server/bin/storage-node.js`).
  Fixed dedup temp-file cleanup (`unlink`), streamed storage-node `PUT` hashing before atomic rename, guarded cluster partial-stream failover, staged `link()` in the target directory, restored sealed tokens on verify failure, fixed S3 virtual-host URL/SigV4/streamed `link()`, and added tiered backend `ENOENT` fallback.
- **Web client fixes** (`apps/web/`).
  Prevented wrong current password (`401 INVALID_CREDENTIALS`) from expiring the session; coerced shared PDF previews to `application/pdf` blobs; cleared thumbnail cache, expanded folders, and global drop listeners on sign-out/account switch; propagated active shared workspace in folder-merge uploads and labels; fixed datepicker Escape layering, toast timer/focus handling, update drawer teardown, member-add permission flicker, and transfer settings rollback.
- **CLI & updater hardening** (`packages/cli/src/`, `apps/updater/update-agent.mjs`, `scripts/deploy/update.sh`).
  URI-encoded `x-file-name` for non-ASCII uploads, aborted resumable uploads without calling `/complete`, blocked remote path traversal in `sync`/`download`, fixed global `--token` and `--workspace` propagation, streamed `version download`, validated manifest `version`/`image` strictly, eliminated shell interpolation in `.env`/`package.json` writes, and added timing-safe auth and timeouts in the update agent.

## [0.33.0] - 2026-12-25

### Added

- **P0 account, workspace, node, and trash capabilities** (`apps/server/src/`, `apps/web/lib/`, `apps/web/ui/settings.js`, `apps/server/test/p0-features.test.js`, `apps/web/test/p0-features.test.js`).
  Added multi-workspace switcher in the sidebar, file/folder copy & duplicate, trash empty & restore-all, account profile display name editing, password change, other-session revocation, media preview tickets, and octet-stream share handling (`share-octet.test.js`).
- **Desktop collapsible sidebar & floating top navigation capsule** (`apps/web/app.js`, `apps/web/lib/sidebar.js`, `apps/web/lib/runtime.js`, `apps/web/ui/chrome.js`, `apps/web/styles/navigation.css`).
  Added persisted desktop sidebar collapse/expand with a centered `44px` `.top-nav-capsule.lg-glass` (`[显示边栏] | 云盘 星标 分享 回收站`) matching `.crumbs-pill` and `.top-actions` height.

### Changed

- **Strict iOS 26/27 Liquid Glass compliance across shell, overlays, and P0 surfaces** (`apps/web/vendor/liquid-glass/`, `apps/web/ui/`, `apps/web/lib/`, `apps/web/styles/`).
  Synced vendored Liquid Glass assets (`createMorph`, `createPillTrack`, GPU-fallback `.lg-popover`, `Spring.stop()/onDone`); flattened button hierarchy removing vertical gradients and 3D bevels; switched row/card selection to neutral frost tint with `1px`/`0.5px@2dppx` hairlines and `85px` desktop file-row divider inset; upgraded in-place `UIMenu`, compact `DatePicker`, mobile floating bottom sheets (`38px` radius + `.dialog-grabber`), borderless translucent `.ws-switcher`, flat semantic danger `清空回收站`, Settings `显示名称` right-aligned value accessory, `修改密码` dialog button ordering, Duplicates `.lg-squircle` accordion, 4-spring `bindSegmented` + track-lens `bindSlider`, and mobile Tab Bar droplet lens lift.

### Fixed

- **Security, rate-limiting, retention, and upload/search robustness** (`apps/server/src/ops/rate-limit.js`, `apps/server/src/ops/retention.js`, `apps/server/src/routes/shares.js`, `apps/server/src/security.js`, `apps/web/lib/runtime.js`, `apps/web/lib/upload.js`).
  Hardened rate-limiting, retention cleanup, share binary download handling, and registered `setSidebarCollapsed` in `runtime.js`.

## [0.32.0] - 2026-12-14

### Added

- **In-app Reduce Transparency setting & live circular glass preview** (`apps/web/ui/appearance.js`, `apps/web/ui/settings.js`, `apps/web/styles/liquid-glass.css`, `apps/web/lib/format.js`).
  Added a persisted "降低透明度" (`Reduce Transparency`) toggle in Appearance settings mirroring OS `prefers-reduced-transparency` with solid-surface fallbacks, added a companion circular Liquid Glass button to the live preview strip, and added a dedicated `keyboard` icon for the Keyboard & Shortcuts tab.

### Changed

- **Strict iOS 27 Liquid Glass optical & HIG optimization** (`apps/web/styles/liquid-glass.css`, `apps/web/styles/tokens.css`, `apps/web/styles/settings.css`, `apps/web/styles/components.css`, `apps/web/index.html`, `apps/web/lib/*.js`).
  Removed diagonal `151deg` specular glare and high-blur opaque overrides to restore calibrated Liquid Glass refraction, fixed vertical `180deg` top/bottom `1px` specular rims, and 3-layer progressive blur scroll edges (`2px / 6px / 14px`). Upgraded Settings to horizontal iPadOS 27 summary cards (`26px` cards, `28px` group spacing, `自动 / 浅色 / 深色`, removed duplicate group title), switched non-glass secondary buttons to `tertiarySystemFill`, kept `.menu-item.is-checked` labels in primary ink with tinted checkmarks, ensured `44×44` mobile dialog close targets, fixed Windows `--font-mono` fallback order, declared `light dark` color-scheme, and standardized user-facing Chinese quotes (`“…”`).

### Fixed

- **Chunked upload reliability & stall recovery** (`apps/server/src/routes/uploads.js`, `apps/server/src/http.js`, `apps/server/src/index.js`, `apps/web/lib/api.js`, `apps/web/lib/upload.js`).
  Hardened idempotent/concurrent chunk writes without leaving `.part` files and added client-side upload stall detection and recovery, covered by `upload-chunk-reliability.test.js` and `upload-stall.test.js`.
- **iOS / iPadOS download reliability** (`apps/server/src/routes/download-ticket.js`, `apps/web/lib/api.js`, `apps/web/lib/downloads.js`).
  Improved iOS and iPadOS Safari download detection and ticket delivery, covered by `download-ipad.test.js` and `download-ticket.test.js`.

## [0.31.0] - 2026-12-13

### Added

- **In-drive file preview upgrades** (`apps/web/lib/preview.js`, `apps/web/styles/photo-viewer.css`, `apps/web/styles/app.css`).
  Upgraded the photo viewer to iOS 27 floating Liquid Glass header/footer islands with tap-to-hide immersive chrome, a floating `.preview-zoom.lg-glass` capsule, desktop on-canvas prev/next arrows, and keyboard zoom shortcuts (`+`/`-`/`0`). Added an edge-to-edge PDF reader with "新标签页打开" via `/api/v1/pdf-preview-ticket`, text/Markdown "复制文本", a centered `.preview-audio-card`, and cinema video framing.
- **Safe duplicate trash precondition & file-kind search** (`apps/server/src/nodes.js`, `apps/server/src/routes/nodes.js`, `apps/server/src/ops/search-filters.js`).
  Added `POST /api/v1/nodes/:id/trash-duplicate` to revalidate duplicate ownership and hash before trashing, and added `kind=file` support to search filters.
- **Backup verification & Docker context guard** (`scripts/backup.mjs`, `.dockerignore`, `docs/IOS27-FIDELITY.md`).
  Added `node scripts/backup.mjs verify <archive.tar>`, required an explicit `--data` destination for `restore`, and added a root `.dockerignore` build context allowlist.

### Changed

- **iOS 27 Liquid Glass refinements** (`apps/web/ui/chrome.js`, `apps/web/styles/app.css`, `apps/web/styles/components.css`, `apps/web/lib/shares-view.js`, `apps/web/lib/trash-filter.js`, `apps/web/lib/search-form.js`).
  Unified grid card sizing and folder cover media slots, split the batch selection bar into independent Liquid Glass capsules, replaced 4-sided field borders with borderless filled iOS 27 `SearchField` and capsule `Select` controls across `/shares`, `/trash`, and `/search`, extracted `search-clear.js`, and ensured light/dark theme parity.
- **CLI & test suite improvements** (`packages/cli` `0.3.3`, `scripts/run-checks.mjs`, `scripts/shortcut-check.mjs`).
  Improved CLI HTTP, search, file, and sync robustness, and expanded unit, mobile-chrome, shortcut, and Chrome browser regression coverage.

## [0.30.1] - 2026-12-07

### Fixed

- **Menu morph teardown & row `Escape` bubbling** (`lib/ui.js`, `lib/search-form.js`, `lib/files.js`, `lib/context.js`).
  Flushed closing morphing menus immediately when opening a new menu or modal (with a 450 ms fallback timer) so a closing menu never overlaps a newly opened popup, and allowed `Escape` to bubble past row child controls and `onRowKey` so nested dialogs always dismiss on `Escape`.

## [0.30.0] - 2026-12-07

iOS 27 Liquid Glass UI overhaul, bidirectional fluid animations, and Split-View Settings.

### Added

- **iOS 27 Liquid Glass engine & visual overhaul** (`apps/web/vendor/liquid-glass/`, `ui/liquid-glass.js`, `styles/liquid-glass.css`).
  Vendored the Snell's-law squircle refraction and 3-channel RGB dispersion engine with 24-entry LRU `filterPool` + `Image.decode()` gating, 60% balanced default opacity (`--lg-opacity: 0.6`), 180° vertical top/bottom specular rim with `0.75px` dark edge, `.lg-popover` balanced diffusion tier, `.lg-squircle` continuous curvature for panels/cards/dialogs, prominent/destructive button tiers, and 3-layer progressive blur scroll edges (`.lg-scroll-edge-top` / `.lg-scroll-edge-bottom`).
- **Bidirectional fluid animations & iOS components** (`lib/ui.js`, `lib/search-form.js`, `ui/controls.js`, `lib/sidebar.js`).
  Single-droplet in-place `createMorph` open and close lifecycles for menus and the custom compact iOS DatePicker on `/search`, 1:1 track-lens `.lg-switch`, decoupled 3-lifecycle `.segmented` spring control, `.search-clear` pill in sidebar search, colored sidebar functional icons with neutral full-pill active state, and delayed-visibility mobile sidebar drawer.
- **Unified Split-View Settings & customizable keyboard shortcuts** (`ui/settings.js`, `lib/shortcuts.js`, `ui/keyboard.js`).
  Four-pane Settings dialog (`外观与玻璃`, `传输`, `键盘与快捷键`, `工作区与系统`) with Category Summary Header Cards, live Liquid Glass preview badge, thumb-center-aligned 60% opacity slider tick, `.lg-stepper` concurrency controls, and conflict-aware keyboard shortcut recorder.

## [0.29.0] - 2026-12-01

Transfers get limits, and links learn to hand off.

Three things this release is built around. A browser can only send
`Authorization` on a fetch it performs itself, so every download that outlived
the page — a native client, the OS download manager, a PDF the browser should
paint itself — needed a different answer than "put the bearer token in the URL":
tickets. A folder card had no picture to show, and resolving one per folder by
walking the tree would have been N queries per page: covers. And "upload three,
download two at a time" was a constant inside the scheduler: a setting.

### Added

- **Native download tickets** (`routes/download-ticket.js`, `security.js`).
  `POST /api/v1/download-ticket {kind,id}` mints a scoped capability;
  `GET /api/v1/download-ticket?t=` answers the bytes as an attachment. The
  ticket is deliberately not a JWT — two base64url segments, no `sub`, signed
  with a key derived from the JWT secret under the distinct label
  `md-drive-native-download` — so it is useless as a login credential and
  invisible to `verifyToken`. Verification pins the exact field set, the version,
  the closed kind vocabulary and the expiry, and compares the signature with
  `timingSafeEqual`. The lifetime belongs to the signed kind (10 minutes for a
  file or archive hand-off), never to the caller.
- **A PDF preview ticket** (`kind: 'pdf-preview'`, 30 minutes, Range and HEAD).
  A personal PDF over 64 MiB stops being buffered: the drawer mints a
  file-and-version-scoped ticket and points the iframe at that URL, so the
  browser's own reader streams the document. It answers inline as
  `application/pdf` on its own endpoint and is never interchangeable with a
  download capability. If the file's bytes changed, the ticket's `hash` no longer
  matches and the request is refused.
- **Folder covers** (`ops/folder-covers.js`, `index`ed in `db.js`). A paged
  listing attaches `folderCover` — the photo a folder card shows instead of its
  icon — for live folders only. One prepared statement answers a whole page: each
  folder probes its own newest photo, then up to six child folders and their
  photos, then two levels down, all through two partial indexes keyed and ordered
  exactly as the probes read them. A folder with its own picture costs one index
  seek. Visibility is the same rule `getNode` uses and is checked at every level,
  so a private row in someone else's drive is never named, not even as an id.
- **Per-account transfer limits** (`lib/transfer-settings.js`). 同时上传 (1–6,
  default 3) is the slot count of the shared upload scheduler and applies live,
  including to a folder plan already running; 同时下载 (1–4, default 2) is handed
  to the download center's own queue. The dialog edits a draft — only 保存
  applies and persists, 取消 throws it away, 恢复默认 only fills the fields —
  and the scope is stated in the dialog: one browser's `localStorage` for one
  account, not a server preference. The queue header's gear opens the same
  dialog, so a stalled batch does not require hunting through the account menu.
- **A bulk merge preflight** (`POST /nodes/merge-children`). A local folder being
  merged into an existing one now resolves a whole level of `(parent, name, kind)`
  triples in one read-only request, aligned one-for-one with the request, capped
  at 256. Authorisation is per lookup, not per request; a name the caller cannot
  see answers null, exactly like a missing one. A short or non-array answer is a
  protocol failure that stops the read-only pass before any directory or file is
  mutated.
- **`lib/preview-progress.js`** — the loading surface of a binary preview. A PDF,
  audio or video reaches the page as a Blob, so the drawer used to sit on an
  anonymous spinner for the whole body. One shared surface (title, one native
  `<progress>`, the bytes that really crossed the wire) is used by the personal
  PDF/media previews and by the public share's PDF reader. A trustworthy
  `Content-Length` makes it determinate; without one it stays indeterminate and
  prints only received bytes — never `0%`, never the node's stored size.
- **One optional detail decode on zoom** (`image-loader.js`). A static photo
  zoomed to 150% or more may decode sharper pixels from the bytes already in
  memory, bounded to 3200px and about 4.2 MP, with no new network request. The
  displayed size, zoom and pan do not depend on it, and a result that arrives
  after the drawer moved on is discarded.
- **`scripts/test/browser-lifecycle.test.mjs`** — a real Chrome run proves the
  shared harness takes down exactly what it started: the owned profile is
  removed, the page it reported as wired up was real, and a body that throws
  still leaves neither a profile nor a browser. Skipped, not faked, when no
  Chrome or Edge is installed.

### Changed

- **The browser harness owns its Chrome** (`scripts/lib/browser.mjs`). Each run
  gets a profile it created and is responsible for: DevTools bootstrap is bounded
  per step so a published-but-silent port fails the check instead of hanging
  until the CI timeout, a dropped socket rejects everything still in flight
  instead of leaving a caller awaiting forever, and cleanup retries profile
  removal briefly on Windows, where Chrome sometimes holds a file for a moment
  after exiting. Downloads land inside that profile and go away with it.
- **The download center has a queue** (`lib/downloads.js`). Over the limit a task
  waits in FIFO state `queued`: no controller, no request, still cancelable.
  `setLimit(n)` drains it immediately instead of waiting for the next finish. A
  page cannot promise a 2 GiB Blob — the tab would die before the save dialog —
  so anything above `PRIVATE_BLOB_LIMIT` (64 MiB) is handed to the browser
  through a ticket and the row says where to look instead of inventing a
  percentage. Both deliveries pass one serial save throttle, and a cancel during
  the wait drops the waiter rather than handing bytes over.
- **One uploader per account** (`app.js`, `upload-queue.js`). The uploader is
  created lazily for the signed-in user; switching accounts retires the previous
  one first: its lifetime `AbortSignal` aborts synchronously, its unfinished rows
  (queued included) are snapshotted into that account's history key, the
  scheduler closes so nothing waiting can start, and every `outcomeOf` waiter
  settles with an interrupted `AbortError`. A retired instance can never issue a
  request again.
- **PDF, video and text previews take the whole viewport** (`.reader-viewer`).
  A PDF used to be painted into the narrow drawer; the reading measure stays
  narrow, the panel does not. Folder and audio previews keep the plain drawer.
- **Six more native `<select>`s are gone** (`search-form.js`, `trash-filter.js`,
  `shares-view.js`). The search page, the recycle bin and 我的分享 filter forms now
  use `lib/select.js`, keeping the native form contract (`name`, `.value`,
  `change`) so a filter is still one navigation with the URL as the only state.
  The dropdowns also stopped being 0px tall: they are `<button>`s, and the rule
  that gave them an input's height only existed in the toolbar.

### Fixed

- **Clicking row B 20 ms after opening row A did nothing.** The echo guard was a
  bare "any row click within 320 ms of an open", so a real gesture died with it.
  An echo has a physical shape: it now remembers where the opening press
  happened and compares distance (6 px), keeps the time window as the fallback
  only for the rebuilt-row echo it cannot otherwise prove, and trusts `detail > 1`
  as the browser's own verdict on a continuous click. A keyboard open, a scripted
  click or a node without an id forgets the record instead of leaving a stale one
  that would swallow the next honest click.
- **A text preview downloaded the whole file to show a peek.** Text is now read
  as a bounded `Range` prefix of 2 MiB, and the `206` is checked against exactly
  that prefix — start at 0, end at `min(total, 2 MiB) - 1`, body exactly that
  long. A garbage `Content-Range`, an extra byte or a body that closed early
  fails instead of painting half a file as if it were whole. A server that
  ignores Range still works: a trusted length is truncated at 2 MiB, and without
  one the reader stops at one byte past the limit — which is what tells an
  exactly-2-MiB file apart from a truncated one.
- **A folder re-upload asked its conflict question after creating directories.**
  A cancelled repeat now leaves the server untouched. The conflict question is
  one per level, and a bulk answer that is short or not an array stops before the
  first mutation.
- **`sendBlob` could only express `attachment`.** It takes `inline` now, which is
  the same RFC 5987 filename contract with the disposition a document reader
  needs.

## [0.28.0] - 2026-11-25

Links become manageable, and the trash becomes searchable.

A share link used to be write-only: it was created in a file's dialog, and the
only way to see it again was to remember which file it came from. There is now a
`/shares` page for every link the account created, with the state the server says
it is in, an in-place editor for its expiry, password and budget, and a revoke
that works even when the source sits in the trash. In the same pass the recycle
bin grew the filters a bin needs to be usable, "download selected" stopped
leaving a ZIP file the user never asked to keep, and a folder archive larger than
4 GiB stopped being an unopenable 65 535-entry ZIP.

### Added

- **My shares** (`apps/web/lib/shares-view.js`, `styles/shares.css`).
  `GET /api/v1/shares?limit=&offset=&q=&state=` lists every link the account
  created, newest first, with `state` (`active` / `expired` / `exhausted` /
  `trashed`), `usable`, `canDownload` and the source node. The page never
  re-derives state from its own clock: `可用` and the copy/open buttons come from
  the server's answer, so an expired link cannot look alive because this tab
  disagrees, and a stalled tab cannot keep offering a budget another tab spent.
  Filtering is route state, applied by the server before `LIMIT`/`OFFSET`, so a
  match on a later page is reachable and Back / reload / clearing starts at page
  one. `shares_owner(user_id, created_at DESC, id DESC)` matches the query's
  order exactly, so paging is index reads rather than a per-page sort.
- **One in-place link editor** (`apps/web/lib/share-edit.js`), shared by the
  file's share dialog and a row of 我的分享. It seeds from the live row and sends
  only the fields the owner actually touched, so "opened and pressed 保存" cannot
  reset an expiry or clear a cap that was never on screen. The old password is
  never in the DOM and never on the wire — the dialog knows only `hasPassword`,
  and keeping it is the default. Cancel sends nothing, submitting is
  single-flight, and a failure keeps the entered values so a retry does not mean
  retyping. Renewing an expired link happens on the same token.
- **Temporary archive downloads** (`apps/server/src/ops/archive-downloads.js`).
  `POST /nodes/:id/archive?temporary=1` now answers a carrier row instead of
  writing a `.zip` file node: `{id,name,size,mime,expiresAt,temporary:true}`,
  fetched through `GET /archive-downloads/:id` (with `Range`) and released with
  an idempotent `DELETE`. The row owns exactly one blob reference and lives 24 h,
  so "download selected" no longer means "clean up a file you never asked for".
  Releasing, expiry and a sweep all free the same reference exactly once: the
  hash comes back from the `DELETE … RETURNING` that removed the row, and the
  read-count check is in the same synchronous step, so a reader cannot lose its
  bytes halfway through a response. Legacy servers that ignore `temporary` keep
  answering `{node}` and the client accepts both without retrying the build.
- **ZIP64 for large archives** (`apps/server/src/text/zip-records.js`). Folder
  and selection archives now switch to ZIP64 only when a size, offset or entry
  count reaches its 32-bit sentinel: a streamed entry carries a data descriptor
  (bit 3) with the real CRC and sizes in the central directory, the tail gains
  the ZIP64 EOCD and locator, and ordinary archives keep the classic layout byte
  for byte. Below 4 GiB and 65 535 entries nothing changes; above it the archive
  is one unzip software can actually open.
- **Trash filters** (`apps/web/lib/trash-filter.js`). `/trash?q=&kind=&deletedWithin=`
  narrows the bin by literal name substring, node kind and a deletion window,
  all applied by the server before paging. `deletedWithin` is a *rolling* UTC
  duration (24h / 7d / 30d from the request), not "today" in the reader's zone,
  so the answer is the same at 00:05 and 23:55 and in every timezone; any other
  value is a `400` rather than a silently ignored filter. The client caps its
  field at the server's 100 characters.
- **Search filters** (`apps/server/src/ops/search-filters.js`, `apps/web/lib/search-form.js`).
  `kind`, `folderId` and `updatedAfter` are built once as a fixed SQL fragment
  with bound values and handed to both the name query and the content index, so
  the two halves of one search can no longer answer slightly different
  questions. A body whose node is trashed or invisible never occupies a page
  slot. Only ISO 8601 with an explicit zone is accepted — bare years and
  "March 5" would turn a typo into a filter nobody asked for.
- **Trash as one operation** (`nodes.js`, `db.js`). Every live node a soft delete
  actually trashed now carries a shared `trash_batch_id`, so restore follows the
  deletion that was performed rather than everything that shares a timestamp: a
  child deleted separately earlier is neither retagged nor restored by a later
  parent delete, and two deletions in the same millisecond stay separate. Old
  rows keep a NULL batch and fall back to their `deleted_at` — nothing is
  backfilled. Restore resolves its name in the target namespace
  (`name (restored)`, then `(1)`, `(2)`…), and a member restoring a root node
  renames against the row owner's namespace.
- **Background hashing** (`apps/web/lib/sha256-worker.js`). A local file over
  64 MiB is hashed on one shared module worker instead of the page's main
  thread, in 4 MiB slices, with its own progress and cancel path. The Blob is
  structured-cloned into the worker, so bytes never travel through
  `postMessage`, peak memory stays bounded, and a cancelled or failed hash can
  never deliver a stale digest.
- **Per-directory view memory** (`apps/web/lib/directory-prefs.js`). The
  list/grid switch and the sort order are remembered per user *and* per folder:
  "grid, by size, descending" in a photo folder says nothing about the root.
  Non-drive routes keep the shell's global behaviour, and a browser with storage
  blocked still renders and re-sorts normally.
- **A full-viewport public reader** (`styles/shared-reader.css`). A visitor
  opening a shared PDF used to read it in a 430×150 frame inside the 476 px card.
  The public page now hands the file to the same drawer the drive uses and pins
  it to all four sides. Text keeps the line measure narrow — the panel is what
  grows, not the paragraph.
- **`scripts/share-check.mjs` grew the management half** — over 580 new lines:
  the in-place edit from both surfaces, the two list filters, revoke followed by
  restore, and links whose source is in the trash. It boots its own server on an
  ephemeral port pinned to `DRIVE_STORAGE=local`, so an ambient object-store
  configuration cannot send the fixtures to a remote bucket.

### Changed

- **The public page has its own download center** (`styles/share-downloads.css`).
  A recipient's tasks stay private to the link they opened and never join the
  signed-in drive's list. Small pre-known files are assembled and saved as one
  Blob; anything large, unknown-sized or a ZIP is streamed into a file the
  visitor picks, because holding an archive in memory first costs its size in
  RAM (and fails outright on iOS). A browser without the picker keeps the plain
  attachment anchor, which streams to disk by itself.
- **Archives stream their progress.** `POST …/archive?progress=1` answers SSE
  with the four build counters, then a `complete` frame carrying whichever
  payload applies; an older server ignores it and answers one JSON body, which
  the client accepts without a retry — so a build can never run twice. A stream
  that closes before either frame is an error, never a silent success.
- **A disconnected client stops the body.** `sendBlob()` now watches `close` and
  destroys the backend reader and its own wait, so a vanished client no longer
  leaves a stream open until GC, and no longer spends a share's download budget
  on a socket that is already gone.
- **Blob adopt and release are serialized per hash** (`storage/blobs.js`). Both
  read the backend and then mutate the row with real I/O in between, so
  interleaved they could let an adopt take a reference to bytes a release was
  already deleting. One promise chain per hash closes that window; different
  hashes never wait on each other, and a failed operation cannot poison the
  queue behind it.
- **The sidebar opens a trail once per route**, not per render. A star toggle, a
  sort or a caret click repaints the shell; re-expanding there would undo the
  branch the user just collapsed.
- **Paged trash rows carry `trashGroup`**, so a deletion stays identifiable on
  every page it appears on. The unpaged listing keeps its old shape.
- **A drawer left open across a navigation cannot pull the next page** of the
  folder the user left: the gallery source is captured with its route and
  returns null once the route behind it moved.

### Fixed

- **A trashed child was restored by its parent's delete.** Restore matched on
  `deleted_at`, so a subtree deleted earlier came back with a later parent. It
  follows `trash_batch_id` now, and legacy rows fall back to the connected branch
  with the same original timestamp.
- **A restore onto a taken name failed instead of picking one.** It now resolves
  `name (restored)`, `(1)`, `(2)` inside the target namespace — including the
  workspace members' namespace — in the same transaction that restores the rows.
- **Every content-search page past 50 hits was empty.** The index capped its
  fetch at 50 while the route asked for `offset+limit+1`; the cap is now the
  route's window, and the LIKE fallback only fills a page FTS did not fill, so
  the merged order no longer depends on the cap.
- **`updatedAfter` accepted `2024-02-31`.** `Date.parse` rolls it over to March;
  the shape is rejected now, and a time without a zone is read as UTC as the API
  documents rather than in the server's locale.
- **A cancelled folder re-upload left created folders behind.** The conflict
  question is asked *before* anything is written, so cancelling it leaves no
  trace on the server.
- **A large upload showed a fake hashing percentage.** Hashing is a native
  indeterminate meter until the transport reports real bytes read; 100% appears
  only once every byte was actually hashed, and the transfer bar takes the slot
  back the moment the network moves.

## [0.27.0] - 2026-11-24

Downloads become a place, and a picture becomes a viewer.

A click on a 2 GiB file used to give nothing back for minutes: the browser kept
the bytes, the page kept nothing, and a failed or canceled transfer was a toast
that scrolled away. Every transfer is now a task in one download center — a
topbar entry with a count and a hairline of progress, a panel listing single
files, batches and ZIP archives, and a retry per task that reuses the packaging
work already done. In the same pass a photo stopped living in a 560px reading
drawer: it opens a full-viewport viewer at original detail, with explicit zoom,
and the upload queue stopped losing the user's 收起 on the next progress event.

### Added

- **A download center** (`apps/web/lib/downloads.js`). One topbar entry, one
  panel, one queue shared by the row menu, the batch bar, the preview drawer and
  both ZIP flows. A task reports what it actually knows — 正在打包 / 准备下载 /
  正在传输 / 正在交给浏览器保存 — with a real percentage only when the response
  carried a trustworthy length; a chunked or compressed body shows received bytes
  on an indeterminate bar instead of a number that would pass 100%. Cancel aborts
  the transport; retry runs again from the panel, and a settled task never
  disappears into a toast.
- **Progress on `fetchBlob`.** `apps/web/lib/api.js` counts the body through a
  `TransformStream` and re-wraps it as a `Response`, so the blob is still
  accumulated by the browser and the page never holds a chunk array (a 2 GiB ZIP
  in JS memory would be a second copy of itself). A `Content-Length` is treated as
  a promise: a proxy that closes the socket early raises a readable
  `下载中断，请重新下载` instead of saving a truncated file.
- **`apps/web/lib/image-zoom.js` and `styles/photo-viewer.css`.** The picture
  drawer is now full-viewport and the zoom layer multiplies the *fitted* box:
  100% = fit, stops at 150/200/300/400%, plain-wheel and double-click shortcuts,
  Ctrl/Meta+wheel left to the browser. Drag pans within `panLimit()`, and the
  gallery swipe is disabled while zoomed, so a pan can never page the album. A
  bad or still-loading picture offers no controls; the next photo always opens
  fitted.
- **`scripts/download-check.mjs`, `photo-viewer-check.mjs`, `zoom-check.mjs`,
  `queue-panel-check.mjs`** — 19, 52, 35 and 26 browser assertions. The download
  check throttles the real connection with CDP network emulation instead of
  mocking `fetch`, so the intermediate percentage is a measurement, not a claim.
- **`taskRowStatus()` in `upload-stats.js`** — one honest sentence per upload row,
  including the failure reason as visible text. `aggregateTasks` gained a
  `canceled` count, so a canceled file is settled without being called a failure.

### Changed

- **The upload queue can be folded, and stays folded.** 收起 swaps the panel for
  a 44px launcher that keeps the batch counts on screen; a later progress or
  state event repaints the header but never re-opens the panel behind the user.
  Rows are now a name, a wrapping state-plus-detail line and one 4px progress
  slot, which is also what makes the 320px layout readable. `finalizing` reads
  `服务端收尾`, never `100%` or `成功`: every byte is on the server, but the node
  does not exist yet.
- **The two panels are one surface in two places.** `queue.js` and `downloads.js`
  share the row anatomy and the header geometry (432px on a desktop, viewport
  minus the edge on a phone), and the download panel anchors under the topbar so
  it never competes with the upload queue for the bottom-right corner.
- **A picture asks for the viewport, not the reading measure.** `preview.js`
  decides from the node that opened the drawer, so a gallery of pictures stays a
  picture viewer while arrowing, and PDF/text/folder/Office drawers keep the
  narrow panel.
- **`scripts/gallery-check.mjs` asserts `PREVIEW_LONG_EDGE`** instead of a 1120px
  literal, so the decode cap is checked against the one place that decides it.

### Fixed

- **A failed or canceled ZIP keeps its carrier node.** `releaseArchive()` runs
  only after the transfer resolved, and the panel keeps the carrier so a retry
  re-downloads the archive without zipping the folder again. Cancel asks for a
  cancel *after* packaging returns, because an aborted build would leave a
  half-written carrier with no name to point at.
- **A batch summary counts a cancel as a cancel.** `downloadSelection()` reports
  "已下载 N 个，M 个已取消" and points at the panel; a canceled file no longer
  inflates the failure count or claims the whole batch failed.
- **A download panel never outlives its account.** Signing out cancels live
  transfers, empties the list and rebuilds the hidden DOM, so the next login
  cannot read the previous account's file names.
- **`mdrive sync` no longer publishes an unverified download.** The response body
  was written straight onto the destination and hashed afterwards, so a body that
  did not match the remote digest had already replaced a good local file by the
  time `CHECKSUM_MISMATCH` was raised. Downloads now stage into a
  constant-length `.mdrive-sync-<uuid>.sync-part` file in the target directory,
  named independently of the destination so a legal long file name can no longer
  push the staging name past a filesystem's per-component limit; the bytes are
  hashed there and replace the destination with an atomic rename only on a match.
  A failure keeps the previous file, removes the staging file and leaves the
  baseline at the last agreed state. Later scans ignore only names matching that
  exact prefix-and-UUID shape — never a normal long file or a user's own
  `...<uuid>.sync-part` — and the transfer layer (`ApiClient#download`) now cleans
  its own partial file when a response is truncated.
- **`--direction` accepts the documented `up`/`down` values and actually enforces
  them.** The accepted set was `upload|download|both|none`, so the documented
  one-way modes exited 2 while the undocumented `upload` fell through the filter
  and ran a full two-way sync — `--direction upload --delete` deleted local files
  when the remote copy was gone. `up` now writes to the drive only (uploads, and
  remote-node deletions), `down` writes locally only (downloads, and local
  deletions), `both` stays the default, `--delete` is still required for either
  deletion, and `upload`/`download` remain only as aliases of the same restricted
  modes. `--dry-run` and the real run share one restriction table, so the printed
  plan is the plan that executes.
- **A failed local deletion is a failure, not a silent success.** `sync --delete`
  swallowed every `unlink` error and counted the path as deleted; only `ENOENT`
  is convergence now, and any other error lands in `failed`, keeps the path's
  baseline row and exits 1.
- **`mdrive sync --json` prints one document.** Per-file `down…`/`del…` lines went
  to stdout next to the JSON payload; they are now a human-mode feature, and the
  `sync` summary carries `direction`, `skipped` and `pending deletes` so a
  restricted run is visible in its own report.

### Removed

- **`downloadNode()`** — the fire-and-forget helper in `api.js`. Every download
  goes through the center now; a second path would have been a second set of rules
  for the same bytes, and its promise resolved before anything was transferred.

## [0.26.0] - 2026-11-17

Derived images, background work, and the wiring that makes both survivable.

Thumbnails stopped being the original bytes echo: the server now decodes once,
downscales, and caches by content, which is what makes a photo folder scroll
instead of stall. That work has to run somewhere, so Office/PDF parsing and
image transcoding share one bounded worker pool rather than blocking the
request that asked for them.

### Added

- **Real JPEG/PNG/WebP thumbnails.** `ops/thumbnail.js` decodes with `sharp`,
  re-encodes a bounded WebP, and caches it by `sha256@width` — content-addressed,
  so one decode serves every node pointing at those bytes and a rewritten file
  cannot serve stale pixels. Output is capped at 8 MiB and 40 MP; the cache path
  is published by atomic rename so a second process never reads half an image.
  `sharp` is an `optionalDependency`: a deployment without it answers
  `503 DECODER_UNAVAILABLE` and keeps its icons, which is the honest answer.
- **`apps/server/src/text/cpu-tasks.js`** — one bounded worker pool (2 concurrent,
  32 queued, 30s timeout) shared by parsing and transcoding. Each job owns one
  worker and the worker exits afterwards, so an idle pool holds neither a thread
  nor a decoder's native memory. Remote bytes are only read *after* admission, so
  a queue of waiting previews cannot accumulate blobs in memory.
- **`apps/server/src/ops/index-jobs.js`** — durable Office/PDF indexing. A job row
  survives a restart, an interrupted run resumes, and `pending`/`failed` counts
  are reportable; a content search waits for readable queued work rather than
  answering "no matches" while the text is still being extracted.
- **Directory-scoped browsing.** `/nodes` accepts `limit`/`offset`/`sort`/
  `direction` and the client pages 100 rows at a time with continuation, while
  folder navigation and statistics are cached for 30s instead of refetched per
  render. The trash is fetched only in its own view.
- **`apps/web/lib/thumbnail-loader.js`** — viewport-triggered loading with a
  bounded queue (4 in flight), so a folder of 500 photos requests the dozen the
  user can actually see. `apps/web/lib/sha256.js` gives the client hashing on
  plain-HTTP deployments, where `crypto.subtle` is unavailable.
- **Public share capabilities.** Office previews render for anonymous visitors,
  audio/video play through native controls, and both are checked against the
  password and the shared subtree. `HEAD` probes no longer spend a download limit,
  and concurrent downloads cannot exceed the remaining budget.
- **Update snapshots.** An update takes a transactional database/secret snapshot
  before pinning an image. A full local archive requires stopped writers, verifies
  current and historical blob hashes, and restores only into a new or empty
  destination.
- **CI gates the release.** Critical browser regressions run in CI, and publishing
  waits for CI to pass instead of trusting the tag.
- **New browser checks** — `directory-check` (paging and continuation),
  `share-check` (anonymous mobile shares, Unicode names, Office/audio previews),
  and `scripts/test/backup.test.mjs` for the archive/restore contract.

### Changed

- **Text extraction moved off the request thread.** Office and PDF parsing now run
  in the worker pool with source-size limits, so one large document cannot stall
  the event loop that is also serving uploads.
- **The drawer keeps original detail.** List and grid ask for a 96px and a 320px
  representation; the preview drawer still renders the original, because a
  thumbnail is for scanning and a preview is for looking.
- **Folder re-upload merges instead of duplicating.** Directories are merged and
  identical files are skipped before any transfer, without adding versions.
  Changed files ask for a conflict strategy, and the choice survives a reload.
- **A failed directory no longer flattens its descendants** into the target
  folder — the tree keeps the shape the user dropped.

### Fixed

- **A second mutation inside the 120ms refresh window was painted stale.** The
  throttle dropped the trailing call: a star toggled twice in quick succession
  ended up unstarred on the server and painted as starred, because the second
  refresh never ran. A call inside the window now schedules one trailing refresh
  and every caller waits for a refresh that has actually landed.
- **A repaint dropped the caret on `<body>`.** Any mutation that rebuilt the list
  (star, rename, delete) detached the focused control, so the next Tab restarted
  at the top of the document and the next Space went nowhere. The render now
  records the caret's row and control before rebuilding and restores it after —
  falling back to the row itself when the control changed identity, as
  `加星标` does when it becomes `取消星标`, and never guessing a different row.
- **Four browser checks seeded a corrupt PNG.** The 1×1 fixture used by
  `dnd-check`, `interaction-check`, `share-check` and `ui-regression-check`
  decompressed to three bytes where an 8-bit RGB row needs four, so `libpng`
  rejected it and the new thumbnail pipeline answered `422` — the checks then
  waited forever for an `img` that could never appear. Replaced with a valid
  32×32 image; the pipeline is unchanged and still rejects genuinely broken bytes.
- **Blob probes and instant uploads require a live reference.** A `blobs` row can
  outlive its file; answering "already stored" from the row alone produced a node
  that fails on download.
- **Public downloads carry the original name.** Chinese and emoji filenames
  survive a folder ZIP and an attachment, and mobile browsers stream to disk
  instead of buffering the whole file.
- **The CLI colour tests isolate their terminal**, including `TERM=dumb`.

## [0.25.0] - 2026-11-16

Closing the gaps between what the interface promises and what it does.

The starting point was an interaction audit of the 0.24.0 snapshot: 21 findings,
4 of them P1, each with a reproduction. This release fixes all 21. The audit is
kept in `docs/audits/2026-11-15-ui` and every case it describes now has a
regression check (`npm run ui-regression-check`).

### Added

- **A public link now has a capability model that matches its own buttons.**
  `/shared/:token/preview` streams bytes inline for both permissions;
  `/shared/:token/children?parentId=` lists one level of a folder share;
  `/shared/:token/archive` zips it for a downloader. The viewer link keeps its
  promise — "仅查看（在线预览）" previews — and a downloader's budget is spent by
  downloads, never by opening the page.
- **A folder share is browsable.** The public page walks the shared subtree one
  level at a time with a breadcrumb trail kept in memory, previews an entry in
  place, and offers each item plus the whole folder as a download when the link
  allows it.
- **Same-name uploads ask what to do.** 替换 / 保留两者 / 跳过, with a
  "this batch" checkbox, wired to the `onConflict` strategy the server already
  understood. The completion notice says which version of what happened.
- **Search pages past the first 50.** `/search` answers `{ results, limit,
  offset, hasMore }` and the client appends the next page on demand; it still
  never invents a total.
- **`apps/web/lib/shortcuts.js`** — the single-character shortcut switch
  (WCAG 2.1.4), persisted, reachable from the account menu, with Ctrl/Cmd+K as
  the modified alternative that always works.
- **`apps/web/lib/focus.js`** — the popup registry that puts a floating menu back
  inside its dialog's tab cycle, plus `focusRouteContent()` for the caret a
  navigation used to drop on `<body>`.
- **`scripts/ui-regression-check.mjs`** — 38 browser assertions across the 21 audit
  cases (several findings need more than one). It runs as part of
  `npm run browser-checks`, and on its own it needs a disposable server like
  every other browser check.

### Changed

- **The folder tree is a tree.** Arrow keys expand, collapse and walk it, Enter
  opens, and the whole tree is a single tab stop with roving tabindex.
- **The share menu entry says "创建并复制链接".** An existing live link is reused
  without a request; otherwise the dialog states the scope (no password, no
  expiry, anyone with the URL) before anything is created, and every created
  link is shown next to its own 撤销 button. A failed clipboard copy no longer
  leaves an unlisted public link behind.
- **Batch outcomes are counted, not assumed.** A partly failed delete keeps the
  failed rows selected and names them; a partly failed batch download reports
  the split; a ZIP only reports success once its fetch resolved, and its carrier
  node survives a failure so the download can be retried.
- **The off-canvas sidebar is `inert` while closed.** It was only translated
  off-screen, so Tab walked into a search field at x=-238.
- **Select controls declare `aria-haspopup="menu"`** and carry their current
  value as their accessible name, matching the menu they actually open.
- **The trash retention sentence comes from the deployment.** `stats.trash`
  already carried `retentionDays`; the copy no longer claims 30 days on a
  server configured for 1 or for none.
- **The layout reflows at 320 CSS pixels.** `body` no longer forces a 360px
  canvas; a ≤360px breakpoint tightens the toolbar, row grid and queue instead.
  The login card scrolls on a short viewport.

### Fixed

- **A stale search can no longer overwrite a newer one.** Loads carry a ticket
  and only the newest may commit, so the input, URL, title and results agree.
- **A row's ⋯ button is visible while it has focus**, and the star, checkbox and
  queue actions are painted on a device without hover.
- **Control boundaries reach 3:1.** A `--control-border` token replaces the
  decorative `--border-strong` on checkboxes, inputs and selects (3.06–4.14:1
  against every surface a control can sit on).
- **Queue action buttons are 24×24 with a 4px gap**, and no longer shrink to
  23.3px in a narrow panel.
- **Opening a menu no longer closes it on its own entrance**, and a dialog's
  deferred autofocus no longer steals a control the user just focused.

## [0.24.0] - 2026-11-15

Browsing photos with a thumb, and editing a text file on purpose.

### Added

- **`apps/web/lib/gallery-gesture.js`** — single-finger horizontal navigation for
  the photo drawer. The thresholds are project choices, not borrowed numbers:
  44–96px of travel (15% of the stage), horizontal movement at least 1.5× the
  vertical, under 1.2s, and a 24px edge exclusion so the OS back gesture still
  works. `touch-action: pan-y pinch-zoom` leaves vertical scrolling and pinch
  zoom native, and a gesture that commits to vertical never turns back into a
  photo change.
- **`apps/web/lib/text-editor.js`** — explicit text and Markdown editing for
  files up to 2 MiB. It reads metadata before content, preserves the UTF-8 BOM
  and the file's own newline style, and saves with `expectedVersion`.
- **`apps/server/test/content-edit.test.js`** — the version precondition, the
  atomic write, and the conflict path, as tests.
- **`scripts/mobile-preview-check.mjs`** — native touch swipes, the 44px
  controls, safe-area padding, and audio/video playback stops on close.
- **`scripts/preview-race-check.mjs`** — a late image decode cannot paint over a
  newer photo, and an animated picture is not frozen to its first frame.
- **`scripts/editor-check.mjs`** — saves, conflicts, encodings and unsaved-draft
  protection.
- **`docs/PREVIEW_AND_EDITING.md`** — the research table behind these decisions
  (Apple Photos, Pointer Events, WCAG 2.5.1 / 2.5.5 / 2.5.8, WAI carousel), what
  is deliberately out of scope (a zoom/pan engine, offline autosave), and the
  one case only a physical device can settle.

### Changed

- **A read-only preview no longer takes an edit lock.** Merely looking at a file
  used to claim the advisory lock, so a second window was told someone was
  editing when nobody was. The lock now begins when the editor opens, and it is
  still advisory — it never blocks a write.
- **Saving is a conditional write.** `PUT /files/:id/content` accepts
  `expectedVersion`; the version check, the history row, the quota delta and the
  replacement all happen inside one transaction, after the body has been spooled.
  A concurrent writer now gets `409 VERSION_CONFLICT` instead of silently
  overwriting, and the earlier read-modify-write on a stale row is gone.
- **Releasing a lock is scoped to the client that took it.** `DELETE
  /nodes/:id/lock` accepts `?client=`, and a release from a different window
  reports `different-client` instead of dropping someone else's lock.
- **The drawer can veto its own close.** `drawer({ beforeClose })` may answer
  asynchronously, and `close()` resolves to whether it actually closed — which is
  what lets a dirty draft ask **继续编辑 / 放弃更改 / 保存并关闭** instead of
  discarding silently. `closeTopLayer()` no longer pops the layer stack before
  the overlay has agreed to close.
- **Image responses carry a render revision**, so a download that finishes late
  is dropped rather than painted over the photo the user is now looking at.

### Fixed

- **`closeTopLayer()` removed the layer before the overlay closed.** A drawer
  that declined to close (or an editor that was about to ask a question) was
  already off the Escape stack, so the next Escape did nothing. The layer is now
  popped only once the close completes.
- **Two files ended without a trailing newline** (`ops/locks.js`,
  `routes/nodes.js`, `routes/files.js`), which shows up as a spurious final-line
  diff on every later change to them.
- **`docs/STRUCTURE.md` had drifted again** — `gallery-gesture.js`,
  `text-editor.js`, the three new checks and `PREVIEW_AND_EDITING.md` were
  missing.

## [0.23.0] - 2026-11-15

One move operation, reachable by drag, menu and keyboard — and the same
destinations in all three.

### Added

- **`apps/web/lib/drag-move.js` → `moveRoots()`** — a selected folder carries the
  selected descendants inside it, instead of being sent as separate moves that
  would flatten the tree. A child is dropped from the list when one of its
  ancestors is also selected, which is what makes "move these two folders and
  the three files I picked inside one of them" a single coherent operation.
- **A destination picker that can be used without a mouse.** `lib/move.js` is now
  a `role="listbox"` of always-visible destinations with the full path as the
  accessible name, `Up`/`Down`/`Home`/`End` movement, a roving tabindex, and
  `Tab` reaching the Move and Cancel buttons. Invalid destinations and the
  current parent are disabled and say why (`当前位置` / `不可选`), and the footer
  names the destination before you commit to it. This is the pointer-free
  alternative that WCAG 2.2 SC 2.5.7 asks for.
- **`docs/INTERACTIONS.md`** — the click, move and keyboard model written down
  once, with the reference behaviour it follows (Google Drive, WCAG 2.2,
  WAI-ARIA listbox, HTML DnD) and the checks that hold it in place.
- **`scripts/interaction-check.mjs`** — grid image fallbacks, nested buttons
  keeping their own keys, and Delete acting on a multi-selection.
- **`scripts/move-check.mjs`** — picker cancellation, the root as a destination,
  keyboard navigation, nesting, and name conflicts.
- **`scripts/dnd-check.mjs`** now drives **native Chromium mouse input** rather
  than synthetic `DataTransfer` events, then confirms the resulting parent ids
  through the API — synthetic events cannot reproduce a browser-generated image
  payload, which is exactly the case that was broken.

### Changed

- **Every move entry point runs the same code.** The row menu, the selection bar
  and the drag gesture all call `moveItems(ids, target)`; the serial `PUT` loop
  that lived inside `dnd.js` is gone. `null` means the drive root, `undefined`
  means the dialog was dismissed — and a dismissal now moves nothing, where a
  picker that resolved `null` on cancel would have sent everything to the root.
- **The drag badge names what is moving and where.** It reads `移动 <name>` for a
  single item and `移动 3 项`, then `移动 … → 目标文件夹` over a live target, and
  `无法移动到此处` over a refused one. The source rows fade by their own class
  rather than by "is selected", so dragging an unselected row fades that row.
- **Drag feedback is cleared by every exit path.** A cancelled drag marks itself
  so a delayed drop cannot revive it, and cancelling preserves the selection —
  previously the only way to drop a pending drag was to complete it somewhere.
- **The My Drive navigation item and every breadcrumb accept a drop**, so the
  root is a destination by the same gesture as any folder. Starred and Trash are
  not destinations.
- **An internal move outranks a `Files` payload.** `isMoveDrag()` used to reject
  any event whose `dataTransfer` mentioned `Files`, but a browser's native image
  drag carries both — so an image row could be mistaken for an upload. Custom
  MIME and recorded drag state now win, and thumbnails are `draggable="false"`
  so dragging a picture moves the file rather than starting an OS upload.
- **Renaming a row no longer starts a drag.** The inline editor disables the
  row's `draggable` for its lifetime and restores it afterwards, so selecting
  text in a file name cannot pick the row up.

### Fixed

- **`Enter` on a dialog button opened the file behind it.** The shell's global
  key handler ran for every key that was not in a text field, so activating
  **移动** or **取消** also acted on the selected row underneath. Native controls
  and open overlays now own their keys.
- **`Delete` on a multi-selection deleted one file.** A row's `Delete` now acts
  on the selection when the row is part of it, and on the row alone otherwise;
  the confirmation counts what will be affected.
- **A row's own buttons could trigger the row's shortcuts.** Star, menu and the
  rename editor stop key events at the row, so `Space` on the star button does
  not also select the row and `Enter` on the menu does not also open the file.
- **Landing on a search URL left the picker and sidebar empty.** `/search` never
  fetched the tree, so a direct link supplied no move destinations and no
  sidebar targets; it now loads the node list alongside the results.
- **Folder download was missing from the row context.** `listContext()` never
  projected `onDownloadArchive`, so the "download as zip" verb reached the row
  as `undefined`.
- **Failed moves now say which files failed**, keep them selected for a retry,
  and report name conflicts separately from other failures instead of folding
  every error into one count.

## [0.22.0] - 2026-11-14

A repository tidy-up, and three gestures that had quietly stopped working.

The changelog entry for this batch said "nothing new to use, less of everything
else". That was true of the refactor and false of the rest: two of the diffs
repair behaviour a user could see, and one is a feature that had been landing in
the wrong route since 0.21.0. They are listed under *Fixed* rather than folded
into the cleanup, because that is what someone deciding to upgrade needs to read.

### Added

- **A drag badge.** Dragging a multi-selection showed one browser ghost for the
  whole batch, so there was no way to tell whether one file or twelve were in
  hand. The count now follows the cursor for the duration of the gesture, and the
  source rows step back so the drop targets read as the live surface.
- **Escape cancels a drag.** Every desktop file manager does this and the HTML
  spec leaves it to the page; without it the only way to abandon a drag was to
  drop it somewhere harmless. Dropping the page's drag state is what stops a
  gesture the user abandoned from acting on release.
- **`scripts/dead-code.mjs`** — the import-graph audit the repository never had.
  It resolves static *and* lazy imports (including the `?variant` cache-busters
  the tests use), treats tests, `package.json` scripts, workspace `bin` entries
  and `index.html` as entries, and reports three things: modules nothing
  reaches, exports nothing imports, and local declarations nothing mentions.
  `npm run dead-code` prints it, `--json` is for tooling, `--strict` exits
  non-zero and runs in CI.
- **`scripts/dnd-check.mjs`** — 14 browser assertions over the drop model: a
  folder row accepts a folder, a refused target is not highlighted, finishing a
  drag clears every highlight, a *file* row refuses a node, and the sidebar still
  works. CDP's synthetic mouse drag produces no dragover/drop, so the check
  dispatches the real events the browser would.
- **`apps/web/test/thumbnail-source.test.js`** — pins which route a row asks for
  its thumbnail, including the HEIC case that was reaching the wrong one.
- **`scripts/lib/args.mjs`** — one `--flag value` reader for the operation
  scripts. Five of them (`backup`, `smoke`, `s3-check`, `s3-fixture`,
  `tiered-check`) each carried their own copy, and the copies had already drifted
  (two spellings of the template literal, two of the quote). A missing value now
  falls back instead of swallowing the next switch, and `scripts/test/args.test.mjs`
  pins that contract.

### Changed

- **115 exports became module-local.** Every one was reachable only from inside
  the module that declared it — an `export` that advertised an interface no caller
  used, which is how a module grows a fake public surface. Worked examples:
  `http.js` (`contentTypeFor`, `parseRange`), `auth.js` (`createUser`),
  `config.js` (`repoRoot`), `db.js` (`ensureSearchIndex`, `migrateSearchIndex`,
  `migrateWorkspaces`), `mime.js` (`GENERIC_MIMES`), `nodes.js`
  (`requireFolder`), `workspaces.js` (`ROLES`), `routes/office.js`
  (`MAX_OFFICE_BYTES`), the nine XML helpers in `text/office.js`
  (`localName`, `elements`, `attr`, `textOf`, `runText`…), fifteen constants in
  `upload.js` / `api.js` / `sync.js`, and the page builders in `views.js`
  (see below).
- **`views.js` stopped exporting its page builders** — `listContext`,
  `skeletonView`, `hints`, `describeResults`, `matchNotes`, `searchView`,
  `listView` are now private, and `actions.js`, `context.js`, `files.js`,
  `dom.js` and `state.js` gave up the helpers that only they called. The web
  modules export what other modules use and nothing else, and
  `scripts/dead-code.mjs --strict` is what keeps it that way.

### Removed

- **Code nothing reached**, verified by zero references across source, tests and
  docs: `sendFile`/`sendEmpty` (`http.js`), `createTieredBackend`
  (`storage/tiered.js`, which `backend.js` had stopped calling when it began
  constructing `TieredBackend` directly), `XLSX_LIMITS`, `PDF_PREVIEW_LIMIT`,
  `HASH_CONCURRENCY`, `locksFor`, `expiredTrash`, `sharesWorkspace`,
  `materialize`, `blobSize`, `toReadable`, `isExempt`, `notify`, `uuidArgument`,
  `profileFor`, `decodePreview` (`image-fit.js`), `copyNode`/`shareUrl`
  (`files.js`), `foldersOf`/`folderTree`/`subtreeFolders`/`emptySelection`
  (`state.js`), and `sendWholeFile` in `routes/files.js`.
- **28 dead import bindings** across server, web, CLI and scripts that imported a
  name and then never used it — `blobPath`, `randomId`, `tmpdir`, `writeFileSync`,
  `unlinkSync`, `createHash`, `Readable`, `canThumbnail`, `nodeJson`,
  `requireFile`, `safeMime`… Each is invisible in review and each one makes the
  dependency graph lie.
- **Four copies of the same `flag()`** — one per operation script, all replaced
  by `scripts/lib/args.mjs`.

### Fixed

- **A folder could not be dropped onto a folder in the main list.** The rows had
  lost their drop handlers when the list context was split out of `app.js`:
  `lib/files.js` guards with `if (ctx.onFolderDragOver)`, the projection in
  `listContext()` never carried the three handlers, and the guard installed
  nothing. The sidebar kept working because it reads the context directly — so
  the gesture looked half broken, and no check covered the half that was gone.
  The row is now a real drop target (a *file* row still refuses, since dropping
  onto a file means nothing), and `scripts/dnd-check.mjs` is the gate.
- **An internal drag was rejected by some engines.** `isMoveDrag()` decided from
  `dataTransfer.types` alone, which not every engine exposes for a custom MIME
  while the drag is in flight. A drag that started in this page has already
  recorded its ids, so that is now the first signal — with `Files` excluded
  ahead of it, so an OS file drop keeps going to the window uploader.
- **A HEIC row had no thumbnail.** `/thumbnail` answers 415 for HEIC and the row
  only asked `canThumbnail()`, so a folder of phone photos rendered as a grid of
  generic picture icons — the decoder added in 0.21.0 was never asked. Rows and
  grid cards now choose between `/thumbnail` and `/preview-image` by format
  (`thumbnailSourceFor()`), which is one decode per blob either way.
- **A drag started during boot was dropped.** `onRowDragStart` bailed on
  `session.shellEls === null`, true for a moment during boot and any time the
  shell rebuilds. What a drag needs is the tree index, not the shell.
- **A drag whose payload could not be set failed silently.** Firefox refuses a
  drag with no data at all; the `catch` swallowed it and the user got a cursor
  that never picked anything up.
- **`docs/STRUCTURE.md` had drifted again.** `release.js`, `routes/updates.js`,
  `lib/updates.js` and three script entries were missing, and the file listed
  `dead-code.mjs` twice. The map is what the dead-code gate is compared against,
  so it is checked, not trusted.
- **Three files ended in a stray blank line**, which `git diff --check` reports
  as whitespace noise on every future change to them.

## [0.21.0] - 2026-11-14

The photos an iPhone produces, and the files a browser refuses to name.

### Added

- **`apps/server/src/routes/preview-image.js`** — `GET /files/:id/preview-image`
  decodes a HEIC and answers a downscaled PNG, cached on disk by
  `blobHash@width` and de-duplicated in flight, so opening a folder of twenty
  phone photos starts one decode per distinct file rather than twenty.
- **`apps/server/src/text/image-normalize.js`** — HEIC frame → downscaled RGBA →
  PNG, using a box filter over the decoded frame and `node:zlib` for the encode,
  so the server gains no image dependency of its own. The long edge matches
  `lib/image-fit.js` (1600px), which is why a preview lands at 1–2 MB rather
  than the 48 MB an undownscaled 12 MP frame would take.
- **`apps/server/src/text/heif-loader.js`** — the only file that imports libheif.
  A dynamic import behind a cached promise, so a deployment that never receives
  a HEIC never loads the WebAssembly module, and a missing optional dependency
  degrades to "no HEIC preview" instead of a boot failure. The failure is not
  cached: installing the decoder later works without a restart.
- **`apps/server/src/mime.js`** — the extension → MIME table, applied on upload
  and again on read. The read-side repair is what fixes files stored before the
  table existed, with no migration and no re-upload.
- **`apps/server/THIRD-PARTY.md`** — the LGPL-3.0 notice libheif requires, with
  the four things that keep it satisfied written down: use-not-link, keep the
  `.wasm` replaceable, ship the notice, claim no other licence for it.
- **`scripts/heic-check.mjs`** — 10 browser assertions against libheif's own
  example file: it uploads as an image with no content-type, renders as a
  picture, keeps the 1280×854 aspect ratio, and comes from the transcoding route.
  The fixture is fetched into `.tmp/` on first run rather than committed, so a
  fresh clone is green without a manual pre-step.
- **`package-lock.json`** — the decoder pinned at 1.18.2, which is the version
  the notice describes and the only runtime dependency in the image.

### Changed

- **HEIC now previews.** An iPhone stores photos as HEIC, no Chromium build
  decodes HEVC stills, so a whole camera roll used to be a wall of "this format
  cannot be previewed". The server decodes on demand — libheif as WebAssembly,
  loaded only when a HEIC actually arrives — downscales, and re-encodes a PNG
  cached by `blobHash@width`, so one decode serves every node pointing at those
  bytes. The browser gains zero bytes.
- **File types are no longer guessed by the browser.** An upload carries whatever
  `content-type` it was given, and browsers say `application/octet-stream` for
  `.heic`, `.tiff` and anything else they do not know. The extension table now
  decides first and the declared type only fills in what is left, so
  `readme.md` is Markdown rather than unknown binary. Uploads and `nodeJson()`
  both consult it, which is what repairs rows written before it existed.
- **The extension table grew by about 60 formats** — heic/heif/tiff/psd/jxl/ico/
  jfif; mov/avi/wmv/flv/m4v/3gp; opus/aac/wma/aiff/amr; epub; srt/vtt/ass; ipynb;
  and the language set the code preview was already lexing but could not name.
- **Animated pictures keep their animation.** A decoded `ImageBitmap` is a single
  frame, so routing a GIF, an APNG or an animated WebP through the bitmap path
  drew frame one and silently discarded the timeline. Those four now go straight
  to an `<img>`, which every engine this app supports decodes natively — correct
  and cheaper, since there is no decode of ours to pay for.
- **Apple iWork and legacy binary Office stop pretending to be previewable.**
  `.pages/.numbers/.key` are ZIP containers of IWA protobuf and `.doc/.ppt/.xls`
  are OLE compound files; both were routed to `/office` by extension, answered
  400, and surfaced as "无法预览". They are now `opaque`: the drawer offers a
  download instead of asking an endpoint that must refuse.
- **Static assets are gzipped.** Nothing was compressed before, including `.wasm`;
  a 1.4 MB `libheif.wasm` is about 480 KB gzipped, which is the precondition for
  loading the decoder on demand at all. Only the extensions where it pays are
  compressed, and only above 1 KB, with `Vary: Accept-Encoding`.
- **The image installs its decoder.** The Dockerfile copied source only, so
  `libheif-js` was never present in the image and every HEIC answered 503. It now
  installs from the lockfile in a layer of its own — manifests first, source
  after — so a source edit does not invalidate it, and `npm ci` pins the decoder
  to the version the licence notice is written against.

### Fixed

- **文件夹拖不进另一个文件夹。** `lib/views.js` 的 `listContext()` 只转发了
  `onRowDragStart`/`onRowDragEnd`，三个 drop handler
  （`onFolderDragOver`/`onFolderDragLeave`/`onFolderDrop`）没有转发，于是行上的
  `if (ctx.onFolderDragOver)` 全部跳过——行和卡片根本不是放置目标。侧边栏和面包屑
  直接读同一个 ctx，所以**只有它们能拖**，这就是"一半能用"的来源。
- **HEIC 在列表和网格里没有缩略图。** `/thumbnail` 对 HEIC 返回 415，而门禁只问
  `canThumbnail()`，所以整片手机相册渲染成一片通用图片图标。现在按
  `thumbnailSourceFor()` 分流：三种原生格式走 `/thumbnail`，HEIC/HEIF 走
  `/preview-image`，两者都按 blob 不可变缓存，列表与抽屉共用一次解码。
- **拖拽期间没有任何视觉状态。** `body.is-moving` 一直被加上又摘掉，却没有一条
  CSS 消费它；现在被拖的行降到 45% 不透明度、光标变 `grabbing`。
- **`setData` 的异常被 `catch {}` 吞掉。** Firefox 在没有 data 时拒绝启动拖拽，
  所以那条路径等于"在某浏览器里功能消失且无日志"；现在打一次 warn。
- **`onRowDragStart` 用 `session.shellEls === null` 提前返回**，而 shell 在启动
  和重建时正是 null——那个窗口里的拖拽会被静默丢弃。改为检查树索引。

- **A missing HEIC fixture failed the whole browser sweep.** `heic-check` exited
  with a curl instruction when `.tmp/sample.heic` was absent, which is the state
  of every fresh clone — so the one check that proves the feature works was the
  one that went red for a reason that was not a bug. It now downloads the fixture
  itself, caches it in the git-ignored scratch directory, and reports a fetch
  failure as its own failed check rather than a crash.
- **`image.display()` in libheif-js is asynchronous.** Reading the pixel buffer
  set by its callback on the next line always finds it empty; the callback is the
  only place the pixels exist. Decoding is now a promise, with a 20-second guard
  so a malformed frame cannot hold a request open.
- **A compressed HEIC can declare a canvas it does not carry.** `MAX_SOURCE_BYTES`
  bounds the input, not the output — HEIC compresses about 10:1, so a 9 MB file
  can claim 100 MP and ask for 400 MB of RGBA. The frame is refused above 50 MP
  before anything is allocated.

## [0.20.0] - 2026-11-14

A drive you open with one click, and an upload a reload can no longer throw away.

This section also records the work that reached the tree in 0.19.0–0.19.2 without
an entry of its own — the motion layer, the `app.js` split and the server layer
move — at the end of *Added* and *Changed*.

### Added

- **`apps/web/lib/row-action.js`** — the click model as a pure module: a plain
  click runs the row's action, modifier clicks and the checkbox select. The rows,
  the grid cards and the keyboard all read the same rule, so they cannot drift.
- **`scripts/click-check.mjs`** — 23 browser assertions for that model: one
  click enters a folder, one click previews a file, a double click still leaves
  one drawer, the checkbox never navigates, Ctrl+click selects, the header
  checkbox selects all and clears, and the trash keeps selecting.
- **A picture browser in the preview drawer.** `←`/`→` walk the pictures of the
  current folder in the order they are listed, `Home`/`End` jump to the ends,
  the header shows `3 / 12`, and each move is announced to screen readers. The
  ends clamp instead of wrapping, because on a slow connection a wrap looks like
  a reload.
- **`apps/web/lib/gallery.js`** — which files a drawer may walk and which
  neighbours to warm, as two pure functions. `PREFETCH_RADIUS` is two: that is
  how many times a person presses by habit before deciding to wait, and the window
  is recomputed from the current index, so holding the arrow never accumulates
  requests.
- **`apps/web/lib/image-fit.js`** — the decode-size policy this server needs:
  contain-fit to the drawer box, a 1600px long-edge cap and a pixel budget chosen
  from the platform's texture limit. Without a server-side resizer this is the
  only lever on decoded memory.
- **`apps/web/lib/image-size.js`** — reads width and height out of a PNG, JPEG,
  GIF or WebP header before decoding, so a small picture is never upscaled to the
  drawer width and the decode box is right the first time.
- **`apps/web/lib/image-cache.js`** — byte-budgeted LRU of *decoded bitmaps*
  (64 MiB, 24 entries) keyed by `blobHash`, so two nodes with the same bytes share
  one bitmap, with a disposer per entry so an evicted `ImageBitmap` is `close()`d
  instead of waiting for GC.
- **`apps/web/lib/image-loader.js`** — the route choice and the
  `createImageBitmap` downsample for one picture. A decoder failure falls back to
  an `<img>` over an object URL, because a picture that only decodes the slow way
  is still a picture.
- **`scripts/gallery-check.mjs`** — 34 browser assertions: arrows and the
  counter, clamped ends, Home/End, the button and the key agreeing, a non-picture
  keeping its own preview, and — the two that justify the design — every picture
  coming from the immutable route and a revisit issuing no request at all.
- **`scripts/lib/png.mjs`** — a real PNG writer for the checks. A hand-copied
  base64 fixture fails `createImageBitmap` rather than the request, which reads
  like a bug in the preview code.
- **`apps/web/lib/upload-resume.js`** — keeps a `FileSystemFileHandle` in
  IndexedDB, keyed by (name, size, lastModified), so a reloaded page can hand the
  server back the file it was already half-way through. Where handles do not
  exist (Safari, Firefox, a drop instead of a pick) it still returns a plan with
  `handle: null`, and the row offers to match by name, size and sha256 instead.
  Every IndexedDB call is guarded: a private window degrades to "no resume", never
  to a broken page.
- **`apps/web/lib/upload-stats.js`** — the batch readout: bytes, throughput, ETA
  and a one-line summary over the whole queue, as pure functions, so the
  arithmetic (deduplicated bytes, failed bytes, files still hashing) is tested
  directly. Files still hashing are excluded from the ETA on purpose: that
  throughput is a CPU number, not a network one.
- **`scripts/resume-check.mjs`** — 7 browser assertions that a reloaded page
  claims its live session, says how much is already stored, and can discard it.
- **`apps/web/lib/select.js`** — the two dropdown shapes the app needs:
  `renderSelect` for a field and `renderMenu` for a button, both built on
  `openMenu` so the popup is the app's own surface rather than an OS sheet.
- **`apps/server/test/upload-chunks.test.js`**, **`upload-complete.test.js`** —
  the interleaved chunk merge and the four completion paths (adopt an existing
  blob, skip an existing name, assemble, checksum mismatch) as tests rather than
  as comments.
- **Eleven web unit tests** — `row-action`, `gallery`, `image-size`,
  `image-fit`, `image-cache`, `image-loader`, `upload-stats`,
  `upload-resume`, `upload-resume-match`, `upload-claim`, `focus-trap`.

### Changed

- **A click now opens.** Clicking a folder enters it; clicking a file opens the
  preview drawer. Double-click-to-open is gone, because selection no longer owns
  the first click: the row grew a leading checkbox (and the grid card a corner
  one) for that, plus Ctrl/Cmd-click, Shift-click and Space. The trash keeps
  select-on-click, since nothing there is meant to be opened. Explorer's model is
  the one every web-native surface has already dropped: Notion's sidebar opens a
  page on a single click (the caret alone toggles the branch), and on a touch
  screen a double tap does not exist at all.
- **A double click can no longer open twice.** Two clicks both mean "open" now, so
  the second one is swallowed for 320ms after an open: otherwise a preview opens
  two stacked drawers and a double-clicked folder pushes its route twice. A
  double-clicked row on a folder that has just been entered cannot open the row
  that landed under the pointer.
- **Pictures are fetched from the route that may be cached.**
  `/files/:id/content` answers `must-revalidate`, so every visit re-downloads the
  bytes; `/files/:id/thumbnail` carries `max-age=604800, immutable` and serves the
  same bytes. The preview now uses it, and one width is used everywhere: `?w=96`
  and `?w=1024` are different URLs answering identically, which put one 30 MB
  photo in the HTTP cache twice.
- **A picture is decoded to the drawer's box, not to its own size.** A 24 MP photo
  is 96 MB of RGBA against Chromium's 32 MB decoded-image budget, so a folder of
  them thrashed on every arrow press. Decoding now happens once, at contain-fit
  size, with the header read first so a 300px screenshot is never blown up.
- **Chunks of one file go over two lanes.** One at a time leaves the pipe empty
  for a full round trip after every 8 MiB, which on a 40ms link is a ceiling well
  below the line rate; more than two starts to compete with the other files the
  scheduler is already running. A dropped chunk is retried up to four attempts
  with a 1/3/9s backoff, and only for failures that are transient by definition —
  408, 429, 5xx, or a request that never reached the server. A progress bar may
  pause, it may not retreat: a resumed session keeps the bytes it already
  delivered on screen instead of snapping back to 0%.
- **A folder upload runs its files concurrently, largest first.** Awaiting each
  file made a 200-file folder a 200-request relay — one round trip of latency per
  file, one connection in flight, and a 200 Mbps link that never went above a few
  MB/s. The default is still `concurrency: 1`, so a caller that wants a strict
  order is unaffected; the web client passes the whole list and lets its own
  scheduler decide.
- **Completion hashes before it writes.** The digest is now known before any byte
  is copied, which buys three things: a checksum mismatch is rejected without ever
  producing the temp file; when the digest is already in the blob store the bytes
  are adopted directly (`201 { node, deduplicated: true }`) and nothing is copied
  at all; and each chunk is unlinked as soon as it has been copied into the
  assembly, so peak disk use is about one copy of the file instead of two — a 2 GiB
  upload no longer needs 4 GiB free to finish.
- **The hourly sweep now drops upload sessions.** Expiry used to be purely lazy:
  `requireSession` deleted a row the moment a client touched it, so a session that
  was abandoned and never resumed kept its row *and* its chunk directory forever.
  The sweep deletes both, and also reclaims session directories whose row is
  already gone. An abandoned upload costs its disk for at most one TTL plus one
  sweep interval.
- **The queue header owns the batch bar.** A queue of 200 files cannot be read
  from 200 rows, so the header carries one bar and one line for the whole batch —
  bytes, speed, ETA, failures. It is throttled to ~4Hz and a settled state forces
  an immediate pass, so the last number on screen is always the true one, and it
  stays hidden for a single file, whose row already shows its own percentage.
- **Every dropdown is the app's own menu.** The native `<select>` cannot be styled
  where it counts — the popup list and its highlight are painted by the browser,
  so a themed control still opens a white (or system-blue) sheet over a near-black
  UI — and it sizes itself from its widest option, which is how one dropdown drags
  a toolbar row out of alignment. Sorting, share permission and expiry are now
  `.select` / `.btn-menu` over `openMenu`: same radius, same shadow, same spring,
  same Escape stack as every other popup. Rows support `checked`
  (`role="menuitemradio"` plus a tick), so the current value is visible, and the
  unchecked rows keep an invisible spacer icon so every label starts on the same x.
- **The sort control is button-shaped** and sits at the height of the 28px buttons
  beside it. The old one was 26px tall at 11px type, with a CSS triangle drawn at
  `13px` of a 26px control — 2px below the optical centre. It is now the shared
  chevron, which rotates and takes the accent colour when open.
- **The shell is an interface, not a document.** `base.css` makes the chrome
  unselectable and removes the caret, and content opts back in: clicking a label
  used to leave the browser a collapsed caret blinking between two words of a
  heading, and dragging across the sidebar painted a text highlight over it. File
  names, previews, counts and error text stay selectable; fields reset both
  properties so typing keeps a real caret.
- **An overlay takes focus on the next frame and gives it back to its opener.**
  `trapFocus()` used to focus synchronously, while the panel was still detached:
  the browser ignored it, focus stayed on `<body>`, and every key handler the panel
  had installed was dead. Release now restores focus to the opener in the frame
  after unmounting, and falls back to the main region rather than to `<body>` (where
  the next Tab restarts from the top of the document).
- **An unavailable control is `aria-disabled`, not `disabled`.** A disabled button
  cannot hold focus, so previous/next going `disabled` at the ends of the gallery
  dropped the keyboard onto `<body>` exactly when the user was still pressing `→`.
- **A deployment keeps one image tag.** `TAG_KEEP` (default 1) keeps the tag this
  run landed on plus the newest entries, by creation time rather than version sort:
  keeping the highest version is wrong on a downgrade, where the highest number is
  exactly the image being replaced. The updater also stops rebuilding itself on
  every run — its Dockerfile copies one `.mjs` file, so a build per update only
  left the previous image dangling.
- **The account quota is a compose variable.** `DRIVE_QUOTA_BYTES` (bytes, 0 =
  unlimited) was hard-coded in one deployment's overlay and absent from the
  repository's compose, so a fresh checkout silently ran unlimited. On a shared
  disk that lets one upload fill the volume the OS and the other containers live
  on. `.env.example` spells out the arithmetic: the client divides by 1024 and
  labels the result GB, so "150 GB" is 161061273600 bytes, not 150000000000 (which
  renders as "140 GB").
- **`scripts/lib/browser.mjs`** — the one Chrome/CDP harness. Eleven check scripts
  used to carry their own copy of the same eighty lines (find Chrome, spawn, poll
  `/json/version`, open a page, speak the protocol, tally); the copies had drifted
  apart, and the drift was the bug surface. A check script is now only its seed
  data, its interactions and its assertions.
- **`scripts/run-checks.mjs`** — runs every browser check against one server and
  prints one summary. `pnpm browser-checks`.
- **`apps/web/lib/session.js`**, **`lib/runtime.js`** — the shared mutable state
  and the verb seam. They are what made splitting `app.js` possible without a
  cycle: a module reads `session` and calls `runtime`, and nothing imports
  `app.js`.
- **`apps/web/app.js` went from 1532 lines to a shell and a boot sequence.** The
  four pages moved to `lib/views.js`, the handler table to `lib/context.js`, the
  row verbs to `lib/actions.js`, the picker and folder plan to `lib/uploads.js`,
  and the drag gestures to `lib/dnd.js`. No behaviour change: the browser shell
  checks pass unchanged.
- **`apps/server/src` is grouped by layer.** `storage/` (backend seam, blobs, s3,
  tiered, cluster, node), `text/` (office, pdf, zip), `ops/` (retention, scrub,
  audit, access-log, search-index, locks, quota, rate-limit). The directory *is*
  the rule: `storage/` knows nothing about HTTP, `text/` knows nothing about the
  database, and `routes/` is the only layer that speaks HTTP.
- **`docs/STRUCTURE.md`**, **`docs/ARCHITECTURE.md`** and **`docs/DEVELOPMENT.md`**
  rewritten around that layering; the map is the test, so it cannot silently rot.
- **`ci.yml`** calls `scripts/check-syntax.mjs` instead of an inline `find | xargs`,
  which also made the Linux and Windows gates agree.
- **Durations and curves retuned to an intent scale** — `--duration-instant/fast/
  base/slow` at 80/140/220/320ms, replacing `--dur-fast`/`--dur`/`--ease`. The old
  names are gone rather than aliased: an alias keeps a second vocabulary alive, and
  the whole point is that there is one.
- **Overlays present and dismiss properly.** Dialogs spring from `scale(.97)`,
  drawers slide from the inline end, menus arrive from the edge they are anchored
  to, and all three play a 140ms exit before unmounting instead of vanishing. A
  toast is removed on `animationend`, not on a guessed 200ms.
- **One entrance per navigation.** The `.view` column cross-fades through View
  Transitions when the route token changes; a local re-render paints plainly. On
  first paint the rows stagger, and the root keeps `.motion-enter` until the
  **last** row settles.

### Fixed

- **A menu opened inside a dialog was painted underneath it.** `--z-menu` was 60
  and `--z-modal` 70, so any menu a dialog opened was behind the scrim — present
  in the DOM, invisible on screen. It never showed before because the dialogs only
  held native selects and never opened an app menu. `--z-menu` is now 75: above
  the modal, below the toast.
- **The thumbnail route answered `cache-control: public` and had no `Vary`.**
  Those bytes are behind a bearer token, and a `public` response is shared by every
  account in the same browser profile: sign out, sign in as someone else, and the
  previous account's picture could come straight out of the HTTP cache. It is now
  `private, max-age=604800, immutable` plus `Vary: Authorization` — the week of
  freshness is kept, the cross-account read is gone.
- **The preview drawer opened and the arrow keys did nothing.** `trapFocus()`
  called `focus()` synchronously, before the panel was in the document; the browser
  ignored it, focus stayed on `<body>`, and the panel's key listeners heard
  nothing. The old check dispatched `keydown` straight at the panel element, which
  is why it stayed green. Focus is deferred to the next frame, and the check now
  presses real keys over CDP.
- **The keyboard died at the last picture.** Previous/next used `disabled` at the
  ends, and a disabled button cannot hold focus: one press at the end dropped focus
  to `<body>` and every key after that went nowhere — precisely when the user was
  still pressing `→` to find out whether it wraps.
- **Closing an overlay left focus on `<body>` instead of the button that opened
  it.** `release()` captured its restore target at open time without excluding
  `<body>`; it now excludes it and restores in the frame after release, so focus
  lands back on the opener (or at worst on the main region, not the top of the
  document).
- **The decoded size was computed from the box's long edge, so a landscape photo
  decoded at twice the pixels it needed.** In a 559px drawer a 6000×4000 photo was
  decoded to 867px tall (1600px wide) — about 2.4× the memory it could show. It is
  now a real contain fit (`min(bw·dpr/sw, bh·dpr/sh)`), with the true dimensions
  read from the file header first, so a small picture is never enlarged.
- **The preview's picture was not vertically centred.** `flex:1` was attached to a
  plain block wrapper, where it is inert; `.preview-stage{display:flex;
  flex-direction:column;flex:1 1 0}` is what actually puts the picture in the middle.
- **`lib/preview.js` called a function it never imported.** `galleryOf` used
  `isGalleryImage` while the import list did not have it, so opening any file
  preview threw a `ReferenceError`. The browser check had been failing for reasons
  unrelated to this batch; fixed here.
- **A merge of chunk indexes could silently lose one.** Updating `received` with
  the set read before the request body was consumed is a read-modify-write on a
  stale snapshot: when a client sent several chunks at once, or two tabs resumed
  the same session, the chunk that finished first was dropped from the row — the
  bytes were on disk, the row forgot them, and `complete` answered
  `409 UPLOAD_INCOMPLETE` forever. The merge now re-reads the row inside a
  transaction.
- **`complete` could adopt bytes that were not there.** A `blobs` row can outlive
  its file, and adopting from it produced a node that 500s on download. "Already
  stored" is asked of the backend, not of the database.
- **Staggered rows could flash.** The entrance class was removed on the root's own
  `animationend` at 220ms while row 10 was still waiting out its 280ms delay;
  removing the class cancels those rows mid-flight, and a cancelled animation has
  no fill, so they snapped back to `opacity:0`. The class now lives until the last
  row settles.
- **A loading skeleton consumed the page's entrance.** Recording the route token
  while the skeleton was up made the real content count as "already entered", so
  the first list never animated.
- **`.skip-link` and the upload progress bar transitioned layout properties**
  (`top`, `width`). Both are transforms now: the skip link slides in, and the bar
  scales from the left instead of relayouting a row several times a second.
- **The reduced-motion block killed every entrance.** A document-wide
  `animation:none !important` cancelled in-flight animations, which have no fill,
  so elements blinked before settling. Durations collapse in `tokens.css` instead,
  and only looping animations are slowed here.
- **The search field painted two focus rings** — the wrapper's `box-shadow` plus the
  inner input's outline, the inner one covering the `/` hint.
- **`scripts/upload-check.mjs` wrote its scratch file into a directory it never
  created**, and had been passing only because a previous run left the folder behind.

### Removed

- **`apps/web/lib/ids.js`** — exported `uid()`, which nothing imported.
- **`apps/server/src/routes/_index.js`** — a documentation-only module whose route
  table duplicated `index.js` and had already gone stale.
- **277 MB of `.tmp`** (Chrome profiles and screenshots from past runs) and the
  crash-leftover `.part` chunk files in `data/tmp`. All of it is rebuildable.

## [0.19.2] - 2026-11-13

An update that cannot half-land.

### Fixed

- **A failed pull left the deployment claiming a release it never ran.**
  `scripts/deploy/update.sh` treats a failed `compose pull` as a warning and
  recreated from whatever image was local. On a host with no build section and
  no cached image, the recreate then failed *after* `.env` had been pinned, so
  the tag named a version that was never deployed: the container ran the old
  image while `update-check` reported the new one, and the next update saw
  nothing to do. A pull failure is now fatal and restores the snapshot taken at
  the start of the same run, so `.env`, the compose files and `package.json`
  never outlive a release that did not land. The recreate and health-check
  paths share that one restore instead of carrying their own copies.
## [0.19.1] - 2026-11-13

An update that can read a private release, and one that does not copy the whole
drive onto the same disk to do it.

### Fixed

- **The API read the release manifest anonymously.** `readManifest()` sent no
  Authorization header while `update-agent.mjs` sent `UPDATE_MANIFEST_TOKEN`, so
  a private repository answered 404 to the API's own check and the account menu
  reported "已是最新" forever — even though the agent, which does send the token,
  would have applied the release. `DRIVE_UPDATE_MANIFEST_TOKEN` is now read in
  `config.update` and travels on that request, and a test asserts the header.

### Changed

- **The pre-update data tarball is opt-in.** `scripts/deploy/update.sh` tarred
  the entire store into `./backups` on every update — the same disk the store
  lives on. On a deployment holding 71 GB of blobs that produced a 71 GB tarball
  and drove free space from 110 GB to 39 GB while eight containers were running.
  The config snapshot (`.env`, compose files, `package.json`) is still taken
  unconditionally and is still what a rollback restores; the data tarball now
  needs `BACKUP_DATA=1` and, even then, refuses unless twice the store plus a
  gigabyte is free, saying so instead of filling the disk.
- **Both backup retentions are bounded.** A run leaves a `pre-update-<stamp>` set
  and a `data-<stamp>.tar`, and nothing deleted them: one deployment reached 61
  files and 21 MB in a month. `BACKUP_KEEP` (default 5) keeps the newest sets and
  drops the rest.
## [0.19.0] - 2026-11-13

Releases, and a deployment that can move to one without being ssh'd into.

### Added

- **`release/latest.json`** — the manifest a deployment checks: version, image
  tag, release URL. Committed so the repository shows what the running deployment
  should be, and republished by the Release workflow as a release asset so an
  instance can read it without cloning.
- **`apps/updater/update-agent.mjs`** — the one container allowed to hold
  `/var/run/docker.sock`. It rewrites the image tag from the manifest, runs
  `scripts/deploy/update.sh`, and reports progress on `/status` for the client to
  poll. The API forwards to it and never holds the socket itself.
- **`scripts/deploy/update.sh`** — pull, recreate, health-gate, roll back. The
  previous compose files and `.env` are copied to `backups/` before anything
  changes, so a failed health check is a restore and one recreate, not a hand
  repair.
- **`scripts/deploy/backup.sh`** — the data snapshot the update takes first.
- **`GET /api/v1/system/update-check`** — current vs. published version. Needs no
  account, so the login screen can show it too.
- **`POST /api/v1/system/update`**, **`GET /api/v1/system/update-status`** —
  workspace admin only. The POST answers 200 with `started: false` when there is
  nothing newer, rather than restarting the stack for no change.
- **Account menu → 软件更新** (`apps/web/lib/updates.js`) — versions, release notes
  link, and the update button; the panel polls to a terminal state because a
  silent no-op is indistinguishable from a broken button.
- **`apps/server/src/release.js`** — manifest validation and numeric version
  comparison. The manifest is untrusted input from the network: a malformed one
  degrades to "no update", never to a 500.
- **`docs/RELEASING.md`** — cadence, the four files a version bump touches, what
  runs after **立即更新**, and how to roll back by hand.

### Changed

- **`docker-compose.yml`** — `drive` pulls `DRIVE_IMAGE` (falling back to a local
  build), and a second `updater` service mounts the Docker socket and the
  compose project. The drive's health check moved into compose so the update
  script can rely on it.
- **`.env.example`** — the release/self-update block, with the token generation
  command next to the variable that needs it.
- **`.github/workflows/release.yml`** — one multi-arch (amd64 + arm64) image
  instead of two, and the manifest is written and attached to the release.
- **`apps/server/src/config.js`** — the three `DRIVE_UPDATE_*` variables, read in
  one place like every other setting.

### Fixed

- **`compareVersions` is numeric.** `'0.9.0' > '0.10.0'` as strings, which would
  have offered a downgrade as an upgrade.

## [0.18.0] - 2026-11-13

Several machines' disks as one drive.

### Added

- **`DRIVE_STORAGE=cluster`** — a coordinator plus N storage nodes. The coordinator
  keeps metadata, refcounts and placement in SQLite; a node keeps bytes and knows
  nothing else (no database, no users, no folders), which is what makes it safe to
  put on a machine you do not fully trust.
- **`apps/server/bin/storage-node.js`** — the standalone node process. Four blob
  verbs plus `/health`; `PUT` verifies the sha256 against the key it was sent under
  and deletes what it wrote on a mismatch, so a mis-keyed blob can never be served
  under a name that lies. `Range` works, so a resume works.
- **`DRIVE_CLUSTER_WRITES`** — how many nodes must hold the bytes before an upload
  is acknowledged. If fewer have room the upload fails with
  `INSUFFICIENT_REPLICAS` instead of succeeding with a weaker guarantee.
- **`mdrive node` / `mdrive cluster`** — list/probe/enrol/update/remove nodes, and
  `cluster status` + `cluster replicate` to report and repair under-replication in
  bounded passes.

### Fixed

- **The coordinator lost every node token on restart.** Tokens were held in memory,
  so one `systemctl restart` left the whole cluster unusable with "No runtime token
  for node". They are now sealed with AES-256-GCM under the coordinator key:
  presentable on every request (a hash would be useless here), but not readable
  from a database dump. Rotating `JWT_SECRET` invalidates them on purpose —
  `mdrive node verify` re-adopts one by proving it against the node itself.
- **A whole tree could have landed on one machine after raising `writes`.**
  `putFromFile` short-circuited on "the blob exists", so a drive that once ran with
  `writes=1` stayed single-replica forever after the operator raised it. It now
  tops up the missing replicas instead of skipping.
- **An upload could report success before its bytes were read.** `fetch` resolves
  when the response arrives, not when the request body has drained; the spool file
  could be deleted while still being read. The byte stream is now awaited to
  `close` (bounded, and tolerant of a node that answers early).
- **`NODE_NOT_EMPTY` was reported as a folder name collision.** The generic 409
  branch in the CLI blamed "a node with that name already exists in the target
  folder", sending the operator to the wrong problem entirely.
- Declared capacity is no longer erased by a node reporting `0`: `0` means "not
  declared", not "no space".

### Measured

Verified end to end against real processes: one node serving a 70 GiB-capable
tree, `writes=2` placing a blob on both boxes, killing a node while its files
stayed readable from the survivor, and the replicate sweep taking an
under-replicated blob to `after: 0`.

## [0.17.0] - 2026-11-13

Folder sync, decided by content.

### Added

- **`mdrive sync LOCAL_DIR REMOTE_PATH`** — keeps a local folder and a drive
  folder in step. The comparison is sha256 against the remote `blobHash`, never
  mtime: a photo library's mtime is its EXIF capture time, so a file copied in
  today still reads as "shot in 2012", and only a hash answers "is this the same
  photo".
- **A baseline** at `~/.config/mdrive/sync/<key>.json`, one per (server, local
  root, remote path) triple, recording `{sha256, size, remoteId, version}` per
  relative path. It is what separates "I changed this" from "someone else did";
  without it a first run adopts identical files and refuses to guess.
- **Conflicts are reported, never resolved.** A path changed on both sides is
  listed and left untouched — uploading loses the remote edit, downloading loses
  the local one, and neither is a decision a tool gets to make on a photo library.
- `--dry-run` prints the plan, `--direction up|down|both` restricts what may
  move, `--delete` opts into propagating deletions, `--rehash` ignores the local
  size+mtime cache.

### Fixed

- **A whole tree could flatten into the remote root.** `ensureRemoteFolders` was
  written but never called, so every subdirectory file uploaded with
  `parentId=null`: each upload reported success and the drive ended up with a flat
  pile. The regression test asserts the folder order *and* the `parentId` the file
  upload actually received, because the bug was invisible while the transfer layer
  could not be observed — `executePlan` now takes injectable transfers for exactly
  that reason.
- `baseline-desync` was unreachable: `both-changed` always fired first. The branch
  is now an explicit conflict so a future change to the table cannot make a
  mismatch vanish from the report.

### Measured

Dry-run over the real library (11 374 files, 70.9 GiB): 93.8 s to hash everything
and print the plan. The second run is a no-op, which is how a sync earns trust
before it is allowed to move bytes.

## [0.16.0] - 2026-11-12

The Docs bridge is gone. This is a standalone drive.

### Removed

- **The entire Docs integration**: `docs-client.js`, `routes/docs.js`, the nine
  `/api/v1/integrations/docs/*` endpoints, the `mdrive docs` command group, the
  web Docs panel and its drawer, the `docsLink` field on every node payload, the
  `DOCS_SERVER_URL` / `DOCS_TOKEN` configuration, and the `docs_accounts` /
  `docs_links` tables. `docs/ECOSYSTEM.md` went with them.

### Changed

- **The boot drops the retired tables.** `dropRetiredTables()` runs after the
  migrations and removes `docs_accounts` and `docs_links` when they exist. This
  is not tidiness: `docs_accounts.token` held a bearer token for another service,
  and leaving it on disk while nothing reads it is a liability, not a leftover.
  Idempotent, and it logs what it dropped.
- **Tests assert the absence, not just the happy path.**
  `docs-removal.test.js` checks four separate claims: no source file imports the
  client, only the migration names the tables, all nine retired routes answer
  `404 NOT_FOUND` (a half-registered group would answer `401`), and a node
  payload has no `docsLink`. A removed feature that still answers is worse than
  one that never existed.
- The docs-drift test now enumerates `docs/*.md` from the directory instead of a
  hard-coded list — that list was itself the reason the suite failed once
  (`ECOSYSTEM.md` gone, still asserted). A new case checks that every file named
  in `STRUCTURE.md` exists.
- `scripts/smoke.mjs` replaced its bridge check with content search and index
  coverage; `scripts/browser-check.mjs` dropped the panel block. 20 checks pass
  against a live server.

### Fixed

- **`403` and `409` error codes in the docs.** `CONTRACT.md` and `API.md` listed
  `DOCS_NOT_CONNECTED` and `502 DOCS_UNAVAILABLE`; the tables now describe the
  codes the server actually emits (`DRIVER_UNSUPPORTED`, `LOCKED`, `FORBIDDEN`).

## [0.15.0] - 2026-11-11

Search you can trust, and PDFs in it.

### Added

- **PDF text indexing.** A PDF was previewable from day one and invisible to
  search, so "which file mentions INV-2026-0042?" had no answer when the answer
  was a contract. `pdf-text.js` reads a PDF without a dependency: it finds objects
  by scanning for `N G obj` (a stale xref is common in repaired and linearised
  files), inflates `/FlateDecode` streams in both zlib and raw spellings, resolves
  each font's `/ToUnicode` CMap so a CJK PDF decodes to real characters instead of
  a wall of glyphs, and decodes simple fonts as WinAnsi. `Tj`/`TJ`/`'`/`"`
  produce text, `Td`/`TD`/`T*`/`ET` produce the line structure a snippet needs.
  Ceiling: 24 MiB (`MAX_PDF_INDEX_BYTES`), every loop bounded.
- **Honest refusals for the unreadable ones.** An encrypted PDF is recorded as
  `encrypted` and a scan as `no-text`, not as a silent hole. `index_skips` gains
  `pdf-too-big`, `encrypted`, `unreadable`; coverage still reaches "up to date"
  *and* says why a file is not searchable.
- **`search-snippet.test.js`.** The `snippet()` trap is now pinned from both
  sides: the test asserts that FTS5 still silently returns column 0 for a column
  *name* (so the guard is still warranted) and that the query our code runs
  returns the matching sentence instead of a UUID.

### Changed

- **The index schema has one definition.** `SEARCH_COLUMNS` and
  `SEARCH_INDEX_DDL` in `db.js` are the only place that knows the column order;
  `BODY_COLUMN` is derived from the list instead of a literal `4`, and
  `migrateSearchIndex()` compares the whole shape rather than checking for one
  column. A table with the right columns in the wrong order is now treated as
  stale — that is the failure mode that produces wrong output with no error.
- `office-text.js` grew `isContainerDocument`/`containerIndexLimit`/`pdfText`, and
  `indexNode` routes every container document through one branch instead of
  treating OOXML as the only special case.

### Fixed

- A PDF whose text lives in an uncompressed stream, a multi-page file, and a
  two-byte Type0 code decoded with the wrong width (each produced `no-text`
  silently during development) are all covered by tests now.

## [0.14.0] - 2026-11-11

Search that respects the workspace.

### Added

- **`workspace_id` on the search index.** A member's upload into my folder is now
  findable by me: the query matches rows I own *or* rows in a workspace I belong
  to, and the FTS table carries the workspace so it can answer that at all.
- **Index migration.** FTS5 tables cannot take `ALTER TABLE ADD COLUMN`, so an
  index that predates workspaces is dropped and rebuilt on boot (it is derived
  data); the boot log says so instead of silently hiding shared files.

### Fixed

- **`snippet()` was reading column 0.** It addresses columns by index, and a
  string name silently falls back to the first column — so every content hit
  showed the node id instead of the matching sentence. The column index is now
  named (`BODY_COLUMN = 4`) with a comment explaining the trap.
- The search route re-fetched each hit with `user_id = caller`, throwing away the
  shared hits the index had just found. It now applies the same visibility rule as
  a direct read.
- `indexNode` trusted `node.workspace_id` from its caller; it now reads the
  workspace from the row, because routes pass a `nodeJson` that may not carry it.

## [0.13.4] - 2026-11-11

Writing into a shared folder, and the listing bug that hid it.

### Added

- **`mdrive upload --to PATH --workspace ID`** — a member can write into a folder
  it can see but does not own, by path. Verified end to end: the member uploads
  into `/team` of the owner's drive and the owner sees the file.

### Fixed

- **A member's file was invisible inside the folder it was written into.** Listing
  a folder filtered by `user_id`, so the owner opening their own folder did not see
  the member's upload — the file existed and was readable by id, but the tree lied.
  Inside a folder, visibility now follows the folder's workspace; the root listing
  stays personal.
- The new CLI test had to run the scoped upload first: the unscoped one creates a
  file literally called `team` at the root (a destination that is not visible
  becomes a rename), which then made the scoped run refuse with "--to must be a
  folder".

## [0.13.3] - 2026-11-11

A member can finally *find* the workspace it was added to.

### Added

- **`GET /api/v1/workspaces`** — every workspace the caller belongs to, with
  `active`, `role` and per-workspace file/folder/byte counts. `/workspace/members`
  only ever reported the *active* one, so a member had no way to learn the id it
  needed for `?workspace=`.
- **`mdrive team --all`** — the same list, with the id column and a `*` on the
  active one. `mdrive team` alone is unchanged (members of the active workspace).
- **`mdrive cat --workspace ID`** — a path is now resolvable inside a shared
  workspace. Verified end to end: a member reads `/team/team-note.md` from the
  owner's drive, and the same path without the flag correctly fails because it is
  not in the member's own tree.

### Changed

- `resolvePath` / `requirePath` / `resolveFileNode` take an optional workspace
  scope, so path resolution and listing agree on what tree they are walking.

## [0.13.2] - 2026-11-11

Workspace scope in the CLI, and a real bug in the root listing.

### Added

- **`mdrive ls --workspace ID`** and **`mdrive tree --workspace ID`** — the shared
  tree is reachable from a script. The scope is threaded through the recursive
  walk too, otherwise a tree would silently collapse to the caller's own files one
  level down.
- `mdrive team` prints the workspace id, so the flag has an input without needing
  `--json`.

### Fixed

- **`mdrive ls` at the root listed every file at every depth.** It omitted
  `parentId`, and the API treats an absent `parentId` as "the whole tree" — so the
  root looked like a flat dump of the entire drive. It now sends `parentId=root`,
  which is what the contract documents for the root level.
- The tree fixture test expected `plan.md` to be the last child of `Projects`
  while `chart.png` sorts after it; the assertion now matches the fixture.

## [0.13.1] - 2026-11-11

Membership from the terminal.

### Added

- **`mdrive team`**, **`mdrive team add EMAIL`**, **`mdrive team remove EMAIL`** —
  the same three operations the web panel offers, for scripts. The refusals are
  surfaced as themselves: an unknown e-mail is `404 NOT_FOUND`, removing the owner
  is refused before the request is sent, and removing a non-member says which
  e-mail was not found.
- Seven CLI tests against the mock server, including the owner-removal refusal.

### Fixed

- The command module's multi-line help strings were written with a literal `\n`
  inside a single-quoted string, so the file did not parse. They are array joins
  now.

## [0.13.0] - 2026-11-11

The team panel, and a workspace scope for the file list.

### Added

- **`GET /nodes?workspace=<uuid>`** — the listing can now span a whole
  workspace. Omitted, it is exactly the old "my nodes" query, so the personal
  view cannot regress; a workspace the caller does not belong to answers an empty
  list rather than an error. `?trash=1` composes with it.
- **Team panel** (`apps/web/lib/workspace.js`) — the account menu opens the member
  list: owner and admin badges, join times, add a member by e-mail (admin only),
  remove a member (never the owner).
- `promptDialog` gained `type` and `placeholder`, which is all an e-mail prompt
  needed on top of the name prompt.
- **`scripts/team-check.mjs`** — five browser checks on the panel.

### Notes

- A file joins a workspace by being written *into* it: a member uploading into a
  folder the owner created stays in that workspace, while their own files stay in
  their own drive. `workspace-scope.test.js` pins both halves.

## [0.12.0] - 2026-11-11

Workspaces: the last roadmap item, and the one that changes the data model.

### Added

- **`workspaces` + `memberships`** with an idempotent migration that gives every
  existing account a workspace it administers and assigns every node to it. The
  migration runs on boot and is safe to repeat.
- **Membership visibility**: a node is readable by its owner *or* by any member of
  its workspace — without that the memberships table would be decoration.
- **One namespace per folder**: name collisions, `uniqueName` and the
  "does this file exist" lookup now span the folder instead of the owner, so a
  shared folder cannot grow two identical-looking rows.
- **`GET/POST /workspace/members`, `DELETE /workspace/members/:id`** — add an
  existing account by e-mail (there is no mail delivery, so an invite is
  immediate), remove a member, never the owner.
- `user.workspace` (`{ id, name, ownerId, role }`) on every auth response.

### Fixed

- **The active workspace was whichever membership was oldest.** A member of
  someone else's workspace would resolve *to that workspace* and act as a member
  instead of an admin of its own — every invite and every listing would target the
  wrong drive. The order is now owner-first, then oldest.
- `getNode`, `findFileByName`, `childrenCount` and `assertNameFree` all filtered by
  `user_id` only, so a shared folder would have shown members an empty directory.

## [0.11.0] - 2026-11-11

Advisory edit locks — the last "partial" item on the roadmap.

### Added

- **`apps/server/src/locks.js`** and three routes (`GET/POST/DELETE
  /api/v1/nodes/:id/lock`). A lock says "someone is editing this"; it is not a
  write barrier, because refusing an upload over a stale tab would turn a courtesy
  into data loss — `expectedVersion` is what prevents lost updates.
- Locks **expire** (15 min default, 8 h max, renewable), so a crashed client
  cannot hold a file until a human notices.
- A live lock held by another user answers `409 LOCKED` with the holder named in
  the message, and `force: true` takes over — recorded as `lock-takeover` in the
  audit log.
- The preview drawer claims the lock while it is open and releases it on close,
  showing a banner when another window is editing. `node.lock` is embedded in the
  node payload so a client can know before it starts.
- **`scripts/lock-check.mjs`** — six browser checks covering the second-window
  case end to end.

### Fixed

- **The lock did not catch its own motivating case.** Two windows of the same
  account extend the lock silently, so the second tab never learned anything. It
  is still never blocked (it is the user's own file), but the lock now moves to the
  newest client and reports `supersededClient`, which the drawer names.
- `GET /nodes/:id` did not expose the lock at all, so a client had to make a second
  request to find out.
## [0.10.0] - 2026-11-11

Hot and cold tiers, actually wired: the last half of the storage story.

### Added

- **`TieredBackend`** (`apps/server/src/tiered-backend.js`) — hot bytes on local
  disk, cold bytes in an object store, behind the same interface. Writes land hot;
  reads consult local first and fall through to cold; `link()` is free for hot
  blobs and a download for cold ones.
- **Verified demotion** — `migrateToCold()` copies, **rehashes**, and only then
  deletes the source. A mismatch leaves everything in place and reports
  `checksum-mismatch`; an interrupted run is safe to repeat.
- **`DRIVE_STORAGE=tiered`** with `DRIVE_COLD_AFTER_DAYS` and the cold bucket /
  prefix settings.
- **`POST /api/v1/maintenance/storage/demote`** and **`mdrive tiers --demote`** —
  the hot/cold report can now be acted on, bounded by `limit` per run.
- **`scripts/tiered-check.mjs`** — ten end-to-end checks against the
  signature-verifying fixture: upload, confirm hot, demote, confirm the local copy
  is gone, then read and range-read the same file back through the object store.

### Fixed

- `TieredBackend.get()` was `async`, so it returned a Promise of a stream and
  every `for await (const chunk of store.get(key))` failed. It is a normal method
  whose lazy stream does the tier lookup now.

### Notes

- Recency and tier are deliberately different signals: reading a cold blob makes
  the report stop calling it idle, but does not move the bytes back to disk unless
  `promoteToHot()` is called.

## [0.9.1] - 2026-11-11

The S3 driver, actually proven end to end.

### Added

- **`scripts/s3-fixture.mjs`** — a small S3-compatible server that **recomputes
  SigV4 from the wire** and answers `403` with the canonical request when a
  signature is wrong. Docker Hub was unreachable, and a stub that ignores the
  `Authorization` header would only prove a request can be built, not that it is
  signed correctly. Supports PUT/GET/HEAD/DELETE plus `Range` (`206`/`416`).
- **`scripts/s3-check.mjs`** — eleven checks that boot the fixture and the real
  server together on `DRIVE_STORAGE=s3`: upload into the bucket, download, range,
  text preview, content search over a remote blob, ZIP assembly, purge removing
  the object, and the reported driver name. Part of the suite now.

### Verified

- An unsigned request and a mis-signed request both get `403` from the fixture, so
  a green run means the signature is genuinely checked.
- `docs/STORAGE.md` documents the fixture as the way to test without Docker.

## [0.9.0] - 2026-11-11

An S3 backend, written without a dependency.

### Added

- **`S3Backend`** (`apps/server/src/s3-backend.js`) — any S3-compatible store
  (AWS, MinIO, R2, B2) behind the existing seam. `DRIVE_STORAGE=s3` plus endpoint,
  bucket, region and credentials; the boot log says which driver is live, and a
  missing configuration fails at boot rather than at the first upload.
- **Hand-written SigV4** (`signRequest`) — canonical request, string-to-sign and
  the four chained HMACs, with RFC 3986 encoding as AWS expects it. The canonical
  request is asserted byte for byte against the worked example in the AWS
  documentation, because S3 answers a wrong signature with a bare `403`.
- **`docs/STORAGE.md`** — driver comparison, the MinIO recipe, what changes on
  S3, and the three SigV4 details that are easy to get wrong.

### Fixed

- **Streaming uploads to S3 failed with `400`.** `fetch()` refuses a stream body
  without `duplex: 'half'`, and the signature needs a `content-length` that a
  `ReadStream` does not carry — `put()` now takes the length from `stat()`.
- The driver test asserted the local sharded layout (`<xx>/<hash>`) for S3 keys;
  S3 is flat, so the key is `<prefix>/<hash>`.

### Notes

- `link()` on S3 downloads instead of hard-linking, so ZIP assembly is slower
  there. `path()` throws, and `seam.test.js` keeps routes from depending on it.

## [0.8.1] - 2026-11-11

Finishing the storage seam: no module outside the backend assumes a blob is a
local file any more. This is the prerequisite for an S3/MinIO backend.

### Changed

- **Every stored-content read goes through the backend.** Text preview, Office
  extraction, the Docs push path, the search indexer, retention purge, ZIP
  assembly (both the CRC pass and the byte pump), the public single-file share
  download and the upload-existence probe now call `backend.get()`,
  `backend.stat()`, `backend.remove()` or the new `readBlobBuffer()`.
- `sendBlob()` accepts extra headers and an `acceptRanges` switch, so the
  thumbnail route could move onto it while staying a single 200 response.
- The thumbnail route no longer stats a filesystem path; it asks the backend and
  streams, which also means thumbnails now count as an access for the hot/cold
  report (they already called `touchBlob`, this keeps it symmetric).

### Added

- **`seam.test.js`** — a static guard: no module outside `storage-backend.js`,
  `blobs.js` and `scrub.js` may call `blobPath()`, and no route may open a
  `createReadStream` on stored content. Both violations work today, which is why
  only a test keeps them from creeping back before a second backend exists.
- `readBlobBuffer(store, key)` — the one helper for paths that must parse the
  bytes anyway (preview, extraction, indexing). Downloads still stream.

## [0.8.0] - 2026-11-11

The storage seam that tiering needs (roadmap P2-7), plus a backup fix.

### Added

- **Storage backend interface** (`apps/server/src/storage-backend.js`) —
  `put / get / stat / remove / link / path`, with `LocalBackend` as the only
  implementation. `blobs.js` now owns refcounting and the database but no layout;
  a second tier or an S3 backend can be dropped in without touching a route.
- **`sendBlob()`** in `http.js` — streams a key from the backend with full
  `Range` support (middle, suffix and open-ended ranges, `HEAD`, empty files),
  dropping the bytes before `start` instead of buffering them.
- Downloads, share downloads, version downloads, checksum verification, quarantine
  and orphan reclaim all go through the seam.
- `GET /api/v1/maintenance/storage/backend` reports what is actually serving the
  bytes.

### Fixed

- **Backups dropped the quarantine directory.** Blobs that failed verification are
  evidence, and `scripts/backup.mjs` only archived `drive.db`, `.jwt-secret` and
  `blobs`; `quarantine` is now included.

## [0.7.0] - 2026-11-10

The two storage items that were still "partial" in the roadmap: corruption you
can find, and files you can decide to archive.

### Added

- **Checksum verification** (`verifyChecksums`) and
  `GET /api/v1/maintenance/blobs/verify?limit=&maxBytes=` — rehashes blobs and
  compares each file with the name it is stored under. It is the only check that
  can see silent corruption: a blob can be the right size and still be wrong.
  Sliced by `limit` so a large store is checked across several runs, and the
  response reports `remaining`.
- **Quarantine** — `POST /api/v1/maintenance/blobs/quarantine` moves a corrupt
  blob into `data/quarantine/<hash>.<ts>` and drops its row, so the affected file
  answers `404` instead of serving wrong bytes. The bytes are kept as evidence.
- **`mdrive verify [--limit N] [--fix]`** — the operator surface for both.
- **Hot/cold reporting** (`blob_access` table, `accessReport`) and
  `GET /api/v1/maintenance/storage/tiers?days=` — records at most one access row
  per blob per day on download, then reports hot bytes versus cold bytes, with the
  biggest cold files first. `mdrive tiers [--days N]` prints it.

### Notes

- Tiering stops at reporting on purpose: actually moving bytes needs a second
  storage backend (roadmap P2-7), and a half-migrated store is worse than a
  reported one.

## [0.6.2] - 2026-11-10

Knowing whether search is telling the truth.

### Added

- **Index coverage** (`indexCoverage()`) and `GET /api/v1/maintenance/search` —
  reports `{eligible, covered, refused, missing}` plus `upToDate`. `stats.search`
  exposes the same numbers per account, and the search page warns
  "另有 N 个文件还没有建立索引" instead of presenting an empty result as final.
- **`POST /api/v1/maintenance/search/reindex`** and `mdrive index [--reindex]` —
  rebuild every account's index without restarting the process.
- **`index_skips`** — every file the indexer examined and refused (`not-text`,
  `binary`, `empty`, `no-text`, `office-too-big`) is recorded with its reason.

### Fixed

- **`upToDate` could never be true.** A refused file looked exactly like a file
  that had never been indexed, so a fully rebuilt drive still reported a gap
  (10 files after a reindex, 38 before). Refusals are now accounted for
  separately: `eligible = covered + refused + missing`.
- **A node without content was never examined**, so a file created with
  `POST /nodes` and never uploaded left a permanent gap. It is now recorded as
  `empty` rather than silently missing.

## [0.6.1] - 2026-11-10

Two holes in 0.6.0's search.

### Added

- **Office documents are indexed** (`apps/server/src/office-text.js`) — the text
  of `.pptx`/`.docx`/`.xlsx` (up to 16 MiB) is flattened from the existing
  extractor and stored in the body index, so a deck is findable by a phrase on
  one of its slides. The projection is one-way: search never influences preview.

### Fixed

- **Numbers and words glued to Chinese were unfindable.** FTS5's `unicode61`
  tokeniser keeps 于1765年 as a single token, so searching `1765` returned
  nothing — a real deck ("由黑格尔于1765年提出") was invisible. Content search now
  merges FTS results (ranked, with snippets) with a `LIKE` scan (the superset),
  de-duplicated, FTS first.

## [0.6.0] - 2026-11-10

Search that answers "which file mentions this?".

### Added

- **Content search** (`apps/server/src/search-index.js`) — an FTS5 virtual table
  over the text of indexable files, kept in sync on upload, overwrite, instant
  upload, rename, trash, restore and purge. `GET /search?scope=all|name|content`
  unions name and content hits, ranking names first, and each content hit carries
  a snippet. The index is derived data: it is rebuilt on boot when empty, and a
  failed index write never fails the upload that caused it.
- **Snippets in the web client** — the search page says how many results matched
  *inside* a file and lists the matching sentences under the result rows.
- **`mdrive search --scope`** — name, content or both; a content hit is marked
  `(内容)` in the table and `matched: 'content'` in `--json`.

### Fixed

- **Chinese content search did not work**: FTS5's `unicode61` tokeniser treats a
  run of CJK characters as one token, so 营收 could never match 本季度营收. Terms
  containing CJK now use a substring scan with an excerpt around the match.
- Landing directly on `/search` left the sidebar reporting 已用 0 B, because only
  the drive route fetched the storage stats.

## [0.5.0] - 2026-11-10

Version history became something you can actually use.

### Added

- **Version download** — `GET /api/v1/files/:id/versions/:versionId/content`
  streams one stored version **without touching the live file**. Restoring was
  previously the only way to see an old copy, which is a destructive answer to
  what is usually just "what was in there?". `?download=1` names the file
  `<name> (vN).<ext>`; `404` when the version belongs to another node, `410 GONE`
  when the blob is gone from disk.
- **Version drawer** — a file with history shows 历史版本 in the preview footer,
  listing each version with size and age, a download button and a confirmed
  restore. A v1 file does not show the entry at all.
- **CLI `versions` / `version download` / `version restore`** — `mdrive versions
  FILE` lists history, `version download FILE ID --output PATH` writes the old
  bytes (refusing to clobber without `--force`), `version restore FILE ID` makes
  it current. The bare `mdrive version` still prints the CLI version.

### Fixed

- Version restore now appears in the audit log (`version-restore`).
- The version list in the CLI printed "Current content is vN" through `note()`,
  which only shows at `-v`; it is a normal line now.
- `--force` on the new command needed `kind: 'boolean'` — a bare `boolean: true`
  makes the parser demand a value.

## [0.4.0] - 2026-11-10

Batch work, and the drive telling you what it has been doing.

### Added

- **Batch operations** — the selection bar gains 移动到…; `planMoves()` in
  `apps/web/lib/drag-move.js` is the single rule set shared by the dialog and the
  drag gesture, so neither can move a folder into its own subtree.
- **Cross-folder drag** — rows are draggable and the sidebar tree, breadcrumbs and
  folder rows accept them. The drop handler distinguishes
  `application/x-mdrive-node` (a move) from `Files` (an upload), which used to be
  the same code path.
- **Thumbnails** — `GET /api/v1/files/:id/thumbnail?w=` streams the original bytes
  with a long immutable cache for jpeg/png/webp (no resize: that needs a decoder
  and the dependency budget is zero), and the list shows a 32 px image with a
  200-entry object-URL cache.
- **Duplicate report** — `GET /api/v1/storage/duplicates` groups live files that
  share one blob, with wasted bytes; the account menu opens a drawer that can
  keep the first copy and trash the rest.
- **Activity log** — `GET /api/v1/audit` plus a drawer; every mutation appends a
  row after it succeeds, rows are pruned after 90 days.

### Fixed

- **Stale bundle after a deploy** — assets were served with `max-age=3600` under
  stable filenames, so a browser could run yesterday's `app.js` against today's
  API (it showed up as `drawer is not defined`). Now `no-cache` + weak ETag, with
  `static-cache.test.js` pinning it.
- The activity drawer passed a callback where `drawer()` expects an element or
  array, and its loading placeholder stayed pinned above the list.
- A trash audit entry recorded `1 node(s)` instead of the node's name.

## [0.3.0] - 2026-11-10

Making the drive behave like storage rather than a viewer.

### Added

- **Trash retention** (`apps/server/src/retention.js`) — `DRIVE_TRASH_RETENTION_DAYS`
  (default 30). The sweep runs on boot and hourly, purges whole subtrees whose
  root fell out of the window, and releases the blobs that lose their last
  reference. `POST /api/v1/trash/sweep` runs it on demand.
- **Storage report** — `GET /api/v1/storage/stats` now returns `byKind`
  (document / image / video / audio / archive / code / other, bytes and file
  counts) and `trash` (count, bytes, oldest entry, expiry). The sidebar footer
  shows the top three kinds.
- **Selection archive** — `POST /api/v1/nodes/archive { ids }` zips a mixed
  selection from any folders into one node, disambiguating same-named folders
  inside the archive. The client exposes it through the row menu's
  `下载为 ZIP` for folders and `Ctrl+Shift+D` for a selection; the archive node is
  deleted as soon as the download starts.
- **Blob integrity** (`apps/server/src/scrub.js`, owner only) —
  `GET /api/v1/maintenance/blobs` reports rows whose file is gone, files no row
  references and size mismatches; `POST .../reclaim` deletes orphan files and
  `POST .../forget-missing` drops dead rows. Rehashing every blob stays manual.


### Added (dedup, queue, quota)

- **Instant upload** — `GET /api/v1/blobs/:sha256` probes the store and
  `POST /api/v1/uploads/instant` creates the node when the bytes are already
  there, so a second copy costs zero bytes in either direction. The web client
  hashes files above 1 MiB first, and the CLI does the same with `--on-conflict`;
  both fall back silently when the probe misses.
- **Conflict policy** — `onConflict=overwrite|rename|skip` on `PUT /uploads`,
  `POST /uploads/sessions/:id/complete` and `POST /uploads/instant`; `rename`
  produces `name (1).ext`, `skip` leaves the existing file untouched and releases
  the uploaded bytes. Exposed as `mdrive upload --on-conflict`.
- **Upload queue** — concurrency capped at 3, `全部暂停 / 全部继续` (a pause keeps
  the resumable session), per-row speed and ETA, deduplicated rows marked 秒传,
  and a `localStorage` history that survives a reload without pretending to be a
  resumable upload.
- **Quota** — `DRIVE_QUOTA_BYTES` (0 = unlimited) enforced on every write path:
  from `Content-Length` before spooling, again against the stored size, and as a
  size reservation when a resumable session opens. Overwrites only charge the
  difference; the trash is never charged. `413 QUOTA_EXCEEDED`.


### Added (activity, highlighting, caching)

- **Audit log** (`apps/server/src/audit.js`, `GET /api/v1/audit`) — every
  mutation appends a row after it succeeds: upload, instant upload, overwrite,
  trash, restore, purge. The application never updates or deletes rows; they are
  pruned after 90 days by the hourly sweep. The account menu gains an 操作记录
  drawer that groups entries by day.
- **Code preview highlighting** (`apps/web/lib/highlight.js`) — a dependency-free
  tokeniser for js/ts/json/css/html/md/sh/sql/py/go/rs/java/yaml/toml. It escapes
  every token, so a file containing markup cannot execute in the drawer; unknown
  languages fall back to plain text.
- **ETag revalidation for the web bundle** — assets are served with
  `cache-control: no-cache` and a weak ETag instead of `max-age=3600`.

### Fixed

- **Stale bundle after a deploy**: stable filenames plus a one-hour max-age meant a
  browser could run yesterday's `app.js` against today's API. This surfaced as a
  `drawer is not defined` error in a freshly added feature and would have hit
  every deploy. `static-cache.test.js` now pins the contract (no long max-age, 304
  on match, new ETag when the file changes).
- The activity drawer accepted the `dialog()` footer signature (a callback) where
  `drawer()` wants an element or array; it now passes an array.
- The drawer's loading placeholder is cleared before the first row instead of
  staying pinned above the list.
- A trash audit row recorded `1 node(s)` instead of the node's name.

### Fixed (0.3.0 initial)

- `POST /api/v1/nodes/archive` answered `405` because `/nodes/:id` was registered
  first and swallowed the literal path. Literal routes now register ahead of
  captures, and `routing.test.js` walks every literal POST route to keep it that
  way.

### Tests

- New suites: `retention`, `scrub`, `archive`, `routing` (server) and
  `bundle` (client hygiene: imports resolve, file names never become markup, no
  `eval`, token stays out of the URL). 236 tests total.

## [0.2.0] - 2026-11-10

Storage-focused iteration: folders can be uploaded whole, and Office documents
finally preview.

### Added

- **Folder upload** (`apps/web/lib/folder-upload.js`) — the toolbar's upload
  button opens a menu with `上传文件` and `上传文件夹`. A picked or dropped
  directory creates its full skeleton before any bytes move, so empty folders
  survive (a plain `FileList` cannot carry one); the picked folder itself is
  created, matching desktop clients; a `409` on a folder reuses the existing one
  and keeps going; files that fail stay retryable in the queue.
- **Office preview** (`apps/server/src/zip-read.js`, `office.js`,
  `routes/office.js`, `apps/web/lib/office-preview.js`) — `GET /api/v1/files/:id/office`
  extracts `.pptx` (slides in presentation order), `.docx` (pages from the three
  Word page signals) and `.xlsx` (sheets through the workbook rels, 200×50 cap)
  with a hand-written ZIP reader and XML scanner, then the drawer renders the
  outline as slide cards or a sheet grid. No LibreOffice, no dependency.
- `scripts/folder-check.mjs` (7 checks) and `scripts/office-check.mjs` — the
  latter extracts and renders real `.pptx`/`.docx`/`.xlsx` files through the API
  and the drawer.

### Fixed

- The sidebar search box rendered its text underneath the magnifier: the input
  never carried `class="input"`, so `.search-field .input{padding-left:28px}`
  never applied. It now uses the shared field style, with right padding that
  keeps the `/` hint clear of the text.
- Numeric `.xlsx` cells showed stored binary floats (`32.799999999999997`) instead
  of the shortest round-tripping decimal the spreadsheet displays (`32.8`).
- Slides without a title placeholder no longer render `（无标题）`; the first text
  block becomes the heading, which is what decks built in PowerPoint or WPS need.

### Documentation

- `docs/ROADMAP-STORAGE.md` — a storage-only gap analysis (P0/P1/P2), every entry
  citing the file or route that proves the gap, plus the Docs/Drive boundary.

## [0.1.0] - 2026-11-10

First release: a working drive that pairs with Marvelous Docs.

### Added

- **Node tree** — folders and files per account, rename/move with cycle and
  collision checks, recursive copy, ZIP archive of a folder, star, trash with
  cascade restore and permanent purge, breadcrumbs.
- **Content-addressed storage** — blobs named by sha256 with reference counting,
  so identical uploads cost one copy and history keeps its own references.
- **Versioning** — every content overwrite appends a version; any version can be
  restored with `expectedVersion` optimistic concurrency.
- **Uploads** — one-shot `PUT /uploads` (create or overwrite) and resumable
  sessions with 8 MiB chunks, idempotent chunk retry, digest verification.
- **Downloads** — `Range` support with `206`/`Content-Range`/`Accept-Ranges`,
  inline preview for images, PDF and text, `?download=1` for attachments.
- **Sharing** — public links with optional password, expiry and download budget,
  a public page at `/s/<token>`, and single-file reads inside shared folders.
- **Search and stats** — case-insensitive name search with LIKE escaping, storage
  counters, health and version probes.
- **Docs bridge** — per-user Docs session, document list, import as a file, push a
  markdown file back into Docs, version-aware refresh, link management.
- **Login throttling** — ten failures per address per fifteen minutes with
  `Retry-After`, matching the Docs budget.
- **Web client** — vanilla ES modules, no bundler: login, drive with list/grid and
  drag & drop, upload queue with per-file progress/cancel/retry, preview drawer,
  share dialog, public share page, trash, search, and a Docs panel.
- **CLI** — `mdrive` with nodes, resumable upload/download, sharing, search,
  stats and the Docs bridge; `--json` output and documented exit codes.
- **Operations** — Dockerfile and Compose file, `scripts/backup.mjs` (checkpointed
  SQLite + blobs in a tar), smoke, browser and upload checks, and a syntax gate.

### Notes

- Runtime is Node 22.5+ with `node:sqlite`; there are no runtime dependencies and
  no build step.
- Documentation: `docs/CONTRACT.md` (shared contract), `API.md`,
  `ARCHITECTURE.md`, `ECOSYSTEM.md`, `SECURITY.md`, `DEVELOPMENT.md`,
  `DEPLOYMENT.md`, `STRUCTURE.md`.