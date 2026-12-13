# File browsing and editing

## Research and decisions

There is no single file-manager standard that mandates every gesture. This
implementation follows common photo-viewer behavior while keeping independent
pointer and keyboard controls, and makes editing an explicit action.

| Area | Reference behavior | Project decision |
| --- | --- | --- |
| Photo browsing | Apple Photos documents left/right swipes, a visible Back control and returning to the collection. | Swipe on the photo stage in the current view's order. Non-images are excluded; first and last photos do not wrap. The existing Close control returns to the same directory. |
| Gesture alternatives | WCAG 2.5.1 requires an alternative to path-based or multipoint gestures. WAI's carousel pattern retains previous/next buttons and focus. | Keep named arrow buttons, a position counter, a live announcement and desktop Arrow/Page/Home/End keys. Swiping is an additional way to browse. |
| Native gestures | Pointer Events specifies touch-action to distinguish browser panning/zooming from application gestures. | Use `pan-y pinch-zoom` on the photo stage. Vertical intent, additional fingers, cancellation, a zoomed viewport and gestures starting near screen edges do not change photos. |
| Touch targets | WCAG 2.5.8 sets the AA minimum at 24 CSS px; the enhanced 2.5.5 target is 44 CSS px. | Photo controls use at least 44px on the mobile layout, with safe-area padding and wrapping footer actions. |
| Editing and conflicts | File viewers distinguish preview from supported editors. An advisory edit lock alone cannot prevent stale writes. | Read-only preview never claims a lock. Explicit text editing uses a version precondition, history, clear save state and guarded dismissal. |

Sources:

- [Apple: view photos and videos on iPhone](https://support.apple.com/guide/iphone/view-photos-and-videos-iph3d267610/ios)
- [W3C: Pointer Events and touch-action](https://www.w3.org/TR/pointerevents3/#the-touch-action-css-property)
- [WCAG 2.5.1: pointer gestures](https://www.w3.org/WAI/WCAG22/Understanding/pointer-gestures.html)
- [WAI-ARIA: carousel pattern](https://www.w3.org/WAI/ARIA/apg/patterns/carousel/)
- [WAI-ARIA: modal dialogs, focus and dismissal](https://www.w3.org/WAI/ARIA/apg/patterns/dialog-modal/)
- [Google Drive: activity and file versions](https://support.google.com/drive/answer/2409045?hl=en)
- [WCAG 2.5.8: minimum target size](https://www.w3.org/WAI/WCAG22/Understanding/target-size-minimum.html)

The swipe thresholds (44–96px, horizontal movement at least 1.5 times vertical
movement, at most 1.2 seconds, 24px edge exclusion) are project choices, not
dimensions prescribed by those references. Native pinch zoom remains available.
A picture also has an explicit zoom layer of its own (`lib/image-zoom.js`):
100% is the fitted picture, the stops are 150/200/300/400%, and the multiplier is
a display transform over that box, never a different displayed size; the first
fit is unchanged. A static canvas photo can use its already fetched encoded bytes
for one optional detail decode at 150%, with the output bounded to 3200px and
about 4.2M pixels, keeping the same displayed dimensions, zoom and pan and making
no new network request; an inactive result is discarded. Animated pictures and
the native fallback are unaffected. One-finger panning belongs to
the zoomed picture (`touch-action: pinch-zoom`), and the gallery swipe stays off
while the multiplier is above fit, so a drag can never page the album by accident.

## Preview behavior

- A photo can be switched by a deliberate single-finger horizontal swipe, the
  visible buttons or the existing desktop keys. A tap, vertical scroll, pinch or
  cancelled gesture does not navigate. One photo has no navigation controls.
- A picture opens in a full-viewport drawer (`.photo-viewer`) instead of the
  narrow reading panel: a picture is the one preview with no useful column
  measure. PDF, video, text and Office previews also take the whole viewport
  (`.reader-viewer`, see `styles/app.css`); folder and audio previews keep the
  plain drawer.
- Zoom is explicit and reversible: 缩小 / 适应窗口 / 放大 buttons, a plain wheel,
  and a double click. Ctrl/Cmd+wheel and Shift+wheel are left to the browser, and
  the visible multiplier is relative to fit. Moving to the next picture, or
  reopening the drawer, always starts fitted again.
- The zoom row and its multiplier are labelled for assistive tech: the buttons
  are real `<button>`s, the ends use `aria-disabled` instead of `disabled` so the
  keyboard is never dropped, and one settled sentence per gesture is announced.
- Image responses carry a render revision. A late download/decode cannot paint
  an older photo over the current one. GIF and other potentially animated
  formats use a native image element instead of a single-frame bitmap.
- Text/PDF/Office scrolling and native media controls retain their own keys.
  Audio/video previews render native controls, and closing stops playback.
- PDF, audio and video bytes are fetched as a Blob (the bearer header rules out
  a plain `src`), so the wait is shown instead of hidden: `lib/preview-progress.js`
  draws the shared loading surface (title, one native `<progress>`, the received
  bytes) used by the personal PDF/media previews and by the public share's PDF
  reader. A trusted `Content-Length` — `api.js`'s `trustedByteTotal`, so never a
  compressed or chunked body — makes the bar determinate; without one it stays
  indeterminate and only the real received byte count is printed, never `0%` or
  a guess from the node's stored size. A personal PDF over 64 MiB is the one
  exception: the drawer stops buffering and mints a file/version-scoped preview
  ticket valid for 30 minutes, then points the iframe at that URL so the
  browser's own PDF viewer loads the document. That response supports Range, but
  whether a reader uses ranges or fetches the whole file before painting depends
  on the browser and its PDF viewer; the drawer has no bytes to count on this
  path, so it shows an honest status instead of a progress bar. Closing the
  drawer aborts the request through the same tracked `AbortController` the
  picture previews use, and a late response is dropped before it can paint or
  create an object URL. Shared audio/video keep native Range requests unchanged,
  and the public share's PDF reader keeps the Blob progress surface above.
- Closing a preview keeps the current route. Navigating to another route,
  including with Back or Forward, dismisses read-only preview, version history
  and details. Returning does not reopen them. The text editor stays open
  until you close it so the unsaved-draft confirmation still applies.

## Text editing

Use **编辑文本** in the preview footer. Supported files must be recognized text,
no larger than 2 MiB, valid UTF-8 and free of binary control content. Markdown
edits its source; Office/PDF/media remain previews. Unsupported encodings and
large files can be downloaded for editing in another application.

The editor reads current metadata before content, preserves the UTF-8 BOM and
the file's newline style, and saves with `expectedVersion`. Saving appends a
history version. A concurrent writer produces `409 VERSION_CONFLICT`; the
editor keeps the draft and offers a draft download instead of overwriting.

On narrow screens, editing controls use 44px targets and safe-area padding.
The drawer follows the visual viewport while the page is not zoomed, keeping
the save controls inside the visible height when a keyboard reduces it. Page
zoom restores native viewport behavior. The reduced-height case is covered by
browser simulation; physical iPhone/Android keyboard testing remains separate.

Save or Ctrl/Cmd+S shows saving/saved/error state and prevents duplicate saves.
Closing with the header button, footer button, Escape or scrim checks dirty
state and offers **继续编辑**, **放弃更改** or **保存并关闭**. Failed saves keep the
editor open; browser unload prompts protect a dirty draft. These are in-memory
drafts, not offline autosave or crash recovery.

Edit locks are advisory and begin only after the file passes editing checks.
The editor releases its own client lease, including a claim that returns after
the drawer closes. A previous window cannot release a newer window's lease.
Version preconditions, rather than locks, provide the write-conflict guarantee.

## Verification

Run these against a server with a disposable data directory:

```sh
npm run mobile-preview-check -- --server http://127.0.0.1:4418
npm run preview-race-check -- --server http://127.0.0.1:4418
npm run editor-check -- --server http://127.0.0.1:4418
npm run photo-viewer-check -- --server http://127.0.0.1:4418
npm run zoom-check -- --server http://127.0.0.1:4418
```

The touch check uses native Chromium touch events at 390×844 and generated
image/audio/video fixtures. It also gates the real server response for a seeded
PDF: part of a `Content-Length` body must show a determinate bar with no iframe
yet, releasing it must paint exactly the uploaded bytes, a body with the length
omitted must stay indeterminate at the received count, and closing mid-transfer
must abort that request without leaving a pending stream or polluting the next
open. The race check delays actual bitmap decoding.
`photo-viewer-check` measures the drawer's frame against the viewport;
`zoom-check` drives the zoom row through the real buttons, a wheel and a drag,
and asserts that a zoomed picture never pages the gallery.
Editor browser checks exercise native keyboard saves, conflict/error paths,
encoding protection and every guarded close entry point. Server tests also race
a streaming upload against a competing write and check blob references.

These verify repository code in an isolated environment. A running deployment
must be updated separately before these behaviors appear on that instance.
