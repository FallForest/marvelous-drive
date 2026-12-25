import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { existsSync, readFileSync } from 'node:fs'
import { installFakeDom } from './fake-dom.js'
import { createSpring, rubberband, project, mountAllGlass, pruneDisconnectedGlass, setGlassOpacity } from '../ui/liquid-glass.js'
import { initAppearance, setThemeMode, getThemeMode, setOpacityPref, getOpacityPref, setGlassStyle, getGlassStyle, getReducedTransparencyPref, setReducedTransparencyPref } from '../ui/appearance.js'
import { openSettingsDialog } from '../ui/settings.js'
import { renderMenu } from '../lib/select.js'
import { renderBreadcrumb, renderSidebar } from '../lib/sidebar.js'
import { renderSearchForm } from '../lib/search-form.js'

function withFakeEnv(fn) {
  const prevDoc = globalThis.document
  const prevWin = globalThis.window
  const prevRaf = globalThis.requestAnimationFrame
  const prevStorage = globalThis.localStorage
  const store = new Map()
  const dom = installFakeDom()
  globalThis.localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => { store.set(k, String(v)) },
    removeItem: (k) => { store.delete(k) },
  }
  try {
    return fn(dom)
  } finally {
    globalThis.document = prevDoc
    globalThis.window = prevWin
    globalThis.requestAnimationFrame = prevRaf
    globalThis.localStorage = prevStorage
  }
}

describe('liquid-glass physics and helpers', () => {
  it('Spring settles immediately when requestAnimationFrame is absent (Node/reducedMotion)', () => {
    const s = createSpring({ value: 0 }, { duration: 0.45, bounce: 0.25 })
    let seen = 0
    s.on((v) => { seen = v })
    s.to(1)
    assert.equal(seen, 1)
  })

  it('rubberband damps out-of-bounds travel symmetrically', () => {
    const pos = rubberband(100, 200, 0.55)
    const neg = rubberband(-100, 200, 0.55)
    assert.ok(pos > 0 && pos < 100)
    assert.equal(pos, -neg)
  })

  it('project extrapolates inertial target using deceleration rate', () => {
    const p = project(100, 1000, 0.998)
    assert.ok(p > 100)
  })
})

describe('liquid-glass DOM mounting & appearance preferences', () => {
  it('mounts and prunes safely under fake-dom without throwing', () => {
    withFakeEnv((dom) => {
      const props = new Map()
      dom.document.documentElement.style = {
        setProperty: (k, v) => props.set(k, v),
        getPropertyValue: (k) => props.get(k) || '',
      }
      const host = dom.document.createElement('div')
      const pill = dom.document.createElement('button')
      pill.className = 'lg-glass lg-pressable'
      host.appendChild(pill)
      dom.document.body.appendChild(host)
      mountAllGlass(host)
      pruneDisconnectedGlass()
      setGlassOpacity(0.4)
      assert.equal(props.get('--lg-opacity'), '0.4')
    })
  })

  it('persists theme mode, opacity, and glass style in localStorage and defaults opacity to 0.6', () => {
    withFakeEnv((dom) => {
      assert.equal(getOpacityPref(), 0.6)
      initAppearance()
      setThemeMode('light')
      assert.equal(getThemeMode(), 'light')
      assert.equal(dom.document.documentElement.getAttribute('data-theme'), 'light')

      setOpacityPref(0.35)
      assert.equal(getOpacityPref(), 0.35)

      setGlassStyle('regular-26')
      assert.equal(getGlassStyle(), 'regular-26')

      assert.equal(getReducedTransparencyPref(), false)
      setReducedTransparencyPref(true)
      assert.equal(getReducedTransparencyPref(), true)
      assert.equal(dom.document.documentElement.getAttribute('data-reduced-transparency'), 'true')
      setReducedTransparencyPref(false)
      assert.equal(dom.document.documentElement.getAttribute('data-reduced-transparency'), null)

      setThemeMode('auto')
      assert.equal(dom.document.documentElement.getAttribute('data-theme'), null)
    })
  })
})

describe('menu toggle behavior (iOS 26/27 HIG)', () => {
  it('closes an open menu when its trigger button is clicked a second time', () => {
    withFakeEnv((dom) => {
      const trigger = renderMenu({
        label: '排序方式',
        value: 'name',
        options: [{ value: 'name', label: '按名称' }, { value: 'size', label: '按大小' }],
      })
      dom.document.body.appendChild(trigger)
      trigger.emit('click')
      assert.equal(trigger.getAttribute('aria-expanded'), 'true')
      assert.equal(dom.document.querySelectorAll('.menu').length, 1)
      assert.ok(dom.document.querySelector('.menu .menu-content'))

      trigger.emit('click')
      assert.equal(trigger.getAttribute('aria-expanded'), 'false')
      assert.equal(dom.document.querySelectorAll('.menu').length, 0)
    })
  })

  it('closes the previous menu when opening a second menu on another anchor', () => {
    withFakeEnv((dom) => {
      const a = renderMenu({ label: 'A', value: '1', options: [{ value: '1', label: 'One' }] })
      const b = renderMenu({ label: 'B', value: '2', options: [{ value: '2', label: 'Two' }] })
      dom.document.body.appendChild(a)
      dom.document.body.appendChild(b)
      a.emit('click')
      assert.equal(dom.document.querySelectorAll('.menu').length, 1)
      assert.equal(a.getAttribute('aria-expanded'), 'true')

      b.emit('click')
      assert.equal(dom.document.querySelectorAll('.menu').length, 1)
      assert.equal(a.getAttribute('aria-expanded'), 'false')
      assert.equal(b.getAttribute('aria-expanded'), 'true')
    })
  })
})

describe('unified iOS Settings sheet', () => {
  it('mounts 4 split-view tabs, iOS 27 slider, and customizable keyboard shortcut recorder', () => {
    withFakeEnv((dom) => {
      const dlg = openSettingsDialog({ user: { id: 1, email: 'user@example.com' } })
      assert.ok(dlg && dlg.el)
      const tabs = dom.document.querySelectorAll('.settings-rail [role="tab"]')
      assert.equal(tabs.length, 4)
      assert.ok(dom.document.querySelector('.settings-summary'))
      assert.ok(dom.document.querySelector('.settings-slider-tick'))
      assert.equal(dom.document.querySelectorAll('.settings-slider-end').length, 2)
      assert.ok(dom.document.querySelector('.settings-preview-strip .lg-glass'))
      assert.ok(dom.document.querySelector('.settings-preview-circle.lg-glass'))
      const rtSwitch = dom.document.querySelector('.lg-switch[aria-label="降低透明度"]')
      assert.ok(rtSwitch)
      assert.equal(rtSwitch.getAttribute('aria-checked'), 'false')
      const badge = dom.document.querySelector('.settings-preview-badge')
      assert.ok(badge && badge.textContent.includes('60%'))
      assert.ok(dom.document.querySelector('input.lg-slider-range'))
      assert.ok(dom.document.querySelector('.lg-slider.has-lens .lg-slider-thumb .lg-slider-lens'))
      assert.ok(dom.document.querySelector('.dialog-grabber'))

      const transferTab = dom.document.querySelector('.settings-rail [data-tab="transfer"]')
      assert.ok(transferTab)
      transferTab.emit('click')
      assert.equal(dom.document.querySelectorAll('.lg-stepper').length, 2)

      const kbTab = dom.document.querySelector('.settings-rail [data-tab="keyboard"]')
      assert.ok(kbTab)
      kbTab.emit('click')
      const sw = dom.document.querySelector('.lg-switch[role="switch"]')
      assert.ok(sw)
      assert.ok(sw.querySelector('.lg-switch-lens'))
      const caps = dom.document.querySelectorAll('.settings-shortcuts-grid .settings-keycap')
      assert.equal(caps.length, 8)

      const emitWinKey = (ev) => {
        for (const fn of [...(dom.window.listeners.get('keydown') || [])]) fn(ev)
      }

      // Enter recording mode on 'refresh', then cancel with Escape without closing dialog
      const refreshCap = dom.document.querySelector('.settings-keycap[data-action-id="refresh"]')
      assert.ok(refreshCap)
      refreshCap.emit('click')
      const recCap = dom.document.querySelector('.settings-keycap[data-action-id="refresh"].is-recording')
      assert.ok(recCap)
      emitWinKey({
        key: 'Escape',
        preventDefault() {},
        stopPropagation() {},
        stopImmediatePropagation() {},
      })
      assert.equal(dlg.closed, false)
      assert.equal(dom.document.querySelector('.settings-keycap.is-recording'), null)

      // Re-enter recording and bind Alt+R, then verify 恢复默认 resets it
      dom.document.querySelector('.settings-keycap[data-action-id="refresh"]').emit('click')
      emitWinKey({
        key: 'r',
        altKey: true,
        preventDefault() {},
        stopPropagation() {},
        stopImmediatePropagation() {},
      })
      const updated = dom.document.querySelector('.settings-keycap[data-action-id="refresh"]')
      assert.ok(updated && updated.classList.contains('is-custom'))

      const resetBtn = dom.document.querySelector('.settings-group-head .settings-link-btn')
      assert.ok(resetBtn && !resetBtn.disabled)
      resetBtn.emit('click')
      const restored = dom.document.querySelector('.settings-keycap[data-action-id="refresh"]')
      assert.ok(restored && !restored.classList.contains('is-custom'))
      dlg.close()
    })
  })
})

describe('segmented control decoupled lifecycles & spring stability', () => {
  it('preserves cross-rerender spring for 视图 even if ResizeObserver fires during mount', () => {
    withFakeEnv((dom) => {
      const prevRo = globalThis.ResizeObserver
      const roCallbacks = []
      globalThis.ResizeObserver = class {
        constructor(cb) { roCallbacks.push(cb) }
        observe() {}
        disconnect() {}
      }

      const makeSegmented = (label, activeIdx) => {
        const seg = dom.document.createElement('div')
        seg.className = 'segmented'
        seg.setAttribute('aria-label', label)
        seg.offsetWidth = 80
        const b0 = dom.document.createElement('button')
        b0.setAttribute('aria-pressed', activeIdx === 0 ? 'true' : 'false')
        b0.offsetLeft = 3
        b0.offsetWidth = 36
        const b1 = dom.document.createElement('button')
        b1.setAttribute('aria-pressed', activeIdx === 1 ? 'true' : 'false')
        b1.offsetLeft = 41
        b1.offsetWidth = 36
        seg.appendChild(b0)
        seg.appendChild(b1)
        dom.body.appendChild(seg)
        return { seg, b0, b1 }
      }

      try {
        // First render: list view active
        const first = makeSegmented('视图', 0)
        mountAllGlass(dom.body)
        first.seg.remove()

        // Defer rAF so we can fire ResizeObserver before mount frame runs
        const queue = []
        globalThis.requestAnimationFrame = (fn) => { queue.push(fn); return queue.length }

        // Second render: grid view active
        const second = makeSegmented('视图', 1)
        mountAllGlass(dom.body)
        // Simulate ResizeObserver firing before initial mount frame
        for (const cb of roCallbacks) cb()
        // Run mount frame
        assert.ok(queue.length > 0)
        const mountFn = queue.shift()
        mountFn()
        // Spring is now running from b0 (3) -> b1 (41); flush remaining frames
        while (queue.length) {
          const fn = queue.shift()
          fn(undefined)
        }
        const thumb = second.seg.querySelector('.seg-thumb')
        assert.ok(thumb)
        assert.equal(thumb.style.transform, 'translateX(38.00px)')
        assert.equal(thumb.style.width, '36.00px')
      } finally {
        globalThis.ResizeObserver = prevRo
      }
    })
  })

  it('updates thumb in-place when clicking a button inside 主题模式', () => {
    withFakeEnv((dom) => {
      const seg = dom.document.createElement('div')
      seg.className = 'segmented'
      seg.setAttribute('aria-label', '主题模式')
      seg.offsetWidth = 180
      const b0 = dom.document.createElement('button')
      b0.setAttribute('aria-pressed', 'true')
      b0.offsetLeft = 3
      b0.offsetWidth = 60
      const b1 = dom.document.createElement('button')
      b1.setAttribute('aria-pressed', 'false')
      b1.offsetLeft = 65
      b1.offsetWidth = 44
      const b2 = dom.document.createElement('button')
      b2.setAttribute('aria-pressed', 'false')
      b2.offsetLeft = 111
      b2.offsetWidth = 44
      seg.appendChild(b0)
      seg.appendChild(b1)
      seg.appendChild(b2)
      dom.body.appendChild(seg)
      mountAllGlass(dom.body)

      b0.setAttribute('aria-pressed', 'false')
      b2.setAttribute('aria-pressed', 'true')
      b2.emit('click')
      const thumb = seg.querySelector('.seg-thumb')
      assert.equal(thumb.style.transform, 'translateX(108.00px)')
      assert.equal(thumb.style.width, '44.00px')
    })
  })

  it('skips binding detached segmented controls until connected', () => {
    withFakeEnv((dom) => {
      const seg = dom.document.createElement('div')
      seg.className = 'segmented'
      const b0 = dom.document.createElement('button')
      const b1 = dom.document.createElement('button')
      seg.appendChild(b0)
      seg.appendChild(b1)
      mountAllGlass(seg)
      assert.equal(seg.dataset.lgSeg, undefined)
    })
  })

  it('snaps cleanly with finite output when createSpring duration is tiny', () => {
    withFakeEnv(() => {
      const s = createSpring({ value: 10 }, { duration: 0.4 })
      let latest = 10
      s.on((v) => { latest = v })
      s.to(42, { duration: 0.01, bounce: 0 })
      assert.ok(Number.isFinite(latest))
      assert.equal(latest, 42)
    })
  })
})

describe('liquid-glass stylesheet architecture', () => {
  it('renders root 我的云盘 as span.crumb and subfolder ancestor as button.crumb', () => {
    withFakeEnv(() => {
      const rootNav = renderBreadcrumb({
        state: { route: { name: 'drive', folderId: null } },
        ancestors: [],
        navigate: () => {},
      })
      assert.equal(rootNav.querySelectorAll('button.crumb').length, 0)
      const rootSpan = rootNav.querySelector('span.crumb')
      assert.ok(rootSpan)
      assert.equal(rootSpan.getAttribute('aria-current'), 'page')
      assert.equal(rootSpan.textContent, '我的云盘')

      const subNav = renderBreadcrumb({
        state: { route: { name: 'drive', folderId: 'f1' } },
        ancestors: [{ id: 'f1', name: '子目录' }],
        navigate: () => {},
      })
      const btn = subNav.querySelector('button.crumb')
      assert.ok(btn)
      assert.equal(btn.textContent, '我的云盘')
      const leaf = subNav.querySelector('span.crumb')
      assert.ok(leaf)
      assert.equal(leaf.getAttribute('aria-current'), 'page')
      assert.equal(leaf.textContent, '子目录')
    })
  })
  it('scopes breadcrumb hover to button.crumb:hover rather than bare .crumb:hover', () => {
    const nav = readFileSync(new URL('../styles/navigation.css', import.meta.url), 'utf8')
    assert.ok(nav.includes('button.crumb:hover'))
    assert.equal(/(^|[^a-zA-Z0-9_-])\.crumb:hover/.test(nav), false)
  })
  it('imports liquid-glass.css, navigation.css, settings.css, and overlays.css before downloads.css', () => {
    const index = readFileSync(new URL('../styles/index.css', import.meta.url), 'utf8')
    const lgAt = index.indexOf("@import './liquid-glass.css';")
    const navAt = index.indexOf("@import './navigation.css';")
    const setAt = index.indexOf("@import './settings.css';")
    const ovAt = index.indexOf("@import './overlays.css';")
    const dlAt = index.indexOf("@import './downloads.css';")
    assert.ok(lgAt >= 0 && navAt > lgAt && setAt > navAt && ovAt > setAt && dlAt > ovAt)
  })
  it('vendors liquid-glass assets verbatim and uses neutral pill active state in navigation', () => {
    const vendorJs = readFileSync(new URL('../vendor/liquid-glass/liquid-glass.js', import.meta.url), 'utf8')
    assert.ok(vendorJs.includes('createPillTrack'))
    assert.ok(vendorJs.includes('lg-popover'))
    assert.ok(existsSync(new URL('../vendor/liquid-glass/liquid-glass.css', import.meta.url)))
    const vendorCss = readFileSync(new URL('../vendor/liquid-glass/liquid-glass.css', import.meta.url), 'utf8')
    assert.ok(vendorCss.includes('isolation: isolate'))
    assert.ok(vendorCss.includes('corner-shape: inherit'))
    const nav = readFileSync(new URL('../styles/navigation.css', import.meta.url), 'utf8')
    assert.ok(nav.includes('rgba(255,255,255,.14)'))
    assert.ok(nav.includes('rgba(0,0,0,.08)'))
  })
  it('stretches grid rows uniformly and keeps folder card media slot consistent with or without cover', () => {
    const appCss = readFileSync(new URL('../styles/app.css', import.meta.url), 'utf8')
    assert.ok(appCss.includes('align-items:stretch'))
    assert.equal(/\.grid-folders\s*\{/.test(appCss), false)
    assert.equal(/\.gcard\.is-folder\.has-cover\s*\{/.test(appCss), false)
  })
  it('renders SearchField clear button in sidebar', () => {
    withFakeEnv(() => {
      const aside = renderSidebar({
        state: { route: { name: 'drive' }, expanded: new Set() },
        index: { children: new Map(), byId: new Map() },
        navigate: () => {},
        onSearchInput: () => {},
        onSearchCommit: () => {},
        onSearchClear: () => {},
        onNewFolder: () => {},
        onUserMenu: () => {},
      })
      assert.ok(aside.querySelector('.search-field .search-clear'))
    })
  })
  it('renders custom iOS datepicker in search form instead of native date input', () => {
    withFakeEnv((dom) => {
      const form = renderSearchForm({
        state: { route: { name: 'search', query: '', updatedAfter: '2026-12-01' } },
        index: { byId: new Map() },
        navigate: () => {},
      })
      dom.document.body.appendChild(form)
      assert.equal(form.querySelectorAll('input[type="date"]').length, 0)
      const wrap = form.querySelector('.datepicker-wrap')
      const trigger = form.querySelector('.datepicker-trigger')
      assert.equal(trigger.querySelectorAll('svg').length, 0)
      assert.equal(wrap.value, '2026-12-01')

      trigger.emit('click')
      const pop = dom.document.querySelector('.datepicker-popover')
      assert.ok(pop)
      wrap.value = ''
      assert.equal(wrap.value, '')
    })
  })
  it('adapts preview viewer chrome to Light mode and wires floating glass controls', () => {
    const photoCss = readFileSync(new URL('../styles/photo-viewer.css', import.meta.url), 'utf8')
    assert.ok(photoCss.includes('background:transparent'))
    const appCss = readFileSync(new URL('../styles/app.css', import.meta.url), 'utf8')
    assert.ok(appCss.includes(':root[data-theme="light"] .reader-viewer .drawer-head'))
    assert.ok(appCss.includes('.reader-viewer .preview-frame{') && appCss.includes('border-radius:0'))
    const previewJs = readFileSync(new URL('../lib/preview.js', import.meta.url), 'utf8')
    assert.ok(previewJs.includes("'preview-zoom lg-glass'"))
    assert.ok(previewJs.includes("'新标签页打开'"))
    assert.ok(previewJs.includes("'复制文本'"))
  })
  it('splits selection bar, uses floating glass islands in photo viewer, and removes 4-sided field borders', () => {
    const chromeJs = readFileSync(new URL('../ui/chrome.js', import.meta.url), 'utf8')
    assert.ok(chromeJs.includes('sel-pill sel-status lg-glass'))
    assert.ok(chromeJs.includes('sel-pill sel-actions lg-glass'))
    assert.ok(chromeJs.includes('sel-pill sel-danger lg-glass'))
    assert.ok(chromeJs.includes('sel-close lg-glass lg-pressable'))

    const photoCss = readFileSync(new URL('../styles/photo-viewer.css', import.meta.url), 'utf8')
    assert.ok(photoCss.includes('.photo-viewer .photo-title-pill'))
    assert.ok(photoCss.includes('.photo-viewer .preview-head-group'))
    assert.ok(photoCss.includes('.photo-viewer .preview-close-btn'))
    assert.ok(photoCss.includes('.photo-viewer.is-chrome-hidden'))

    const componentsCss = readFileSync(new URL('../styles/components.css', import.meta.url), 'utf8')
    assert.ok(componentsCss.includes('.select.search-select,.select.trash-select,.select.shares-select'))
    assert.ok(componentsCss.includes('border-radius:var(--radius-pill)'))

    for (const file of ['../lib/shares-view.js', '../lib/trash-filter.js', '../lib/search-form.js']) {
      const src = readFileSync(new URL(file, import.meta.url), 'utf8')
      assert.ok(src.includes("'search-field'"), file + ' should render .search-field')
    }
  })
  it('enforces iOS 27 optical fidelity, Windows monospace fallback, and standard Chinese quotes', () => {
    const lgCss = readFileSync(new URL('../styles/liquid-glass.css', import.meta.url), 'utf8')
    assert.equal(lgCss.includes('151deg'), false)
    assert.equal(lgCss.includes('lg-scroll-edge-top::after{content:none}'), false)
    assert.ok(lgCss.includes(':root[data-reduced-transparency="true"]'))

    const tokensCss = readFileSync(new URL('../styles/tokens.css', import.meta.url), 'utf8')
    const monoLine = tokensCss.split('\n').find((l) => l.includes('--font-mono:')) || ''
    assert.ok(monoLine.indexOf("'SF Mono'") >= 0 && monoLine.indexOf("'SF Mono'") < monoLine.indexOf('ui-monospace'))

    for (const file of ['../lib/actions.js', '../lib/duplicates.js', '../lib/shares-view.js', '../lib/text-editor.js', '../lib/uploads.js', '../lib/workspace.js']) {
      const src = readFileSync(new URL(file, import.meta.url), 'utf8')
      assert.equal(src.includes('「'), false, file + ' should use “” instead of 「」')
    }

    const componentsCss = readFileSync(new URL('../styles/components.css', import.meta.url), 'utf8')
    assert.equal(/linear-gradient\(180deg,#(1a8fff|0e7eff|e02e24)/i.test(lgCss), false)
    assert.equal(/linear-gradient\(180deg,#(1a8fff|0e7eff|e02e24)/i.test(componentsCss), false)

    const appCss = readFileSync(new URL('../styles/app.css', import.meta.url), 'utf8')
    assert.ok(appCss.includes('.frow[data-selected="true"]{background:rgba(255,255,255,.11)'))
    assert.ok(appCss.includes('border-radius:26px'))

    const sharesCss = readFileSync(new URL('../styles/shares.css', import.meta.url), 'utf8')
    assert.equal(sharesCss.includes('.shares-filter :is(input,button):focus-visible'), false)

    const navCss = readFileSync(new URL('../styles/navigation.css', import.meta.url), 'utf8')
    assert.ok(navCss.includes('.ws-switcher{') && navCss.includes('border:0'))
    assert.ok(navCss.includes('.top-nav-capsule{') && navCss.includes('height:44px'))

    const queueJs = readFileSync(new URL('../lib/queue.js', import.meta.url), 'utf8')
    assert.ok(queueJs.includes("icon('settings', 13)"))

    const authJs = readFileSync(new URL('../lib/auth.js', import.meta.url), 'utf8')
    assert.ok(authJs.includes("'auth-card lg-glass lg-squircle'"))

    const chromeJs = readFileSync(new URL('../ui/chrome.js', import.meta.url), 'utf8')
    assert.equal(chromeJs.includes("pill.classList.toggle('lg-scrolled'"), false)
  })
})
