/*
 * preview.js — right-hand drawer for one node.
 *
 * Binary content needs the bearer header, so images/PDF are fetched as Blobs
 * and shown through object URLs (revoked when the drawer closes). Text and
 * Markdown are decoded and rendered; .md goes through the escaped renderer in
 * format.js, everything else stays inside a <pre>.
 */

import { h, raw, mount } from './dom.js';
import { icon, kindIcon, fileKind, isMarkdown, isTextLike, bytes, formatDate, relativeTime, renderMarkdown, shortHash } from './format.js';
import { drawer, dialog, confirmDialog, toast } from './ui.js';
import { fetchBlob, fetchTextPreview, contentUrl, request, saveBlob } from './api.js';
import { isOfficeKind, loadOfficePreview } from './office-preview.js';
import { highlight, languageOf } from './highlight.js';
import { peekThumbUrl } from './files.js';
import {
  arrowDelta, cancelDirection, galleryFor, indexOfId, isAnimated, isGalleryImage, jumpDelta,
  positionLabel, prefetchWindow, stepIndex,
} from './gallery.js';
import { createImageCache } from './image-cache.js';
import { decodePictureDetail, imageRequestUrl, loadPicture } from './image-loader.js';
import { attachGallerySwipe } from './gallery-gesture.js';
import { createImageZoom } from './image-zoom.js';
import { canEditText, openTextEditor } from './text-editor.js';
import { createPreviewProgress } from './preview-progress.js';

const IMAGE_PREVIEW_LIMIT = 40 * 1024 * 1024;

/**
 * The most PDF bytes the drawer will ever buffer in this tab.
 *
 * A PDF reader does not need the whole file up front: it paints page one from
 * the first bytes and streams the rest as the user reads. Buffering a 300 MB
 * document into a Blob to hand the viewer a `blob:` URL meant the drawer sat on
 * a spinner — and held the whole file in memory — before the first page could
 * appear. Past this size the drawer stops buffering and gives the browser's own
 * reader a scoped, range-capable URL instead.
 */
const PDF_PREVIEW_LIMIT = 64 * 1024 * 1024;

/** FitH is a hint to fit the page width and navpanes=0 hides the rail; the viewer owns the rest. */
const PDF_FIT_FRAGMENT = '#view=FitH&navpanes=0';

/** Same-origin endpoint that mints the reader's scoped URL (see download-ticket.js). */
const PDF_PREVIEW_TICKET_URL = '/api/v1/pdf-preview-ticket';
const MEDIA_PREVIEW_TICKET_URL = '/api/v1/media-preview-ticket';

/**
 * One cache for the whole page, not one per drawer.
 *
 * Opening a picture, arrowing away and coming back is the normal gesture, and
 * it has to cost zero bytes the second time. The cache is byte-bounded and LRU
 * (see image-cache.js): one entry is charged its decoded bitmap AND its
 * retained Blob, and the entry's disposer closes the bitmap as it is evicted —
 * so "keep it across opens" does not mean "leak until the tab dies".
 */
const imageCache = createImageCache();

/**
 * A cache entry is a record: the fitted bitmap, the Blob it came from, and the
 * loader's `source` selector.
 *
 * A cached bitmap costs one decode for the whole session; a cached object URL
 * still costs a decode on every paint, and on a photograph that decode is the
 * slowest part of showing it. The entry retains the encoded Blob too, so the
 * zoom upgrade can decode the detail from bytes already in memory instead of
 * touching the network; that is why one entry is charged BOTH members — the
 * bitmap's RGBA (width × height × 4, its real resident cost) and the Blob's
 * encoded bytes (see image-fit.js for why the bitmap is capped well below its
 * source size).
 *
 * Returns the cache's set() result; `.stored === false` means the entry was too
 * large to keep, so the caller still owns the bitmap and must close it.
 */
function storeBitmap(node, record) {
  const bitmap = record && record.bitmap ? record.bitmap : null;
  const blob = record && record.blob ? record.blob : null;
  const width = bitmap && Number(bitmap.width) > 0 ? Number(bitmap.width) : 0;
  const height = bitmap && Number(bitmap.height) > 0 ? Number(bitmap.height) : 0;
  const cost = width * height * 4 + (blob ? Number(blob.size) || 0 : 0);
  // The cache calls the disposer on eviction, replacement and clear, so a
  // bitmap never outlives its entry: ImageBitmap holds GPU memory that GC
  // does not free promptly on its own.
  return imageCache.set(pictureKey(node), record, cost, () => {
    if (bitmap && typeof bitmap.close === 'function') bitmap.close();
  });
}

/** Closes a bitmap the cache refused to keep; the frame already owns pixels. */
function disposeBitmap(bitmap) {
  if (bitmap && typeof bitmap.close === 'function') bitmap.close();
}

/**
 * Drops every retained picture, including the Blob bytes kept for the zoom
 * upgrade. Called at an auth transition so the next account cannot inherit a
 * previous account's decoded photos.
 */
export function clearPreviewImageCache() {
  imageCache.clear();
}

/**
 * The cache key for one picture: the blob hash, not the node id.
 *
 * Blobs are content-addressed and deduplicated, so two nodes with the same
 * bytes must share one decoded bitmap; and when a file is overwritten its hash
 * changes, which makes "the drawer showed me the old version" impossible
 * without any explicit invalidation. The id is only a fallback for a node whose
 * hash the API did not report.
 */
function pictureKey(node) {
  if (!node) return null;
  return node.blobHash || node.id || null;
}

export function openPreview(node, options) {
  const opts = options || {};
  if (!node) return null;

  /**
   * One normalized read of the gallery source.
   *
   * `opts.gallery` is either a plain array — an already-known gallery, which is
   * what the shared reader and the tests hand over — or a function the caller
   * owns (actions.js). That function returns the live rows in the view's sort
   * order, whether the list has another page behind it, and how to fetch that
   * page; it returns null once the route behind the drawer is no longer the one
   * the drawer opened on. Normalising here keeps a single code path for both,
   * and a throwing source must not break the drawer: it degrades to "no more".
   */
  function readSource() {
    const source = opts.gallery;
    if (typeof source !== 'function') {
      // A plain array — or a pre-read { nodes, hasMore, loadMore } object — is a
      // known, fixed gallery: there is nothing behind it to page into.
      const value = Array.isArray(source) || !source ? { nodes: source } : source;
      return {
        nodes: Array.isArray(value.nodes) ? value.nodes : [],
        hasMore: value.hasMore === true,
        loadMore: typeof value.loadMore === 'function' ? value.loadMore : null,
        offset: Number(value.offset) || 0,
      };
    }
    let read = null;
    try { read = source(); } catch { return null; }
    if (!read) return null;
    const value = Array.isArray(read) ? { nodes: read } : read;
    return {
      nodes: Array.isArray(value.nodes) ? value.nodes : [],
      hasMore: value.hasMore === true,
      loadMore: typeof value.loadMore === 'function' ? value.loadMore : null,
      // The caller's page cursor (how many rows the view has already read).
      // A page that arrives without moving it was a failure or a fetch the
      // list already had in flight, which is how the walk stops asking.
      offset: Number(value.offset) || 0,
    };
  }

  // The gallery is the folder's pictures in list order; a non-picture (a PDF, a
  // folder) is a gallery of one, so the drawer still works and simply has no
  // neighbours to arrow to. The rows are re-read through the source whenever a
  // page is appended, so they keep the view's order rather than arrival order.
  const initial = readSource() || { nodes: [], hasMore: false, loadMore: null };
  let list = galleryOf(node, initial.nodes);
  let index = Math.max(0, indexOfId(list, node.id));
  let current = list[index] || node;
  /**
   * True while the source says the folder has a page after the loaded rows.
   * It is a floor, not a total: the counter must never print a final "… / 100"
   * while pictures may still be behind page one (see positionLabel's `more`).
   *
   * A non-picture is a gallery of one and never pages: a folder of 40 photos
   * that also holds a PDF must not offer "next" on that PDF, because the next
   * thing in the gallery source is not something this drawer can paint.
   */
  const pagesPictures = isGalleryImage(node);
  let more = pagesPictures && initial.hasMore;
  const body = h('div', { class: 'preview-body centered' });
  const objectUrls = [];
  let disposed = false;
  let paintRevision = 0;
  let swipe = null;
  /** True while one next-page request is in flight. Repeated → is ignored. */
  let loadingMore = false;
  /** True only while the body holds a picture whose zoom may be used. */
  let zoomable = false;
  /** Pending picture requests: { controller, targetIndex }. See cancelPrefetch(). */
  const inflight = new Set();
  const track = (controller, targetIndex) => {
    const entry = { controller, targetIndex };
    inflight.add(entry);
    return entry;
  };
  const untrack = (entry) => inflight.delete(entry);

  const titleEl = () => handle.el.querySelector('.title-text');
  const subEl = () => handle.el.querySelector('.drawer-head .sub');

  const downloadBtn = () => ({
    class: 'icon-btn',
    attrs: { type: 'button', 'aria-label': '下载文件', title: '下载' },
    html: icon('download', 15),
    on: { click: () => { if (opts.onDownload) opts.onDownload(current); } },
  });

  const prevBtn = h('button', {
    class: 'icon-btn preview-step',
    attrs: { type: 'button', 'aria-label': '上一张', title: '上一张 (←)' },
    html: icon('arrow-left', 15),
    on: { click: () => step(-1) },
  });
  const nextBtn = h('button', {
    class: 'icon-btn preview-step',
    attrs: { type: 'button', 'aria-label': '下一张', title: '下一张 (→)' },
    html: icon('arrow-right', 15),
    on: { click: () => step(1) },
  });
  const nav = h('div', { class: 'preview-nav' }, prevBtn, nextBtn);
  const historyBtn = h('button', {
    class: 'btn', attrs: { type: 'button', hidden: 'hidden' },
    on: { click: () => openVersionHistory(current, { ...opts, onChanged: onFileChanged }) },
  }, raw(icon('clock', 14)), '历史版本');
  const editBtn = h('button', {
    class: 'btn', attrs: { type: 'button', hidden: !canEditText(current) },
    on: { click: () => openTextEditor(current, { onSaved: onFileChanged }) },
  }, raw(icon('pencil', 14)), '编辑文本');
  let pendingPdfTicket = null;
  let loadedText = null;
  let loadedTextTruncated = false;
  let imageMeta = null;
  const openTabBtn = h('button', {
    class: 'btn', attrs: { type: 'button', hidden: 'hidden' },
    on: { click: () => openPdfInNewTab() },
  }, raw(icon('external-link', 14)), '新标签页打开');
  const copyTextLabel = h('span', { text: '复制文本' });
  const copyTextBtn = h('button', {
    class: 'btn', attrs: { type: 'button', hidden: 'hidden', 'aria-disabled': 'true' },
    on: { click: () => copyLoadedText() },
  }, raw(icon('copy', 14)), copyTextLabel);
  const fileMetaEl = h('span', { class: 'preview-file-meta', attrs: { hidden: 'hidden' } });
  const stagePrevBtn = h('button', {
    class: 'preview-stage-step is-prev lg-glass',
    attrs: { type: 'button', tabindex: '-1', 'aria-label': '切换到上一张', title: '上一张 (←)', hidden: 'hidden' },
    html: icon('chevron-left', 20),
    on: { click: () => step(-1) },
  });
  const stageNextBtn = h('button', {
    class: 'preview-stage-step is-next lg-glass',
    attrs: { type: 'button', tabindex: '-1', 'aria-label': '切换到下一张', title: '下一张 (→)', hidden: 'hidden' },
    html: icon('chevron-right', 20),
    on: { click: () => step(1) },
  });
  const gestureHint = h('p', { class: 'preview-gesture-hint', text: '左右滑动切换照片，也可点按上方箭头' });

  /*
   * Zoom controls.
   *
   * Three explicit verbs and a visible multiplier: 缩小 / 适应窗口 / 放大. The
   * multiplier is relative to the fitted picture (100% = fit), so the number
   * means the same thing on a phone and on a wide drawer. aria-disabled is used
   * at the ends instead of `disabled`: a disabled button loses focus and the
   * keyboard user is stranded. The real <button>s keep these operable by
   * keyboard for free.
   */
  const zoomOutBtn = h('button', {
    class: 'btn btn-sm zoom-step',
    attrs: { type: 'button', 'aria-label': '缩小图片', title: '缩小' },
    on: { click: () => zoom.zoomOut() },
  }, raw(icon('minus', 13)));
  const zoomFitBtn = h('button', {
    class: 'btn btn-sm zoom-fit',
    attrs: { type: 'button', 'aria-label': '适应窗口', title: '适应窗口' },
    on: { click: () => zoom.reset() },
  }, '适应窗口');
  const zoomInBtn = h('button', {
    class: 'btn btn-sm zoom-step',
    attrs: { type: 'button', 'aria-label': '放大图片', title: '放大' },
    on: { click: () => zoom.zoomIn() },
  }, raw(icon('plus', 13)));
  const zoomValue = h('span', {
    class: 'zoom-value',
    // The visible number is the state; the live region below speaks a change
    // once, so dragging a wheel does not narrate every intermediate stop.
    attrs: { 'aria-hidden': 'true' },
    text: '100%',
  });
  const zoomAnnounce = h('span', { class: 'visually-hidden zoom-announce', attrs: { role: 'status', 'aria-live': 'polite' } });
  let zoomAnnounceTimer = 0;
  /**
   * The upgrade for the picture on screen: decodes the same Blob at its true
   * detail only once the user zooms in. One per view — paintBody() replaces it,
   * onClose() clears it — and it decodes at most once per view (see below).
   */
  let detailUpgrade = null;
  const zoomBar = h('div', {
    class: 'preview-zoom lg-glass', attrs: { hidden: 'hidden', role: 'group', 'aria-label': '图片缩放' },
  }, zoomOutBtn, zoomFitBtn, zoomInBtn, zoomValue);

  const zoom = createImageZoom({
    onChange: (state) => {
      if (disposed) return;
      const usable = zoomable && state.ready;
      if (usable) zoomBar.removeAttribute('hidden');
      else zoomBar.setAttribute('hidden', 'hidden');
      zoomValue.textContent = state.label;
      // Fit stays untouched — the fitted decode is what makes opening a folder
      // fast. Only a real enlargement is worth the full-size decode, and the
      // upgrade's own started flag makes it happen once per view.
      if (usable && state.scale >= 1.5 && detailUpgrade) detailUpgrade();
      const atFit = !state.zoomed;
      zoomOutBtn.setAttribute('aria-disabled', atFit ? 'true' : 'false');
      zoomOutBtn.classList.toggle('is-disabled', atFit);
      const atMax = state.scale >= 4 - 1e-3;
      zoomInBtn.setAttribute('aria-disabled', atMax ? 'true' : 'false');
      zoomInBtn.classList.toggle('is-disabled', atMax);
      body.classList.toggle('is-zoomed', usable && state.zoomed);
      stageEl.classList.toggle('is-zoomed', usable && state.zoomed);
      if (usable && state.zoomed) setChromeHidden(false);
      // The wheel fires dozens of changes a second; one settled sentence per
      // gesture is useful, forty intermediate multipliers are noise. The live
      // region sits outside the zoom bar so folding the bar cannot mute it.
      if (zoomAnnounceTimer) clearTimeout(zoomAnnounceTimer);
      zoomAnnounceTimer = setTimeout(() => {
        zoomAnnounceTimer = 0;
        if (!disposed && usable) zoomAnnounce.textContent = state.label;
      }, 320);
    },
    // A drag or a wheel is not a photo change. Cancelling the pending swipe at
    // the moment the gesture starts is what keeps a pan from paging the gallery.
    onInteract: () => swipe?.cancel(),
  });

  // The layout follows the node that OPENED the drawer, never the file being
  // painted: a gallery of pictures stays a picture viewer while arrowing, and a
  // folder never becomes one. A picture is the one preview with no reading
  // measure, so it asks for the viewport-sized layout in photo-viewer.css
  // (single pictures and animated formats share the `image` kind). The formats
  // that are actually read — PDF, text/Markdown/code, Office and video — get
  // the full-surface reading layout in app.css instead of the narrow rail.
  // Audio, folders and unknown formats keep the plain drawer they always had.
  const kind = current.kind === 'folder' ? 'folder' : fileKind(current.mime, current.name);
  const photoClass = kind === 'image' ? ' photo-viewer' : '';
  // The kind guard is load-bearing, not redundant: isTextLike() looks at the
  // MIME and the extension, and a folder is neither. A folder called
  // `notes.txt` would otherwise be put in the reading layout — a typeset
  // column for a folder preview that is a definition list.
  const reading = kind !== 'folder' && (kind === 'pdf' || kind === 'video' || isOfficeKind(kind)
    || isTextLike(current.mime, current.name));
  const readerClass = !photoClass && reading ? ' reader-viewer' : '';

  const stageEl = h('div', { class: 'preview-stage' },
    // Announced on every move: "第 3 张，共 12 张：海边.jpg". A screen reader
    // cannot see that the picture changed, and the counter in the header is
    // aria-hidden decoration next to it.
    h('div', { class: 'visually-hidden preview-announce', attrs: { role: 'status', 'aria-live': 'polite' } }),
    body,
    stagePrevBtn,
    stageNextBtn,
    zoomBar,
    zoomAnnounce,
    gestureHint,
  );

  const isPhoto = Boolean(photoClass);
  const headActions = isPhoto
    ? [h('div', { class: 'preview-head-group lg-glass' }, nav, h('button', downloadBtn()))]
    : [nav, h('button', downloadBtn())];

  const downloadFootBtn = h('button', {
    class: 'btn', attrs: { type: 'button' },
    on: { click: () => { if (opts.onDownload) opts.onDownload(current); } },
  }, raw(icon('download', 14)), '下载');
  const shareFootBtn = h('button', {
    class: 'btn', attrs: { type: 'button' },
    on: { click: () => { if (opts.onShare) opts.onShare(current); } },
  }, raw(icon('share', 14)), '分享');
  const detailsFootBtn = h('button', {
    class: 'btn btn-ghost', attrs: { type: 'button' },
    on: { click: () => { if (opts.onDetails) opts.onDetails(current); } },
  }, raw(icon('info', 14)), '详情');

  const footerItems = isPhoto
    ? [
      h('div', { class: 'preview-foot-group lg-glass' }, editBtn, downloadFootBtn, shareFootBtn, historyBtn),
      h('span', { class: 'push' }),
      h('div', { class: 'preview-foot-info lg-glass' }, fileMetaEl, detailsFootBtn),
    ]
    : [
      editBtn,
      openTabBtn,
      copyTextBtn,
      downloadFootBtn,
      shareFootBtn,
      historyBtn,
      h('span', { class: 'push' }),
      fileMetaEl,
      detailsFootBtn,
    ];

  let chromeHidden = false;
  let tapTimer = 0;
  let tapOrigin = null;
  const setChromeHidden = (hidden) => {
    const next = Boolean(hidden) && isPhoto;
    if (chromeHidden === next) return;
    chromeHidden = next;
    if (handle && handle.el) handle.el.classList.toggle('is-chrome-hidden', next);
  };

  const handle = drawer({
    title: current.name,
    sub: hasCounter() ? positionLabel(index, list.length, { more }) : '',
    className: 'preview-drawer' + photoClass + readerClass,
    routeScoped: true,
    titleClass: isPhoto ? 'photo-title-pill lg-glass' : '',
    closeClass: isPhoto ? 'preview-close-btn lg-glass lg-pressable' : '',
    headActions,
    // The stage is a flex column so the body can claim the leftover height: as a
    // plain block, `flex:1` on .preview-body is inert and a short picture sits
    // at the top of the drawer instead of in the middle of it.
    body: stageEl,
    footer: footerItems,
    onClose: () => {
      disposed = true;
      if (tapTimer) { clearTimeout(tapTimer); tapTimer = 0; }
      // The tracked requests first: an in-flight normal close stops them
      // before the body they would have painted into is emptied.
      for (const { controller } of inflight) controller.abort();
      inflight.clear();
      pendingPdfTicket = null;
      // No upgrade survives the drawer: a detail decode that lands late finds
      // this cancelled and closes its bitmap, and the high-detail canvas goes
      // away with the frame below.
      if (detailUpgrade) detailUpgrade = null;
      swipe?.destroy();
      zoom.destroy();
      if (zoomAnnounceTimer) clearTimeout(zoomAnnounceTimer);
      zoomAnnounceTimer = 0;
      zoomable = false;
      // Removing media nodes stops playback and closes active Range streams.
      for (const media of body.querySelectorAll('video,audio')) {
        media.pause();
        media.removeAttribute('src');
        media.load();
      }
      body.replaceChildren();
      for (const url of objectUrls) URL.revokeObjectURL(url);
      objectUrls.length = 0;
      // The module cache outlives the drawer on purpose: reopening the same
      // picture must cost zero bytes. Only this drawer's own URL dies here.
    },
  });

  if (isPhoto) {
    body.addEventListener('pointerdown', (event) => {
      if (event.button && event.button !== 0) return;
      if (zoom.zoomed || !event.target.closest?.('.picture-frame') || event.target.closest?.('button,a')) {
        tapOrigin = null;
        return;
      }
      tapOrigin = { x: event.clientX, y: event.clientY };
    });
    body.addEventListener('pointerup', (event) => {
      if (!tapOrigin) return;
      const dx = event.clientX - tapOrigin.x;
      const dy = event.clientY - tapOrigin.y;
      tapOrigin = null;
      if (dx * dx + dy * dy > 36 || zoom.zoomed) return;
      if (tapTimer) clearTimeout(tapTimer);
      tapTimer = setTimeout(() => {
        tapTimer = 0;
        if (!disposed && !zoom.zoomed) setChromeHidden(!chromeHidden);
      }, 230);
    });
    body.addEventListener('dblclick', () => {
      if (tapTimer) { clearTimeout(tapTimer); tapTimer = 0; }
      tapOrigin = null;
    });
  }

  // Arrow keys belong to the picture, not to the scroll container. The listener
  // lives on the panel because the focus trap keeps focus inside it.
  handle.el.addEventListener('keydown', (event) => {
    if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey
      || event.target.closest?.('input,textarea,select,video,audio,[contenteditable="true"]')) return;
    if (zoomable && isGalleryImage(current)) {
      if (event.key === '+' || event.key === '=') { event.preventDefault(); setChromeHidden(false); zoom.zoomIn(); return; }
      if (event.key === '-' || event.key === '_') { event.preventDefault(); setChromeHidden(false); zoom.zoomOut(); return; }
      if (event.key === '0') { event.preventDefault(); setChromeHidden(false); zoom.reset(); return; }
    }
    if (!hasCounter() || !isGalleryImage(current)) return;
    const delta = arrowDelta(event.key) || jumpDelta(event.key, index, list.length);
    if (!delta) return;
    event.preventDefault();
    setChromeHidden(false);
    step(delta);
  });
  // A zoomed picture owns the horizontal gesture: one finger pans the enlarged
  // photo, so the gallery swipe must stay off for as long as the multiplier is
  // above fit. Resetting restores normal paging (see the is-zoomed gate).
  swipe = attachGallerySwipe(body, {
    enabled: () => !disposed && hasCounter() && isGalleryImage(current) && !zoom.zoomed,
    onStep: step,
  });

  function onFileChanged(updated) {
    // The editor can remain open after this read-only preview was dismissed.
    // Only the preview's repaint is tied to its lifetime, not list refresh.
    if (!disposed) {
      if (updated) Object.assign(current, updated);
      paint();
    }
    return opts.onChanged?.(updated);
  }

  async function openPdfInNewTab() {
    if (disposed || current.kind !== 'file') return;
    // A standalone tab gets its own current authorization and expiry window.
    // An inline ticket or one used by a previous tab may already be expired.
    const fileId = current.id;
    const revision = paintRevision;
    if (pendingPdfTicket && pendingPdfTicket.revision === revision) return;
    if (pendingPdfTicket) pendingPdfTicket.controller.abort();
    const tab = window.open('about:blank', '_blank');
    if (tab) tab.opener = null;
    const controller = new AbortController();
    const tracked = track(controller, -1);
    const pending = { controller, revision };
    pendingPdfTicket = pending;
    const isCurrent = () => !disposed && revision === paintRevision
      && current.id === fileId && pendingPdfTicket === pending;
    try {
      const payload = await request(PDF_PREVIEW_TICKET_URL, {
        method: 'POST',
        body: { id: fileId },
        signal: controller.signal,
      });
      const ticket = payload && payload.ticket;
      if (!ticket) throw new Error('服务器未返回预览地址。');
      if (!isCurrent()) {
        if (tab && !tab.closed) tab.close();
        return;
      }
      const url = PDF_PREVIEW_TICKET_URL + '?t=' + encodeURIComponent(ticket);
      if (tab && !tab.closed) tab.location.replace(url);
      else window.open(url, '_blank', 'noopener,noreferrer');
    } catch (error) {
      if (tab && !tab.closed) tab.close();
      if (isCurrent()) toast((error && error.message) || '无法在新标签页打开 PDF。', { type: 'error' });
    } finally {
      untrack(tracked);
      if (pendingPdfTicket === pending) pendingPdfTicket = null;
    }
  }

  async function copyLoadedText() {
    if (disposed || loadedText === null) return;
    const text = loadedText;
    const truncated = loadedTextTruncated;
    try {
      if (!navigator.clipboard || typeof navigator.clipboard.writeText !== 'function') {
        throw new Error('当前环境不支持剪贴板写入。');
      }
      await navigator.clipboard.writeText(text);
      toast(truncated ? '已复制当前预览文本（前 2 MiB）' : '已复制文件内容', { type: 'success', timeout: 1800 });
    } catch (error) {
      toast((error && error.message) || '复制失败。', { type: 'error' });
    }
  }

  function formatFileMeta(nodeRef, dims) {
    if (!nodeRef || nodeRef.kind === 'folder') return '';
    const parts = [];
    if (dims && dims.width > 0 && dims.height > 0) parts.push(dims.width + ' × ' + dims.height);
    const k = fileKind(nodeRef.mime, nodeRef.name);
    if (k === 'pdf') parts.push('PDF');
    else if (k === 'code') {
      const lang = languageOf(nodeRef.name);
      if (lang) parts.push(lang.toUpperCase());
    } else if (k === 'markdown') {
      parts.push('Markdown');
    }
    if (Number.isFinite(Number(nodeRef.size)) && Number(nodeRef.size) >= 0) parts.push(bytes(nodeRef.size));
    return parts.join(' · ');
  }

  /** True when the drawer has something to count: more than one picture, or a
      page still behind the rows already loaded. */
  function hasCounter() {
    return list.length > 1 || more;
  }

  /**
   * Moves the drawer to another picture; the chrome and the body follow.
   *
   * A → at the end of the loaded rows is no longer a dead stop when the folder
   * has another page: the loaded rows are only page one (000.png … 099.png),
   * and the pictures after them live behind loadMoreNodes()/loadMoreSearch().
   * Asking for that page on demand — rather than fetching the whole directory
   * when the drawer opens — is what keeps a 5000-photo folder a 100-row read.
   */
  function step(delta) {
    if (disposed) return;
    setChromeHidden(false);
    const next = stepIndex(index, delta, list.length);
    if (next < 0) return;
    if (next === index) {
      // Clamped at an end. Only forward, and only while a page may still
      // exist, is that an invitation to load the next one.
      if (delta > 0 && more) requestMore();
      return;
    }
    move(delta);
  }

  /** Paints the neighbour `delta` steps away, when there is one. */
  function move(delta) {
    setChromeHidden(false);
    const next = stepIndex(index, delta, list.length);
    if (next < 0 || next === index) { paintChrome(); return; }
    index = next;
    current = list[index];
    cancelPrefetch(cancelDirection(delta));
    paint();
  }

  /**
   * Appends the next page behind the loaded rows, then continues the walk.
   *
   * Pages are fetched one at a time, in series, and a page with no picture in it
   * (a page of text files) is not a dead end: the walk asks for the page after
   * it, so one press still reaches the next picture (…, 200.png). The single
   * `loadingMore` lock spans the whole walk: pressing → five times on a slow
   * connection is five keydowns but one walk, and the button stays where it is
   * (and any failure leaves the current picture painted) so the press can simply
   * be repeated. The walk stops when it found its picture, when the source is no
   * longer the current route, when the drawer closed, when there is no more, or
   * when a round did not move the source's cursor (a failure, or a fetch the
   * list already had in flight) — it never re-requests rows already loaded.
   * The page is appended to the same store the list renders from, so the new
   * rows arrive in the view's own sort order instead of arrival order.
   */
  async function requestMore() {
    if (disposed || loadingMore) return;
    // The picture the user is looking at when they ask. A page that lands after
    // they stepped back must grow the list, never pull them forward again.
    const anchor = current.id;
    loadingMore = true;
    paintChrome();
    // The cursor the request in flight was for; null until one is made.
    let asked = null;
    let found = false;
    try {
      // Pages are fetched one at a time, in series, inside this single lock: a
      // page of text files (…) carries no picture, so the walk has to ask for
      // the page after it, and everything it learns comes from re-reading the
      // source rather than from what the previous page returned.
      for (;;) {
        // Re-read before asking: the page may already have arrived (the list's own
        // "继续加载", or a press that finished after this one was queued), and
        // fetching a page that is on screen would double it.
        const source = readSource();
        if (!source) { more = false; break; }
        if (adopt(source)) { found = true; break; }
        if (!source.hasMore || !source.loadMore) { more = false; break; }
        // Already asked for this page and the cursor has not moved past it: the
        // request failed, or the list's own fetch owns it. Asking again would
        // spin on the same page until the user noticed.
        if (asked !== null && source.offset === asked) break;
        asked = source.offset;
        try {
          await source.loadMore();
        } catch {
          // The failure is the caller's to report (app.js toasts it); the viewer
          // only has to stay exactly where it is, with a working retry.
        }
        // A drawer closed (or a picture re-painted) while the page was in flight
        // must not jump: the user is no longer looking at the place they asked from.
        if (disposed) return;
        const after = readSource();
        if (!after) { more = false; break; }
        if (adopt(after)) { found = true; break; }
        // The source is the only authority on "is there another page": a page that
        // held no picture at all still advances this, and the last page clears it so
        // → becomes a real, disabled end again.
        more = after.hasMore;
        if (after.offset === asked) break;
        if (!after.hasMore) break;
      }
    } finally {
      loadingMore = false;
    }
    if (disposed) return;
    // Only the press that is still on the same picture may advance it; a page
    // that arrived after the user stepped back just widens the arrows.
    if (found && current.id === anchor) { move(1); return; }
    paintChrome();
  }

  /**
   * Takes the source's rows into the gallery when it brought pictures.
   *
   * Returns true when the walk grew. It never shrinks the list: a row deleted
   * from another tab must not pull the picture on screen out from under the
   * user, and a page that contained only text files leaves the index where it
   * was and keeps `more` for the page after it.
   */
  function adopt(source) {
    const rebuilt = galleryOf(node, source.nodes);
    if (!rebuilt.length || rebuilt.length <= list.length) return false;
    const at = indexOfId(rebuilt, current.id);
    if (at < 0) return false;
    list = rebuilt;
    index = at;
    more = source.hasMore;
    return true;
  }

  /**
   * Aborts the prefetches a move has just made pointless.
   *
   * Each request remembers which side it was warming; "behind" is everything at
   * or before the old index, "ahead" everything after it. On a fast connection
   * this never fires; on a slow one it is the difference between one download
   * and four for the same picture.
   */
  function cancelPrefetch(side) {
    if (side === 'all') {
      for (const entry of inflight) entry.controller.abort();
      inflight.clear();
      return;
    }
    for (const entry of Array.from(inflight)) {
      const behind = entry.targetIndex <= index;
      if ((side === 'behind' && behind) || (side === 'ahead' && !behind)) {
        entry.controller.abort();
        inflight.delete(entry);
      }
    }
  }

  /** Repaints the header, the lock banner and the body for `current`. */
  function paint() {
    paintChrome();
    paintBody();
  }

  /**
   * The header and the navigation state.
   *
   * Split from paint() because a page load changes what "next" means — one more
   * picture exists, or the folder turned out to have no second page — without
   * changing the picture on screen. Repainting the body for that would throw
   * away the decoded frame and show a spinner, i.e. punish the user for the
   * page arriving.
   */
  function paintChrome() {
    if (disposed) return;
    const nameEl = titleEl();
    if (nameEl) nameEl.textContent = current.name;
    // A source that answers null has lost its route (the drawer outlived a
    // navigation): there is no page to ask for any more, so the boundary is a
    // real one again and the counter stops claiming more.
    if (more && typeof opts.gallery === 'function' && !readSource()) more = false;
    const shown = hasCounter();
    const counter = subEl();
    // `more` makes the total a floor: "100 / 100+" while page two exists.
    if (counter) counter.textContent = shown ? positionLabel(index, list.length, { more }) : '';
    const atStart = index <= 0;
    const atEnd = index >= list.length - 1;
    nav.hidden = !shown;
    // NOT the `disabled` attribute: a disabled button cannot hold focus, so
    // the moment the last picture was reached the focused element fell back
    // to <body> and every further key press went nowhere — the drawer stopped
    // responding exactly when the user was still pressing → to see if it would
    // wrap. aria-disabled keeps the control focusable and announced as
    // unavailable; stepIndex() already clamps, so the click is a no-op.
    //
    // The end of the loaded rows is only a real end when the folder has no
    // further page: an unbounded directory page (000.png … 099.png followed by
    // 100.txt, 101.png, …) used to disable → on the 100th row even though 101
    // was one request away.
    const atRealEnd = atEnd && !more;
    prevBtn.setAttribute('aria-disabled', atStart ? 'true' : 'false');
    nextBtn.setAttribute('aria-disabled', atRealEnd ? 'true' : 'false');
    prevBtn.classList.toggle('is-disabled', atStart);
    nextBtn.classList.toggle('is-disabled', atRealEnd);
    // A load in flight is announced on the control that asked for it, not with
    // a second spinner over the picture the user is looking at. It stays
    // focusable and clickable: the request guard, not a dead button, is what
    // makes a repeated press cheap.
    if (atEnd && more && loadingMore) nextBtn.setAttribute('aria-busy', 'true');
    else nextBtn.removeAttribute('aria-busy');
    // A live region, not the title: the drawer is a layer over the page, and
    // the page's <title> still describes the folder. "共 100 张以上" while a
    // page is still unloaded: an exact total would be an invented one.
    const spoken = handle.el.querySelector('.preview-announce');
    if (spoken) {
      const total = more ? '共 ' + list.length + ' 张以上' : '共 ' + list.length + ' 张';
      spoken.textContent = isGalleryImage(current)
        ? '第 ' + (index + 1) + ' 张，' + total + '：' + current.name
        : '预览：' + current.name;
    }
    const hasHistory = current.kind === 'file' && (current.version || 1) > 1;
    if (hasHistory) historyBtn.removeAttribute('hidden');
    else historyBtn.setAttribute('hidden', 'hidden');
    editBtn.hidden = !canEditText(current);
    const currentKind = current.kind === 'folder' ? 'folder' : fileKind(current.mime, current.name);
    openTabBtn.hidden = currentKind !== 'pdf';
    const isText = current.kind === 'file' && isTextLike(current.mime, current.name);
    updateCopyTextButton(isText);
    const metaText = formatFileMeta(current, imageMeta);
    fileMetaEl.textContent = metaText;
    fileMetaEl.hidden = !metaText;
    const gallery = shown && isGalleryImage(current);
    body.classList.toggle('is-gallery', gallery);
    gestureHint.hidden = !gallery;
    stagePrevBtn.hidden = !gallery || atStart;
    stageNextBtn.hidden = !gallery || atRealEnd;
  }

  function paintBody() {
    setChromeHidden(false);
    const revision = ++paintRevision;
    if (pendingPdfTicket && pendingPdfTicket.revision !== revision) {
      pendingPdfTicket.controller.abort();
    }
    const gone = () => disposed || revision !== paintRevision;
    // The outgoing frame's upgrade dies with the frame: its own gone() check
    // then discards and closes any detail decode that still lands.
    detailUpgrade = null;
    loadedText = null;
    loadedTextTruncated = false;
    updateCopyTextButton(current.kind === 'file' && isTextLike(current.mime, current.name));
    imageMeta = null;
    swipe?.cancel();
    // A new picture starts fitted: 300% of the previous photo is meaningless
    // here, and the controls must disappear while the next one loads.
    zoom.detach();
    zoomable = false;
    zoomBar.setAttribute('hidden', 'hidden');
    stageEl.classList.remove('is-zoomed');
    body.classList.remove('centered', 'is-zoomed', 'is-video', 'is-audio');
    body.style.padding = '';
    // Derived per node, not once at open: the layout class is fixed at open
    // time, but the body is painted from whatever `current` is now, so a step
    // to a neighbour still picks the renderer that neighbour needs.
    const kind = current.kind === 'folder' ? 'folder' : fileKind(current.mime, current.name);

    if (current.kind === 'folder') {
      body.classList.add('centered');
      mount(body, folderPreview(current, opts));
      return;
    }
    if (kind === 'image' && current.size > IMAGE_PREVIEW_LIMIT) {
      body.classList.add('centered');
      mount(body, notice('图片过大，未在页面内渲染。', '使用下方"下载"按钮查看原图。', 'file-image'));
      return;
    }
    if (kind === 'image') {
      loadImage(current, body, {
        disposed: gone,
        objectUrls,
        track,
        untrack,
        // The zoom layer binds to the frame only once a picture is actually
        // painted, so a spinner, an error card or a non-picture never offers
        // controls that cannot work. `detail` carries the Blob and the loader's
        // source for the upgrade, and is absent for an animation or a failure.
        onFrame: (frame, detail) => {
          if (!frame) { zoomable = false; zoom.detach(); return; }
          zoomable = true;
          zoom.attach(frame);
          // The one upgrade for this frame: it reuses the fitted pixels already
          // in this canvas and holds no network of its own.
          const canvas = frame.querySelector ? frame.querySelector('.picture-canvas') : null;
          const img = frame.querySelector ? frame.querySelector('.preview-media') : null;
          if (detail && detail.source && detail.source.naturalWidth > 0 && detail.source.naturalHeight > 0) {
            imageMeta = { width: detail.source.naturalWidth, height: detail.source.naturalHeight };
            const metaText = formatFileMeta(current, imageMeta);
            fileMetaEl.textContent = metaText;
            fileMetaEl.hidden = !metaText;
          } else if (img && img.naturalWidth > 0 && img.naturalHeight > 0) {
            imageMeta = { width: img.naturalWidth, height: img.naturalHeight };
            const metaText = formatFileMeta(current, imageMeta);
            fileMetaEl.textContent = metaText;
            fileMetaEl.hidden = !metaText;
          }
          const blob = detail && detail.blob ? detail.blob : null;
          const source = detail ? detail.source : null;
          if (canvas && blob && source) {
            const baseWidth = Number(canvas.getAttribute('width')) || canvas.width || 0;
            const baseHeight = Number(canvas.getAttribute('height')) || canvas.height || 0;
            detailUpgrade = createDetailUpgrade({
              canvas, blob, source, baseWidth, baseHeight, gone,
            });
          } else {
            detailUpgrade = null;
          }
        },
      });
      prefetchNeighbours();
      return;
    }
    if (kind === 'audio' || kind === 'video') {
      body.classList.add(kind === 'video' ? 'is-video' : 'is-audio');
      loadMedia(current, kind, body, objectUrl, gone, { track, untrack });
      return;
    }
    if (kind === 'pdf') {
      body.style.padding = '0';
      loadPdf(current, body, objectUrl, gone, {
        track,
        untrack,
        // Only the notice asks for this: a PNG/JPEG is never downloaded, but a
        // browser without a PDF reader must still offer the reader's one exit.
        onDownload: () => { if (opts.onDownload) opts.onDownload(current); },
      });
      return;
    }
    if (isTextLike(current.mime, current.name)) {
      loadText(current, body, kind === 'markdown' || isMarkdown(current.mime, current.name), gone, {
        track,
        untrack,
        onText: (value, { truncated }) => {
          if (gone()) return;
          loadedText = value;
          loadedTextTruncated = truncated;
          updateCopyTextButton(true);
        },
      });
      return;
    }
    body.classList.add('centered');
    if (isOfficeKind(kind)) {
      body.classList.remove('centered');
      loadOfficePreview({ host: body, node: current, request, disposed: gone });
      return;
    }
    mount(body, notice('此格式暂不支持在线预览。', '下载后使用本地应用打开。', kindIcon(kind, current.name)));
  }

  function updateCopyTextButton(isText) {
    const available = loadedText !== null;
    copyTextBtn.hidden = !isText;
    copyTextBtn.setAttribute('aria-disabled', available ? 'false' : 'true');
    copyTextBtn.classList.toggle('is-disabled', !available);
    copyTextLabel.textContent = loadedTextTruncated ? '复制预览文本' : '复制文本';
    copyTextBtn.setAttribute('aria-label', loadedTextTruncated
      ? '复制已载入的预览文本，文件其余部分未载入'
      : '复制文本');
  }

  /**
   * Warms the pictures the user is about to ask for.
   *
   * Only the neighbours the policy allows (gallery.js decides distance and
   * size), never the one on screen, never one already in the cache. Every
   * request carries an AbortController so leaving the drawer or arrowing past
   * them does not leave a 30 MB download running for nothing.
   */
  function prefetchNeighbours() {
    const box = pictureBox(body);
    for (const { node: neighbour } of prefetchWindow(list, index)) {
      const key = pictureKey(neighbour);
      if (!key || imageCache.has(key)) continue;
      if (neighbour.kind !== 'file' || !neighbour.id) continue;
      // Warming an animation would decode frame one and cache a still of it.
      if (isAnimated(neighbour.mime)) continue;
      const controller = new AbortController();
      const tracked = track(controller, list.indexOf(neighbour));
      loadPicture(neighbour, {
        boxWidth: box.width,
        boxHeight: box.height,
        dpr: window.devicePixelRatio || 1,
        signal: controller.signal,
      })
        .then(({ bitmap, blob, source }) => {
          untrack(tracked);
          if (!bitmap) return;
          // A neighbour that arrived after the drawer closed, or after the user
          // moved past it, must not sit in memory; close it and move on.
          if (disposed) { disposeBitmap(bitmap); return; }
          if (imageCache.has(key)) { disposeBitmap(bitmap); return; }
          // No detail decode from a prefetch: only the fitted bitmap and its
          // bytes are kept, exactly what a paint needs.
          const result = storeBitmap(neighbour, { bitmap, blob: blob || null, source });
          // Too large for an entry: the cache refused it, so this warm is not
          // a hit and the bitmap is ours to close.
          if (!result.stored) disposeBitmap(bitmap);
        })
        .catch(() => { untrack(tracked); });
    }
  }

  const objectUrl = (blob) => {
    const url = URL.createObjectURL(blob);
    objectUrls.push(url);
    return url;
  };

  paint();
  return handle;
}

/** The picture list for this drawer; a non-picture gets a list of one. */
function galleryOf(node, gallery) {
  const provided = Array.isArray(gallery) ? galleryFor(gallery) : [];
  if (!isGalleryImage(node)) return [node];
  const list = provided.length ? provided : [node];
  if (indexOfId(list, node.id) >= 0) return list;
  return [node].concat(list);
}


function notice(title, hint, iconName) {
  return h('div', { class: 'empty' },
    raw(icon(iconName || 'file', 30)),
    h('b', { text: title }),
    h('p', { text: hint }),
  );
}

/**
 * The PDF drawer's failure surface, with the caller's own download action.
 *
 * A reader that cannot be shown is still a file that can be saved, so the
 * notice offers the same `opts.onDownload/current` the footer already uses —
 * no second download path, and no silent dead end when the reply is 415, a
 * broken stream, or a browser that has no PDF viewer at all.
 */
function pdfNotice(title, hint, onDownload) {
  const root = notice(title, hint, 'file-pdf');
  if (typeof onDownload !== 'function') return root;
  root.appendChild(h('div', { class: 'stack', style: { gap: '8px', alignItems: 'center', marginTop: '4px' } },
    h('button', {
      class: 'btn btn-primary', attrs: { type: 'button' },
      on: { click: onDownload },
    }, raw(icon('download', 14)), '下载 PDF'),
  ));
  return root;
}

/**
 * Paints one picture into the drawer.
 *
 * Four things happen, in this order, and the order is the point:
 *
 *  1. a cached record (fitted bitmap + its Blob) is painted on the same tick —
 *     no network, no decode, so arrowing back to a picture already seen never
 *     shows a spinner;
 *  2. otherwise the 96px list thumbnail (already fetched for the row) is
 *     stretched as a blurred backdrop, so the frame is never an empty hole;
 *  3. the picture is fetched from the immutable thumbnail route and decoded
 *     straight to the drawer's box, never to its native size — the full-detail
 *     decode belongs to the zoom upgrade, not to opening the drawer;
 *  4. the bitmap fades in over the backdrop. A failure falls back to an <img>
 *     over the object URL rather than an error card.
 */
async function loadImage(node, body, context) {
  // `disposed` arrives as a getter: the drawer can close while this await is in
  // flight, and a captured boolean would always read "not closed".
  const gone = () => (typeof context.disposed === 'function' ? context.disposed() : !!context.disposed);
  const { objectUrls } = context;
  // Every successful paint reports its frame so the zoom controls can bind to
  // the element that is actually on screen, and — for a bitmap paint — the Blob
  // and source the zoom upgrade will need. A failure reports null and the
  // controls stay hidden. Never announced for a stale revision.
  const painted = (frame, detail) => {
    if (gone()) return;
    if (typeof context.onFrame === 'function') context.onFrame(frame, detail);
  };

  // An animated picture must NOT go through createImageBitmap(): a bitmap is a
  // single frame, so a GIF, an APNG or an animated WebP would be drawn once and
  // sit there frozen while the timeline it carries is thrown away. These four
  // formats have been natively decoded by every engine for years, so the
  // browser's own <img> is both correct and cheaper — no decode on our side.
  if (isAnimated(node.mime)) {
    const controller = new AbortController();
    const tracked = context.track(controller, -1);
    try {
      const blob = await fetchBlob(imageRequestUrl(node), { signal: controller.signal });
      context.untrack(tracked);
      if (gone() || controller.signal.aborted) return;
      // No cache entry: a Blob held for an animation would pin the whole file,
      // and re-fetching a GIF is answered by the HTTP cache anyway.
      const frame = legacyImage(node, blob, objectUrls);
      mount(body, frame);
      painted(frame);
    } catch (error) {
      context.untrack(tracked);
      if (error && error.name === 'AbortError') return;
      if (gone()) return;
      mount(body, notice('无法载入图片。', (error && error.message) || '请重试。', 'file-image'));
      painted(null);
    }
    return;
  }

  const cached = imageCache.get(pictureKey(node));
  if (cached && cached.bitmap) {
    const frame = pictureFrame(node, cached.bitmap);
    mount(body, frame);
    // The retained Blob and source are what make the zoom upgrade possible
    // without a second request; the fitted pixels come from the cached bitmap.
    painted(frame, { blob: cached.blob || null, source: cached.source });
    return;
  }

  const controller = new AbortController();
  // -1: the picture on screen is never cancelled by a direction, only by close.
  const tracked = context.track(controller, -1);
  const backdrop = blurredBackdrop(node);
  // The spinner is delayed by CSS, not by a timer: a picture that arrives in
  // 80ms must never flash a loading state, and a delayed animation is cheaper
  // than keeping a timeout in step with the network.
  mount(body, h('div', { class: 'picture-frame' },
    backdrop,
    h('span', { class: 'spinner picture-spinner' }),
  ));

  try {
    const box = pictureBox(body);
    const { bitmap, blob, source } = await loadPicture(node, {
      boxWidth: box.width,
      boxHeight: box.height,
      dpr: window.devicePixelRatio || 1,
      signal: controller.signal,
    });
    context.untrack(tracked);
    if (gone() || controller.signal.aborted) {
      disposeBitmap(bitmap);
      return;
    }
    if (bitmap) {
      const result = storeBitmap(node, { bitmap, blob: blob || null, source });
      const frame = pictureFrame(node, bitmap);
      mount(body, frame);
      painted(frame, { blob: blob || null, source });
      // A picture too large for an entry still paints its fitted frame; the
      // rejected bitmap is closed AFTER the paint (the canvas owns its own
      // pixels by then), while its Blob and source go to the upgrade so one
      // zoom is not left with a fit-only image.
      if (!result.stored) disposeBitmap(bitmap);
      return;
    }
    // No createImageBitmap (or an undecodable format): the bytes are still here.
    const frame = legacyImage(node, blob, objectUrls);
    mount(body, frame);
    painted(frame);
  } catch (error) {
    context.untrack(tracked);
    if (error && error.name === 'AbortError') return;
    if (gone()) return;
    mount(body, notice('无法载入图片。', (error && error.message) || '请重试。', 'file-image'));
    painted(null);
  }
}

/** The frame a bitmap is painted into; the canvas keeps the aspect ratio. */
function pictureFrame(node, bitmap) {
  const width = bitmap.width || 1;
  const height = bitmap.height || 1;
  const canvas = h('canvas', {
    class: 'picture-canvas',
    // The intrinsic size is the decoded size, so CSS can letterbox it with
    // object-fit and the layout never jumps when a neighbour is taller.
    attrs: { width: String(width), height: String(height), role: 'img', 'aria-label': node.name },
  });
  const context = canvas.getContext('2d');
  if (context) {
    context.imageSmoothingQuality = 'high';
    context.drawImage(bitmap, 0, 0, width, height);
  }
  return h('div', { class: 'picture-frame' }, canvas);
}

/**
 * One picture's detail upgrade, created per frame and used at most once.
 *
 * The viewer always paints the fast path first (a bitmap decoded to the
 * drawer's fit box), because opening a folder must not wait for full-resolution
 * decodes. When the user deliberately zooms past 1.5× the fitted pixels stop
 * being enough, so the same Blob — already in memory from the paint, never a
 * second request — is decoded at its true detail and drawn into the SAME
 * `.picture-canvas` backing store. The canvas's CSS box is pinned to the fitted
 * size first, so swapping the backing pixels keeps the displayed box and the
 * zoom transform exactly where they were: this is a resolution upgrade, not a
 * layout change, and it adds no control the user has to press.
 *
 * Returns a function; the caller (the zoom onChange) invokes it. Everything it
 * needs is captured once:
 *   - `started` guards one decode per view, so a wheel's dozens of changes and
 *     a zoom-out/zoom-in cycle still cost one bitmap;
 *   - `gone()` is the painter's revision check: a frame that the gallery or the
 *     close button already replaced must not be repainted, and a detail bitmap
 *     that lands after that is closed in `finally` either way;
 *   - a failed decode is swallowed: the fitted paint is already on screen and
 *     must stay exactly as it is.
 */
function createDetailUpgrade(options) {
  const { canvas, blob, source, baseWidth, baseHeight, gone } = options;
  let started = false;
  return function upgrade() {
    if (started) return;
    if (!canvas || !blob || !source) return;
    if (typeof decodePictureDetail !== 'function') return;
    const width = Number(baseWidth) > 0 ? Number(baseWidth) : 0;
    const height = Number(baseHeight) > 0 ? Number(baseHeight) : 0;
    if (!width || !height) return;
    started = true;
    let detail = null;
    let pending;
    try {
      pending = decodePictureDetail(blob, source, width, height);
    } catch {
      // A decode that cannot even start is the same as a failed one.
      return;
    }
    Promise.resolve(pending)
      .then((bitmap) => {
        detail = bitmap || null;
        if (!detail) return;
        // The revision is re-read HERE, after the await: the drawer may have
        // closed, or the gallery may have moved on, while the decode ran.
        if (gone()) return;
        const context = canvas.getContext('2d');
        if (!context) return;
        // Snapshot the fitted paint BEFORE the backing store or the CSS box
        // changes: assigning width/height clears the pixels, so without this
        // copy a failed drawImage would leave a transparent canvas where the
        // fit used to be. Only a decoded detail bitmap reaches here, and the
        // frame was just proven current, so the copy is never wasted work.
        const fitMaxWidth = canvas.style.maxWidth;
        const fitMaxHeight = canvas.style.maxHeight;
        let fittedPixels = null;
        try {
          fittedPixels = context.getImageData(0, 0, width, height);
        } catch {
          // A readback that fails (a tainted canvas) cannot be undone, so the
          // fitted canvas is left exactly as it is rather than cleared for a
          // swap that could not be rolled back.
          return;
        }
        // Pin the displayed box to the fitted size BEFORE the backing store
        // changes. width/height stay `auto` in CSS, so the aspect ratio is
        // preserved by the attributes themselves on narrow and short windows
        // alike; only the CSS max box is capped by the fit dimensions.
        canvas.style.maxWidth = 'min(100%, ' + width + 'px)';
        canvas.style.maxHeight = 'min(100%, ' + height + 'px)';
        try {
          canvas.width = detail.width || width;
          canvas.height = detail.height || height;
          context.imageSmoothingQuality = 'high';
          context.drawImage(detail, 0, 0, canvas.width, canvas.height);
          // The swap landed: the backup is no longer needed.
          fittedPixels = null;
        } catch {
          // Roll the update back as one transaction: the fitted backing size,
          // the original inline caps and the fitted pixels, in that order.
          // The zoom transform and pan are CSS on the frame, untouched here,
          // and detail is still closed by `finally`.
          canvas.style.maxWidth = fitMaxWidth;
          canvas.style.maxHeight = fitMaxHeight;
          canvas.width = width;
          canvas.height = height;
          try {
            context.putImageData(fittedPixels, 0, 0);
          } catch {
            // Nothing better remains; the fitted box and caps are restored.
          }
          fittedPixels = null;
        }
      })
      .catch(() => {
        // Ignore a failed detail decode: the fitted canvas is the paint.
      })
      .finally(() => {
        // Closed even when obsolete, and never cached: a high-detail bitmap
        // must not join the fit-sized cache (its bytes would dwarf an entry).
        if (detail && typeof detail.close === 'function') detail.close();
      });
  };
}

/** The drawer's usable picture box, in CSS pixels. */
function pictureBox(body) {
  const rect = body.getBoundingClientRect ? body.getBoundingClientRect() : { width: 0, height: 0 };
  return { width: rect.width || 0, height: rect.height || 0 };
}

/**
 * The 96px list thumbnail, blown up and blurred.
 *
 * It is already in the row cache, so it costs no request; it is only there to
 * give the eye the right colours while the real picture decodes, which is the
 * job Immich's thumbhash does when it has one.
 */
function blurredBackdrop(node) {
  const thumb = thumbUrlFor(node);
  if (!thumb) return null;
  return h('img', {
    class: 'picture-backdrop',
    attrs: { alt: '', 'aria-hidden': 'true', src: thumb },
  });
}

/** The row thumbnail's object URL, when the list has already fetched it. */
function thumbUrlFor(node) {
  return peekThumbUrl(node);
}

/** Last-resort paint: the raw bytes in an <img>, no bitmap, no resize. */
function legacyImage(node, blob, objectUrls) {
  const url = URL.createObjectURL(blob);
  objectUrls.push(url);
  return h('div', { class: 'picture-frame' },
    h('img', { class: 'preview-media', attrs: { alt: node.name, src: url } }),
  );
}

/**
 * Paints a PDF, buffering it only when that is affordable.
 *
 * There are two ways to show one, and the size decides which:
 *
 *  - Up to PDF_PREVIEW_LIMIT the bytes are fetched as a Blob through
 *    `fetchBlob(maxBytes)`, which reports how much really arrived. The drawer
 *    keeps its measured progress bar, and the Blob's object URL goes straight
 *    into the same reader iframe as before. This is also the path taken when
 *    the size is unknown, so a server or row that never reported one behaves
 *    exactly as it used to — until the cap proves otherwise.
 *
 *  - Over the cap (a known large row, or a DOWNLOAD_TOO_LARGE answer after the
 *    fetch started, including the non-streaming fallback inside fetchBlob) the
 *    drawer stops trying to hold the document at all. It mints a short-lived,
 *    same-origin preview ticket and hands the browser's reader that URL. The
 *    reader then fetches the document itself: the reader can use byte ranges
 *    when supported, and the drawer does not buffer a Blob. The reader may
 *    still fetch the whole PDF before painting, so what happens next depends on
 *    the browser's PDF viewer. Nothing here should be read as "the file is
 *    rendered": on this path the drawer has handed the document over, and the
 *    iframe's load event only says the reader took control, never that the
 *    transfer finished.
 *
 * A browser with no PDF viewer (`navigator.pdfViewerEnabled === false`) is told
 * about honestly. Handing it either URL would open an empty frame or make the
 * browser spontaneously download the file, so neither is fetched or mounted:
 * the drawer shows a notice and, when the caller wired one, a download action.
 * `undefined` means an older browser that never implemented the flag; that one
 * keeps the normal paths, since it may well have a viewer.
 *
 * Cancellation is the drawer's, not this function's: the controller is tracked
 * with the same lifecycle as every other request (aborted by close), and a
 * response — or a minted ticket — that lands after a close or after the body
 * moved on is dropped before any DOM is swapped, any object URL is created, or
 * any iframe is mounted.
 */
async function loadPdf(node, body, objectUrl, disposed, requests) {
  // A browser that cannot paint a PDF must not be handed one. Checked before
  // any request: `src`-ing a PDF at a viewer-less browser is exactly what opens
  // the blank frame or fires the download this path exists to avoid. The flag is
  // `undefined` in browsers that never implemented it, and those keep the normal
  // paths below — absence is not a "no".
  if (typeof navigator !== 'undefined' && navigator.pdfViewerEnabled === false) {
    body.replaceChildren(pdfNotice(
      '此浏览器无法在页面内显示 PDF。',
      '你仍可以下载后使用本地阅读器打开，页面内不再尝试加载它。',
      typeof requests.onDownload === 'function' ? () => { if (!disposed()) requests.onDownload(); } : null,
    ));
    return;
  }

  // A known size over the cap never starts a buffered read at all: the ticket
  // path can stream it now, and pulling the bytes in only to fail would be a
  // wasted download for a reader that already knows the size.
  const size = Number(node.size);
  if (Number.isFinite(size) && size > PDF_PREVIEW_LIMIT) {
    await loadPdfStreamed(node, body, disposed, requests);
    return;
  }

  const controller = new AbortController();
  const tracked = requests.track(controller, -1);
  const progress = createPreviewProgress({ title: '正在载入 PDF…' });
  body.replaceChildren(progress.el);
  try {
    const blob = await fetchBlob(contentUrl(node.id), {
      signal: controller.signal,
      // The cap is enforced on the wire, so a file whose size was never
      // reported, or has changed since the row was read, is stopped as soon as
      // it crosses the limit instead of being buffered to the end.
      maxBytes: PDF_PREVIEW_LIMIT,
      onProgress: (loaded, total) => progress.update(loaded, total),
    });
    progress.stop();
    // A late answer must not paint over the current one, and must not reach
    // URL.createObjectURL(): either would leak a blob for a preview nobody sees.
    if (disposed() || controller.signal.aborted) return;
    const frame = h('iframe', {
      class: 'preview-frame',
      // FitH is a hint to fit the page width and navpanes=0 hides the rail; the
      // reader's own toolbar (zoom, page field, print) is left alone. A viewer
      // that ignores the fragment still loads the same blob.
      attrs: {
        src: objectUrl(new Blob([blob], { type: 'application/pdf' })) + PDF_FIT_FRAGMENT,
        title: 'PDF 预览：' + node.name,
      },
    });
    body.replaceChildren(frame);
  } catch (error) {
    if (disposed() || controller.signal.aborted) return;
    // A size that was unknown (or stale) overran the cap mid-stream. That is
    // not a failure to report: it is the signal to stop buffering and let the
    // browser's reader stream the document instead. The buffered attempt is
    // unbound here; loadPdfStreamed() tracks its own mint.
    if (error && error.code === 'DOWNLOAD_TOO_LARGE') {
      requests.untrack(tracked);
      await loadPdfStreamed(node, body, disposed, requests);
      return;
    }
    body.replaceChildren(pdfNotice('无法载入 PDF。', (error && error.message) || '请重试。',
      typeof requests.onDownload === 'function' ? () => { if (!disposed()) requests.onDownload(); } : null));
  } finally {
    // Unbind on every exit — success, failure, abort — so a finished preview
    // never keeps a controller in the drawer's in-flight set.
    progress.stop();
    requests.untrack(tracked);
  }
}

/**
 * Hands the document to the browser's own reader through a scoped URL.
 *
 * The ticket is minted with the session (a normal authenticated POST) and the
 * URL carries only that ticket, so the iframe needs no bearer header and the
 * document is streamed with Range support instead of being buffered here. The
 * mint is tracked like any other request: closing the drawer aborts it, and a
 * ticket that arrives anyway is dropped without touching the DOM.
 */
async function loadPdfStreamed(node, body, disposed, requests) {
  if (disposed()) return;
  const controller = new AbortController();
  const tracked = requests.track(controller, -1);
  // An honest status, not a percentage: the drawer is not transferring the
  // document and has no bytes to count. The browser's reader owns the actual
  // loading from here on, so nothing here can say "rendered" or "complete".
  body.replaceChildren(h('div', { class: 'preview-progress', attrs: { role: 'status', 'aria-live': 'polite' } },
    h('p', { class: 'preview-progress-title', text: '正在交给浏览器阅读器…' }),
    h('p', { class: 'preview-progress-detail', text: '浏览器阅读器会直接载入这份 PDF。加载进度请以阅读器为准。' }),
  ));
  try {
    const payload = await request(PDF_PREVIEW_TICKET_URL, {
      method: 'POST',
      body: { id: node.id },
      signal: controller.signal,
    });
    const ticket = payload && payload.ticket;
    if (!ticket) throw new Error('服务器未返回预览地址。');
    if (disposed() || controller.signal.aborted) return;
    const ticketUrl = PDF_PREVIEW_TICKET_URL + '?t=' + encodeURIComponent(ticket);
    const frame = h('iframe', {
      class: 'preview-frame',
      attrs: {
        src: ticketUrl + PDF_FIT_FRAGMENT,
        title: 'PDF 预览：' + node.name,
      },
    });
    body.replaceChildren(frame);
  } catch (error) {
    if (disposed() || controller.signal.aborted) return;
    body.replaceChildren(pdfNotice('无法载入 PDF。', (error && error.message) || '请重试。',
      typeof requests.onDownload === 'function' ? () => { if (!disposed()) requests.onDownload(); } : null));
  } finally {
    requests.untrack(tracked);
  }
}

async function loadMedia(node, kind, body, objectUrl, disposed, requests) {
  const controller = new AbortController();
  const tracked = requests.track(controller, -1);
  const progress = createPreviewProgress({ title: '正在载入媒体…' });
  body.replaceChildren(progress.el);

  const mountMedia = (src) => {
    const onError = () => {
      if (!disposed()) body.replaceChildren(notice('无法播放该媒体。', '浏览器可能不支持此编码，可下载后使用本地播放器打开。', 'file-audio'));
    };
    if (kind === 'video') {
      body.replaceChildren(h('video', {
        class: 'preview-media',
        attrs: { controls: 'controls', src, playsinline: 'playsinline', preload: 'metadata' },
        on: { error: onError },
      }));
      return;
    }
    body.replaceChildren(h('div', { class: 'preview-audio-card' },
      h('div', { class: 'preview-audio-art ios-glyph' }, raw(icon('file-audio', 32))),
      h('div', { class: 'preview-audio-meta' },
        h('b', { class: 'preview-audio-title', text: node.name }),
        h('span', { class: 'preview-audio-sub', text: bytes(node.size) }),
      ),
      h('audio', {
        attrs: { controls: 'controls', src, preload: 'metadata' },
        on: { error: onError },
      }),
    ));
  };

  try {
    let streamSrc = null;
    try {
      const payload = await request(MEDIA_PREVIEW_TICKET_URL, {
        method: 'POST',
        body: { id: node.id },
        signal: controller.signal,
      });
      if (payload && payload.ticket) {
        streamSrc = MEDIA_PREVIEW_TICKET_URL + '?t=' + encodeURIComponent(payload.ticket);
      }
    } catch (error) {
      if (error && error.name === 'AbortError') throw error;
      if (!error || (error.status !== 404 && error.status !== 405)) throw error;
    }
    if (disposed() || controller.signal.aborted) return;
    if (streamSrc) {
      progress.stop();
      mountMedia(streamSrc);
      return;
    }
    const blob = await fetchBlob(contentUrl(node.id), {
      signal: controller.signal,
      onProgress: (loaded, total) => progress.update(loaded, total),
    });
    progress.stop();
    if (disposed() || controller.signal.aborted) return;
    mountMedia(objectUrl(blob));
  } catch (error) {
    if (disposed() || controller.signal.aborted) return;
    body.replaceChildren(notice('无法载入媒体。', (error && error.message) || '请重试。', 'file-audio'));
  } finally {
    progress.stop();
    requests.untrack(tracked);
  }
}

/** Escapes a plain suffix so it can sit inside highlighted markup. */
function escapeSuffix(value) {
  return String(value || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

async function loadText(node, body, markdown, disposed, requests) {
  body.classList.remove('centered');
  const status = h('div', { class: 'empty', style: { padding: '32px' } }, h('span', { class: 'spinner' }), h('p', { text: '正在载入文本…' }));
  body.replaceChildren(status);
  // The drawer's own cancellation lifecycle: closing aborts the read, and a
  // response that lands afterwards is dropped before any DOM is swapped.
  const controller = new AbortController();
  const tracked = requests.track(controller, -1);
  try {
    // Only the first 2 MiB are requested and read; the limit lives in api.js so
    // the preview, the request and the truncation note cannot disagree.
    const { text, truncated } = await fetchTextPreview(contentUrl(node.id), { signal: controller.signal });
    if (disposed() || controller.signal.aborted) return;
    if (typeof requests.onText === 'function') requests.onText(text, { truncated });
    if (markdown) {
      const article = h('article', { class: 'preview-md' });
      article.innerHTML = renderMarkdown(text);
      for (const link of article.querySelectorAll('a')) {
        link.setAttribute('target', '_blank');
        link.setAttribute('rel', 'noopener noreferrer');
      }
      body.replaceChildren(truncated
        ? h('div', {}, h('p', { class: 'dialog-note', style: { padding: '10px 18px 0' }, text: '文件较大，仅显示前 2 MiB。' }), article)
        : article);
    } else {
      // Code files get a light token pass; everything else stays a plain <pre>.
      // The highlighter escapes every token, so innerHTML is safe here.
      const language = languageOf(node.name);
      const suffix = truncated ? '\n\n……（已截断，仅显示前 2 MiB）' : '';
      if (language) {
        const pre = h('pre', { class: 'preview-text preview-code' });
        pre.innerHTML = highlight(text, language) + escapeSuffix(suffix);
        body.replaceChildren(pre);
      } else {
        body.replaceChildren(h('pre', { class: 'preview-text', text: text + suffix }));
      }
    }
  } catch (error) {
    if (disposed() || controller.signal.aborted) return;
    body.replaceChildren(notice('无法载入文本。', (error && error.message) || '请重试。', 'file-text'));
  } finally {
    requests.untrack(tracked);
  }
}


/**
 * Version history of one file.
 *
 * Each row can be downloaded (the old bytes, without touching the live file) or
 * restored (which appends a new version, so the restore itself is undoable).
 * Restore asks for confirmation because it is the destructive half.
 */
async function openVersionHistory(node, opts) {
  const body = h('div', { class: 'version-list', attrs: { 'aria-live': 'polite' } });
  const controller = new AbortController();
  const handle = drawer({
    title: '历史版本',
    routeScoped: true,
    onClose: () => controller.abort(),
    sub: node.name,
    width: '480px',
    body,
    footer: [
      h('span', { class: 'push' }),
      h('button', { class: 'btn', attrs: { type: 'button' }, text: '关闭', on: { click: () => handle.close() } }),
    ],
  });
  const sub = handle.el.querySelector('.drawer-head .sub');
  let restoring = false;
  await loadHistory();
  return handle;

  async function loadHistory() {
    if (handle.closed) return false;
    if (sub) sub.textContent = node.name;
    body.replaceChildren(h('div', { class: 'empty', style: { padding: '28px' } },
      h('span', { class: 'spinner' }), h('p', { text: '正在载入历史…' })));

    let payload;
    try {
      payload = await request('/files/' + node.id + '/versions', { signal: controller.signal });
    } catch (error) {
      if (handle.closed) return false;
      body.replaceChildren(h('div', { class: 'empty' },
        raw(icon('clock', 26)),
        h('b', { text: '无法载入历史版本' }),
        h('p', { text: (error && error.message) || '请重试。' }),
      ));
      return false;
    }

    if (handle.closed) return false;
    // Match the version to the history the user is looking at, not stale
    // metadata from the preview or list that opened this drawer.
    const currentVersion = payload?.currentVersion;
    const canRestore = Number.isSafeInteger(currentVersion) && currentVersion > 0;
    if (sub && canRestore) sub.textContent = node.name + ' · 当前 v' + currentVersion;
    const versions = Array.isArray(payload?.versions) ? payload.versions : [];
    body.replaceChildren();
    if (!versions.length) {
      body.replaceChildren(h('div', { class: 'empty' },
        raw(icon('clock', 26)),
        h('b', { text: '还没有历史版本' }),
        h('p', { text: '覆盖同名文件后会在这里留下旧内容。' }),
      ));
      return true;
    }
    if (!canRestore) {
      body.appendChild(h('p', { class: 'dialog-note', text: '无法确认当前版本，暂不能恢复。请重新打开历史版本。' }));
    }

    for (const entry of versions) {
      const row = h('div', { class: 'version-row' },
        h('span', { class: 'version-tag', text: 'v' + entry.version }),
        h('span', { class: 'version-meta' },
          h('b', { text: bytes(entry.size) }),
          h('small', { text: relativeTime(entry.createdAt) }),
        ),
        h('span', { class: 'push' }),
        h('button', {
          class: 'btn btn-sm', attrs: { type: 'button' },
          on: { click: () => downloadVersion(node, entry) },
        }, raw(icon('download', 12)), '下载'),
        h('button', {
          class: 'btn btn-sm', attrs: { type: 'button', disabled: !canRestore },
          on: { click: async () => {
            if (!canRestore || restoring || handle.closed) return;
            restoring = true;
            try {
              await restoreVersion(node, entry, {
                handle, expectedVersion: currentVersion, onChanged: opts?.onChanged, reload: loadHistory,
              });
            } finally {
              restoring = false;
            }
          } },
        }, raw(icon('rotate-ccw', 12)), '恢复'),
      );
      body.appendChild(row);
    }
    return canRestore;
  }
}

/** Saves the old bytes; the live file is untouched. */
async function downloadVersion(node, entry) {
  try {
    const blob = await fetchBlob('/files/' + node.id + '/versions/' + entry.id + '/content?download=1');
    // Keep the original name and mark the version, the same convention the
    // server uses in Content-Disposition.
    const dot = node.name.lastIndexOf('.');
    const filename = dot > 0
      ? node.name.slice(0, dot) + ' (v' + entry.version + ')' + node.name.slice(dot)
      : node.name + ' (v' + entry.version + ')';
    saveBlob(blob, filename);
    toast('已下载 v' + entry.version, { type: 'success', timeout: 2000 });
  } catch (error) {
    toast((error && error.message) || '下载失败。', { type: 'error' });
  }
}

/** Restores an old version; the current content becomes a version itself. */
async function restoreVersion(node, entry, { handle, expectedVersion, onChanged, reload }) {
  const yes = await confirmDialog({
    title: '恢复到 v' + entry.version,
    description: '当前 v' + expectedVersion + ' 会先保存为历史版本，然后换成 v' + entry.version + '。',
    confirmLabel: '恢复',
    routeScoped: true,
  });
  if (!yes || handle.closed) return;
  try {
    const restored = await request('/files/' + node.id + '/versions/' + entry.id + '/restore', {
      method: 'POST', body: { expectedVersion },
    });
    toast('已恢复到 v' + entry.version, { type: 'success' });
    handle.close();
    try { await onChanged?.(restored.node); }
    catch { toast('版本已恢复，列表刷新失败，请手动刷新。', { type: 'warning' }); }
  } catch (error) {
    if (handle.closed) return;
    if (error?.code === 'VERSION_CONFLICT') {
      // Only refresh the read. Retrying the write against newer data demands
      // another deliberate confirmation against the new history snapshot.
      const refreshed = await reload();
      if (!handle.closed) {
        toast(refreshed
          ? '文件已更新，未执行恢复。历史版本已刷新，请核对后重新确认。'
          : '文件已更新，未执行恢复。无法刷新历史，请关闭并重新打开历史版本。',
        { type: 'warning' });
      }
      return;
    }
    toast((error && error.message) || '恢复失败。', { type: 'error' });
  }
}

function folderPreview(node, opts) {
  return h('div', { class: 'preview-meta' },
    h('dt', { text: '类型' }), h('dd', { text: '文件夹' }),
    h('dt', { text: '名称' }), h('dd', { text: node.name }),
    h('dt', { text: '创建时间' }), h('dd', { text: formatDate(node.createdAt) }),
    h('dt', { text: '更新时间' }), h('dd', { text: relativeTime(node.updatedAt) }),
    h('dt', { text: '星标' }), h('dd', { text: node.starred ? '已加星标' : '未加星标' }),
  );
}

/** Metadata dialog shared by the preview footer and the row menu. */
export function showDetails(node, options) {
  const opts = options || {};
  const rows = [
    ['名称', node.name],
    ['类型', node.kind === 'folder' ? '文件夹' : (node.mime || '未知')],
    ['大小', node.kind === 'folder' ? '—' : bytes(node.size)],
    ['版本', 'v' + (node.version || 1)],
    ['创建时间', formatDate(node.createdAt)],
    ['更新时间', formatDate(node.updatedAt)],
    ['内容哈希', node.blobHash ? shortHash(node.blobHash) : '—'],
  ];
  const body = h('dl', { class: 'preview-meta' });
  for (const [label, value] of rows) {
    body.appendChild(h('dt', { text: label }));
    body.appendChild(h('dd', { attrs: { title: String(value) }, text: String(value) }));
  }
  return dialog({
    title: '文件详情',
    description: node.name,
    routeScoped: true,
    body,
    footer: (dlg) => [
      h('span', { class: 'push' }),
      h('button', { class: 'btn', attrs: { type: 'button' }, text: '关闭', on: { click: () => dlg.close() } }),
    ],
    onClose: opts.onClose,
  });
}
