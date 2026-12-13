#!/usr/bin/env node
/**
 * One local, disposable Drive instance for the entire API / browser sweep.
 *   node scripts/run-checks.mjs [--only smoke,browser-check] [--server URL]
 *
 * A check creates accounts, uploads, shares and deletes files. Never infer its
 * target from the user's CLI environment, the checkout's data/ or a port probe.
 * --server explicitly selects a running, disposable instance; never spawn a
 * replacement when that instance is unavailable.
 */

import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { startServer } from '../apps/server/test/helpers.js'

/** Order matters only for readability: cheap checks first, slow ones last. */
const CHECKS = [
  ['smoke', 'API: registration, uploads, download, share, trash and search'],
  ['browser-check', 'the shell: login, list, preview, trash, share, mobile'],
  ['click-check', 'the click model: click opens, checkbox selects'],
  ['gallery-check', 'the picture browser: arrows, counter, cache, no upscale'],
  ['photo-viewer-check', 'the picture drawer geometry: frame, containment, no upscale'],
  ['zoom-check', 'explicit picture zoom: fit / in / out, panning, reset on move'],
  ['mobile-preview-check', 'native touch photo navigation, mobile controls and media playback'],
  ['preview-race-check', 'late image decodes and animated picture rendering'],
  ['editor-check', 'explicit text editing, version conflicts and unsaved draft protection'],
  ['heic-check', 'a HEIC upload becomes a preview a browser can show'],
  ['dnd-check', 'native file, thumbnail and group drags to list, grid, sidebar and breadcrumbs'],
  ['interaction-check', 'grid image fallbacks, keyboard controls and selected-item deletion'],
  ['ui-regression-check', 'the 2026-11-15 audit: share capabilities, races, focus and layout'],
  ['move-check', 'move picker cancellation, root destination, keyboard, nesting and conflicts'],
  ['feature-check', 'thumbnails, batch bar, draggable rows, duplicates'],
  ['versions-check', 'the history drawer, absent on a v1 file'],
  ['team-check', 'the team panel and its role labels'],
  ['lock-check', 'read-only preview leaves locks alone; explicit editing claims and releases'],
  ['search-check', 'content hits, snippets, .docx text'],
  ['directory-check', 'directory pages, global order, cached navigation and off-page conflicts'],
  ['storage-check', 'ZIP menu entry, storage breakdown, archives'],
  ['folder-check', 'a dropped entry tree keeps nesting and empty dirs'],
  ['share-check', 'anonymous Unicode previews, password links and completed downloads'],
  ['download-check', 'the download center under a throttled link: progress, cancel, retry'],
  ['upload-check', 'picker, 9 MiB resumable session, batch bar, cancel'],
  ['queue-panel-check', 'the folded queue, readable fail reasons and 320px layout'],
  ['resume-check', 'a reloaded page claims its live session and can discard it'],
  ['feel-check', 'runtime motion: press, stagger cap, VT flag'],
]

function selection(only) {
  if (only === undefined) return CHECKS
  const wanted = new Set(only.split(',').map((value) => value.trim()))
  for (const name of wanted) {
    if (!CHECKS.some(([id]) => id === name)) throw new Error('Unknown check in --only: ' + (name || '(empty)'))
  }
  return CHECKS.filter(([name]) => wanted.has(name))
}

async function runningServer(value) {
  const url = new URL(value)
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || /[?#]/.test(url.href)) {
    throw new Error('--server requires an HTTP(S) base URL without credentials, query or fragment')
  }
  const base = url.href.replace(/\/+$/, '')
  const response = await fetch(base + '/healthz', { signal: AbortSignal.timeout(3000), redirect: 'error' })
  if (!response.ok || (await response.json()).status !== 'ok') {
    throw new Error('The explicit --server target is not healthy')
  }
  return base
}

async function main() {
  const { values } = parseArgs({ options: {
    only: { type: 'string' }, server: { type: 'string' }, 'keep-going': { type: 'boolean' },
  } })
  const selected = selection(values.only)
  let temporary
  try {
    let server
    if (values.server !== undefined) {
      server = await runningServer(values.server)
      console.log('Running mutating checks on explicit target: ' + server)
    } else {
      // SQLite isolation alone would still upload fixture bytes to ambient S3
      // or use the deployment's quotas, signing key and update agent.
      for (const key of Object.keys(process.env)) {
        if (/^(?:M?DRIVE_|JWT_SECRET$)/i.test(key)) delete process.env[key]
      }
      process.env.DRIVE_STORAGE = 'local'
      temporary = await startServer()
      server = 'http://127.0.0.1:' + temporary.port
      console.log('Running checks on disposable local Drive: ' + server)
    }

    const results = []
    for (const [name, purpose] of selected) {
      console.log('\n--- ' + name + ': ' + purpose)
      const code = await run(name, server)
      results.push({ name, code })
    }

    const passed = results.filter(({ code }) => code === 0).length
    console.log('\n--- summary')
    for (const { name, code } of results) {
      console.log('  ' + (code === 0 ? 'ok  ' : 'FAIL') + '  ' + name)
    }
    console.log('\n' + passed + ' of ' + results.length + ' checks passed')
    return passed === results.length ? 0 : 1
  } finally {
    if (temporary) {
      try { await temporary.close() } finally { temporary.cleanup() }
    }
  }
}

function run(name, server) {
  const script = fileURLToPath(new URL('./' + name + '.mjs', import.meta.url))
  return new Promise((resolve, reject) => {
    const proc = spawn(process.execPath, [script, '--server', server], { stdio: 'inherit' })
    proc.once('error', reject)
    proc.once('close', (code) => resolve(code ?? 1))
  })
}

try {
  process.exitCode = await main()
} catch (error) {
  console.error('Checks aborted: ' + error.message)
  process.exitCode = 1
}
