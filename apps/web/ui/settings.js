/*
 * settings.js — unified Apple iOS 27 / iPadOS 27 Split-View Settings dialog.
 *
 * Left rail holds 4 category tabs + pinned Sign Out:
 *   1. 外观与玻璃 (Theme mode, iOS 27 Liquid Glass Opacity slider, Glass preset)
 *   2. 传输       (Concurrent upload & download limits)
 *   3. 键盘与快捷键 (iOS Toggle for single-key shortcuts + customizable 2-column grid)
 *   4. 工作区与系统 (Team, Activity Log, Duplicates, Updates)
 *
 * Right detail pane renders only the active category so the dialog stays compact.
 */

import { h, raw } from '../lib/dom.js';
import { icon } from '../lib/format.js';
import { dialog, toast } from '../lib/ui.js';
import {
  SHORTCUT_ACTIONS,
  shortcutsEnabled,
  setShortcutsEnabled,
  getShortcutBinding,
  hasCustomShortcutBindings,
  setShortcutBinding,
  resetShortcutBinding,
  resetAllShortcutBindings,
  eventToBinding,
  formatShortcut,
  setRecordingShortcut,
} from '../lib/shortcuts.js';
import { transferSettingsFor } from '../lib/transfer-settings.js';
import {
  getThemeMode, setThemeMode,
  getOpacityPref, setOpacityPref,
  getGlassStyle, setGlassStyle,
  getReducedTransparencyPref, setReducedTransparencyPref,
} from './appearance.js';
import { mountAllGlass } from './liquid-glass.js';

const SETTINGS_TABS = [
  { id: 'appearance', label: '外观与玻璃', shortLabel: '外观', icon: 'sun', bg: '#007AFF', description: '管理主题模式、Liquid Glass 不透明度与材质风格。' },
  { id: 'transfer', label: '传输', shortLabel: '传输', icon: 'arrow-up', bg: '#34C759', description: '调整同时上传与下载的最大并发队列数。' },
  { id: 'keyboard', label: '键盘与快捷键', shortLabel: '快捷键', icon: 'keyboard', bg: '#5856D6', description: '自定义单键开关与常用操作快捷键绑定。' },
  { id: 'system', label: '工作区与系统', shortLabel: '系统', icon: 'settings', bg: '#FF9500', description: '管理账号资料、密码安全、团队成员、操作日志与重复文件。' },
];

const GLASS_ICON_CLEAR = '<svg viewBox="0 0 20 20" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><rect x="3" y="5" width="9" height="9" rx="2.5"/><rect x="8" y="6" width="9" height="9" rx="2.5"/></svg>';
const GLASS_ICON_TINTED = '<svg viewBox="0 0 20 20" width="16" height="16" fill="none" aria-hidden="true"><rect x="3" y="5" width="9" height="9" rx="2.5" stroke="currentColor" stroke-width="1.5" opacity=".55"/><rect x="8" y="6" width="9" height="9" rx="2.5" fill="currentColor" stroke="currentColor" stroke-width="1.2"/></svg>';

function summaryHeaderCard(tab) {
  return h('div', { class: 'settings-summary lg-squircle' },
    h('span', { class: 'settings-summary-icon lg-squircle', style: { background: tab.bg }, 'aria-hidden': 'true' }, raw(icon(tab.icon, 26))),
    h('div', { class: 'settings-summary-copy' },
      h('h3', { text: tab.label }),
      h('p', { text: tab.description }),
    ),
  );
}

function glyphBox(name, bg) {
  return h('span', {
    class: 'ios-glyph',
    style: { background: bg },
    'aria-hidden': 'true',
  }, raw(icon(name)));
}

function stepperControl({ value, min, max, label, onChange }) {
  let current = value;
  const valEl = h('span', { class: 'settings-stepper-val', text: String(current) });
  const minus = h('button', {
    type: 'button',
    'aria-label': `减少${label}`,
    text: '−',
  });
  const plus = h('button', {
    type: 'button',
    'aria-label': `增加${label}`,
    text: '+',
  });
  const sync = () => {
    valEl.textContent = String(current);
    minus.disabled = current <= min;
    plus.disabled = current >= max;
  };
  minus.addEventListener('click', () => {
    if (current <= min) return;
    current -= 1;
    sync();
    onChange(current);
  });
  plus.addEventListener('click', () => {
    if (current >= max) return;
    current += 1;
    sync();
    onChange(current);
  });
  sync();
  return h('div', { class: 'settings-stepper-wrap' },
    valEl,
    h('div', { class: 'lg-stepper' }, minus, h('span', { class: 'lg-stepper-divider', 'aria-hidden': 'true' }), plus),
  );
}

/**
 * Opens the unified Split-View Settings dialog.
 * Returns the dialog handle `{ el, close, ... }`.
 */
export function openSettingsDialog({
  user,
  onSaveTransfer,
  onEditProfile,
  onChangePassword,
  onRevokeSessions,
  onOpenTeam,
  onOpenActivity,
  onOpenDuplicates,
  onOpenUpdates,
  onSignOut,
} = {}) {
  let dlg = null;
  let activeTab = SETTINGS_TABS[0].id;
  const userId = user && user.id != null ? user.id : null;
  let transfer = transferSettingsFor(userId);

  let recordingId = null;
  let conflictState = null;
  let keyListenerTarget = null;
  let keyListenerFn = null;

  function stopRecording() {
    if (keyListenerTarget && keyListenerFn) {
      try { keyListenerTarget.removeEventListener('keydown', keyListenerFn, true); } catch { /* detached */ }
    }
    keyListenerTarget = null;
    keyListenerFn = null;
    recordingId = null;
    setRecordingShortcut(false);
  }

  const applyTransfer = (patch) => {
    const prev = { ...transfer };
    transfer = { ...transfer, ...patch };
    if (typeof onSaveTransfer === 'function' && userId !== null) {
      try {
        onSaveTransfer(transfer, userId);
      } catch (error) {
        transfer = prev;
        toast((error && error.message) || '保存传输设置失败。', { type: 'error' });
      }
    } else {
      toast('传输设置已更新。', { type: 'info' });
    }
  };

  const navRow = (label, iconName, color, handler, value) => h('button', {
    type: 'button',
    class: 'settings-row',
    on: {
      click: () => {
        if (dlg) dlg.close();
        if (typeof handler === 'function') handler();
      },
    },
  },
    glyphBox(iconName, color),
    h('span', { class: 'settings-row-label', text: label }),
    value ? h('span', { class: 'settings-row-val', text: value }) : null,
    h('span', { class: 'settings-chevron', 'aria-hidden': 'true' }, raw(icon('chevron-right'))),
  );

  function buildAppearancePane() {
    const mode = getThemeMode();
    const themeBtns = [
      { id: 'auto', label: '自动' },
      { id: 'light', label: '浅色' },
      { id: 'dark', label: '深色' },
    ].map((opt) => h('button', {
      type: 'button',
      class: 'seg-btn',
      'aria-pressed': mode === opt.id ? 'true' : 'false',
      text: opt.label,
      on: {
        click: () => {
          setThemeMode(opt.id);
          themeBtns.forEach((b, idx) => b.setAttribute('aria-pressed', idx === ['auto', 'light', 'dark'].indexOf(opt.id) ? 'true' : 'false'));
        },
      },
    }));

    const opacity = getOpacityPref();
    const initPct = Math.round(opacity * 100);
    const formatOpacityPct = (pct) => (pct === 60 ? '60%（默认）' : `${pct}%`);
    const formatBadge = (pct) => `${pct < 35 ? '清透' : pct > 75 ? '着色' : '平衡'} · ${pct}%`;
    const opacityValue = h('b', { text: formatOpacityPct(initPct) });
    const previewBadge = h('span', { class: 'settings-preview-badge', text: formatBadge(initPct) });
    const slider = h('input', {
      type: 'range',
      class: 'lg-slider-range',
      min: '0',
      max: '100',
      value: String(initPct),
      style: { '--lg-slider-pct': `${initPct}%`, '--lg-slider-ratio': String(opacity) },
      'aria-label': '液态玻璃透明度',
      on: {
        input: (e) => {
          const pct = Number(e.target.value || 0);
          setOpacityPref(pct / 100);
          slider.style.setProperty('--lg-slider-pct', `${pct}%`);
          slider.style.setProperty('--lg-slider-ratio', String(pct / 100));
          opacityValue.textContent = formatOpacityPct(pct);
          previewBadge.textContent = formatBadge(pct);
        },
      },
    });

    const style = getGlassStyle();
    const styleBtns = [
      { id: 'regular', label: 'iOS 27 默认' },
      { id: 'regular-26', label: 'iOS 26 清透' },
    ].map((opt) => h('button', {
      type: 'button',
      class: 'seg-btn',
      'aria-pressed': style === opt.id ? 'true' : 'false',
      text: opt.label,
      on: {
        click: () => {
          setGlassStyle(opt.id);
          styleBtns.forEach((b, idx) => b.setAttribute('aria-pressed', idx === ['regular', 'regular-26'].indexOf(opt.id) ? 'true' : 'false'));
        },
      },
    }));

    let reducedTransparency = getReducedTransparencyPref();
    const rtSwitch = h('button', {
      type: 'button',
      class: 'lg-switch',
      role: 'switch',
      'aria-checked': reducedTransparency ? 'true' : 'false',
      'aria-label': '降低透明度',
      on: {
        click: () => {
          reducedTransparency = setReducedTransparencyPref(!reducedTransparency);
          rtSwitch.setAttribute('aria-checked', reducedTransparency ? 'true' : 'false');
        },
      },
    });

    return h('div', { class: 'settings-pane-stack' },
      summaryHeaderCard(SETTINGS_TABS[0]),
      h('section', { class: 'settings-group' },
        h('h3', { class: 'settings-group-title', text: '外观模式' }),
        h('div', { class: 'settings-card' },
          h('div', { class: 'settings-row no-glyph' },
            h('span', { class: 'settings-row-label', text: '主题' }),
            h('div', { class: 'segmented', 'data-lg-surface': 'control', role: 'group', 'aria-label': '主题模式' }, ...themeBtns),
          ),
        ),
      ),
      h('section', { class: 'settings-group' },
        h('h3', { class: 'settings-group-title', text: '液态玻璃材质' }),
        h('div', { class: 'settings-card' },
          h('div', { class: 'settings-preview-strip', 'aria-hidden': 'true' },
            h('span', { class: 'settings-preview-backdrop', text: 'Aa 123 · Liquid Glass · 0123456789' }),
            h('div', { class: 'settings-preview-pill lg-glass', 'data-lg-surface': 'control' },
              h('span', { text: 'Liquid Glass 实时预览' }),
            ),
            h('div', { class: 'settings-preview-circle lg-glass', 'data-lg-surface': 'control' },
              raw(icon('search', 16)),
            ),
            previewBadge,
          ),
          h('div', { class: 'settings-slider-box' },
            h('div', { class: 'settings-slider-head' },
              h('span', { text: '透明度调节' }),
              opacityValue,
            ),
            h('div', { class: 'settings-slider-row' },
              h('span', { class: 'settings-slider-end', title: '透明' }, raw(GLASS_ICON_CLEAR), h('span', { text: '透明' })),
              h('div', { class: 'settings-slider-track-wrap lg-slider' },
                h('span', { class: 'settings-slider-tick', 'aria-hidden': 'true' }),
                slider,
              ),
              h('span', { class: 'settings-slider-end', title: '色调' }, raw(GLASS_ICON_TINTED), h('span', { text: '色调' })),
            ),
          ),
          h('div', { class: 'settings-row no-glyph' },
            h('span', { class: 'settings-row-label' },
              '降低透明度',
              h('span', { class: 'settings-row-sub', text: '关闭玻璃折射与半透明效果，改用纯色背景' }),
            ),
            rtSwitch,
          ),
          h('div', { class: 'settings-row no-glyph' },
            h('span', { class: 'settings-row-label', text: '材质风格' }),
            h('div', { class: 'segmented', 'data-lg-surface': 'control', role: 'group', 'aria-label': '玻璃材质风格' }, ...styleBtns),
          ),
        ),
      ),
    );
  }

  function buildTransferPane() {
    return h('div', { class: 'settings-pane-stack' },
      summaryHeaderCard(SETTINGS_TABS[1]),
      h('section', { class: 'settings-group' },
        h('h3', { class: 'settings-group-title', text: '传输并发' }),
        h('div', { class: 'settings-card' },
          h('div', { class: 'settings-row' },
            glyphBox('arrow-up', '#34C759'),
            h('span', { class: 'settings-row-label' },
              '同时上传',
              h('span', { class: 'settings-row-sub', text: '最大并发上传任务数（1–6）' }),
            ),
            stepperControl({
              value: transfer.upload,
              min: 1,
              max: 6,
              label: '同时上传数',
              onChange: (v) => applyTransfer({ upload: v }),
            }),
          ),
          h('div', { class: 'settings-row' },
            glyphBox('arrow-down', '#007AFF'),
            h('span', { class: 'settings-row-label' },
              '同时下载',
              h('span', { class: 'settings-row-sub', text: '最大并发下载任务数（1–4）' }),
            ),
            stepperControl({
              value: transfer.download,
              min: 1,
              max: 4,
              label: '同时下载数',
              onChange: (v) => applyTransfer({ download: v }),
            }),
          ),
        ),
        h('p', { class: 'settings-group-foot', text: '更改会立即应用并保存在当前浏览器中。' }),
      ),
    );
  }

  function buildKeyboardPane() {
    const shortcutSwitch = h('button', {
      type: 'button',
      class: 'lg-switch',
      role: 'switch',
      'aria-label': '单键快捷键',
      'aria-checked': shortcutsEnabled() ? 'true' : 'false',
      on: {
        click: () => {
          const next = setShortcutsEnabled(!shortcutsEnabled());
          shortcutSwitch.setAttribute('aria-checked', next ? 'true' : 'false');
        },
      },
    }, h('span', { class: 'lg-switch-knob' }));

    const resetAllBtn = h('button', {
      type: 'button',
      class: 'settings-link-btn',
      text: '恢复默认',
      disabled: !hasCustomShortcutBindings(),
      on: {
        click: () => {
          stopRecording();
          conflictState = null;
          resetAllShortcutBindings();
          renderKeyboardGroup();
        },
      },
    });

    const gridEl = h('div', { class: 'settings-shortcuts-grid' });
    const keycaps = new Map();
    const noticeHost = h('div', { class: 'settings-keyboard-notes' });

    function startRecording(actionId) {
      if (recordingId === actionId) {
        stopRecording();
        renderKeyboardGroup();
        return;
      }
      stopRecording();
      conflictState = null;
      recordingId = actionId;
      setRecordingShortcut(true);

      const target = (typeof window !== 'undefined' && typeof window.addEventListener === 'function')
        ? window
        : (typeof document !== 'undefined' ? document : null);

      const onRecordKey = (e) => {
        if (!recordingId) return;
        // Tab (and Shift+Tab) must keep its normal dialog navigation.
        if (e.key === 'Tab') {
          stopRecording();
          renderKeyboardGroup();
          return;
        }
        e.preventDefault();
        if (typeof e.stopPropagation === 'function') e.stopPropagation();
        if (typeof e.stopImmediatePropagation === 'function') e.stopImmediatePropagation();

        if (e.key === 'Escape') {
          stopRecording();
          renderKeyboardGroup();
          return;
        }
        const restore = e.key === 'Backspace';
        const binding = restore ? null : eventToBinding(e);
        if (!restore && !binding) return;

        const id = recordingId;
        const result = restore ? resetShortcutBinding(id) : setShortcutBinding(id, binding);
        stopRecording();
        if (!result.ok && result.conflictId) {
          conflictState = {
            actionId: id,
            binding: result.binding,
            conflictLabel: result.conflictLabel,
          };
        }
        renderKeyboardGroup(Boolean(conflictState));
      };

      if (target) {
        keyListenerTarget = target;
        keyListenerFn = onRecordKey;
        target.addEventListener('keydown', onRecordKey, true);
      }
      renderKeyboardGroup();
    }

    function renderKeyboardGroup(focusConflict = false) {
      resetAllBtn.disabled = !hasCustomShortcutBindings();

      // Keep the focused keycap mounted during recording, cancellation and Tab.
      for (const action of SHORTCUT_ACTIONS) {
        let capBtn = keycaps.get(action.id);
        if (!capBtn) {
          capBtn = h('button', {
            type: 'button',
            class: 'settings-keycap',
            'data-action-id': action.id,
            on: { click: () => startRecording(action.id) },
          });
          keycaps.set(action.id, capBtn);
          gridEl.appendChild(h('div', { class: 'settings-shortcut-cell' },
            h('span', { class: 'settings-shortcut-label', text: action.label }),
            capBtn,
          ));
        }
        const current = getShortcutBinding(action.id);
        const isRec = recordingId === action.id;
        capBtn.classList.toggle('is-custom', current !== action.defaultBinding);
        capBtn.classList.toggle('is-recording', isRec);
        capBtn.textContent = isRec ? '按下按键…' : formatShortcut(current);
        capBtn.setAttribute('aria-label', `${action.label}快捷键：${isRec ? '正在录制' : formatShortcut(current)}`);
      }

      noticeHost.textContent = '';
      if (recordingId) {
        noticeHost.appendChild(h('p', {
          class: 'settings-group-foot settings-record-hint',
          text: '请按下新的快捷键 · 按 Backspace 恢复默认 · 按 Esc 取消',
        }));
      } else if (conflictState) {
        const snap = conflictState;
        const replace = h('button', {
          type: 'button',
          class: 'settings-link-btn',
          text: '替换',
          'aria-label': `替换“${snap.conflictLabel}”的快捷键 ${formatShortcut(snap.binding)}`,
          on: {
            click: () => {
              setShortcutBinding(snap.actionId, snap.binding, { force: true });
              conflictState = null;
              renderKeyboardGroup();
              keycaps.get(snap.actionId)?.focus();
            },
          },
        });
        noticeHost.appendChild(h('div', { class: 'settings-conflict-note' },
          h('span', { text: `“${formatShortcut(snap.binding)}”已分配给“${snap.conflictLabel}”。` }),
          replace,
        ));
        if (focusConflict) replace.focus();
      }
    }

    renderKeyboardGroup();

    return h('div', { class: 'settings-pane-stack' },
      summaryHeaderCard(SETTINGS_TABS[2]),
      h('section', { class: 'settings-group' },
        h('h3', { class: 'settings-group-title', text: '单键快捷键' }),
        h('div', { class: 'settings-card' },
          h('div', { class: 'settings-row' },
            glyphBox('sliders', '#5856D6'),
            h('span', { class: 'settings-row-label' },
              '允许单键操作',
              h('span', { class: 'settings-row-sub', text: '包含 /、R、? 等单字符快捷键（WCAG 2.1.4）' }),
            ),
            shortcutSwitch,
          ),
        ),
        h('p', { class: 'settings-group-foot', text: '关闭后，单个字符键将不会触发快捷操作，组合键仍可正常使用。' }),
      ),
      h('section', { class: 'settings-group' },
        h('div', { class: 'settings-group-head' },
          h('h3', { class: 'settings-group-title', text: '自定义快捷键' }),
          resetAllBtn,
        ),
        h('div', { class: 'settings-card' }, gridEl),
        noticeHost,
      ),
      h('p', {
        class: 'settings-group-foot',
        text: '通用操作：空格 选择 · Esc 取消或关闭 · Ctrl / ⌘ + 点击 多选 · Shift + 点击 连选。',
      }),
    );
  }

  function buildSystemPane() {
    const profileValue = user && user.name ? user.name : '';
    return h('div', { class: 'settings-pane-stack' },
      summaryHeaderCard(SETTINGS_TABS[3]),
      h('section', { class: 'settings-group' },
        h('h3', { class: 'settings-group-title', text: '账号与安全' }),
        h('div', { class: 'settings-card' },
          navRow('显示名称', 'user', '#007AFF', onEditProfile, profileValue),
          navRow('修改密码', 'key', '#5856D6', onChangePassword),
          navRow('退出其他设备', 'shield', '#FF3B30', onRevokeSessions),
        ),
        user && user.email
          ? h('p', { class: 'settings-group-foot', text: `当前账号：${user.email}` })
          : null,
      ),
      h('section', { class: 'settings-group' },
        h('h3', { class: 'settings-group-title', text: '工作区与系统' }),
        h('div', { class: 'settings-card' },
          navRow('团队与成员', 'user', '#007AFF', onOpenTeam),
          navRow('操作日志', 'clock', '#FF9500', onOpenActivity),
          navRow('重复文件清理', 'harddrive', '#5856D6', onOpenDuplicates),
          navRow('更新记录', 'book-open', '#34C759', onOpenUpdates),
        ),
      ),
      onSignOut
        ? h('section', { class: 'settings-group settings-mobile-signout' },
            h('div', { class: 'settings-card' },
              h('button', {
                type: 'button',
                class: 'settings-row settings-danger-row',
                on: {
                  click: () => {
                    if (dlg) dlg.close();
                    onSignOut();
                  },
                },
              },
                glyphBox('log-out', '#FF3B30'),
                h('span', { class: 'settings-row-label', text: '退出登录' }),
              ),
            ),
          )
        : null,
    );
  }

  const pane = h('div', {
    class: 'settings-pane',
    role: 'tabpanel',
    'aria-label': SETTINGS_TABS[0].label,
  });

  const tabButtons = [];

  function renderPane(tabId) {
    stopRecording();
    conflictState = null;
    activeTab = tabId;
    const meta = SETTINGS_TABS.find((t) => t.id === tabId) || SETTINGS_TABS[0];
    pane.setAttribute('aria-label', meta.label);
    pane.textContent = '';
    if (tabId === 'appearance') pane.appendChild(buildAppearancePane());
    else if (tabId === 'transfer') pane.appendChild(buildTransferPane());
    else if (tabId === 'keyboard') pane.appendChild(buildKeyboardPane());
    else pane.appendChild(buildSystemPane());
    tabButtons.forEach((btn) => {
      btn.setAttribute('aria-selected', btn.dataset.tab === tabId ? 'true' : 'false');
    });
    mountAllGlass(pane);
  }

  for (const tab of SETTINGS_TABS) {
    const btn = h('button', {
      type: 'button',
      class: 'settings-tab',
      role: 'tab',
      'data-tab': tab.id,
      'aria-selected': tab.id === activeTab ? 'true' : 'false',
      on: { click: () => renderPane(tab.id) },
    },
      glyphBox(tab.icon, tab.bg),
      h('span', { class: 'settings-tab-label', text: tab.label }),
      h('span', { class: 'settings-tab-short', 'aria-hidden': 'true', text: tab.shortLabel }),
    );
    tabButtons.push(btn);
  }

  const railFoot = onSignOut
    ? h('div', { class: 'settings-rail-foot' },
        h('button', {
          type: 'button',
          class: 'settings-tab settings-tab-danger',
          on: {
            click: () => {
              if (dlg) dlg.close();
              onSignOut();
            },
          },
        },
          glyphBox('log-out', '#FF3B30'),
          h('span', { class: 'settings-tab-label', text: '退出登录' }),
        ),
      )
    : null;

  const rail = h('aside', { class: 'settings-rail' },
    h('div', { class: 'settings-rail-nav', role: 'tablist', 'aria-label': '设置分类' }, ...tabButtons),
    railFoot,
  );

  const body = h('div', { class: 'settings-split' }, rail, pane);

  dlg = dialog({
    title: '设置',
    description: user && user.email ? user.email : '个人云盘偏好与快捷键',
    body,
    onClose: stopRecording,
  });

  if (dlg && dlg.el) {
    dlg.el.classList.add('settings-dialog');
    renderPane(activeTab);
    mountAllGlass(dlg.el);
  } else {
    renderPane(activeTab);
  }
  return dlg;
}
