/*
 * chrome.js — Topbar floating glass pills, selection bar, iOS 26/27 mobile
 * floating Tab Bar dock + Search circle, and scroll-edge chrome effects.
 *
 * Extracted from app.js so the shell orchestrator only owns routing & state.
 */

import { h, raw } from '../lib/dom.js';
import { icon } from '../lib/format.js';
import { renderBreadcrumb } from '../lib/sidebar.js';
import { getShortcutBinding, formatShortcut } from '../lib/shortcuts.js';
import { createSpring, reducedMotion } from './liquid-glass.js';

const MOBILE_TABS = [
  { key: 'drive', label: '云盘', icon: 'harddrive', path: '/' },
  { key: 'starred', label: '星标', icon: 'star', path: '/starred' },
  { key: 'shares', label: '分享', icon: 'share', path: '/shares' },
  { key: 'trash', label: '回收站', icon: 'trash', path: '/trash' },
];

/** Floating glass topbar contents: sidebar toggle, breadcrumb capsule, centered collapsed-sidebar tab capsule, and action capsule. */
export function renderTopbar(ctx, { onToggleNav, onExpandSidebar, onNavigate, sidebarCollapsed, onRefresh, onOpenSettings, downloadEntryEl }) {
  const routeName = ctx && ctx.state && ctx.state.route ? ctx.state.route.name : 'drive';
  const activeKey = MOBILE_TABS.some((t) => t.key === routeName) ? routeName : 'drive';
  const topNavTabs = MOBILE_TABS.map((tab) => h('button', {
    class: 'top-nav-tab',
    attrs: { type: 'button', 'data-nav-tab': tab.key, 'aria-current': activeKey === tab.key ? 'page' : null },
    text: tab.label,
    on: { click: () => onNavigate && onNavigate(tab.path) },
  }));

  const topNavCapsule = h('nav', {
    class: 'top-nav-capsule lg-glass',
    attrs: {
      'aria-label': '主导航',
      hidden: sidebarCollapsed ? null : 'hidden',
    },
  },
    h('button', {
      class: 'icon-btn top-nav-expand',
      attrs: { type: 'button', 'aria-label': '显示边栏', title: '显示边栏' },
      html: icon('sidebar', 16),
      on: { click: () => onExpandSidebar && onExpandSidebar() },
    }),
    h('span', { class: 'top-nav-sep', attrs: { 'aria-hidden': 'true' } }),
    h('div', { class: 'top-nav-track' },
      h('span', { class: 'lg-pill-indicator', attrs: { 'aria-hidden': 'true' } }),
      ...topNavTabs,
    ),
  );

  return [
    h('button', {
      class: 'icon-btn nav-toggle lg-glass lg-pressable',
      attrs: { type: 'button', 'aria-label': '切换侧边栏', 'aria-expanded': 'false', 'aria-controls': 'shell' },
      html: icon('sidebar', 16),
      on: { click: onToggleNav },
    }),
    h('div', { class: 'crumbs-pill lg-glass' }, renderBreadcrumb(ctx)),
    topNavCapsule,
    h('div', { class: 'top-actions lg-glass' },
      h('button', {
        class: 'icon-btn',
        attrs: { type: 'button', 'aria-label': '设置', title: '设置' },
        html: icon('settings', 15),
        on: { click: onOpenSettings },
      }),
      downloadEntryEl,
      h('button', {
        class: 'icon-btn',
        attrs: { type: 'button', 'aria-label': '刷新', title: '刷新 (R)' },
        html: icon('refresh', 15),
        on: { click: onRefresh },
      }),
    ),
  ];
}

/** Floating glass selection bar mounted in .selection-slot. */
export function renderSelectionBar({ nodes, count, inTrash, onRestore, onDownload, onMove, onCopy, onDelete, onClear }) {
  const status = h('b', {
    text: '已选择 ' + count + ' 项',
    attrs: inTrash ? { 'aria-live': 'polite' } : {},
  });

  let restoreBtn = null;
  if (inTrash) {
    restoreBtn = h('button', {
      class: 'btn btn-sm', attrs: { type: 'button', 'aria-label': '还原所选项目' },
      on: {
        click: async () => {
          const label = status.textContent;
          restoreBtn.disabled = true;
          restoreBtn.setAttribute('aria-busy', 'true');
          try {
            await onRestore(nodes, (done, total) => {
              status.textContent = '还原中 ' + done + '/' + total;
            });
          } finally {
            if (status.isConnected) status.textContent = label;
            if (restoreBtn.isConnected) {
              restoreBtn.disabled = false;
              restoreBtn.removeAttribute('aria-busy');
            }
          }
        },
      },
    }, raw(icon('rotate-ccw', 13)), h('span', { class: 'sel-action-label', text: '还原' }));
  }

  const statusPill = h('div', { class: 'sel-pill sel-status lg-glass' }, status);

  const primaryActions = inTrash
    ? [restoreBtn]
    : [
      h('button', {
        class: 'btn btn-sm', attrs: { type: 'button', 'aria-label': '下载所选项目', title: getShortcutBinding('downloadArchive') ? formatShortcut(getShortcutBinding('downloadArchive')) : null },
        on: { click: () => onDownload(nodes) },
      }, raw(icon('download', 13)), h('span', { class: 'sel-action-label', text: '下载' })),
      h('button', {
        class: 'btn btn-sm', attrs: { type: 'button', 'aria-label': '将所选项目移动到…', title: getShortcutBinding('moveSelected') ? formatShortcut(getShortcutBinding('moveSelected')) : null },
        on: { click: () => onMove(nodes) },
      }, raw(icon('move', 13)), h('span', { class: 'sel-action-label', text: '移动到…' })),
      typeof onCopy === 'function'
        ? h('button', {
          class: 'btn btn-sm', attrs: { type: 'button', 'aria-label': '将所选项目复制到…' },
          on: { click: () => onCopy(nodes) },
        }, raw(icon('copy', 13)), h('span', { class: 'sel-action-label', text: '复制到…' }))
        : null,
    ].filter(Boolean);

  const deleteLabel = inTrash ? '永久删除' : '删除';
  const deleteAriaLabel = inTrash ? '永久删除所选项目' : '删除所选项目';
  const deleteBtn = h('button', {
    class: 'btn btn-sm sel-delete',
    attrs: { type: 'button', 'aria-label': deleteAriaLabel },
    on: { click: () => onDelete(nodes) },
  }, raw(icon('trash', 13)), h('span', { class: 'sel-action-label', text: deleteLabel }));

  return h('div', { class: 'sel-bar', attrs: { role: 'region', 'aria-label': '批量操作' } },
    statusPill,
    h('div', { class: 'sel-pill sel-actions lg-glass' }, ...primaryActions),
    h('div', { class: 'sel-pill sel-danger lg-glass' }, deleteBtn),
    h('span', { class: 'push' }),
    h('button', {
      class: 'icon-btn sel-close lg-glass lg-pressable',
      attrs: { type: 'button', 'aria-label': '取消选择' },
      html: icon('x', 15),
      on: { click: onClear },
    }),
  );
}

/**
 * Mobile iOS 26/27 floating bottom Tab Bar + independent Search circle.
 * Includes a spring-animated translucent selection droplet.
 */
export function createMobileDock({ onNavigate, onSearch }) {
  const droplet = h('span', { class: 'lg-droplet', attrs: { 'aria-hidden': 'true' } });
  const tabEls = MOBILE_TABS.map((tab) => h('button', {
    class: 'mobile-tab',
    attrs: { type: 'button', 'data-tab': tab.key },
    on: { click: () => onNavigate(tab.path) },
  }, raw(icon(tab.icon, 20)), h('span', { text: tab.label })));

  const tabbar = h('nav', {
    class: 'mobile-tabbar lg-glass',
    attrs: { 'aria-label': '底部标签页' },
  }, droplet, ...tabEls);

  const searchBtn = h('button', {
    class: 'mobile-search-btn lg-glass lg-pressable',
    attrs: { type: 'button', 'aria-label': '搜索文件' },
    html: icon('search', 20),
    on: { click: onSearch },
  });

  const dock = h('div', { class: 'mobile-dock' }, tabbar, searchBtn);

  // Animate both edges, not width. The leading edge stretches ahead of
  // the trailing edge and an interrupted change preserves their velocities.
  const left = createSpring();
  const right = createSpring();
  const lens = createSpring({ value: 0 }, { duration: 0.2, bounce: 0.1 });
  let baseWidth = 0;
  let currentIdx = 0;
  let framePending = false;

  function paintDroplet() {
    if (!baseWidth) return;
    const scale = Math.max(0.7, (right.x - left.x) / baseWidth);
    const l = Math.max(0, Math.min(1, lens.x));
    droplet.style.transform = 'translateX(' + (left.x - 4).toFixed(2) + 'px) scaleX(' + scale.toFixed(4) + ')';
    if (droplet.style && typeof droplet.style.setProperty === 'function') {
      droplet.style.setProperty('--lg-lens', l.toFixed(3));
    }
  }
  left.on(paintDroplet);
  right.on(paintDroplet);
  lens.on(paintDroplet);

  function positionDroplet(index, immediate = false) {
    if (!tabbar.isConnected || droplet.hidden) return;
    const tab = tabEls[index];
    const width = tab.offsetWidth;
    if (!width) {
      // display:none on desktop. Never cache a guessed position for mobile.
      baseWidth = 0;
      return;
    }
    const x = tab.offsetLeft;
    const snap = !baseWidth || immediate || reducedMotion;
    if (baseWidth !== width) {
      baseWidth = width;
      droplet.style.width = width + 'px';
    }
    if (snap) {
      left.snap(x);
      right.snap(x + width);
      if (!drag?.active) lens.snap(0);
    } else if (left.target !== x || right.target !== x + width) {
      const forward = x > left.x;
      const lead = { duration: 0.38, bounce: 0.24 };
      const trail = { duration: 0.47, bounce: 0.14 };
      lens.to(1);
      const settleLens = () => {
        if (!drag?.active) lens.to(0, { duration: 0.22, bounce: 0 });
      };
      left.to(x, forward ? trail : { ...lead, onDone: settleLens });
      right.to(x + width, forward ? { ...lead, onDone: settleLens } : trail);
    }
  }

  // Observe the platter itself: rotating, resizing a split view or crossing
  // the desktop breakpoint need not cause a route update.
  if (typeof ResizeObserver === 'function') {
    const observer = new ResizeObserver(() => {
      if (!tabbar.isConnected) { observer.disconnect(); return; }
      positionDroplet(currentIdx, true);
    });
    observer.observe(tabbar);
  }

  // Horizontal scrub previews only. Keep ordinary clicks and keyboard
  // activation native; capture on the nav only after the drag is deliberate.
  let drag = null;
  function hitTab(event) {
    return tabEls.findIndex((tab) => {
      const rect = tab.getBoundingClientRect();
      return event.clientX >= rect.left && event.clientX <= rect.right
        && event.clientY >= rect.top && event.clientY <= rect.bottom;
    });
  }
  tabbar.addEventListener('pointerdown', (event) => {
    if (drag || event.isPrimary === false || event.button !== 0 || droplet.hidden) return;
    if (hitTab(event) < 0 || !tabbar.setPointerCapture) return;
    drag = { id: event.pointerId, x: event.clientX, active: false };
  });
  tabbar.addEventListener('pointermove', (event) => {
    if (!drag || drag.id !== event.pointerId) return;
    if (!drag.active) {
      if (Math.abs(event.clientX - drag.x) < 6) return;
      tabbar.setPointerCapture(event.pointerId);
      drag.active = true;
      tabbar.dataset.scrubbing = 'true';
      lens.to(1);
    }
    const index = hitTab(event);
    positionDroplet(index < 0 ? currentIdx : index);
  });
  function endScrub(event) {
    if (!drag || drag.id !== event.pointerId) return;
    const active = drag.active;
    drag = null;
    if (!active) return;
    tabbar.removeAttribute('data-scrubbing');
    lens.to(0, { duration: 0.22, bounce: 0 });
    const index = event.type === 'pointerup' ? hitTab(event) : -1;
    positionDroplet(index < 0 ? currentIdx : index);
    if (index >= 0 && index !== currentIdx) onNavigate(MOBILE_TABS[index].path);
  }
  tabbar.addEventListener('pointerup', endScrub);
  tabbar.addEventListener('pointercancel', endScrub);
  tabbar.addEventListener('pointerleave', (event) => {
    if (!drag?.active) endScrub(event);
  });
  tabbar.addEventListener('lostpointercapture', (event) => {
    // Touch transfers implicit capture from the child button onto the nav.
    if (event.target === tabbar) endScrub(event);
  });

  return {
    el: dock,
    update(route) {
      const routeName = route && route.name ? route.name : 'drive';
      const isSearch = routeName === 'search';
      searchBtn.setAttribute('aria-current', isSearch ? 'page' : 'false');
      const idx = MOBILE_TABS.findIndex((t) => t.key === routeName);
      const activeIdx = idx >= 0 ? idx : 0;
      tabEls.forEach((btn, i) => {
        btn.setAttribute('aria-current', !isSearch && i === activeIdx ? 'page' : 'false');
      });
      droplet.hidden = isSearch;
      if (isSearch) { baseWidth = 0; return; }
      currentIdx = activeIdx;
      if (framePending) return;
      const sync = () => {
        framePending = false;
        if (!drag?.active) positionDroplet(currentIdx);
      };
      framePending = true;
      if (typeof requestAnimationFrame === 'function') requestAnimationFrame(sync);
      else sync();
    },
    setCondensed(condensed) {
      dock.classList.toggle('is-condensed', Boolean(condensed));
    },
  };
}

/**
 * Attaches iOS 27 scroll-edge luminance/scrim transitions and mobile dock
 * condensation to the main view scroller.
 */
export function bindScrollChrome(viewEl, mainEl, dock) {
  if (!viewEl || !mainEl) return;
  // Toolbar height varies with the route, sorting label, wrapping and zoom.
  // ResizeObserver runs after layout and before paint, with no scroll-time reads.
  const toolbar = mainEl.querySelector('.toolbar');
  if (toolbar && typeof ResizeObserver === 'function') {
    const observer = new ResizeObserver(() => {
      if (!mainEl.isConnected) { observer.disconnect(); return; }
      mainEl.style.setProperty('--chrome-top-clearance',
        'calc(var(--topbar-h) + ' + toolbar.offsetHeight + 'px)');
    });
    observer.observe(toolbar);
  }

  let lastY = 0;
  const topEdge = mainEl.querySelector('.lg-scroll-edge-top');
  viewEl.addEventListener('scroll', () => {
    const y = Math.max(0, viewEl.scrollTop || 0);
    const scrolled = y > 4;
    mainEl.classList.toggle('is-scrolled', scrolled);
    if (topEdge && topEdge.style) {
      topEdge.style.opacity = String(Math.min(1, y / 24).toFixed(3));
    }
    // Track cumulative travel, not the delta of one frame. Trackpads and
    // high-refresh touch screens often advance less than 8px per event.
    if (dock && (y <= 16 || Math.abs(y - lastY) >= 10)) {
      if (y > 48 && y > lastY) dock.setCondensed(true);
      else if (y < lastY || y <= 16) dock.setCondensed(false);
      lastY = y;
    }
  }, { passive: true });
}
