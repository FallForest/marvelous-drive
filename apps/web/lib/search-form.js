import {h, raw} from './dom.js';
import {icon} from './format.js';
import {routePath, ancestorPath} from './state.js';
import {renderSelect} from './select.js';
import {createSearchClearControl} from './search-clear.js';
import {createMorph, menuFrame, mountGlass, reducedMotion, unmountGlass} from '../ui/liquid-glass.js';
import {pushLayer} from './ui.js';

const KIND_OPTIONS = [
  ['', '全部类型'],
  ['folder', '文件夹'],
  ['image', '图片'],
  ['pdf', 'PDF'],
  ['document', '文档'],
  ['sheet', '表格'],
  ['slides', '演示文稿'],
  ['video', '视频'],
  ['audio', '音频'],
  ['archive', '压缩包'],
  ['code', '代码'],
  ['other', '其他'],
];

const SCOPE_OPTIONS = [
  ['all', '全部'],
  ['name', '名称'],
  ['content', '内容'],
];

const FORM_STYLE = [
  'display:flex',
  'flex-wrap:wrap',
  'align-items:flex-end',
  'gap:10px',
  'width:100%',
  'max-width:100%',
  'min-width:0',
  'box-sizing:border-box',
  'padding:0 16px',
].join(';');

const FIELD_STYLE = [
  'display:flex',
  'flex-direction:column',
  'gap:4px',
  'flex:1 1 130px',
  'min-width:0',
  'max-width:100%',
  'box-sizing:border-box',
].join(';');

const CONTROL_STYLE = 'width:100%;min-width:0;max-width:100%;box-sizing:border-box;';

const ACTIONS_STYLE = [
  'display:flex',
  'flex-direction:row',
  'flex-wrap:wrap',
  'gap:8px',
  'flex:1 1 100%',
  'min-width:0',
  'box-sizing:border-box',
].join(';');

function dateValue(value) {
  if (!value) return '';
  const text = String(value);
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) return text;

  const date = new Date(text);
  if (Number.isNaN(date.getTime())) return '';
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function localStartIso(value) {
  if (!value) return '';
  const date = new Date(`${value}T00:00:00`);
  return Number.isNaN(date.getTime()) ? '' : date.toISOString();
}

function formatDateLabel(ymd) {
  if (!ymd) return '选择日期';
  const parts = String(ymd).split('-');
  if (parts.length !== 3) return ymd;
  return `${Number(parts[0])}年${Number(parts[1])}月${Number(parts[2])}日`;
}

function renderDatePicker({ name, value, label }) {
  let current = dateValue(value);
  const hidden = h('input', { type: 'hidden', name: name || 'updatedAfter', value: current });
  const valSpan = h('span', { class: 'select-value', text: formatDateLabel(current) });
  const trigger = h('button', {
    class: 'select search-select datepicker-trigger' + (current ? '' : ' is-placeholder'),
    type: 'button',
    'aria-haspopup': 'dialog',
    'aria-expanded': 'false',
    'aria-label': label || '选择日期',
  }, valSpan);

  const wrap = h('div', { class: 'datepicker-wrap' }, hidden, trigger);
  Object.defineProperty(wrap, 'value', {
    get() { return current; },
    set(next) {
      current = dateValue(next);
      hidden.value = current;
      valSpan.textContent = formatDateLabel(current);
      trigger.classList.toggle('is-placeholder', !current);
    },
  });

  let popover = null;
  let morph = null;
  let isOpen = false;
  let viewYear = 0;
  let viewMonth = 0;
  let releaseLayer = null;

  const closePopover = () => {
    if (!isOpen || !popover) return;
    isOpen = false;
    trigger.setAttribute('aria-expanded', 'false');
    document.removeEventListener('mousedown', onOutside, true);
    document.removeEventListener('keydown', onKey, true);
    if (releaseLayer) { const rel = releaseLayer; releaseLayer = null; rel(); }
    const el = popover;
    popover = null;
    if (morph && typeof morph.close === 'function') {
      const m = morph;
      morph = null;
      el.classList.add('is-closing');
      let finished = false;
      let fallback = 0;
      const finish = () => {
        if (finished) return;
        finished = true;
        if (fallback) { clearTimeout(fallback); fallback = 0; }
        try { m.stop(); } catch { /* noop */ }
        unmountGlass(el);
        el.remove();
      };
      fallback = setTimeout(finish, 450);
      m.close(finish);
      return;
    }
    unmountGlass(el);
    el.remove();
  };

  const onOutside = (e) => {
    if (!popover || popover.contains(e.target) || wrap.contains(e.target)) return;
    closePopover();
  };

  const onKey = (e) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      closePopover();
      if (typeof trigger.focus === 'function') trigger.focus({ preventScroll: true });
    }
  };

  const paintGrid = (titleEl, gridEl) => {
    titleEl.textContent = `${viewYear}年${viewMonth + 1}月`;
    gridEl.textContent = '';
    for (const d of ['日', '一', '二', '三', '四', '五', '六']) {
      gridEl.appendChild(h('span', { class: 'datepicker-dow', text: d }));
    }
    const firstDow = new Date(viewYear, viewMonth, 1).getDay();
    const daysInMonth = new Date(viewYear, viewMonth + 1, 0).getDate();
    const prevDays = new Date(viewYear, viewMonth, 0).getDate();
    const now = new Date();
    const todayYmd = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;

    for (let i = 0; i < firstDow; i += 1) {
      gridEl.appendChild(h('span', { class: 'datepicker-day is-outside', text: String(prevDays - firstDow + i + 1) }));
    }
    for (let day = 1; day <= daysInMonth; day += 1) {
      const ymd = `${viewYear}-${String(viewMonth + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
      const cls = 'datepicker-day'
        + (ymd === todayYmd ? ' is-today' : '')
        + (ymd === current ? ' is-selected' : '');
      gridEl.appendChild(h('button', {
        type: 'button',
        class: cls,
        text: String(day),
        on: {
          click: () => {
            wrap.value = ymd;
            closePopover();
          },
        },
      }));
    }
  };

  trigger.addEventListener('click', () => {
    if (isOpen) { closePopover(); return; }
    if (popover) {
      if (morph && typeof morph.stop === 'function') morph.stop();
      morph = null;
      unmountGlass(popover);
      popover.remove();
      popover = null;
    }
    isOpen = true;
    const seed = current ? new Date(`${current}T00:00:00`) : new Date();
    viewYear = seed.getFullYear();
    viewMonth = seed.getMonth();

    const titleEl = h('span', { class: 'datepicker-title' });
    const gridEl = h('div', { class: 'datepicker-grid' });
    const prevBtn = h('button', {
      type: 'button', class: 'icon-btn', 'aria-label': '上个月', html: icon('chevron-left', 14),
      on: { click: () => { viewMonth -= 1; if (viewMonth < 0) { viewMonth = 11; viewYear -= 1; } paintGrid(titleEl, gridEl); } },
    });
    const nextBtn = h('button', {
      type: 'button', class: 'icon-btn', 'aria-label': '下个月', html: icon('chevron-right', 14),
      on: { click: () => { viewMonth += 1; if (viewMonth > 11) { viewMonth = 0; viewYear += 1; } paintGrid(titleEl, gridEl); } },
    });
    const todayBtn = h('button', {
      type: 'button', class: 'btn btn-sm', text: '今天',
      on: {
        click: () => {
          const n = new Date();
          wrap.value = `${n.getFullYear()}-${String(n.getMonth() + 1).padStart(2, '0')}-${String(n.getDate()).padStart(2, '0')}`;
          closePopover();
        },
      },
    });
    const clearDateBtn = h('button', {
      type: 'button', class: 'btn btn-sm btn-ghost', text: '清除',
      on: { click: () => { wrap.value = ''; closePopover(); } },
    });

    paintGrid(titleEl, gridEl);
    const bodyEl = h('div', { class: 'datepicker-body' },
      h('div', { class: 'datepicker-head' }, titleEl, h('div', { class: 'datepicker-nav' }, prevBtn, nextBtn)),
      gridEl,
      h('div', { class: 'datepicker-foot' }, clearDateBtn, todayBtn),
    );
    popover = h('div', {
      class: 'datepicker-popover lg-glass lg-popover lg-squircle',
      attrs: { role: 'dialog', 'aria-label': label || '选择日期' },
    }, bodyEl);
    document.body.appendChild(popover);
    mountGlass(popover);

    const rect = trigger.getBoundingClientRect ? trigger.getBoundingClientRect() : { left: 16, bottom: 80, top: 40, width: 0, height: 0 };
    const winW = typeof window !== 'undefined' && window.innerWidth ? window.innerWidth : 1024;
    const winH = typeof window !== 'undefined' && window.innerHeight ? window.innerHeight : 768;
    const left = Math.max(8, Math.min(rect.left, winW - 280));
    const top = rect.top + 290 > winH ? Math.max(8, rect.bottom - 290) : Math.max(8, rect.top);
    if (popover.style) {
      popover.style.left = Math.round(left) + 'px';
      popover.style.top = Math.round(top) + 'px';
    }
    if (!reducedMotion && rect.width > 0 && rect.height > 0) {
      morph = createMorph(popover, { content: bodyEl, trigger });
      if (morph && typeof morph.open === 'function') {
        popover.classList.add('is-morphing');
        morph.open(menuFrame(trigger));
      }
    }
    trigger.setAttribute('aria-expanded', 'true');
    document.addEventListener('mousedown', onOutside, true);
    document.addEventListener('keydown', onKey, true);
    releaseLayer = pushLayer(() => closePopover(), true);
  });

  return wrap;
}

function field(label, control) {
  const isSearch = !!(control && (control.type === 'search' || control.classList?.contains('search-field')));
  return h(
    'label',
    {class: 'field', style: isSearch ? `${FIELD_STYLE};flex-basis:100%` : FIELD_STYLE},
    h('span', {class: 'field-label'}, label),
    control,
  );
}

export function renderSearchForm(ctx) {
  const route = (ctx && ctx.state && ctx.state.route) || {};
  const byId = ctx && ctx.index ? ctx.index.byId : null;

  const folders = [...(byId ? byId.values() : [])]
    .filter((node) => node && node.kind === 'folder')
    .map((node) => {
      const id = String(node.id);
      const path = ancestorPath(ctx.index, node.id).map((item) => item.name).join(' / ');
      return {id, path: path || node.name || id};
    })
    .sort((a, b) => a.path.localeCompare(b.path, 'zh-Hans-CN'));

  const routeQuery = route.query == null ? '' : String(route.query);
  const routeFolderId = route.folderId == null ? '' : String(route.folderId);
  const folderId = folders.some((folder) => folder.id === routeFolderId) ? routeFolderId : '';
  const staleFolderId = routeFolderId && !folderId ? routeFolderId : '';
  const routeKind = route.kind == null ? '' : String(route.kind);
  const kind = KIND_OPTIONS.some(([value]) => value === routeKind) ? routeKind : '';
  const routeScope = route.scope == null ? 'all' : String(route.scope);
  const scope = SCOPE_OPTIONS.some(([value]) => value === routeScope) ? routeScope : 'all';

  const queryInput = h('input', {
    class: 'input',
    type: 'search',
    name: 'q',
    value: routeQuery,
    placeholder: '输入关键词',
    autocomplete: 'off',
    style: CONTROL_STYLE,
  });
  const clearQueryControl = createSearchClearControl(queryInput, {ariaLabel: '清空关键词'});
  queryInput.addEventListener('input', clearQueryControl.sync);

  const queryField = h('div', { class: 'search-field' },
    raw(icon('search', 14)),
    queryInput,
    clearQueryControl.button,
  );

  // The app's own dropdown, not a <select>: the OS paints that popup, and this
  // form sits on the darkest surface in the app. `name` and `.value` keep the
  // submit handler below reading controls the way it read the native ones.
  const folderSelect = renderSelect({
    name: 'folderId',
    className: 'search-select',
    label: '文件夹',
    value: folderId || staleFolderId,
    align: 'start',
    options: [
      {value: '', label: '整个网盘'},
      ...(staleFolderId
        ? [{value: staleFolderId, label: '当前文件夹（不在列表中）'}]
        : []),
      ...folders.map((folder) => ({value: folder.id, label: folder.path})),
    ],
  });

  const kindSelect = renderSelect({
    name: 'kind',
    className: 'search-select',
    label: '文件类型',
    value: kind,
    align: 'start',
    options: KIND_OPTIONS.map(([value, label]) => ({value, label})),
  });

  const updatedAfterInput = renderDatePicker({
    name: 'updatedAfter',
    value: route.updatedAfter,
    label: '更新于之后',
  });

  const scopeSelect = renderSelect({
    name: 'scope',
    className: 'search-select',
    label: '匹配方式',
    value: scope,
    align: 'start',
    options: SCOPE_OPTIONS.map(([value, label]) => ({value, label})),
  });

  const submitButton = h('button', {class: 'btn btn-primary lg-btn-prominent', type: 'submit'}, '搜索');
  const clearButton = h(
    'button',
    {
      class: 'btn lg-btn-secondary',
      type: 'button',
      title: '清除筛选并保留关键词',
      'aria-label': '清除筛选并保留关键词',
    },
    '清除筛选',
  );

  const form = h(
    'form',
    {class: 'search-form', role: 'search', style: FORM_STYLE},
    field('关键词', queryField),
    field('文件夹', folderSelect),
    field('文件类型', kindSelect),
    field('更新于之后', updatedAfterInput),
    field('匹配方式', scopeSelect),
    h('div', {class: 'field search-form-actions', style: ACTIONS_STYLE}, submitButton, clearButton),
  );

  form.addEventListener('submit', (event) => {
    event.preventDefault();
    ctx.navigate(routePath({
      name: 'search',
      query: queryInput.value,
      folderId: folderSelect.value,
      kind: kindSelect.value,
      updatedAfter: localStartIso(updatedAfterInput.value),
      scope: scopeSelect.value,
    }));
  });

  clearButton.addEventListener('click', () => {
    folderSelect.value = '';
    kindSelect.value = '';
    updatedAfterInput.value = '';
    scopeSelect.value = 'all';

    ctx.navigate(routePath({
      name: 'search',
      query: queryInput.value,
      folderId: '',
      kind: '',
      updatedAfter: '',
      scope: 'all',
    }));
  });

  return form;
}
