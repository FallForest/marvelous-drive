import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { test } from 'node:test'
import { findChrome, runBrowserCheck } from '../lib/browser.mjs'

/**
 * The shared harness owns one Chrome instance per run and must take it down
 * without touching anything else. Only a real browser can prove that end to end:
 * the profile it was handed disappears, the page it reported as wired up was
 * real, and a body that throws still leaves neither a profile nor a browser.
 *
 * Skipped, not faked, when no Chrome or Edge is installed: a stand-in would have
 * to speak the protocol itself, and then it would be testing the stand-in.
 */

const chrome = findChrome()
const skip = chrome ? false : 'no Chrome or Edge on this machine'

test('a real Chrome run wires up a page, cleans up on success and on a throwing body', { skip }, async (t) => {
  // The only thing this test owns: its screenshots. Removed at the end, not before
  // the assertion that the failure was captured.
  const shots = resolve(await mkdtemp(join(tmpdir(), 'mdrive-lifecycle-shots-')))
  t.after(() => rm(shots, { recursive: true, force: true }))
  const startups = []
  const launch = (binary, args, options) => {
    const profile = args.find((arg) => arg.startsWith('--user-data-dir=')).slice('--user-data-dir='.length)
    startups.push({ profile, args, options })
    return spawn(binary, args, options)
  }

  const seen = []
  const succeed = await runBrowserCheck({ title: 'lifecycle success', launch, shotsDir: shots }, async (page, check) => {
    seen.push(page.version?.Browser)
    check('the page was wired up', await page.evaluate('1 + 1 === 2'))
  })
  assert.equal(succeed, 0, 'the real browser run must pass')

  const failing = await runBrowserCheck({ title: 'lifecycle failure', launch, shotsDir: shots }, async () => {
    throw new Error('body exploded')
  })
  assert.equal(failing, 1, 'a throwing body must report failure')

  // Every run got its own profile under the OS temp root, confined to itself.
  assert.ok(seen.length === 1 && seen[0], 'the page never reported a real browser')
  assert.equal(startups.length, 2)
  for (const startup of startups) {
    assert.equal(resolve(dirname(startup.profile)), resolve(tmpdir()))
    assert.ok(startup.args.includes('--remote-debugging-port=0'))
    for (const name of ['TEMP', 'TMP', 'TMPDIR']) assert.equal(startup.options.env[name], startup.profile)
  }
  assert.notEqual(startups[0].profile, startups[1].profile, 'each run needs a fresh profile')

  // Nothing the harness created survives it. Only the two profiles this test
  // captured through launch are inspected, so a concurrent browser check owning
  // its own profile in the same temp root cannot fail this one.
  for (const startup of startups) assert.equal(existsSync(startup.profile), false, 'the owned profile survived')

  // The failure screenshot exists until this assertion, then the scratch goes.
  assert.ok(existsSync(join(shots, '99-failure.png')), 'a failure must leave its screenshot')
})
