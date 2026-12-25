#!/usr/bin/env node
/**
 * Motion feel check: the runtime half of the motion system.
 *
 *   node scripts/feel-check.mjs [--server URL]
 *
 * motion-lint.mjs proves the CSS rules statically; this drives a real browser and
 * reads getComputedStyle / getAnimations(), which is the only way to know the
 * rules are actually applied to the DOM the user sees.
 */

import { serverUrl, runBrowserCheck, sleep } from './lib/browser.mjs'

const server = serverUrl()
const password = 'feel check password'

process.exit(await runBrowserCheck({ title: 'Marvelous Drive motion feel check' }, async (page, check) => {
  await page.navigate(server + '/', { settle: 1200 })

  const seeded = await page.run(async (email, secretWord) => {
    const post = (path, body, token) => fetch(path, {
      method: 'POST',
      headers: Object.assign({ 'content-type': 'application/json' }, token ? { authorization: 'Bearer ' + token } : {}),
      body: JSON.stringify(body),
    })
    const registered = await post('/api/v1/auth/register', { email, password: secretWord, name: 'Feel Check' })
    if (registered.status !== 201) return { error: 'register ' + registered.status }
    const login = await (await post('/api/v1/auth/login', { email, password: secretWord })).json()
    const token = login.token
    const folder = await (await post('/api/v1/nodes', { name: '动效', kind: 'folder' }, token)).json()
    const putFile = (name, body) => fetch('/api/v1/uploads?parentId=' + folder.node.id + '&name=' + encodeURIComponent(name), {
      method: 'PUT', headers: { authorization: 'Bearer ' + token, 'content-type': 'text/plain' }, body,
    })
    // enough rows to prove the stagger cap: 14 items is past the cap of 10
    const results = []
    for (let i = 1; i <= 14; i += 1) results.push((await putFile('文件' + String(i).padStart(2, '0') + '.txt', 'row ' + i)).status)
    await post('/api/v1/nodes', { name: '空文件夹', kind: 'folder' }, token)
    localStorage.setItem('mdrive-token', token)
    return { folder: folder.node.id, uploaded: results.filter((code) => code === 201).length }
  }, 'feel-' + Date.now() + '@example.com', password)
  check('seed data created through the real API', seeded.uploaded === 14, JSON.stringify(seeded))
  if (!seeded.folder) return

  // Land on the folder directly: a fresh paint is the case where the list itself
  // is the entrance. A navigation inside the app uses the cross-fade instead
  // (checked further down), which is the "one entrance per navigation" rule.
  // The entrance lasts a couple of hundred milliseconds by design, so it cannot
  // be sampled after a sleep — by then it is correctly over. A probe installed
  // before the load captures the state on the first frame the rows exist.
  await page.send('Page.addScriptToEvaluateOnNewDocument', {
    source: '(' + (() => {
      window.__motionProbe = null
      const started = performance.now()
      const tick = () => {
        if (window.__motionProbe) return
        const rows = Array.from(document.querySelectorAll('.list-body > .frow'))
        const view = document.querySelector('.view')
        if (rows.length >= 14 && view) {
          window.__motionProbe = {
            rootClass: view.className,
            indexes: rows.map((row) => getComputedStyle(row).getPropertyValue('--i').trim()),
            delays: rows.map((row) => getComputedStyle(row).animationDelay),
            names: rows.map((row) => getComputedStyle(row).animationName),
          }
          return
        }
        if (performance.now() - started < 10000) requestAnimationFrame(tick)
      }
      requestAnimationFrame(tick)
    }).toString() + ')()',
  })
  await page.send('Page.navigate', { url: server + '/folder/' + seeded.folder })
  await sleep(1400)
  await page.waitFor("document.querySelectorAll('.frow[data-id]').length === 14", { label: 'the 14 seeded rows' })

  const rowCount = await page.evaluate("document.querySelectorAll('.frow[data-id]').length")
  check('folder lists 14 rows', rowCount === 14, String(rowCount))

  /* ── 1. staggered entry, capped ────────────────────────────────── */
  const stagger = await page.evaluate('window.__motionProbe') || { rootClass: 'missing', indexes: [], delays: [], names: [] }
  check('the page root is entering', /motion-enter/.test(stagger.rootClass), stagger.rootClass)
  check('rows carry a stagger index', stagger.indexes.filter(Boolean).length === 14, JSON.stringify(stagger.indexes.slice(0, 3)))
  check('the stagger index is capped at 10', stagger.indexes[13] === '10', String(stagger.indexes[13]))
  check('every row plays the enter keyframe', stagger.names.every((name) => name === 'motion-enter'), JSON.stringify(stagger.names.slice(0, 2)))
  check('row 0 starts immediately', /^0s$/.test(String(stagger.delays[0]).split(',')[0].trim()), String(stagger.delays[0]))
  check('row 1 waits one 28ms step', /0\.028s/.test(String(stagger.delays[1])), String(stagger.delays[1]))
  check('row 13 waits 280ms, not 364', /0\.28s/.test(String(stagger.delays[13])), String(stagger.delays[13]))

  /* ── 2. press feedback on a real pointer press ─────────────────── */
  const press = async (selector) => {
    const box = await page.run((sel) => {
      const element = document.querySelector(sel)
      if (!element) return null
      const rect = element.getBoundingClientRect()
      const x = Math.round(rect.left + rect.width / 2)
      const y = Math.round(rect.top + rect.height / 2)
      return element.contains(document.elementFromPoint(x, y)) ? { x, y } : null
    }, selector)
    if (!box) return null
    await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...box, button: 'none', clickCount: 0 })
    await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...box, button: 'left', buttons: 1, clickCount: 1 })
    // The first compositor frame can lag behind :active on a busy runner.
    // Inspect the rendered transform while the physical pointer stays down.
    const style = await page.run(async (sel) => {
      const element = document.querySelector(sel)
      if (!element) return null
      const deadline = performance.now() + 1800
      const glass = element.classList.contains('lg-pressable')
      const computed = getComputedStyle(element)
      let scale = 1
      do {
        await new Promise(requestAnimationFrame)
        scale = new DOMMatrixReadOnly(computed.transform === 'none' ? '' : computed.transform).a
      } while (performance.now() < deadline && (glass ? scale < 1.04 : scale > 0.998))
      return {
        active: element.matches(':active'), scale,
        glare: Number(computed.getPropertyValue('--lg-glare')),
        duration: computed.transitionDuration,
        properties: computed.transitionProperty,
      }
    }, selector)
    await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: box.x, y: box.y, button: 'left', clickCount: 1 })
    // The release completes a click, and a click on a row selects it (and may
    // open its preview). Escape closes the preview, then Escape clears the
    // selection: the selection bar paints *over* the toolbar row on purpose
    // (app.css .selection-slot), so a leftover bar would swallow the next press
    // and the check would report a missing :active on a control nobody hit.
    await page.evaluate("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))")
    await sleep(320)
    await page.evaluate("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))")
    await sleep(320)
    return style
  }

  const rowPress = await press('.frow[data-id]')
  check('a real row press shrinks the content', rowPress?.active && rowPress.scale >= 0.99 && rowPress.scale < 1, JSON.stringify(rowPress))
  check('content press uses the instant token (80ms)', rowPress?.duration === '0.08s', JSON.stringify(rowPress))
  await sleep(600)
  // Liquid Glass lifts instead of shrinking. Its spring owns transform;
  // a simultaneous CSS transform transition would lag behind the pointer.
  const btnPress = await press('.toolbar .btn-primary.lg-pressable')
  check('a glass press lifts the button towards 1.06x', btnPress?.active && btnPress.scale >= 1.04 && btnPress.scale < 1.09, JSON.stringify(btnPress))
  check('glass tracks the press with light, not a second transform transition',
    btnPress?.glare > 0 && !/transform|all/.test(btnPress.properties), JSON.stringify(btnPress))

  /* ── 3. the entrance class leaves (no replay on a local re-render) ─ */
  await sleep(700)
  const settled = await page.evaluate("document.querySelector('.view').classList.contains('motion-enter')")
  check('the page root drops .motion-enter when done', settled === false)

  const replay = await page.run(async () => {
    const star = document.querySelector('.frow[data-id] .star')
    if (!star) return { error: 'no star button' }
    const before = document.querySelectorAll('.frow[data-id]').length
    star.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await new Promise((resolve) => setTimeout(resolve, 260))
    const rows = Array.from(document.querySelectorAll('.frow[data-id]'))
    return {
      error: null,
      before,
      rows: rows.length,
      running: rows.reduce((total, row) => total + row.getAnimations().length, 0),
      rootClass: document.querySelector('.view').className,
    }
  })
  check('a star toggle re-renders the list', replay.rows === replay.before, JSON.stringify(replay))
  check('a local re-render does not replay the row entrance', replay.running === 0, 'running animations: ' + replay.running)
  check('a local re-render does not re-add .motion-enter', !/\.motion-enter/.test('.' + replay.rootClass.replace(/ /g, '.')), replay.rootClass)

  /* ── 4. dialog: spring in, faster out ─────────────────────────── */
  // The app loads a two-axis morph engine. CSS directional keyframes are
  // only a fallback, and must not play over this spring. Sample from the
  // synchronous trigger frame through overshoot to the final placement.
  const dialog = await page.run(async () => {
    const more = document.querySelector('.frow[data-id] .more')
    if (!more) return { error: 'no row menu' }
    const source = more.getBoundingClientRect()
    more.click()
    const menu = document.querySelector('.menu')
    if (!menu) return { error: 'no menu' }
    const first = menu.getBoundingClientRect()
    const content = menu.querySelector('.menu-content')
    const startedHidden = Number(getComputedStyle(content).opacity) === 0
    let peakWidth = 0
    const deadline = performance.now() + 4000
    while ((menu.style.transform || menu.style.width) && performance.now() < deadline) {
      await new Promise(requestAnimationFrame)
      peakWidth = Math.max(peakWidth, menu.getBoundingClientRect().width)
    }
    const last = menu.getBoundingClientRect()
    const peak = last.width > 0 ? peakWidth / last.width : 0
    return {
      morphing: menu.classList.contains('is-morphing') && getComputedStyle(menu).animationName === 'none',
      fromTrigger: Math.abs(first.x - source.x) < 2 && Math.abs(first.y - source.y) < 2
        && Math.abs(first.width - source.width) < 2,
      origin: [source.x, source.y, source.width], first: [first.x, first.y, first.width],
      grew: last.height > first.height * 2 && last.width > first.width * 2,
      revealed: startedHidden && getComputedStyle(content).opacity === '1',
      peak, settled: !menu.style.transform && !menu.style.width && getComputedStyle(menu).willChange === 'auto',
    }
  })
  check('the row menu expands from its own trigger without a second entrance',
    dialog.morphing && dialog.fromTrigger && dialog.grew, JSON.stringify(dialog))
  check('the row menu spring overshoots, then releases its transform',
    dialog.peak > 1 && dialog.peak < 1.15 && dialog.settled, JSON.stringify(dialog))
  check('menu contents appear as the glass opens', dialog.revealed, JSON.stringify(dialog))
  await page.evaluate("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))")
  await page.waitFor("!document.querySelector('.menu')", { label: 'the menu to finish closing' })
  check('closing restores the trigger', await page.evaluate(
    "document.querySelector('.frow[data-id] .more').style.pointerEvents === ''"))

  /* ── 5. view transition flag is released ──────────────────────── */
  await page.run(() => { history.pushState({}, '', '/trash'); window.dispatchEvent(new PopStateEvent('popstate')) })
  await sleep(120)
  const flagDuring = await page.evaluate("document.documentElement.hasAttribute('data-vt-swapping')")
  await sleep(900)
  const flagAfter = await page.evaluate("document.documentElement.hasAttribute('data-vt-swapping')")
  check('a navigation sets the swap flag', flagDuring === true, String(flagDuring))
  check('the swap flag is released when the transition ends', flagAfter === false, String(flagAfter))

  const viewAnimations = await page.run(() => {
    const view = document.querySelector('.view')
    return view ? view.getAnimations().length : -1
  })
  check('the swapped page does not animate a second time', viewAnimations === 0, 'running: ' + viewAnimations)
  await page.shot('08-feel-trash')

  /* ── 6. reduced motion collapses travel, keeps the change ─────── */
  await page.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] })
  await page.run(() => { history.pushState({}, '', '/starred'); window.dispatchEvent(new PopStateEvent('popstate')) })
  await sleep(700)
  const reduced = await page.run(() => {
    const view = document.querySelector('.view')
    const rows = Array.from(document.querySelectorAll('.list-body > .frow'))
    return {
      rootClass: view ? view.className : '',
      rowAnimations: rows.reduce((total, row) => total + row.getAnimations().length, 0),
    }
  })
  check('reduced motion adds no page entrance class', !/motion-enter/.test(reduced.rootClass), reduced.rootClass)
  check('reduced motion animates no rows', reduced.rowAnimations === 0, String(reduced.rowAnimations))
  await page.send('Emulation.setEmulatedMedia', { features: [] })

  /* ── 7. will-change never stands still ───────────────────────── */
  await sleep(500)
  const willChange = await page.run(() => Array.from(document.querySelectorAll('*'))
    .filter((element) => getComputedStyle(element).willChange !== 'auto').length)
  check('no standing will-change after the animations settle', willChange === 0, 'elements: ' + willChange)

  /* ── 8. the small-screen drawer behaves like a layer ─────────── */
  await page.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true })
  await sleep(400)
  const drawer = await page.run(async () => {
    const shell = document.getElementById('shell')
    const toggle = document.querySelector('.nav-toggle')
    const sidebar = document.querySelector('.sidebar')
    const read = () => ({
      open: shell.classList.contains('nav-open'),
      transform: getComputedStyle(sidebar).transform,
      expanded: toggle.getAttribute('aria-expanded'),
    })
    const closed = read()
    toggle.click()
    await new Promise((resolve) => setTimeout(resolve, 420))
    const opened = read()
    // A tap on the scrim arrives at the shell itself; the pseudo-element is not
    // a target, so this is the real gesture.
    shell.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await new Promise((resolve) => setTimeout(resolve, 420))
    return { closed, opened, dismissed: read() }
  })
  check('the drawer starts off-screen', /matrix\(1, 0, 0, 1, -/.test(drawer.closed.transform), drawer.closed.transform)
  check('the toggle slides it in', drawer.opened.open && drawer.opened.transform === 'none', JSON.stringify(drawer.opened))
  check('the toggle reports its state', drawer.opened.expanded === 'true', String(drawer.opened.expanded))
  check('tapping the scrim dismisses the drawer', drawer.dismissed.open === false && drawer.dismissed.expanded === 'false', JSON.stringify(drawer.dismissed))

  /* ── 9. the shell is an interface, not a document ─────────────── */
  // A click on a label that has no focusable target used to leave the browser a
  // collapsed caret to draw — blinking between two words of a heading. Dragging
  // across the sidebar painted a text highlight over the chrome for the same
  // reason. Neither is visible in a screenshot, so both are asserted here.
  await page.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 960, deviceScaleFactor: 1, mobile: false })
  await sleep(400)
  const chromeText = await page.run(async () => {
    const targets = ['.side-label', '.crumb', '.side-row', '.toolbar', '.statusbar', '.list-head', '.section-head h1', '.hint-card']
    const caretLeft = []
    let checked = 0
    for (const selector of targets) {
      for (const element of Array.from(document.querySelectorAll(selector))) {
        const rect = element.getBoundingClientRect()
        if (!rect.width || !rect.height) continue
        checked += 1
        window.getSelection().removeAllRanges()
        const point = { clientX: Math.round(rect.left + Math.min(24, rect.width / 2)), clientY: Math.round(rect.top + rect.height / 2) }
        element.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, ...point }))
        element.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, ...point }))
        await new Promise((resolve) => setTimeout(resolve, 20))
        const selection = window.getSelection()
        if (selection && selection.type === 'Caret') caretLeft.push(selector)
        window.getSelection().removeAllRanges()
      }
    }
    const read = (selector) => {
      const element = document.querySelector(selector)
      return element ? getComputedStyle(element) : null
    }
    const name = read('.frow .name')
    const input = read('.side-search input')
    const label = read('.side-label')
    const row = read('.frow')
    return {
      checked,
      caretLeft,
      labelSelect: label ? label.userSelect : null,
      rowSelect: row ? row.userSelect : null,
      nameSelect: name ? name.userSelect : null,
      inputSelect: input ? input.userSelect : null,
      inputCaret: input ? input.caretColor : null,
    }
  })
  check('clicking chrome leaves no caret', chromeText.caretLeft.length === 0, chromeText.caretLeft.join(', '))
  check('the sweep actually touched chrome', chromeText.checked >= 8, 'elements: ' + chromeText.checked)
  check('chrome text is not selectable', chromeText.labelSelect === 'none' && chromeText.rowSelect === 'none', JSON.stringify(chromeText))
  check('file names stay selectable', chromeText.nameSelect === 'text', String(chromeText.nameSelect))
  check('fields keep a real caret', chromeText.inputSelect === 'text' && chromeText.inputCaret !== 'rgba(0, 0, 0, 0)', JSON.stringify({ select: chromeText.inputSelect, caret: chromeText.inputCaret }))
  await page.shot('09-feel-shell')

  /* ── 10. selects are part of the design system ────────────────── */
  // The native <select> was the one control whose popup the app could not
  // style: it opened a system-painted sheet over a near-black UI. Every select
  // is now a button over the app's own menu, and the sort control is a button
  // so it matches the row it sits in.
  await page.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 960, deviceScaleFactor: 1, mobile: false })
  await sleep(400)
  const selects = await page.run(() => {
    const native = document.querySelectorAll('select').length
    const sort = document.querySelector('.toolbar .sort-menu')
    const sortStyle = sort ? getComputedStyle(sort) : null
    const btn = document.querySelector('.toolbar .btn')
    const btnStyle = btn ? getComputedStyle(btn) : null
    return {
      native,
      heights: sort && btn ? [Math.round(sort.getBoundingClientRect().height), Math.round(btn.getBoundingClientRect().height)] : null,
      sortHasChevron: sort ? Boolean(sort.querySelector('svg')) : false,
      sameRadius: sortStyle && btnStyle ? sortStyle.borderRadius === btnStyle.borderRadius : false,
    }
  })
  check('no native select is left in the shell', selects.native === 0, 'selects: ' + selects.native)
  check('the sort control matches the button height', Boolean(selects.heights) && selects.heights[0] === selects.heights[1], JSON.stringify(selects.heights))
  check('the sort control draws the shared chevron', selects.sortHasChevron)
  check('the sort control shares the button radius', selects.sameRadius)

  // Opening it must paint the app's menu, with the current value checked.
  const opened = await page.run(async () => {
    const sort = document.querySelector('.toolbar .sort-menu')
    if (!sort) return { error: 'no sort control' }
    sort.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await new Promise((resolve) => setTimeout(resolve, 60))
    const menu = document.querySelector('.menu')
    if (!menu) return { error: 'no menu' }
    const rect = menu.getBoundingClientRect()
    return {
      error: null,
      background: getComputedStyle(menu).backgroundColor,
      radius: getComputedStyle(menu).borderRadius,
      checked: Array.from(menu.querySelectorAll('[role="menuitemradio"]')).map((row) => row.getAttribute('aria-checked')),
      inViewport: rect.top >= 0 && rect.bottom <= window.innerHeight,
      expanded: sort.getAttribute('aria-expanded'),
    }
  })
  check('the sort control opens the app menu', opened.error === null, JSON.stringify(opened))
  check('the menu is the shared surface, not an OS sheet', opened.error === null && opened.radius !== '0px', JSON.stringify(opened))
  check('the menu marks exactly one current value', opened.error === null && opened.checked.filter((v) => v === 'true').length === 1, JSON.stringify(opened.checked))
  check('the control reports its open state', opened.expanded === 'true', String(opened.expanded))
  await page.evaluate("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))")
  await sleep(250)


  /* ── 11. the filter forms use the same dropdown ───────────────── */
  // The toolbar was not the only place with a native <select>: search, the
  // recycle bin and the share list each had one too, still opening the OS
  // sheet. These assertions cover the forms, and pin the native contract the
  // filter path depends on (a name, a value, a change event) so a future
  // "simplify" cannot quietly break filtering while the visuals still look right.
  for (const [view, path] of [['search', '/search?q=a'], ['trash', '/trash']]) {
    await page.run((target) => { history.pushState({}, '', target); window.dispatchEvent(new PopStateEvent('popstate')) }, path)
    await sleep(1400)
    const form = await page.run(() => {
      const natives = document.querySelectorAll('select').length
      const controls = Array.from(document.querySelectorAll('.search-form [name]'))
      const dropdowns = controls.filter((el) => el.tagName === 'BUTTON').map((el) => {
        const style = getComputedStyle(el)
        const rect = el.getBoundingClientRect()
        return {
          name: el.getAttribute('name'),
          height: Math.round(rect.height),
          background: style.backgroundColor,
          radius: style.borderRadius,
          value: el.value,
          label: (el.querySelector('.select-value') || {}).textContent || '',
        }
      })
      const fields = Array.from(document.querySelectorAll('.search-form input.input')).map((el) => ({
        height: Math.round(el.getBoundingClientRect().height),
        background: getComputedStyle(el).backgroundColor,
        radius: getComputedStyle(el).borderRadius,
      }))
      return { natives, dropdowns, fields }
    })
    check(view + ': no native select in the filter form', form.natives === 0, 'selects: ' + form.natives)
    check(view + ': every filter dropdown is a control with a name', form.dropdowns.length >= 1 && form.dropdowns.every((d) => d.name), JSON.stringify(form.dropdowns.map((d) => d.name)))
    check(view + ': the dropdown matches the field it stands beside',
      form.fields.length > 0 && form.dropdowns.every((d) => form.fields.some((f) => f.height === d.height && f.background === d.background && f.radius === d.radius)),
      JSON.stringify({ dropdowns: form.dropdowns, fields: form.fields }))
    check(view + ': the dropdown shows its current value', form.dropdowns.every((d) => d.label.length > 0), JSON.stringify(form.dropdowns.map((d) => d.label)))
  }

  // The recycle bin's type filter is a navigation: choosing a row must still
  // reach the URL, which is the whole contract the form was built around.
  await page.run(() => { history.pushState({}, '', '/trash'); window.dispatchEvent(new PopStateEvent('popstate')) })
  await sleep(1400)
  const filtered = await page.run(async () => {
    const trigger = document.querySelector('[name="kind"]')
    if (!trigger) return { error: 'no type filter' }
    trigger.click()
    await new Promise((resolve) => setTimeout(resolve, 80))
    const row = Array.from(document.querySelectorAll('.menu .menu-item')).find((item) => item.textContent.trim() === '文件')
    if (!row) return { error: 'no 文件 row' }
    row.click()
    await new Promise((resolve) => setTimeout(resolve, 900))
    const current = document.querySelector('[name="kind"]')
    return { error: null, url: window.location.pathname + window.location.search, value: current ? current.value : null,
      label: current ? (current.querySelector('.select-value') || {}).textContent : null }
  })
  check('picking a filter still navigates', filtered.error === null && /kind=file/.test(String(filtered.url)), JSON.stringify(filtered))
  check('picking a filter updates the trigger', filtered.value === 'file' && filtered.label === '文件', JSON.stringify(filtered))

  check('no console errors', page.consoleErrors.length === 0, page.consoleErrors.slice(0, 3).join(' | '))
}))
