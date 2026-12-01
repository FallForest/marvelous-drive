/*
 * preview-progress.js — the loading surface of a binary preview.
 *
 * A PDF, audio or video file reaches the page as a Blob (the bearer header rules
 * out a plain <iframe src> or <video src>), so the drawer used to sit on an
 * anonymous spinner until the whole body had arrived. This helper is the one
 * piece of UI shared by the personal PDF/media previews (preview.js) and the
 * public share's PDF reader (share.js): a title, the native <progress> element,
 * and the bytes that really crossed the wire.
 *
 * Two honest states, and no third:
 *
 *  - `fetchBlob` reported a trustworthy Content-Length (api.js decides, via
 *    trustedByteTotal: no content-encoding, a real number): the bar is
 *    determinate, `max` is that total, and the detail reads "42% · 1.2 MB /
 *    2.8 MB". A known zero-byte body is complete, not 0%.
 *  - no trustworthy total (chunked, compressed, or the header never arrived):
 *    the bar loses its `value` and the native indeterminate state takes over,
 *    while the detail says how many bytes have actually been received. It never
 *    prints "0%" and never borrows the node's `size` — a byte count the server
 *    may not send is not progress.
 *
 * The detail line is deliberately NOT a live region: a counter that calls out
 * every chunk turns a screen reader into a stutter. The native progress element
 * already exposes its value; nothing here announces a chunk.
 */

import { h } from './dom.js';
import { bytes } from './format.js';

/**
 * Creates the loading surface. `options.title` is the visible sentence
 * ("正在载入 PDF…"); callers mount `el` and feed it real reports from
 * `fetchBlob(path, { onProgress })`, then `stop()` once the bytes are painted.
 */
export function createPreviewProgress(options) {
  const opts = options || {};
  const title = String(opts.title || '正在载入…');

  const detail = h('p', { class: 'preview-progress-detail' });
  // No `value` attribute at first: until a byte (and a trusted total) is
  // reported, "how far along" is genuinely unknown.
  const bar = h('progress', {
    class: 'preview-progress-bar',
    attrs: { max: '1', 'aria-label': title + '进度' },
  });
  const root = h('div', { class: 'preview-progress' },
    h('p', { class: 'preview-progress-title', text: title }),
    bar,
    detail,
  );

  /** Set by stop(): a late chunk must not repaint a surface that is gone. */
  let stopped = false;
  /** Last real byte count the transport reported. */
  let received = 0;
  /** The trusted total, or null when the response did not give one. */
  let total = null;

  const paint = () => {
    if (total === null) {
      bar.removeAttribute('value');
      bar.setAttribute('max', '1');
      detail.textContent = received > 0 ? '已接收 ' + bytes(received) : '正在接收…';
      return;
    }
    // An empty body is complete on arrival; a zero max would make the element
    // invalid, so it gets the one-step bar a 100% reading needs.
    const max = total > 0 ? total : 1;
    const value = total > 0 ? Math.min(received, total) : max;
    bar.setAttribute('max', String(max));
    bar.setAttribute('value', String(value));
    const percent = max > 0 ? Math.floor((value / max) * 100) : 100;
    detail.textContent = percent + '% · ' + bytes(received) + ' / ' + bytes(total);
  };

  return {
    el: root,
    /**
     * A report from fetchBlob: bytes already read, and the trusted total or null.
     * Bogus values are ignored rather than shown.
     */
    update(loaded, length) {
      if (stopped) return;
      const value = Number(loaded);
      if (!Number.isFinite(value) || value < 0) return;
      received = value;
      total = Number.isFinite(length) && length >= 0 ? Number(length) : null;
      paint();
    },
    /** Stops listening. The caller has painted the real content or left. */
    stop() { stopped = true; },
  };
}