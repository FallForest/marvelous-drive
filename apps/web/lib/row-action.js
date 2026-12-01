/*
 * row-action.js — what a plain click on a row means.
 *
 * The drive used to be Windows Explorer: single click selected, double click
 * opened. That is the one gesture Notion, Apple Files, Dropbox and GitHub's file
 * browser all refuse to copy, and it is wrong here for a smaller reason too —
 * a web row has no other "primary action" to take, so a click that only paints
 * a highlight looks like nothing happened.
 *
 * The model this module states, in one place, so the row, the grid card and the
 * keyboard all agree:
 *
 *   plain click  -> the item's primary action (a folder navigates, a file previews)
 *   checkbox     -> selection
 *   Ctrl/Cmd     -> additive selection
 *   Shift        -> range selection
 *   Enter        -> primary action, Space -> selection
 *
 * Trash is the one exception: nothing there is meant to be opened, so a click
 * selects and the restore/purge verbs live in the selection bar and the menu.
 */

/** The two things a click can do. */
export const ROW_ACTION = { OPEN: 'open', SELECT: 'select' };

/** What a plain click on `node` does inside `routeName`. */
export function rowAction(routeName, node) {
  if (!node) return ROW_ACTION.SELECT;
  if (routeName === 'trash') return ROW_ACTION.SELECT;
  return ROW_ACTION.OPEN;
}

/** 'folder' navigates; everything else opens the preview drawer. */
export function openKind(node) {
  return node && node.kind === 'folder' ? 'folder' : 'preview';
}

/**
 * True when the pointer gesture is asking for selection, not for the primary
 * action. Modifier clicks keep working before the pointer ever reaches a row's
 * click handler, so a drag-select never navigates away mid-gesture.
 */
export function isSelectionClick(event) {
  if (!event) return false;
  return !!(event.metaKey || event.ctrlKey || event.shiftKey);
}

/**
 * A double click is two clicks, and both of them now open. Muscles trained on
 * Explorer will keep doing it, so the app has to survive it:
 *
 *  - opening a file twice stacks two preview drawers;
 *  - opening a folder twice pushes the same route twice;
 *  - worse, the second click lands on the *new* page, so a double-clicked
 *    folder can open whichever row appeared under the pointer.
 *
 * The guard that catches that used to be a bare "any row click within 320ms of
 * an open is an echo", and it swallowed real gestures: click A, press Escape,
 * click B on another row 20ms later, and B vanished. An echo has a physical
 * shape — two presses close together in *time* are only an echo when they are
 * also the same place — so what is remembered here is the pointer that asked
 * for the open, and the test is the distance between the two.
 *
 * The window is only the fallback for a `detail` 1 echo the browser cannot
 * prove on its own (the rebuilt row after a folder open). A real double click
 * carries `detail > 1`, which is the browser's own continuous-click verdict and
 * has no application-side time cap. The window is deliberately shorter than a
 * typical double-click time: the fallback only has to catch the echo, not to
 * police how quickly a user may move on.
 */
const OPEN_ECHO_MS = 320;

/**
 * Two presses are the same physical spot when they are within this many CSS
 * pixels of each other. A hand that holds still drifts a pixel or two between
 * presses; a hand that aims at another row never does.
 */
const SAME_POINT_PX = 6;

/** The last open that came from a real pointer: { id, kind, x, y, at } | null. */
let lastOpen = null;

/**
 * Where `event` happened, or null when it did not come from a pointer.
 *
 * `detail > 0` is the browser's own statement that this is a pointer click —
 * a scripted `.click()` or a keyboard activation carries none — and a click
 * with no finite coordinates is not one anybody physically made.
 */
function pointerPoint(event) {
  if (!event || !(Number(event.detail) > 0)) return null;
  const x = Number(event.clientX);
  const y = Number(event.clientY);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  return { x, y };
}

/**
 * Records the open that just ran, so its echo can be recognised.
 *
 * Only a real pointer open is worth remembering. An open with no usable
 * information (a keyboard open, a scripted click, a node without an id) has no
 * echo to catch and must forget whatever came before it: a stale record is
 * exactly what swallows the next honest click.
 */
export function noteOpen(node, event, now) {
  const at = now === undefined ? Date.now() : now;
  const point = pointerPoint(event);
  if (!node || !node.id || !point) {
    lastOpen = null;
    return;
  }
  lastOpen = { id: node.id, kind: openKind(node), x: point.x, y: point.y, at };
}

/**
 * True when this click is the echo of the click that already opened something.
 *
 * `folderId` is the directory the click happens in (the drive route's own id,
 * null at the root); it is how the guard recognises the one echo the pointer
 * cannot prove on its own. Opening a folder re-creates the rows under the
 * finger, so the echo arrives as a `detail` 1 click on a *different* id — but
 * only while the click is inside the folder that last click opened and at the
 * spot where it opened it.
 *
 * The browser already decides whether two presses are one continuous click, so
 * `detail > 1` is trusted with no application-side time cap: if it names the
 * same node, or it lands in the folder the last open entered, it is the echo.
 * `detail` 1 has no such evidence; the rebuilt-row echo is the only shape it
 * can have, and it is still bounded by the echo window.
 */
export function isRepeatClick(node, event, folderId, now) {
  if (!lastOpen || !node) return false;
  const point = pointerPoint(event);
  if (!point) return false;
  if (Math.abs(point.x - lastOpen.x) > SAME_POINT_PX) return false;
  if (Math.abs(point.y - lastOpen.y) > SAME_POINT_PX) return false;
  // Standing in the folder the last click opened, at the same spot.
  const openedFolder = lastOpen.kind === 'folder' && folderId === lastOpen.id;
  // The second press of a double click: the browser says so itself.
  if (Number(event.detail) > 1) return node.id === lastOpen.id || openedFolder;
  // A `detail` 1 press is never a double click; only the rebuilt row can be an
  // echo, and only inside the window.
  if (!openedFolder) return false;
  const stamp = now === undefined ? Date.now() : now;
  const elapsed = stamp - lastOpen.at;
  return elapsed >= 0 && elapsed < OPEN_ECHO_MS;
}

/** Test seam: forget the last open so a test starts from a clean gesture. */
export function resetClickGuard() {
  lastOpen = null;
}
