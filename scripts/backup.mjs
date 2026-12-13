#!/usr/bin/env node
/** Complete local backups require stopped writers; snapshots are metadata only. */
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { createDatabaseSnapshot, createFullBackup, restoreBackup, verifyArchive } from './lib/backup.mjs'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const diskOptions = {
  data: { type: 'string' }, out: { type: 'string' }, name: { type: 'string' },
}
const commands = {
  create: { ...diskOptions, offline: { type: 'boolean' } },
  snapshot: diskOptions,
  verify: {},
  restore: { data: diskOptions.data },
}
const help = `Usage:
  node scripts/backup.mjs [create] --offline [--data DIR] [--out DIR] [--name NAME]
  node scripts/backup.mjs snapshot [--data DIR] [--out DIR] [--name NAME]
  node scripts/backup.mjs verify <archive.tar>
  node scripts/backup.mjs restore <archive.tar> --data <empty-directory>

verify checks a full local archive using temporary disk space; it never restores it.
restore requires an explicitly selected destination; it never uses DRIVE_DATA_DIR.`

async function main(args) {
  const command = args[0] && !args[0].startsWith('-') ? args.shift() : 'create'
  if (!Object.hasOwn(commands, command)) throw new Error('Unknown backup command: ' + command + '. See --help.')
  const { values, positionals, tokens } = parseArgs({
    args, allowPositionals: true, tokens: true,
    options: { ...commands[command], help: { type: 'boolean', short: 'h' } },
  })
  if (values.help) { console.log(help); return }

  const seen = new Set()
  for (const token of tokens) {
    if (token.kind !== 'option') continue
    if (seen.has(token.name)) throw new Error('Specify --' + token.name + ' only once.')
    seen.add(token.name)
  }
  for (const key of ['data', 'out', 'name']) {
    if (values[key] !== undefined && !values[key].trim()) throw new Error('--' + key + ' requires a nonblank value.')
  }

  if (command === 'verify' || command === 'restore') {
    if (positionals.length !== 1 || !positionals[0].trim()) {
      throw new Error('Specify one archive: node scripts/backup.mjs ' + command
        + ' <archive.tar>' + (command === 'restore' ? ' --data <empty-directory>' : ''))
    }
    const [archive] = positionals
    if (command === 'verify') {
      const { blobs, bytes } = await verifyArchive(archive)
      console.log(`archive verified: ${blobs} referenced blobs (${bytes} bytes); nothing was restored`)
    } else {
      if (values.data === undefined) throw new Error('restore requires an explicit --data <empty-directory> destination.')
      const restored = await restoreBackup({ archive, dataDir: resolve(values.data) })
      console.log(`restored ${restored.blobs} verified blobs (${restored.bytes} bytes) into ${restored.path}`)
    }
    return
  }

  if (positionals.length) throw new Error('Unexpected backup arguments. See --help.')
  const dataDir = resolve(values.data || process.env.DRIVE_DATA_DIR || join(repoRoot, 'data'))
  const outDir = resolve(values.out || join(repoRoot, 'backups'))
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  if (command === 'snapshot') {
    const path = await createDatabaseSnapshot({ dataDir, outDir, name: values.name || 'database-' + stamp })
    console.log('consistent database snapshot written: ' + path)
    console.log('Metadata and generated JWT secret only; blob bytes are not included. Copy backups off this machine separately.')
  } else {
    const backup = await createFullBackup({
      dataDir, outDir, name: values.name || 'drive-' + stamp, offline: values.offline,
      storage: process.env.DRIVE_STORAGE || 'local',
    })
    console.log(`backup written: ${backup.path} (${backup.blobs} verified blobs, ${backup.bytes} bytes)`)
    console.log('verify without restoring: node scripts/backup.mjs verify "' + backup.path + '"')
    console.log('restore into an empty directory: node scripts/backup.mjs restore "' + backup.path + '" --data <empty-directory>')
  }
}

try {
  await main(process.argv.slice(2))
} catch (error) {
  console.error('backup: ' + error.message)
  process.exitCode = 1
}
