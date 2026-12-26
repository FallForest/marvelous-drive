/*
 * transfer-settings.js — how many transfers this browser runs at once.
 *
 * Two numbers, one dialog, one storage key per account:
 *   - 同时上传 (1–6, default 3) is the slot count of the one shared upload
 *     scheduler, so it also applies to a folder plan that is already running;
 *   - 同时下载 (1–4, default 2) is handed to the download center, which owns
 *     the personal download queue.
 *
 * Scope is deliberately narrow and the dialog says so: a value lives in this
 * browser's localStorage under the signed-in user's id. It is not a server
 * preference — another device, another browser or cleared site data starts from
 * the defaults again. Storage is best-effort: a browser that refuses the write
 * still gets the new limits applied to the current page, and the user is told
 * that a reload will forget them.
 *
 * Applying is separate from storing on purpose. The dialog edits a draft; only
 * 保存 both applies and persists, 取消 throws the draft away, and 恢复默认 only
 * fills the fields in — pressing it does not change the running page.
 */

import { h } from './dom.js';
import { toast, dialog } from './ui.js';
import { isIOSOrIPadOS } from './api.js';

const PREFIX = 'mdrive-transfer:';

const UPLOAD_MIN = 1;
const UPLOAD_MAX = 6;
const UPLOAD_DEFAULT = 3;
const DOWNLOAD_MIN = 1;
const DOWNLOAD_MAX = 4;
const DOWNLOAD_DEFAULT = 2;

/** The range each field accepts, for the dialog and for clamping. */
const TRANSFER_RANGES = Object.freeze({
  upload: Object.freeze({ min: UPLOAD_MIN, max: UPLOAD_MAX, fallback: UPLOAD_DEFAULT }),
  download: Object.freeze({ min: DOWNLOAD_MIN, max: DOWNLOAD_MAX, fallback: DOWNLOAD_DEFAULT }),
});

function defaultUploadLimit() {
  return isIOSOrIPadOS() ? 1 : UPLOAD_DEFAULT;
}

/** The defaults, as a fresh object every time so callers cannot mutate them. */
function defaultTransferSettings() {
  return { upload: defaultUploadLimit(), download: DOWNLOAD_DEFAULT };
}

/** Clamp one field: a non-numeric value falls back, a number is rounded in range. */
function clampField(value, range) {
  const number = Math.floor(Number(value));
  if (!Number.isFinite(number)) return range.fallback;
  return Math.min(range.max, Math.max(range.min, number));
}

/**
 * A usable pair of limits from anything.
 *
 * Per field, not per record: a half-written or hand-edited entry keeps whichever
 * side is still valid instead of resetting both. Pure — storage and DOM are not
 * touched here.
 */
function sanitizeTransferSettings(raw) {
  const source = raw && typeof raw === 'object' ? raw : {};
  return {
    upload: clampField(source.upload, { ...TRANSFER_RANGES.upload, fallback: defaultUploadLimit() }),
    download: clampField(source.download, TRANSFER_RANGES.download),
  };
}

/** The localStorage key for one account, or null when there is no account. */
function transferStorageKey(userId) {
  const id = userId === undefined || userId === null ? '' : String(userId);
  return id ? PREFIX + id : null;
}

/**
 * The stored limits for one account.
 *
 * Always resolves to a complete pair: a missing entry, corrupt JSON or a browser
 * without localStorage all read as the defaults, so no caller has to branch.
 */
function readTransferSettings(userId) {
  const key = transferStorageKey(userId);
  if (!key) return defaultTransferSettings();
  let parsed = null;
  try {
    const raw = localStorage.getItem(key);
    parsed = raw ? JSON.parse(raw) : null;
  } catch {
    parsed = null; // disabled storage or corrupt JSON: defaults are still valid
  }
  return sanitizeTransferSettings(parsed);
}

/** Persists one account's limits. Returns whether the write happened. */
function writeTransferSettings(userId, settings) {
  const key = transferStorageKey(userId);
  if (!key) return false;
  try {
    localStorage.setItem(key, JSON.stringify(sanitizeTransferSettings(settings)));
    return true;
  } catch {
    return false; // private mode / quota: the page still works, it just forgets
  }
}

/**
 * The limits in force for the active account.
 *
 * The applied pair is kept in memory as well as in storage, so a failed write
 * still leaves the page running with what the user just chose.
 */
let activeUserId = null;
let activeSettings = null;

/** Limits for `userId`: the applied pair when it is the active account. */
export function transferSettingsFor(userId) {
  const id = userId === undefined || userId === null ? '' : String(userId);
  if (id && id === activeUserId && activeSettings) return { ...activeSettings };
  return readTransferSettings(id);
}

/**
 * Applies a pair to the live page.
 *
 * Both targets are optional and duck-typed: uploader.setLimit(n) is the shared
 * upload scheduler, downloads.setLimit(n) is the download center's own queue.
 * A target without setLimit (an old build, a headless test) is simply skipped,
 * and the returned flags say which ones really took the value.
 */
function applyTransferSettings(settings, targets) {
  const clean = sanitizeTransferSettings(settings);
  const bag = targets || {};
  const applied = { upload: false, download: false };
  if (bag.uploader && typeof bag.uploader.setLimit === 'function') {
    try {
      bag.uploader.setLimit(clean.upload);
      applied.upload = true;
    } catch { applied.upload = false; }
  }
  if (bag.downloads && typeof bag.downloads.setLimit === 'function') {
    try {
      bag.downloads.setLimit(clean.download);
      applied.download = true;
    } catch { applied.download = false; }
  }
  return applied;
}

/**
 * Reads and applies one account's limits, at most once per account.
 *
 * Called by the shell when a signed-in account's page is entered. A second call
 * for the same account changes nothing (the limit it already applied stays
 * live); a different account replaces both the id and the limits, so nothing
 * carries over from the previous user.
 */
export function activateTransferSettings(userId, targets) {
  const id = userId === undefined || userId === null ? '' : String(userId);
  if (!id) return null;
  if (id === activeUserId && activeSettings) return { ...activeSettings };
  activeUserId = id;
  activeSettings = readTransferSettings(id);
  applyTransferSettings(activeSettings, targets);
  return { ...activeSettings };
}

/** Signed out: the next account starts from its own stored values. */
export function clearTransferSettings() {
  activeUserId = null;
  activeSettings = null;
}

/**
 * Saves the draft for the active account and applies it.
 *
 * Writing and applying are both attempted: a failed write only means the choice
 * is page-local, which `persisted: false` lets the toast say honestly. The
 * caller passes the account it is acting for, so a save can never land on a
 * different user's key.
 */
export function saveActiveTransferSettings(userId, settings, targets) {
  const id = userId === undefined || userId === null ? '' : String(userId);
  const clean = sanitizeTransferSettings(settings);
  if (id) {
    activeUserId = id;
    activeSettings = clean;
  }
  const persisted = id ? writeTransferSettings(id, clean) : false;
  applyTransferSettings(clean, targets);
  return { settings: { ...clean }, persisted };
}

/** Reads a number input as an integer draft, without clamping the visible value. */
function inputNumber(input, fallback) {
  // A cleared box is not "one": Number('') is 0, and Math.floor(0) would quietly
  // save a 0-slot queue as the minimum. A blank field keeps the value the dialog
  // opened with (or the last default) and the save echoes the clamped number
  // back into the field, so the user sees what was stored.
  const raw = input ? String(input.value == null ? '' : input.value).trim() : '';
  if (!raw) return fallback;
  const value = Math.floor(Number(raw));
  return Number.isFinite(value) ? value : fallback;
}

/**
 * The account menu's 传输设置 dialog.
 *
 * options: { settings, onSave(settings) -> { persisted } }
 *   settings: the pair to open with (the caller's applied values).
 *   onSave:   called once, only by 保存. Returns `{ persisted }`; anything that
 *             is not explicitly `persisted: false` counts as saved so an older
 *             shell that returns nothing still reports the save.
 *
 * 恢复默认 is a DRAFT action: it fills the two fields with 3 / 2 and touches
 * neither the storage nor the running transfers. 取消 closes without saving.
 */
export function openTransferSettings(options) {
  const opts = options || {};
  const initial = sanitizeTransferSettings(opts.settings);

  const uploadInput = h('input', {
    class: 'input',
    attrs: {
      type: 'number', id: 'transfer-upload-limit', min: String(UPLOAD_MIN), max: String(UPLOAD_MAX),
      step: '1', inputmode: 'numeric', autofocus: 'autofocus',
      'aria-describedby': 'transfer-upload-hint',
    },
    value: String(initial.upload),
  });
  const downloadInput = h('input', {
    class: 'input',
    attrs: {
      type: 'number', id: 'transfer-download-limit', min: String(DOWNLOAD_MIN), max: String(DOWNLOAD_MAX),
      step: '1', inputmode: 'numeric', 'aria-describedby': 'transfer-download-hint',
    },
    value: String(initial.download),
  });

  const body = h('div', { class: 'stack', attrs: { style: 'gap:12px' } },
    h('p', { class: 'dialog-note', text: '同时进行的传输数量。数量越大越吃带宽，也会让同一个磁盘同时读写更多文件。' }),
    h('div', { class: 'field' },
      h('label', { attrs: { for: 'transfer-upload-limit' }, text: '同时上传' }),
      uploadInput,
      h('p', { class: 'muted', attrs: { id: 'transfer-upload-hint' }, text: '1–' + UPLOAD_MAX + '，默认 ' + defaultUploadLimit() + '。文件夹上传会按这个数量排队。' }),
    ),
    h('div', { class: 'field' },
      h('label', { attrs: { for: 'transfer-download-limit' }, text: '同时下载' }),
      downloadInput,
      h('p', { class: 'muted', attrs: { id: 'transfer-download-hint' }, text: '1–' + DOWNLOAD_MAX + '，默认 ' + DOWNLOAD_DEFAULT + '。交给浏览器保存的大文件（以及压缩包）由浏览器自己管理，不受这里影响。' }),
    ),
    h('p', { class: 'muted', attrs: { id: 'transfer-queue-hint' }, text: '调高上限后，排队任务可立即开始。调低时，正在传输的任务会先完成，空出名额后再启动下一项。' }),
    h('p', { class: 'muted', attrs: { id: 'transfer-scope-hint' }, text: '设置仅保存在此浏览器，并按账号区分。' }),
  );

  // The value each field last showed as valid: a cleared box falls back to it,
  // so 恢复默认 followed by an accidental blank saves 3/2 rather than a silent 1.
  let uploadFallback = initial.upload;
  let downloadFallback = initial.download;

  const readDraft = () => sanitizeTransferSettings({
    upload: inputNumber(uploadInput, uploadFallback),
    download: inputNumber(downloadInput, downloadFallback),
  });

  let handle = null;
  const submit = () => {
    const next = readDraft();
    // Echo the clamped values back into the fields: silently saving 9 as 6 while
    // the box still says 9 would make the next open look like the save failed.
    uploadInput.value = String(next.upload);
    downloadInput.value = String(next.download);
    uploadFallback = next.upload;
    downloadFallback = next.download;
    let persisted = false;
    try {
      const result = opts.onSave ? opts.onSave(next) : null;
      persisted = !(result && result.persisted === false);
    } catch (error) {
      toast((error && error.message) || '保存传输设置失败。', { type: 'error' });
      return;
    }
    if (persisted) {
      toast('传输设置已保存。', {
        type: 'success',
        detail: '同时上传 ' + next.upload + ' 个，同时下载 ' + next.download + ' 个。仅对这个浏览器和当前账号生效。',
      });
    } else {
      toast('传输设置已应用到当前页面。', {
        type: 'warning',
        detail: '浏览器没能保存设置（可能禁用了本地存储），刷新后会回到默认值。',
      });
    }
    if (handle) handle.close();
  };

  handle = dialog({
    title: '传输设置',
    description: '每个账号分别保存在这个浏览器中。',
    body,
    footer: (dlg) => [
      h('button', {
        class: 'btn', attrs: { type: 'button' }, text: '恢复默认',
        // A draft action: the fields change, the running page does not.
        on: {
          click: () => {
            const uploadDef = defaultUploadLimit();
            uploadInput.value = String(uploadDef);
            downloadInput.value = String(DOWNLOAD_DEFAULT);
            // The boxes now show these values, so a field cleared right after
            // must fall back to them rather than to what the dialog opened with.
            uploadFallback = uploadDef;
            downloadFallback = DOWNLOAD_DEFAULT;
          },
        },
      }),
      h('span', { class: 'push' }),
      h('button', { class: 'btn', attrs: { type: 'button' }, text: '取消', on: { click: () => dlg.close() } }),
      h('button', { class: 'btn btn-primary', attrs: { type: 'button' }, text: '保存', on: { click: submit } }),
    ],
  });
  return handle;
}
