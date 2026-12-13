#!/usr/bin/env node
/** Settings shortcut regression via native Chrome keyboard input.
 * Run: node scripts/shortcut-check.mjs (always starts its own disposable server).
 */
import { startServer } from '../apps/server/test/helpers.js'
import { runBrowserCheck, signUpInPage } from './lib/browser.mjs'

for (const key of Object.keys(process.env)) {
  if (/^(?:M?DRIVE_|JWT_SECRET$)/i.test(key)) delete process.env[key]
}
process.env.DRIVE_STORAGE = 'local'
const fixture = await startServer()
const server = 'http://127.0.0.1:' + fixture.port
try {
  process.exitCode = await runBrowserCheck({ title: 'Keyboard settings check' }, async (page, check) => {
    const key = async (key, code, windowsVirtualKeyCode, modifiers = 0) => {
      const args = { key, code, windowsVirtualKeyCode, modifiers }
      const text = key === 'Enter' ? '\r' : key === '?' ? '?' : undefined
      await page.send('Input.dispatchKeyEvent', { type: 'keyDown', ...args, ...(text ? { text } : {}) })
      await page.send('Input.dispatchKeyEvent', { type: 'keyUp', ...args })
    }
    const bindings = () => page.run(async () => (await import('/lib/shortcuts.js')).getAllShortcutBindings())
    const focusCap = (id) => page.run((id) => document.querySelector('.settings-keycap[data-action-id="' + id + '"]').focus(), id)
    const activeCap = () => page.evaluate("document.activeElement?.dataset.actionId")
    const chooseReplace = () => page.run(() => document.querySelector('.settings-conflict-note button')?.click())
    const hasConflict = () => page.evaluate("Boolean(document.querySelector('.settings-conflict-note button'))")

    await page.navigate(server + '/')
    check('signed in', Boolean((await signUpInPage(page, { prefix: 'keyboard', password: 'keyboard check password' })).token))
    await page.reload()
    await page.waitFor("document.getElementById('shell')")
    await page.evaluate("document.activeElement?.blur()")
    await key('?', 'Slash', 191, 8)
    await page.waitFor("document.querySelector('.settings-dialog')")
    await page.evaluate("document.querySelector('.settings-tab[data-tab=keyboard]').click()")
    await focusCap('refresh')
    await key('Enter', 'Enter', 13)
    check('activation retains focus on the keycap while recording', await activeCap() === 'refresh')
    await key('Tab', 'Tab', 9)
    check('Tab leaves recording and continues through the keyboard form', await page.evaluate(
      "document.activeElement?.dataset.actionId === 'settings' && !document.querySelector('.is-recording')"
    ))
    // If an old build trapped Tab, escape still lets the rest of the case run.
    if (await page.evaluate("Boolean(document.querySelector('.is-recording'))")) await key('Escape', 'Escape', 27)
    await focusCap('refresh')
    await key('Enter', 'Enter', 13)
    await key('F2', 'F2', 113)
    check('a recorded conflict asks before replacing a shortcut', await hasConflict())
    await chooseReplace()
    let current = await bindings()
    check('replacement leaves F2 assigned to refresh only', current.refresh === 'F2' && current.rename === '')
    await focusCap('rename')
    await key('Enter', 'Enter', 13)
    await key('Backspace', 'Backspace', 8)
    current = await bindings()
    check('Backspace requests confirmation for the occupied default, without a duplicate',
      await hasConflict() && current.refresh === 'F2' && current.rename === '', JSON.stringify(current))
    check('the conflict replacement is reachable by keyboard',
      await page.evaluate("document.activeElement === document.querySelector('.settings-conflict-note button')"))
    await key('Enter', 'Enter', 13)
    current = await bindings()
    check('confirming restores F2 only to rename and returns focus',
      current.refresh === '' && current.rename === 'F2' && await activeCap() === 'rename', JSON.stringify(current))
    await page.reload()
    current = await bindings()
    check('the no-duplicate result persists after reload', current.refresh === '' && current.rename === 'F2', JSON.stringify(current))
    check('no console errors', page.consoleErrors.length === 0, page.consoleErrors.join(' | '))
  })
} finally {
  try { await fixture.close() } finally { fixture.cleanup() }
}
