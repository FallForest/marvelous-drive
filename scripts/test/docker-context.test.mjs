import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const root = fileURLToPath(new URL('../../', import.meta.url))
const dockerfiles = ['Dockerfile', 'apps/updater/Dockerfile']
const ignore = readFileSync(join(root, '.dockerignore'), 'utf8')
const rules = ignore.split(/\r?\n/).map((line) => line.trim()).filter((line) => line && !line.startsWith('#'))
const build = promisify(execFile)

test('the root Docker context allowlist tracks both Dockerfiles', () => {
  const sources = new Set()
  for (const file of dockerfiles) {
    assert.ok(!existsSync(join(root, file + '.dockerignore')), file + ' would bypass the shared context filter')
    for (const line of readFileSync(join(root, file), 'utf8').split(/\r?\n/)) {
      const instruction = /^(COPY|ADD)\s+(.+)$/i.exec(line.trim())
      if (!instruction) continue
      // These builds copy plain paths from the checkout. A new instruction
      // syntax should update this check explicitly rather than silently skip it.
      const paths = instruction[2].trim().split(/\s+/)
      assert.ok(paths.length >= 2 && paths.every((path) => /^[a-z0-9_./-]+$/i.test(path) && !path.startsWith('--')), 'unsupported ' + line)
      for (const source of paths.slice(0, -1)) sources.add(source)
    }
  }
  const exceptions = rules.filter((rule) => rule.startsWith('!')).map((rule) => rule.slice(1))
  assert.equal(rules[0], '**', 'the context must reject unknown paths by default')
  assert.deepEqual(exceptions.sort(), [...sources].sort())
  const localRules = ['**/.env*', '**/.npmrc', '**/.git', '**/.tmp', '**/.cache',
    '**/node_modules', '**/coverage', '**/data', '**/backups', '**/*.log']
  assert.deepEqual(rules.slice(1 + exceptions.length).sort(), localRules.sort(),
    'private/local state exclusions must come after all source exceptions')
})

const kept = [
  'package.json', 'package-lock.json', 'pnpm-workspace.yaml',
  'apps/server/package.json', 'apps/server/src/index.js',
  'apps/web/index.html', 'apps/web/styles/liquid-glass.css',
  'apps/web/vendor/liquid-glass/liquid-glass.css',
  'apps/updater/update-agent.mjs', 'packages/cli/bin/mdrive.mjs', 'docs/API.md',
]
const blocked = [
  '.env', '.env.local', '.git/config', '.tmp/local.webp', 'node_modules/cache.js',
  'data/drive.db', 'backups/drive.tar', 'working-copy.zip',
  'apps/updater/unrelated.js', 'apps/web/.env.local', 'apps/server/.env',
  'apps/server/data/drive.db', 'apps/server/backups/drive.tar',
  'apps/web/node_modules/irrelevant.mjs', 'apps/web/.tmp/thumbnail.png', 'apps/web/.cache/entry',
  'docs/local.log', 'docs/coverage/index.html', 'packages/cli/.npmrc', 'packages/cli/.git/config',
]

test('BuildKit includes only the intended synthetic context', {
  skip: process.env.MDRIVE_DOCKER_CONTEXT_TEST === '1' ? false : 'requires an explicitly enabled Docker Buildx runner',
}, async (t) => {
  const scratch = await mkdtemp(join(tmpdir(), 'mdrive-build-context-'))
  t.after(async () => {
    assert.equal(resolve(dirname(scratch)), resolve(tmpdir()))
    assert.ok(basename(scratch).startsWith('mdrive-build-context-'))
    await rm(scratch, { recursive: true, force: true, maxRetries: 5 })
  })
  const context = join(scratch, 'context')
  const exported = join(scratch, 'exported')
  for (const name of [...kept, ...blocked]) {
    const path = join(context, name)
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, 'synthetic fixture: ' + name)
  }
  await writeFile(join(context, '.dockerignore'), ignore)
  // Exercise the same nested --file placement the updater uses. This scratch
  // build has no network, base image pull, real application source or push.
  const file = dockerfiles[1]
  await writeFile(join(context, file), 'FROM scratch\nCOPY . /context/\n')
  await build('docker', ['buildx', 'build', '--network=none', '--provenance=false', '--file', file,
    '--output', 'type=local,dest=' + exported, '.'], { cwd: context, timeout: 120000 })
  for (const name of kept) assert.equal(await readFile(join(exported, 'context', name), 'utf8'), 'synthetic fixture: ' + name)
  for (const name of [...blocked, file, '.dockerignore']) {
    assert.ok(!existsSync(join(exported, 'context', name)), 'unexpected context file: ' + name)
  }
})
