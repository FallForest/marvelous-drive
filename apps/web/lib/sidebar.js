/*
 * sidebar.js — brand, search, nav (云盘 / 星标 / 回收站), the folder tree and
 * the pinned footer (storage usage + account menu).
 *
 * The tree renders only folders, recursively, but expanded state lives in the
 * store so re-rendering any view keeps the same open branches.
 */

import { h, raw } from './dom.js';
import { icon, bytes, initials } from './format.js';
import { renderMenu } from './select.js';
import { getShortcutBinding, formatShortcut } from './shortcuts.js';
import { createSearchClearControl } from './search-clear.js';

const NAV = [
  { key: 'drive', label: '我的云盘', icon: 'harddrive', path: () => '/' },
  { key: 'starred', label: '星标', icon: 'star', path: () => '/starred' },
  { key: 'shares', label: '我分享的', icon: 'share', path: () => '/shares' },
  { key: 'trash', label: '回收站', icon: 'trash', path: () => '/trash' },
];

/**
 * The route object whose trail is already open, and the reason the tree does
 * not fight the user.
 *
 * Opening /folder/a/a1/a2 must leave the trail open, otherwise the sidebar says
 * nothing about where the page is. But renderShell() also runs for a star
 * toggle, a sort, a caret click or a refresh of the same page, and re-expanding
 * there would undo the branch the user just collapsed. So the trail is opened
 * once per *route object*: every navigation re-parses the URL into a fresh
 * descriptor (parseLocation), while a re-render keeps the object in the store.
 */
let trailRoute = null;

/**
 * Opens the ancestor branches of the folder being shown.
 *
 * The last ancestor is the current folder itself, and a folder is not its own
 * branch: only `ancestors.slice(0, -1)` is expanded. The route is remembered
 * only once its trail is known — while route-data is still in flight
 * session.index belongs to the previous page, so the path is empty or ends
 * elsewhere and the route must stay unmarked for the paint that follows the
 * load.
 */
function expandRouteTrail(state, route, ancestors) {
  if (!route || route.name !== 'drive' || !route.folderId) return;
  if (trailRoute === route) return;
  // The loading skeleton paints before the new page's folders are in the index,
  // so its ancestors belong to the route being left. Opening a trail there would
  // remember a path that is about to be replaced.
  if (state.loading) return;
  const path = ancestors || [];
  const current = path[path.length - 1];
  if (!current || current.id !== route.folderId) return;
  trailRoute = route;
  for (const node of path.slice(0, -1)) state.expanded.add(node.id);
}

export function renderSidebar(ctx) {
  const state = ctx.state;
  const route = state.route;
  const index = ctx.index;
  // Before the tree is built: treeRow() reads state.expanded for every branch,
  // so the trail has to be open by the time the roots are walked.
  expandRouteTrail(state, route, ctx.ancestors);
  const searchInput = h('input', {
    class: 'input',
    attrs: {
      type: 'search', placeholder: '搜索文件', 'aria-label': '搜索文件',
      value: route.name === 'search' ? (route.query || '') : '',
      autocomplete: 'off', spellcheck: 'false',
    },
  });
  const clearControl = createSearchClearControl(searchInput, {
    ariaLabel: '清除搜索',
    onClear: () => {
      ctx.onSearchInput.cancel?.();
      ctx.onSearchClear();
    },
  });
  searchInput.addEventListener('compositionstart', () => {
    // A debounce queued before composition reads the field later. Cancel it
    // before it can read candidate text and replace the focused sidebar.
    ctx.onSearchInput.cancel?.();
  });
  searchInput.addEventListener('compositionend', (event) => {
    clearControl.sync();
    ctx.onSearchInput(event);
  });
  searchInput.addEventListener('input', (event) => {
    clearControl.sync();
    if (!event.isComposing) ctx.onSearchInput(event);
  });
  searchInput.addEventListener('keydown', (event) => {
    if (event.isComposing || event.keyCode === 229) {
      // Let the IME handle candidate selection/cancel, not the global Escape
      // shortcut or the sidebar's normal submit. Do not prevent its default.
      event.stopPropagation();
      return;
    }
    if (event.key === 'Enter') {
      event.preventDefault();
      ctx.onSearchInput.cancel?.();
      ctx.onSearchCommit(searchInput.value);
    } else if (event.key === 'Escape') {
      clearControl.clear({focus: false});
      searchInput.blur();
    }
  });

  const nav = h('nav', { class: 'side-section', attrs: { 'aria-label': '主导航' } },
    h('div', { class: 'side-label' }, h('span', { text: '导航' })),
    NAV.map((item) => h('button', {
      class: 'side-row',
      attrs: { type: 'button', 'data-nav': item.key, 'aria-current': route.name === item.key ? 'page' : null },
      on: {
        click: () => ctx.navigate(item.path()),
        ...(item.key === 'drive' ? {
          dragenter: (event) => ctx.onFolderDragOver?.(null, event),
          dragover: (event) => ctx.onFolderDragOver?.(null, event),
          dragleave: (event) => ctx.onFolderDragLeave?.(null, event),
          drop: (event) => ctx.onFolderDrop?.(null, event),
        } : {}),
      },
    }, raw(icon(item.icon, 15)), h('span', { text: item.label }),
      item.key === 'trash' && state.stats && state.stats.trashed
        ? h('span', { class: 'count', text: String(state.stats.trashed) })
        : null,
      item.key === 'starred' && state.stats && state.stats.starred
        ? h('span', { class: 'count', text: String(state.stats.starred) })
        : null,
      // The count rides the existing stats payload (/storage/stats already
      // reports shares), so the nav needs no second request of its own.
      item.key === 'shares' && state.stats && state.stats.shares
        ? h('span', { class: 'count', text: String(state.stats.shares) })
        : null,
    )),
  );

  const treeHost = h('div', { class: 'side-section', attrs: { 'aria-label': '文件夹' } },
    h('div', { class: 'side-label' },
      h('span', { text: '文件夹' }),
      h('button', {
        attrs: { type: 'button', 'aria-label': '新建文件夹', title: '新建文件夹' },
        html: icon('plus', 12),
        on: { click: () => ctx.onNewFolder(null) },
      }),
    ),
  );
  const roots = (index.children.get('root') || []).filter((node) => node.kind === 'folder');
  if (!roots.length) {
    treeHost.appendChild(h('p', { class: 'tree-empty', text: '还没有文件夹' }));
  } else {
    // Roving tabindex: one stop for the whole tree, on the row the user last
    // stood on. The tree is re-rendered on every expand, so the memory lives in
    // rovingFolderId rather than in the DOM.
    const visible = visibleFolderIds(roots, index.children, state.expanded);
    const tabbableId = visible.indexOf(rovingFolderId) >= 0 ? rovingFolderId : (visible[0] || null);
    const tree = h('div', {
      class: 'tree',
      attrs: { role: 'tree', 'aria-label': '文件夹树' },
      on: { keydown: (event) => treeKeydown(event, ctx) },
    });
    for (const folder of roots) tree.appendChild(treeRow(folder, 0, ctx, route, tabbableId));
    treeHost.appendChild(tree);
  }

  const stats = state.stats;
  const used = stats ? stats.bytes : 0;
  const quota = stats && stats.quotaBytes ? stats.quotaBytes : 0;
  const ratio = quota > 0 ? Math.min(1, used / quota) : 0;

  const storage = h('div', { class: 'storage' },
    h('div', { class: 'storage-line' },
      h('span', { text: '已用 ' + bytes(used) }),
      quota > 0 ? h('span', { text: '共 ' + bytes(quota) }) : null,
    ),
    // scaleX, not width: the bar animates whenever the quota is refreshed, and a
    // width transition relayouts the whole sidebar footer on every frame.
    h('div', { class: 'storage-bar', attrs: { role: 'progressbar', 'aria-valuemin': '0', 'aria-valuemax': '100', 'aria-valuenow': String(Math.round(ratio * 100)), 'aria-label': '存储使用量' } },
      h('i', { style: { transform: 'scaleX(' + ratio.toFixed(4) + ')' } }),
    ),
    storageBreakdown(stats),
  );

  const user = state.user || {};
  const wsList = Array.isArray(state.workspaces) ? state.workspaces : [];
  const activeWs = wsList.find((ws) => ws.id === state.activeWorkspaceId) || user.workspace || null;
  const isSharedWs = Boolean(activeWs && user.workspace && activeWs.id !== user.workspace.id);
  const wsLabel = activeWs ? activeWs.name : '个人云盘';
  const wsSub = isSharedWs
    ? ('共享空间 · ' + (activeWs.role === 'admin' ? '管理员' : '成员'))
    : '个人空间';

  const workspaceSwitcher = h('button', {
    class: 'ws-switcher',
    attrs: {
      type: 'button',
      'aria-haspopup': 'menu',
      'aria-expanded': 'false',
      'aria-label': '切换工作区：' + wsLabel,
      title: wsLabel + '（' + wsSub + '）',
    },
    on: { click: (event) => ctx.onWorkspaceMenu && ctx.onWorkspaceMenu(event.currentTarget) },
  },
    h('span', { class: 'ws-switcher-copy' },
      h('b', { class: 'truncate', text: wsLabel }),
      h('small', { text: wsSub }),
    ),
    raw(icon('chevron-down', 13)),
  );

  const userRow = h('button', {
    class: 'user-row',
    attrs: { type: 'button', 'aria-haspopup': 'menu', 'aria-expanded': 'false', 'aria-label': '账号菜单' },
    on: { click: (event) => ctx.onUserMenu(event.currentTarget) },
  },
    h('span', { class: 'avatar', attrs: { 'aria-hidden': 'true' }, text: initials(user.name || user.email) }),
    h('span', { class: 'user-copy' },
      h('b', { text: user.name || (user.email ? user.email.split('@')[0] : '未登录') }),
      h('small', { text: user.email || '' }),
    ),
    raw(icon('chevron-up', 13)),
  );

  return h('aside', { class: 'sidebar lg-glass lg-squircle', attrs: { 'aria-label': '侧边栏' } },
    h('div', { class: 'brand' },
      h('span', { class: 'brand-mark', html: icon('harddrive', 14) }),
      h('span', { class: 'brand-text' }, h('b', { text: 'Marvelous Drive' }), h('small', { text: '个人云盘' })),
      h('button', {
        class: 'icon-btn sidebar-collapse-btn',
        attrs: { type: 'button', 'aria-label': '隐藏边栏', title: '隐藏边栏' },
        html: icon('sidebar', 16),
        on: { click: () => ctx.onCollapseSidebar && ctx.onCollapseSidebar() },
      }),
    ),
    workspaceSwitcher,
    h('div', { class: 'side-scroll' },
      h('div', { class: 'side-search' },
        h('div', { class: 'search-field' },
          raw(icon('search', 14)),
          searchInput,
          clearControl.button,
          h('kbd', {
            attrs: {
              'data-shortcut-badge': 'search',
              hidden: getShortcutBinding('search') ? null : 'hidden',
            },
            text: formatShortcut(getShortcutBinding('search')),
          }),
        ),
      ),
      nav,
      treeHost,
    ),
    h('div', { class: 'side-foot' },
      storage,
      userRow,
    ),
  );
}

function treeRow(folder, depth, ctx, route, tabbableId) {
  const state = ctx.state;
  const index = ctx.index;
  const children = (index.children.get(folder.id) || []).filter((node) => node.kind === 'folder');
  const expanded = state.expanded.has(folder.id);
  const hasChildren = children.length > 0;
  const active = route.name === 'drive' && route.folderId === folder.id;

  const row = h('button', {
    class: 'side-row folder',
    attrs: {
      type: 'button', role: 'treeitem', 'aria-current': active ? 'page' : null,
      'aria-expanded': hasChildren ? (expanded ? 'true' : 'false') : null,
      'aria-level': String(depth + 1),
      'data-folder-id': folder.id,
      // Roving tabindex: exactly one row is in the tab order, so Tab steps past
      // the tree instead of through every folder in it.
      tabindex: folder.id === tabbableId ? '0' : '-1',
      style: 'padding-left:' + (8 + depth * 12) + 'px',
      title: folder.name,
    },
    on: {
      click: (event) => {
        if (event.target.closest('.caret')) {
          event.stopPropagation();
          ctx.onToggleFolder(folder.id);
          return;
        }
        ctx.navigate('/folder/' + encodeURIComponent(folder.id));
      },
      focus: () => { rememberTreeFocus(row, folder.id); },
      // Drop target for a dragged row: the shell installs the handlers because
      // it owns the drop bookkeeping (Files vs. our payload, hover state).
      dragenter: (event) => { if (ctx.onFolderDragOver) ctx.onFolderDragOver(folder.id, event); },
      dragover: (event) => { if (ctx.onFolderDragOver) ctx.onFolderDragOver(folder.id, event); },
      dragleave: (event) => { if (ctx.onFolderDragLeave) ctx.onFolderDragLeave(folder.id, event); },
      drop: (event) => { if (ctx.onFolderDrop) ctx.onFolderDrop(folder.id, event); },
    },
  },
    h('span', {
      class: 'caret',
      style: hasChildren ? null : 'visibility:hidden',
      html: hasChildren ? icon(expanded ? 'chevron-down' : 'chevron-right', 12) : '',
    }),
    raw(icon('folder', 15)),
    h('span', { class: 'truncate', text: folder.name }),
  );

  const group = h('div', { class: 'stack', attrs: { style: 'gap:1px' } }, row);
  if (hasChildren && expanded) {
    const childTree = h('div', { class: 'tree', attrs: { role: 'group' } });
    for (const child of children) childTree.appendChild(treeRow(child, depth + 1, ctx, route, tabbableId));
    group.appendChild(childTree);
  }
  return group;
}

/**
 * The row the tree's single tab stop sits on.
 *
 * state.expanded lives in the store and the tree is re-rendered wholesale, so
 * the row cannot remember this for us; the module remembers instead. Module
 * scope, not ctx: ctx is rebuilt on every render as well.
 */
let rovingFolderId = null;

/**
 * Moves the tab stop with the caret.
 *
 * Both attributes matter for different reasons: tabindex is what the next Tab
 * press sees, and the *current* row is also the one that has to re-find itself
 * after a re-render — reading it off the DOM at that moment is impossible,
 * because the node it would be read from is the one being replaced.
 */
function rememberTreeFocus(row, folderId) {
  rovingFolderId = folderId;
  const root = row.closest ? row.closest('[role="tree"]') : null;
  if (!root) return;
  for (const item of treeItems(root)) item.setAttribute('tabindex', item === row ? '0' : '-1');
}

/** Ids of the treeitems that are actually rendered, in visible (top-to-bottom) order. */
function visibleFolderIds(rows, children, expanded) {
  const out = [];
  const walk = (nodes) => {
    for (const node of nodes) {
      out.push(node.id);
      if (expanded.has(node.id)) walk((children.get(node.id) || []).filter((child) => child.kind === 'folder'));
    }
  };
  walk(rows);
  return out;
}

/** All focusable treeitem rows of one .tree, in document order. */
function treeItems(root) {
  return Array.from(root.querySelectorAll('[role="treeitem"]'));
}

/** Focus one folder row by id; returns the row it landed on, or null. */
function focusFolderRow(folderId) {
  const row = document.querySelector('.tree [data-folder-id="' + cssEscape(folderId) + '"]');
  return activateRow(row);
}

/**
 * Focus a row and move the tree's tab stop with it.
 *
 * The focus handler on the row does the same thing for a mouse or a Tab press;
 * doing it here as well keeps the two independent: a handler moved by code does
 * not depend on a focus event having been delivered, and repeating it is
 * idempotent.
 */
function activateRow(row) {
  if (!row || typeof row.focus !== 'function') return null;
  rememberTreeFocus(row, row.dataset ? row.dataset.folderId : null);
  row.focus({ preventScroll: true });
  return row;
}

/** Attribute-selector-safe id: folder ids are opaque, so quotes and backslashes must survive. */
function cssEscape(value) {
  return String(value).replace(/["\\]/g, '\\$&');
}

/**
 * Tree keyboard model (APG tree view), on the container:
 *  - ArrowDown / ArrowUp / Home / End walk the visible rows;
 *  - ArrowRight expands a collapsed folder, then steps into its first child;
 *  - ArrowLeft collapses an open folder, otherwise steps up to the parent row;
 *  - Enter / Space activate the row, i.e. open the folder (what a click does).
 *
 * Expanding re-renders the entire tree (ctx.onToggleFolder → runtime.renderShell),
 * which detaches the node that had focus. Every branch that survives a re-render
 * therefore re-finds its row by data-folder-id instead of trusting the old node.
 */
function treeKeydown(event, ctx) {
  const row = event.target && event.target.closest ? event.target.closest('[role="treeitem"]') : null;
  if (!row) return;
  // The *outermost* tree, not the nearest `.tree`: a child group is a .tree too,
  // and stopping there would make ArrowDown dead-end at the last row of a branch.
  const root = row.closest('[role="tree"]');
  if (!root) return;
  const folderId = row.dataset ? row.dataset.folderId : null;
  const items = treeItems(root);
  const index = items.indexOf(row);
  if (index < 0) return;
  const expanded = row.getAttribute('aria-expanded');
  const key = event.key;

  if (key === 'ArrowDown' || key === 'ArrowUp' || key === 'Home' || key === 'End') {
    event.preventDefault();
    let next = index;
    if (key === 'ArrowDown') next = Math.min(items.length - 1, index + 1);
    else if (key === 'ArrowUp') next = Math.max(0, index - 1);
    else if (key === 'Home') next = 0;
    else next = items.length - 1;
    activateRow(items[next]);
    return;
  }

  if (key === 'ArrowRight') {
    if (expanded === null) return;
    event.preventDefault();
    if (expanded === 'false') {
      ctx.onToggleFolder(folderId);
      focusFolderRow(folderId);
      return;
    }
    // Already open: step into the first child. The children follow this row, so
    // the next treeitem in document order is exactly that child.
    activateRow(items[index + 1]);
    return;
  }

  if (key === 'ArrowLeft') {
    event.preventDefault();
    if (expanded === 'true') {
      ctx.onToggleFolder(folderId);
      focusFolderRow(folderId);
      return;
    }
    // A folder sits inside its parent's role="group"; the parent row is the last
    // treeitem before this subtree starts.
    const group = row.parentElement ? row.parentElement.parentElement : null;
    const parentGroup = group && group.getAttribute && group.getAttribute('role') === 'group' ? group : null;
    const parentRow = parentGroup && parentGroup.parentElement
      ? parentGroup.parentElement.querySelector('[role="treeitem"]')
      : null;
    activateRow(parentRow);
    return;
  }

  if (key === 'Enter' || key === ' ' || key === 'Spacebar') {
    event.preventDefault();
    ctx.navigate('/folder/' + encodeURIComponent(folderId));
  }
}

/* ── breadcrumb ───────────────────────────────────────────────── */
const ROUTE_TITLE = {
  trash: '回收站', starred: '星标', search: '搜索', shares: '我分享的',
};

export function renderBreadcrumb(ctx) {
  const state = ctx.state;
  const route = state.route;
  const crumbs = [];
  const activeWs = (Array.isArray(state.workspaces) ? state.workspaces : []).find((ws) => ws.id === state.activeWorkspaceId);
  const rootName = activeWs && state.user?.workspace && activeWs.id !== state.user.workspace.id
    ? activeWs.name
    : '我的云盘';

  if (route.name !== 'drive') {
    crumbs.push({ label: rootName, path: '/', folderId: null });
    // Trash / starred / search are views, not folders: nothing can land there.
    crumbs.push({ label: ROUTE_TITLE[route.name] || '未命名', path: null });
  } else {
    const path = ctx.ancestors || [];
    crumbs.push({ label: rootName, path: path.length ? '/' : null, folderId: null });
    for (let i = 0; i < path.length; i += 1) {
      const node = path[i];
      crumbs.push({
        label: node.name,
        path: i === path.length - 1 ? null : '/folder/' + encodeURIComponent(node.id),
        folderId: node.id,
      });
    }
  }

  // A drive trail can be arbitrarily deep, so it gets its own class: only that
  // bar scrolls sideways (see .crumbs-drive in app.css). The buttons, their
  // aria-current, the titles and the drop handlers below are unchanged.
  const bar = h('nav', {
    class: route.name === 'drive' ? 'crumbs crumbs-drive' : 'crumbs',
    attrs: { 'aria-label': '路径' },
  });
  crumbs.forEach((crumb, index) => {
    if (index > 0) bar.appendChild(h('span', { class: 'crumb-sep', html: icon('chevron-right', 13) }));
    // Every breadcrumb level is a drop target, including the level being shown
    // (dropping there is a no-op the server accepts without a version bump).
    const dropHandlers = crumb.folderId === undefined ? null : {
      dragenter: (event) => { if (ctx.onFolderDragOver) ctx.onFolderDragOver(crumb.folderId, event); },
      dragover: (event) => { if (ctx.onFolderDragOver) ctx.onFolderDragOver(crumb.folderId, event); },
      dragleave: (event) => { if (ctx.onFolderDragLeave) ctx.onFolderDragLeave(crumb.folderId, event); },
      drop: (event) => { if (ctx.onFolderDrop) ctx.onFolderDrop(crumb.folderId, event); },
    };
    if (crumb.path) {
      bar.appendChild(h('button', {
        class: 'crumb', attrs: { type: 'button' }, text: crumb.label,
        on: Object.assign({ click: () => ctx.navigate(crumb.path) }, dropHandlers || {}),
      }));
    } else {
      bar.appendChild(h('span', {
        class: 'crumb', attrs: { 'aria-current': 'page', title: crumb.label.length > 12 ? crumb.label : null }, text: crumb.label,
        on: dropHandlers || undefined,
      }));
    }
  });
  // The bar is still detached here — the shell mounts it right after this
  // returns — so scrolling is deferred to the next frame. Only the drive trail
  // scrolls: the two-crumb views never overflow.
  if (route.name === 'drive') scrollCrumbsToEnd(bar);
  return bar;
}

/**
 * Pins the drive trail to its right edge after it lands in the document.
 *
 * A deep path is wider than the topbar on a laptop and far wider on a phone, so
 * the bar scrolls horizontally. The page the user is on is the last crumb, and
 * showing the root instead would hide both it and its parent behind the right
 * edge. Scrolling to the end once, per render, keeps those two readable while
 * every ancestor stays one swipe away — the bar is never clipped, only scrolled.
 *
 * requestAnimationFrame, not a direct write: scrollWidth is 0 until layout runs,
 * and the element is not even connected at render time. The frame callback
 * checks isConnected first, because a quick second render can replace the bar
 * before the first frame arrives.
 */
function scrollCrumbsToEnd(bar) {
  const toEnd = () => {
    if (!bar.isConnected) return;
    // scrollLeft clamps to scrollWidth - clientWidth; assigning the raw width is
    // the shortest way to say "go as far right as the content allows".
    bar.scrollLeft = bar.scrollWidth;
  };
  if (typeof requestAnimationFrame === 'function') requestAnimationFrame(toEnd);
  else toEnd();
}


/**
 * Coarse "what is taking the space" line under the usage bar.
 *
 * Only the top three kinds are shown; the full report lives in the stats
 * payload, and a footer that lists seven categories is noise.
 */
function storageBreakdown(stats) {
  const byKind = stats && stats.byKind;
  const kinds = byKind && byKind.kinds ? Object.entries(byKind.kinds) : [];
  if (!kinds.length) return null;
  const LABEL = { document: '文档', image: '图片', video: '视频', audio: '音频', archive: '压缩包', code: '代码', other: '其他' };
  const top = kinds
    .slice()
    .sort((a, b) => b[1].bytes - a[1].bytes)
    .slice(0, 3);
  return h('div', { class: 'storage-kinds' },
    top.map(([kind, value]) => h('span', { attrs: { title: value.files + ' 个文件' } },
      h('i', { class: 'dot dot-' + kind }),
      (LABEL[kind] || kind) + ' ' + bytes(value.bytes),
    )),
  );
}

/* ── toolbar ──────────────────────────────────────────────────── */
/**
 * Toolbar contents. Returned as a child list (not a wrapper element) so the
 * caller can mount it straight into the persistent <div class="toolbar">;
 * the row keeps its 40px height and borders across re-renders.
 */
export function renderToolbar(ctx) {
  const state = ctx.state;
  const route = state.route;
  const isTrash = route.name === 'trash';
  const isShares = route.name === 'shares';
  const nodes = [];

  if (isShares) {
    nodes.push(h('span', { class: 'dialog-note', text: '这里列出你创建的所有链接。撤销后访问者会立即失去访问，原文件不会被删除。' }));
  } else if (!isTrash) {
    const uploadBtn = h('button', {
      class: 'btn btn-primary lg-glass lg-btn-prominent lg-pressable',
      attrs: { type: 'button', 'data-lg': 'prominent', 'aria-haspopup': 'menu', 'aria-expanded': 'false' },
      on: { click: (event) => ctx.onUploadClick(event.currentTarget) },
    }, raw(icon('upload', 14)), '上传', raw(icon('chevron-down', 12)));
    nodes.push(uploadBtn);
    nodes.push(h('button', {
      class: 'btn lg-glass lg-pressable', attrs: { type: 'button' },
      on: { click: () => ctx.onNewFolder(route.name === 'drive' ? (route.folderId || null) : null) },
    }, raw(icon('folder-plus', 14)), '新建文件夹'));
  } else {
    const hasTrashed = Boolean((state.trash && state.trash.length) || (state.stats && state.stats.trashed > 0));
    nodes.push(h('button', {
      class: 'btn lg-glass lg-pressable',
      attrs: { type: 'button', disabled: hasTrashed ? undefined : 'disabled' },
      on: { click: () => ctx.onRestoreAllTrash && ctx.onRestoreAllTrash() },
    }, raw(icon('rotate-ccw', 13)), '全部还原'));
    nodes.push(h('button', {
      class: 'btn btn-danger lg-pressable',
      attrs: { type: 'button', disabled: hasTrashed ? undefined : 'disabled' },
      on: { click: () => ctx.onEmptyTrash && ctx.onEmptyTrash() },
    }, raw(icon('trash', 13)), '清空回收站'));
  }

  // The share list has a fixed server order (newest first) and one shape, so
  // sort and view would be controls that do nothing. They are left out instead
  // of rendered disabled.
  if (!isShares) {
    nodes.push(h('span', { class: 'push' }));
    nodes.push(h('span', { class: 'seg-label', text: '排序' }));

    // A button, not a <select>: this control sits in a row of 28px buttons, and
    // the native widget brought its own height, its own type scale and an arrow
    // that sat below the optical centre. The menu behind it is the app's own.
    nodes.push(renderMenu({
      label: '排序方式',
      className: 'sort-menu',
      value: state.sortKey,
      options: [
        { value: 'name', label: '按名称' },
        { value: 'size', label: '按大小' },
        { value: 'updated', label: '按更新时间' },
      ],
      onChange: (value) => ctx.onSort(value),
    }));
    nodes.push(h('button', {
      class: 'icon-btn lg-glass lg-pressable', attrs: {
        type: 'button',
        'aria-label': state.sortDir === 'asc' ? '当前升序，点击切换为降序' : '当前降序，点击切换为升序',
        title: state.sortDir === 'asc' ? '升序' : '降序',
      },
      html: icon(state.sortDir === 'asc' ? 'arrow-up' : 'arrow-down', 13),
      on: { click: () => ctx.onSortDirection() },
    }));

    nodes.push(h('div', { class: 'segmented', attrs: { role: 'group', 'aria-label': '视图' } },
      h('button', {
        dataset: { viewMode: 'list' },
        attrs: { type: 'button', 'aria-pressed': state.view === 'list' ? 'true' : 'false', 'aria-label': '列表视图', title: '列表视图' },
        html: icon('list', 14), on: { click: (event) => ctx.onViewChange('list', event.currentTarget) },
      }),
      h('button', {
        dataset: { viewMode: 'grid' },
        attrs: { type: 'button', 'aria-pressed': state.view === 'grid' ? 'true' : 'false', 'aria-label': '网格视图', title: '网格视图' },
        html: icon('grid', 14), on: { click: (event) => ctx.onViewChange('grid', event.currentTarget) },
      }),
    ));
  }

  return nodes;
}
