/*
 * image-loader.js — one picture, decoded to a bounded bitmap.
 *
 * Three decisions live here, and each one is a cost decision:
 *
 * 1. WHICH ROUTE. List/grid thumbnails are small lossy representations. The
 *    drawer reads original native image content so detail and animation remain
 *    intact. HEIC uses the server's transcoded representation.
 *
 * 2. HOW BIG TO DECODE. `createImageBitmap` takes resizeWidth/resizeHeight and
 *    downsamples during decode; the full-size bitmap is never materialised. A
 *    24 MP photo would otherwise be 96 MB of RGBA against a 32 MB decoded-image
 *    budget in Chromium, which is exactly the thrash that makes a photo folder
 *    feel broken.
 *
 * 3. WHEN TO GIVE UP ON IT. A decoder failure is not an error to show the user:
 *    the caller falls back to an <img> over the object URL, and a picture that
 *    only decodes the slow way is still a picture.
 */

import { contentUrl, fetchBlob } from './api.js';
import { fitSize, needsRecap, recapFor } from './image-fit.js';
import { HEADER_PROBE_BYTES, imageSize } from './image-size.js';

/** Full detail for native formats; a server preview for HEIC/HEIF. */
export function imageRequestUrl(node, options) {
  if (!node || !node.id) return null;
  const opts = options || {};
  const mime = String(node.mime || '').split(';')[0].trim().toLowerCase();
  // HEIC/HEIF: no browser decodes these, so the server transcodes a preview.
  // The route answers a PNG with the same immutable cache contract.
  if (mime === 'image/heic' || mime === 'image/heif') {
    return '/api/v1/files/' + encodeURIComponent(node.id) + '/preview-image?w=' + (opts.width || 1600)
      + (node.blobHash ? '&v=' + encodeURIComponent(node.blobHash) : '');
  }
  return contentUrl(node.id);
}

/**
 * Fetches and decodes `node` into a bitmap no larger than the drawer needs.
 *
 * Resolves to `{ bitmap, blob, cached, source }`:
 *   bitmap  an ImageBitmap the caller must `close()`, or null when the platform
 *           (or the format) forces the <img> fallback;
 *   blob    the encoded bytes, so the fallback can make an object URL;
 *   cached  true when the browser answered from HTTP cache without a body —
 *           only useful for logging today, but it is the number that proves the
 *           route choice was worth making;
 *   source  the header dimensions `{ width, height }`, or null when the header
 *           could not be read — kept so a zoom can ask for real extra detail.
 */
export async function loadPicture(node, options) {
  const opts = options || {};
  const url = imageRequestUrl(node, opts);
  if (!url) throw new Error('没有可用的图片地址。');

  const blob = await fetchBlob(url, { signal: opts.signal });
  if (opts.signal && opts.signal.aborted) throw new DOMException('aborted', 'AbortError');

  // Read the true size from the header first. Without it, createImageBitmap
  // would happily scale a 300px screenshot UP to the drawer width, which is
  // both uglier and more memory than the original.
  const source = await readSize(blob);
  const fit = fitSize(source?.width || 0, source?.height || 0, opts.boxWidth, opts.boxHeight, opts);
  // Already small enough: decode as-is so the browser keeps every pixel.
  const first = source && fit.width >= source.width && fit.height >= source.height
    ? { dimension: 'width', size: source.width }
    : { dimension: fit.width >= fit.height ? 'width' : 'height', size: Math.max(fit.width, fit.height) };

  let bitmap = await decodeCapped(blob, first);
  if (!bitmap) return { bitmap: null, blob, cached: false, source };

  // A width-capped portrait comes back too tall; a panorama comes back with an
  // enormous area. One corrective decode is cheap (the blob is in memory) and
  // is the difference between "sharp" and "inside the memory budget".
  if (needsRecap(bitmap.width, bitmap.height, opts)) {
    const second = recapFor(bitmap.width, bitmap.height, opts);
    const again = await decodeCapped(blob, second);
    if (again) {
      if (typeof bitmap.close === 'function') bitmap.close();
      bitmap = again;
    }
  }

  return { bitmap, blob, cached: false, source };
}

/** The largest long edge a detail decode may ask for. */
const DETAIL_MAX_EDGE = 3200;

/** The largest decoded area a detail decode may accept (4 MP of RGBA = 16 MB). */
const DETAIL_MAX_AREA = 4 * 1024 * 1024;

/**
 * Decodes a sharper bitmap than `loadPicture` produced.
 *
 * Called ONLY on an intentional zoom: the preview decode is bounded by the
 * drawer box, so this is the one place allowed to spend extra pixels and time.
 * It is deliberately one `createImageBitmap` call with no recap and no uncapped
 * fallback — a zoom that cannot be served inside the budget simply keeps the
 * bitmap the caller already has.
 *
 * Resolves to an ImageBitmap the caller must `close()`, or null when the source
 * offers no extra detail (already small, unknown dimensions, no real gain) or
 * the platform cannot produce an acceptable one.
 */
export async function decodePictureDetail(blob, source, baseWidth, baseHeight) {
  const bw = Math.round(Number(baseWidth));
  const bh = Math.round(Number(baseHeight));
  if (!blob || typeof createImageBitmap !== 'function') return null;
  if (!(bw > 0) || !(bh > 0)) return null;
  const sw = Math.round(Number(source && source.width));
  const sh = Math.round(Number(source && source.height));
  if (!(sw > 0) || !(sh > 0)) return null;

  const baseLong = Math.max(bw, bh);
  const baseShort = Math.min(bw, bh);
  const sourceLong = Math.max(sw, sh);
  const ratio = baseLong / baseShort;

  // The target long edge is three ceilings in one: the source's own long edge
  // (never bigger than the file), a fixed 3200px ceiling, four times the bitmap
  // already in hand, and the area budget expressed as a long edge for this
  // aspect ratio. Floor, then give back a pixel of rounding slack.
  let target = Math.floor(Math.min(sourceLong, DETAIL_MAX_EDGE, baseLong * 4, Math.sqrt(DETAIL_MAX_AREA * ratio)));
  while (target > baseLong && Math.ceil(target) * Math.ceil(target / ratio) > DETAIL_MAX_AREA) target -= 1;
  if (target <= baseLong) return null;

  // The resize axis follows the LONGER axis of the bitmap actually decoded, not
  // of the raw header: only one of resizeWidth/resizeHeight may be passed, and
  // it is the long edge that the target refers to.
  const request = { resizeQuality: 'high' };
  if (bw >= bh) request.resizeWidth = target;
  else request.resizeHeight = target;

  let bitmap = null;
  try {
    bitmap = await createImageBitmap(blob, request);
  } catch {
    return null;
  }
  if (!bitmap || !bitmap.width || !bitmap.height) {
    closeBitmap(bitmap);
    return null;
  }

  // Trust nothing: a decoder may ignore the request, round differently, or hand
  // back the full-size bitmap. Same orientation and aspect within rounding, a
  // genuinely larger long edge, and every budget still intact, or no dice.
  const rw = bitmap.width;
  const rh = bitmap.height;
  const longIsWidth = rw >= rh;
  const resultLong = Math.max(rw, rh);
  const resultShort = Math.min(rw, rh);
  const expectedShort = Math.round(resultLong * baseShort / baseLong);
  const valid = resultLong > baseLong
    && rw <= DETAIL_MAX_EDGE
    && rh <= DETAIL_MAX_EDGE
    && rw * rh <= DETAIL_MAX_AREA
    && longIsWidth === (bw >= bh)
    && resultLong <= sourceLong
    && Math.abs(resultShort - expectedShort) <= 1;
  if (!valid) {
    closeBitmap(bitmap);
    return null;
  }
  return bitmap;
}

/** Closes a bitmap when the platform gave us one; never throws. */
function closeBitmap(bitmap) {
  try {
    if (bitmap && typeof bitmap.close === 'function') bitmap.close();
  } catch {
    // A bitmap we cannot close is still a bitmap we are not going to use.
  }
}

/** The picture's real dimensions, read from its header; null when unknown. */
async function readSize(blob) {
  if (!blob || typeof blob.slice !== 'function') return null;
  try {
    const head = await blob.slice(0, Math.min(HEADER_PROBE_BYTES, blob.size)).arrayBuffer();
    return imageSize(new Uint8Array(head));
  } catch {
    return null;
  }
}

/** createImageBitmap with one resize axis; null when the platform refuses. */
async function decodeCapped(blob, cap) {
  if (typeof createImageBitmap !== 'function' || !blob) return null;
  const request = cap && cap.dimension === 'height'
    ? { resizeHeight: cap.size, resizeQuality: 'high' }
    : { resizeWidth: cap && cap.size ? cap.size : undefined, resizeQuality: 'high' };
  try {
    return await createImageBitmap(blob, request);
  } catch {
    try {
      return await createImageBitmap(blob);
    } catch {
      return null;
    }
  }
}
