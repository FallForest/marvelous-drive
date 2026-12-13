import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const runner = fileURLToPath(new URL('../run-checks.mjs', import.meta.url))
const execute = promisify(execFile)

// Invoke the real runner, not a separate copy of its argument / isolation logic.
// A disposable listener catches accidental traffic to the ambient CLI target.
async function fixture(t, healthy = false) {
  const scratch = await mkdtemp(join(tmpdir(), 'mdrive-runner-'))
  t.after(() => rm(scratch, { recursive: true, force: true, maxRetries: 5 }))
  const requests = []
  const listener = createServer((req, res) => {
    requests.push(req.method + ' ' + req.url)
    const ok = healthy && req.url === '/healthz'
    res.writeHead(ok ? 200 : 503, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ status: ok ? 'ok' : 'degraded' }))
  })
  listener.listen(0, '127.0.0.1')
  await once(listener, 'listening')
  t.after(() => new Promise((resolve) => listener.close(resolve)))
  const target = 'http://127.0.0.1:' + listener.address().port
  const env = {
    ...process.env, TMP: scratch, TEMP: scratch, TMPDIR: scratch,
    MDRIVE_SERVER: target + '/ambient', DRIVE_DATA_DIR: join(scratch, 'ambient'),
    DRIVE_STORAGE: 'must-not-be-used', DRIVE_QUOTA_BYTES: '1',
    HOST: '127.0.0.1', PORT: String(listener.address().port),
  }
  const run = (...args) => execute(process.execPath, [runner, ...args], { env, cwd: scratch, timeout: 30000 })
  return { requests, target, scratch, run }
}

test('the default smoke sweep uses a disposable local store and ignores ambient targets', async (t) => {
  const { requests, scratch, run } = await fixture(t)
  const { stdout } = await run('--only', 'smoke')
  assert.match(stdout, /Storage backend: local/)
  assert.match(stdout, /1 of 1 checks passed/)
  assert.match(stdout, /ok +permanent delete/)
  assert.deepEqual(requests, [], 'the ambient server must not even be probed')
  const entries = await readdir(scratch)
  assert.ok(!entries.includes('ambient'), 'the configured live data path must not be created')
  assert.deepEqual(entries.filter((entry) => entry.startsWith('mdrive-test-')), [], 'fixture data survived')
})

test('a misspelled check fails before any server is probed', async (t) => {
  const { requests, target, run } = await fixture(t)
  await assert.rejects(run('--only', 'smoke,browser-chek', '--server', target), (error) => {
    assert.match(error.stderr, /Unknown check in --only: browser-chek/)
    return error.code === 1
  })
  assert.deepEqual(requests, [])
})

test('an unavailable explicit target never boots a replacement or runs checks', async (t) => {
  const { requests, target, run } = await fixture(t)
  await assert.rejects(run('--only', 'smoke', '--server', target), (error) => {
    assert.match(error.stderr, /not healthy/)
    assert.doesNotMatch(error.stdout, /Data directory:/)
    return error.code === 1
  })
  assert.deepEqual(requests, ['GET /healthz'])
})

test('explicit opt-in routes only to the supplied fixture and propagates a failed check', async (t) => {
  const { requests, target, run } = await fixture(t, true)
  await assert.rejects(run('--server', target, '--only', 'smoke'), (error) => {
    assert.match(error.stdout, /0 of 1 checks passed/)
    return error.code === 1
  })
  assert.deepEqual(requests, ['GET /healthz', 'GET /healthz', 'POST /api/v1/auth/register'])
})

test('invalid targeting arguments never fall back to the default sweep', async (t) => {
  const { requests, target, run } = await fixture(t)
  for (const args of [['--server'], ['--server', target + '?'], ['--server', target + '#section'], ['--only=']]) {
    await assert.rejects(run(...args), (error) => {
      assert.doesNotMatch(error.stdout, /Data directory:/)
      return error.code === 1
    })
  }
  assert.deepEqual(requests, [])
})
