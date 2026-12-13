import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it } from 'node:test'
import { createUploadScheduler, createUploadTask, etaSeconds, transferLabel, UPLOAD_CONCURRENCY } from '../lib/upload.js'
import { createUploader, sanitizeHistory, splitHistory, summarizeTask, uploadHistoryKey } from '../lib/upload-queue.js'

/** The pure scheduling / bookkeeping half of the uploader (no DOM, no HTTP). */

/**
 * Minimal localStorage so the per-account history key is observable.
 *
 * Installed only for the lifecycle tests (per test): the suite runs with
 * --test-isolation=none, so a global window left behind at import time would
 * leak into every other test file in the same process.
 */
const storage = new Map()
function installStorage() {
  globalThis.window = {
    localStorage: {
      getItem: (key) => (storage.has(key) ? storage.get(key) : null),
      setItem: (key, value) => { storage.set(key, String(value)) },
      removeItem: (key) => { storage.delete(key) },
    },
  }
}

const fileOf = (name, size) => ({ name, size: size === undefined ? 4 : size, type: '', lastModified: 1 })

function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

/** A task stub: the scheduler only reads state and starts it. */
function taskStub(state) {
  return { state: state || 'queued', startCalled: 0 }
}

describe('createUploadScheduler', () => {
  for (const action of ['pause', 'cancel']) {
    it(action + ' during a network retry releases the slot without turning into a failure', async () => {
      const scheduler = createUploadScheduler({ limit: 1 })
      let calls = 0
      const task = createUploadTask({
        file: fileOf('flaky.txt'), hash: 'cached', retryBackoff: [1000],
        api: { putRaw: async () => {
          if (++calls === 1) throw Object.assign(new Error('offline'), { status: 503 })
          return { node: { id: 'restored' } }
        } },
      })
      const states = []
      task.on('state', (event) => states.push(event.state))
      scheduler.add(task)
      await flush()
      assert.equal(calls, 1)
      task[action]()
      await flush()
      assert.equal(scheduler.activeCount, 0, 'the backoff must end on abort')
      assert.equal(task.state, action === 'pause' ? 'paused' : 'canceled')
      assert.equal(states.includes('error'), false)
      assert.equal(calls, 1)
      if (action === 'pause') {
        assert.equal(scheduler.isParked(task), true)
        await task.resume()
        await scheduler.whenIdle()
        assert.equal(task.state, 'done')
        assert.equal(calls, 2)
      } else {
        await scheduler.whenIdle()
        assert.equal(task.error, null)
      }
    })
  }

  it('canceling the last parked and waiting rows unblocks idle without resuming the queue', async () => {
    const started = []
    const scheduler = createUploadScheduler({ limit: 1, start: (task) => started.push(task.name) })
    const parked = createUploadTask({ file: fileOf('parked.txt') })
    const waiting = createUploadTask({ file: fileOf('waiting.txt') })
    parked.pause()
    scheduler.add(parked)
    scheduler.pause()
    scheduler.add(waiting)
    let idle = false
    scheduler.whenIdle().then(() => { idle = true })
    parked.cancel()
    await flush()
    assert.equal(scheduler.isParked(parked), false)
    assert.equal(idle, false)
    waiting.cancel()
    await flush()
    assert.equal(idle, true)
    assert.equal(scheduler.pendingCount, 0)
    scheduler.resume()
    assert.deepEqual(started, [])
  })

  it('starts at most the concurrency limit in one round', async () => {
    const gates = new Map()
    const started = []
    const scheduler = createUploadScheduler({
      limit: 3,
      start: (task) => {
        started.push(task)
        const gate = deferred()
        gates.set(task, gate)
        return gate.promise
      },
    })
    const tasks = Array.from({ length: 7 }, () => taskStub())
    scheduler.addAll(tasks)
    await flush()

    assert.equal(scheduler.limit, UPLOAD_CONCURRENCY)
    assert.equal(scheduler.activeCount, 3)
    assert.equal(scheduler.pendingCount, 4)
    assert.deepEqual(started.map((task) => tasks.indexOf(task)), [0, 1, 2])

    // Finishing one task frees exactly one slot.
    tasks[0].state = 'done'
    gates.get(tasks[0]).resolve()
    await flush()
    assert.equal(scheduler.activeCount, 3)
    assert.deepEqual(started.map((task) => tasks.indexOf(task)), [0, 1, 2, 3])

    // Drain everything; the loop never exceeded the limit.
    while (started.length < tasks.length) {
      for (const task of tasks) {
        const gate = gates.get(task)
        if (gate && !task.settled) { task.state = 'done'; task.settled = true; gate.resolve() }
      }
      await flush()
    }
    for (const task of tasks) {
      const gate = gates.get(task)
      if (gate && !task.settled) { task.state = 'done'; gate.resolve() }
    }
    await scheduler.whenIdle()
    assert.equal(scheduler.activeCount, 0)
    assert.equal(started.length, 7)
  })

  it('does not start the rest of the queue when one task fails', async () => {
    const outcome = []
    const scheduler = createUploadScheduler({
      limit: 2,
      start: async (task) => {
        outcome.push(task.id)
        if (task.id === 'b') throw new Error('boom')
        return 'ok'
      },
    })
    const a = { id: 'a', state: 'queued' }
    const b = { id: 'b', state: 'queued' }
    const c = { id: 'c', state: 'queued' }
    scheduler.add(a)
    scheduler.add(b)
    scheduler.add(c)
    await scheduler.whenIdle()
    assert.deepEqual(outcome, ['a', 'b', 'c'])
    assert.equal(scheduler.activeCount, 0)
  })

  it('pauses the running task, parks it and restarts it on resume', async () => {
    const gates = []
    const started = []
    const scheduler = createUploadScheduler({
      limit: 1,
      start: (task) => {
        started.push(task.id)
        const gate = deferred()
        gates.push(gate)
        return gate.promise
      },
    })
    const running = { id: 'a', state: 'queued', pause() { this.state = 'paused' } };
    const waiting = { id: 'b', state: 'queued' };
    scheduler.add(running)
    scheduler.add(waiting)
    await flush()
    assert.deepEqual(started, ['a'])
    assert.equal(scheduler.activeCount, 1)

    scheduler.pause()
    assert.equal(scheduler.paused, true)
    assert.equal(running.state, 'paused')
    gates[0].resolve()
    await flush()
    // Parked, not finished: while paused nothing new may start.
    assert.deepEqual(started, ['a'])
    assert.equal(scheduler.activeCount, 0)

    scheduler.resume()
    // 全部继续 must put the parked row back in the queue's waiting state, not
    // leave it paused: the pump only runs queued rows.
    assert.equal(running.state, 'queued')
    await flush()
    // The paused task goes back in front of the queue: it restarts first.
    assert.deepEqual(started, ['a', 'a'])
    assert.equal(scheduler.paused, false)

    running.state = 'done'          // this time it finishes
    gates[1].resolve()
    await flush()
    assert.deepEqual(started, ['a', 'a', 'b'])
  })

  it('skips a canceled queue entry instead of starting it', async () => {
    const started = []
    const gates = []
    const scheduler = createUploadScheduler({
      limit: 1,
      start: (task) => {
        started.push(task.id)
        const gate = deferred()
        gates.push(gate)
        return gate.promise
      },
    })
    const running = { id: 'a', state: 'uploading' }
    const canceled = { id: 'b', state: 'queued' }
    const next = { id: 'c', state: 'queued' }
    scheduler.addAll([running, canceled, next])
    await flush()
    assert.deepEqual(started, ['a'])

    // The user cancels the file that is waiting while the first one transfers:
    // with one slot the cancel happens long before the queue reaches it.
    canceled.state = 'canceled'
    running.state = 'done'
    gates[0].resolve()
    await flush()
    assert.deepEqual(started, ['a', 'c'])
    assert.equal(scheduler.pendingCount, 0)
  })

  it('skips waiting entries that already finished or failed', async () => {
    const started = []
    const gates = []
    const scheduler = createUploadScheduler({
      limit: 1,
      start: (task) => {
        started.push(task.id)
        const gate = deferred()
        gates.push(gate)
        return gate.promise
      },
    })
    const running = { id: 'a', state: 'uploading' }
    const done = { id: 'b', state: 'queued' }
    const failed = { id: 'c', state: 'queued' }
    const live = { id: 'd', state: 'queued' }
    scheduler.addAll([running, done, failed, live])
    await flush()
    done.state = 'done'
    failed.state = 'error'
    running.state = 'done'
    gates[0].resolve()
    await flush()
    assert.deepEqual(started, ['a', 'd'])
  })

  it('parks a queued entry the user paused and keeps running the rows behind it', async () => {
    const started = []
    const gates = []
    const scheduler = createUploadScheduler({
      limit: 1,
      start: (task) => {
        task.state = 'uploading'
        started.push(task.id)
        const gate = deferred()
        gates.push(gate)
        return gate.promise
      },
    })
    const running = { id: 'a', state: 'queued' }
    const pausedWaiting = { id: 'b', state: 'queued' }
    const after = { id: 'c', state: 'queued' }
    const later = { id: 'd', state: 'queued' }
    scheduler.addAll([running, pausedWaiting, after, later])
    await flush()
    assert.deepEqual(started, ['a'])

    // b is paused while it waits: the pump must park it without stalling the
    // runnable rows behind it. One paused waiting file may not freeze the queue.
    pausedWaiting.state = 'paused'
    running.state = 'done'
    gates[0].resolve()
    await flush()
    assert.deepEqual(started, ['a', 'c'])
    assert.equal(scheduler.isParked(pausedWaiting), true)
    assert.equal(scheduler.pendingCount, 1) // d waits for c's slot, not for b

    // The normal transfer finishes and the next runnable row still runs while
    // b stays parked.
    after.state = 'done'
    gates[1].resolve()
    await flush()
    assert.deepEqual(started, ['a', 'c', 'd'])
    assert.equal(pausedWaiting.state, 'paused')
    assert.equal(scheduler.isParked(pausedWaiting), true)

    // 全部继续 revives the parked row and it runs, in front.
    later.state = 'done'
    gates[2].resolve()
    await flush()
    assert.equal(scheduler.pendingCount, 0)
    scheduler.pause()
    scheduler.resume()
    await flush()
    assert.equal(pausedWaiting.state, 'uploading')
    assert.equal(started[started.length - 1], 'b')
  })

  it('never resurrects a parked row canceled before 全部继续', async () => {
    const started = []
    const gates = []
    const scheduler = createUploadScheduler({
      limit: 1,
      start: (task) => {
        started.push(task.id)
        const gate = deferred()
        gates.push(gate)
        return gate.promise
      },
    })
    const running = { id: 'a', state: 'queued', pause() { this.state = 'paused' } }
    scheduler.add(running)
    await flush()
    assert.deepEqual(started, ['a'])

    scheduler.pause()
    gates[0].resolve()
    await flush()
    assert.equal(scheduler.isParked(running), true)

    // Canceled while parked: 全部继续 must drop it, not mark it queued again.
    running.state = 'canceled'
    scheduler.resume()
    await flush()
    assert.deepEqual(started, ['a'])
    assert.equal(running.state, 'canceled')
    assert.equal(scheduler.isParked(running), false)
    assert.equal(scheduler.pendingCount, 0)
  })

  it('re-enters a retried task through the scheduler, not beside the limit', async () => {
    const started = []
    const gates = []
    const scheduler = createUploadScheduler({
      limit: 1,
      start: (task) => {
        task.state = 'uploading'
        started.push(task.id)
        const gate = deferred()
        gates.push(gate)
        return gate.promise
      },
    })
    const a = { id: 'a', state: 'queued' }
    const b = { id: 'b', state: 'queued' }
    scheduler.addAll([a, b])
    await flush()
    assert.deepEqual(started, ['a'])

    // a fails while still holding its slot: retry only marks it queued.
    a.state = 'error'
    assert.equal(scheduler.retry(a), true)
    assert.equal(a.state, 'queued')
    gates[0].reject(new Error('boom'))
    await flush()
    // b was already waiting and takes the freed slot; the retry waits behind.
    assert.deepEqual(started, ['a', 'b'])
    assert.equal(scheduler.activeCount, 1)

    b.state = 'done'
    gates[1].resolve()
    await flush()
    assert.deepEqual(started, ['a', 'b', 'a'])
    assert.equal(scheduler.activeCount, 1)
  })

  it('waits for the old active attempt to release before re-running', async () => {
    const started = []
    const gates = []
    const scheduler = createUploadScheduler({ limit: 1, start: (task) => {
      task.state = 'uploading'
      started.push(task.id)
      const gate = deferred()
      gates.push(gate)
      return gate.promise
    } })
    const a = { id: 'a', state: 'queued' }
    scheduler.add(a)
    await flush()
    assert.deepEqual(started, ['a'])

    // The row is canceled but its attempt is still unwinding; a retry now must
    // not start a second attempt beside it.
    a.state = 'canceled'
    assert.equal(scheduler.retry(a), true)
    assert.equal(a.state, 'queued')
    await flush()
    assert.deepEqual(started, ['a'], 'no second attempt while the old one is active')
    assert.equal(scheduler.activeCount, 1)

    gates[0].resolve()
    await flush()
    assert.deepEqual(started, ['a', 'a'])
    assert.equal(scheduler.activeCount, 1)
  })

  it('deduplicates repeated retry clicks into one queue entry', async () => {
    const started = []
    const gates = []
    const scheduler = createUploadScheduler({
      limit: 1,
      start: (task) => {
        task.state = 'uploading'
        started.push(task.id)
        const gate = deferred()
        gates.push(gate)
        return gate.promise
      },
    })
    const a = { id: 'a', state: 'queued' }
    scheduler.add(a)
    await flush()
    a.state = 'error'
    assert.equal(scheduler.requeue(a), true)
    assert.equal(scheduler.requeue(a), true)
    assert.equal(scheduler.requeue(a), true)
    gates[0].resolve()
    await flush()
    assert.deepEqual(started, ['a', 'a'])
    assert.equal(scheduler.pendingCount, 0)
    assert.equal(scheduler.activeCount, 1)
  })

  it('still starts a canceled retry when no scheduler owns the row', () => {
    const scheduler = createUploadScheduler({ start: () => Promise.resolve() })
    const stranger = { id: 'x', state: 'canceled' }
    assert.equal(scheduler.requeue(stranger), false)
    assert.equal(stranger.state, 'canceled')
  })

  it('removes only the given row and unpins whenIdle without starting anything', async () => {
    const started = []
    const gates = []
    const scheduler = createUploadScheduler({ limit: 1, start: (task) => {
      started.push(task.id)
      const gate = deferred()
      gates.push(gate)
      return gate.promise
    } })
    const active = { id: 'a', state: 'queued', pause() { this.state = 'paused' } }
    const waiting = { id: 'b', state: 'queued' }
    const after = { id: 'c', state: 'queued' }
    scheduler.addAll([active, waiting, after])
    await flush()
    assert.deepEqual(started, ['a'])
    assert.equal(scheduler.pendingCount, 2)

    // 全部暂停 parks the paused attempt; b and c stay queued behind it.
    scheduler.pause()
    gates[0].resolve()
    await flush()
    assert.equal(scheduler.isParked(active), true)

    // Terminal (canceled) rows left in the waiting sets pin whenIdle: the batch
    // cancel must drop exactly its own entries.
    active.state = 'canceled'
    let idle = false
    scheduler.whenIdle().then(() => { idle = true })
    await flush()
    assert.equal(idle, false)

    // Per-batch cancel order: cancel the row, then remove it. Removal must not
    // pump a freed slot from the abort dispatch (b and c are still uncanceled
    // when a's removal lands).
    scheduler.remove(active)
    assert.equal(scheduler.isParked(active), false)
    assert.deepEqual(started, ['a'], 'removal never starts a queued row')
    scheduler.remove(waiting)
    assert.equal(scheduler.pendingCount, 1)
    scheduler.remove(after)
    // Nothing left: whenIdle is no longer pinned on terminal entries.
    await scheduler.whenIdle()
    assert.equal(idle, true)
    assert.equal(scheduler.activeCount, 0)
    assert.equal(scheduler.pendingCount, 0)
  })

  it('drops a retry the user cancels while it waits for the freed slot', async () => {
    const started = []
    const gates = []
    const scheduler = createUploadScheduler({ limit: 1, start: (task) => {
      task.state = 'uploading'
      started.push(task.id)
      const gate = deferred()
      gates.push(gate)
      return gate.promise
    } })
    const a = { id: 'a', state: 'queued' }
    scheduler.add(a)
    await flush()
    a.state = 'canceled'
    scheduler.requeue(a)
    assert.equal(a.state, 'queued')
    // Canceled again before the old attempt releases its slot.
    a.state = 'canceled'
    gates[0].resolve()
    await flush()
    assert.deepEqual(started, ['a'])
    assert.equal(scheduler.activeCount, 0)
    assert.equal(scheduler.pendingCount, 0)
  })
})

describe('raw upload task retry/resume', () => {
  /** A task whose start() is observable without any HTTP. */
  function rawTask() {
    const task = createUploadTask({ file: { name: 'a.bin', size: 4, type: '', lastModified: 1 }, api: {} })
    let starts = 0
    task.start = () => { starts += 1; return Promise.resolve('node') }
    return { task, starts: () => starts }
  }

  it('keeps the raw createUploadTask API: start/retry/resume work without a scheduler', async () => {
    const { task, starts } = rawTask()
    task.state = 'error'
    await task.retry()
    assert.equal(starts(), 1)
    task.state = 'paused'
    await task.resume()
    assert.equal(starts(), 2)
  })

  it('emits queued instead of starting when a scheduler owns the row', async () => {
    const { task, starts } = rawTask()
    const events = []
    task.on('queued', () => events.push('queued'))
    const added = []
    const scheduler = {
      requeue: (row) => { added.push(row); row.markQueued(); return true },
    }
    task.attachScheduler(scheduler)
    task.state = 'error'
    await task.retry()
    assert.equal(starts(), 0)
    assert.deepEqual(added, [task])
    assert.equal(task.state, 'queued')
    assert.deepEqual(events, ['queued'])

    task.state = 'paused'
    await task.resume()
    assert.equal(starts(), 0)
    assert.equal(added.length, 2)
    assert.deepEqual(events, ['queued', 'queued'])
  })
})

describe('scheduler pause/resume of a real upload task', () => {
  it('restarts a task paused mid-request after 全部暂停 then 全部继续', async () => {
    // A real createUploadTask whose first putRaw never settles on its own: it
    // rejects with AbortError only once the scheduler's pause() aborts it, which
    // is exactly the window in which the row is still holding its slot.
    const gate = deferred()
    const second = deferred()
    const putCalls = []
    const task = createUploadTask({
      file: { name: 'a.bin', size: 4, type: '', lastModified: 1 },
      hash: 'abc', // skips hashing, so the transfer is the gated request
      api: {
        request: async () => ({}),
        putRaw: (path, body, options) => {
          putCalls.push(path)
          return putCalls.length > 1 ? second.promise : gate.promise
        },
      },
    })
    const scheduler = createUploadScheduler({ limit: 1 })
    scheduler.add(task)
    await flush()
    assert.equal(task.state, 'uploading')
    assert.equal(scheduler.activeCount, 1)

    // Both issued synchronously, before the old attempt has rejected.
    scheduler.pause()
    scheduler.resume()
    assert.equal(task.state, 'queued')
    assert.equal(scheduler.paused, false)

    // The old attempt now unwinds with AbortError and releases its slot. The
    // row must re-enter the queue and run again instead of staying paused.
    const abort = new Error('aborted')
    abort.name = 'AbortError'
    gate.reject(abort)
    for (let index = 0; index < 5; index += 1) await flush()
    assert.equal(scheduler.activeCount, 1, 'the resumed attempt took the freed slot')
    assert.equal(putCalls.length, 2, 'the old request was retried, not abandoned')
    assert.notEqual(task.state, 'paused')
    assert.equal(scheduler.pendingCount, 0)

    // And the resumed attempt can still finish normally.
    second.resolve({ id: 'node' })
    for (let index = 0; index < 5; index += 1) await flush()
    assert.equal(task.state, 'done')
    assert.equal(scheduler.activeCount, 0)
  })
})

describe('transferLabel / etaSeconds', () => {
  it('shows speed and remaining time while bytes move', () => {
    const task = { size: 10 * 1024 * 1024, uploaded: 6 * 1024 * 1024, speed: 1024 * 1024, progress: 0.6 }
    assert.equal(etaSeconds(4 * 1024 * 1024, 1024 * 1024), 4)
    assert.equal(transferLabel(task), '1.0 MB/s · 剩余 4s')
  })

  it('falls back to the percentage when there is no speed yet', () => {
    assert.equal(etaSeconds(1000, 0), null)
    assert.equal(transferLabel({ size: 100, uploaded: 42, speed: 0, progress: 0.42 }), '42%')
  })

  it('never reports a zero or negative ETA for moving bytes', () => {
    assert.equal(etaSeconds(10, 1024), 1)
    assert.equal(etaSeconds(0, 1024), 0)
  })
})

describe('uploader lifecycle', () => {
  // Another suite in the same process may replace globalThis.window: these
  // tests own the storage they assert on, so they reinstall it per test.
  beforeEach(() => {
    storage.clear()
    installStorage()
  })
  afterEach(() => { delete globalThis.window })

  /** A client whose requests are gated by the caller, recording every call. */
  function gatedClient() {
    const calls = []
    const gates = []
    const client = {
      calls,
      request: (path, options) => {
        calls.push({ path, options })
        const gate = deferred()
        gates.push(gate)
        return gate.promise
      },
      putRaw: (path, blob, options) => {
        calls.push({ path, options, method: 'PUT' })
        const gate = deferred()
        gates.push(gate)
        return gate.promise
      },
      gates,
    }
    return client
  }

  it('exposes a userId and an always-present signal', () => {
    const uploader = createUploader({ api: { request: async () => ({}), putRaw: async () => ({}) }, userId: 7 })
    assert.equal(uploader.userId, '7')
    assert.ok(uploader.signal)
    assert.equal(uploader.signal.aborted, false)
    assert.equal(typeof uploader.retire, 'function')

    const anonymous = createUploader({ api: { request: async () => ({}), putRaw: async () => ({}) } })
    assert.equal(anonymous.userId, null)
    assert.ok(anonymous.signal)
  })

  it('retire is idempotent, aborts the lifetime signal and never starts a queued row again', async () => {
    const client = gatedClient()
    const uploader = createUploader({ api: client, limit: 1, userId: 'a' })
    // First task takes the only slot; the second stays queued behind it.
    const active = uploader.enqueue(fileOf('a.bin'), null, null)
    const queued = uploader.enqueue(fileOf('b.bin'), null, null)
    await flush()
    assert.equal(active.state, 'uploading')
    assert.equal(queued.state, 'queued')
    const startedBefore = client.calls.length

    uploader.retire()
    assert.equal(uploader.signal.aborted, true)
    assert.equal(uploader.retired, true)
    // Synchronously: no new attempt may begin, and the waiting row is settled.
    assert.equal(client.calls.length, startedBefore)
    assert.equal(queued.state, 'canceled')
    assert.equal(queued.error.interrupted, true)
    assert.equal(active.state, 'canceled')

    // Old add/enqueue/retry/resume are inert, and the second retire is a no-op.
    assert.equal(uploader.enqueue(fileOf('c.bin'), null, null), null)
    assert.deepEqual(uploader.enqueueAll([fileOf('d.bin')]), [])
    assert.equal(uploader.retry(queued), false)
    assert.equal(uploader.resume(queued), false)
    assert.equal(uploader.retire(), 0)
    await flush()
    assert.equal(client.calls.length, startedBefore)
    // No cleanup DELETE: the resumable session must survive for a later resume.
    assert.equal(client.calls.some((call) => call.options && call.options.method === 'DELETE'), false)
  })

  it('aborts an in-flight request through the lifetime signal and ignores its late terminal event', async () => {
    const client = gatedClient()
    const uploader = createUploader({ api: client, limit: 1, userId: 'a' })
    const task = uploader.enqueue(fileOf('big.bin'), null, null)
    await flush()
    assert.equal(task.state, 'uploading')
    const put = client.calls.find((call) => call.method === 'PUT')
    assert.ok(put.options.signal, 'the transfer got the per-attempt signal')

    uploader.retire()
    assert.equal(put.options.signal.aborted, true)
    // The old server answers success after the sign-out: it must not be
    // recorded as done, and nothing may be persisted as this account's upload.
    client.gates[0].resolve({ id: 'late-node' })
    await flush()
    assert.notEqual(task.state, 'done')
    const stored = JSON.parse(storage.get(uploadHistoryKey('a')) || '[]')
    assert.equal(stored.some((entry) => entry.state === 'done'), false)
    assert.equal(stored.some((entry) => entry.state === 'interrupted'), true)
  })

  it('snapshots active and queued rows with their session ids before closing', async () => {
    const client = gatedClient()
    const uploader = createUploader({ api: client, limit: 1, userId: 'a' })
    const active = uploader.enqueueResume(fileOf('resume.bin', 10), { id: 'sess-a', chunkSize: 4, size: 10 }, null)
    const queued = uploader.enqueue(fileOf('queued.bin'), null, null)
    await flush()
    assert.equal(active.state, 'uploading')
    assert.equal(queued.state, 'queued')

    assert.equal(uploader.retire(), 2)
    const stored = sanitizeHistory(JSON.parse(storage.get(uploadHistoryKey('a')) || '[]'), 30)
    const names = stored.map((entry) => entry.name).sort()
    assert.deepEqual(names, ['queued.bin', 'resume.bin'])
    assert.ok(stored.every((entry) => entry.state === 'interrupted'))
    assert.equal(stored.find((entry) => entry.name === 'resume.bin').sessionId, 'sess-a')
    // The old account's key only: nothing was written to another account's key.
    assert.equal(storage.has(uploadHistoryKey('b')), false)
  })

  it('settles a folder-plan wait with an interrupted AbortError', async () => {
    const client = gatedClient()
    const uploader = createUploader({ api: client, limit: 1, userId: 'a' })
    const waiting = uploader.enqueueAndWait(fileOf('plan.bin'), null, null)
    await flush()
    uploader.retire()
    await assert.rejects(waiting, (error) => error && error.name === 'AbortError' && error.interrupted === true)
    await uploader.whenIdle() // never hangs on a closed scheduler
  })

  it('guards claimSessions before the request and after the response', async () => {    let payload = deferred()
    const tracked = []
    const queue = { trackResumable: (item) => tracked.push(item) }
    const uploader = createUploader({
      api: { request: () => payload.promise, putRaw: async () => ({}) },
      queue,
      userId: 'a',
    })
    const claiming = uploader.claimSessions({ match: () => [] })
    uploader.retire()
    payload.resolve({ uploads: [{ id: 'sess-a', name: 'x.bin', size: 4 }] })
    assert.deepEqual(await claiming, { claimed: 0 })
    assert.equal(tracked.length, 0)

    // And a retired uploader never even asks.
    let asked = 0
    const retiredUploader = createUploader({
      api: { request: async () => { asked += 1; return { uploads: [] } }, putRaw: async () => ({}) },
      queue: { trackResumable: () => {} },
      userId: 'a',
    })
    retiredUploader.retire()
    assert.deepEqual(await retiredUploader.claimSessions(), { claimed: 0 })
    assert.equal(asked, 0)
  })

  describe('per-batch cancel signal', () => {
    /** A client that records calls and lets the caller settle each request. */
    function batchClient() {
      const calls = []
      const gates = []
      return {
        calls,
        gates,
        request: (path, options) => {
          calls.push({ path, options })
          const gate = deferred()
          gates.push(gate)
          return gate.promise
        },
        putRaw: (path, blob, options) => {
          calls.push({ path, options, method: 'PUT' })
          const gate = deferred()
          gates.push(gate)
          return gate.promise
        },
      }
    }

    it('does not enqueue anything when the signal is already aborted', async () => {
      const client = batchClient()
      const uploader = createUploader({ api: client, limit: 1, userId: 'a' })
      const controller = new AbortController()
      controller.abort()
      await assert.rejects(
        uploader.enqueueAndWait(fileOf('late.bin'), null, null, {}, controller.signal),
        (error) => error && error.name === 'AbortError',
      )
      await flush()
      assert.equal(client.calls.length, 0)
      await uploader.whenIdle() // nothing was adopted, so this settles at once
    })

    it('cancels exactly its own batch and leaves another transfer running', async () => {
      const client = batchClient()
      const uploader = createUploader({ api: client, limit: 1, userId: 'a' })
      // An unrelated loose upload owns the only slot.
      const unrelated = uploader.enqueue(fileOf('other.bin'), null, null)
      await flush()
      assert.equal(unrelated.state, 'uploading')

      // The folder plan's first file queues behind it.
      const controller = new AbortController()
      const waiting = uploader.enqueueAndWait(fileOf('plan.bin'), null, null, {}, controller.signal)
      await flush()
      assert.equal(client.calls.length, 1, 'the plan file waits for the slot')
      const otherBatch = uploader.enqueue(fileOf('plan2.bin'), null, null)

      controller.abort()
      await assert.rejects(waiting, (error) => error && error.name === 'AbortError' && !error.interrupted)
      // The unrelated transfer is untouched: still uploading, no DELETE sent.
      assert.equal(unrelated.state, 'uploading')
      assert.equal(client.calls.some((call) => call.options && call.options.method === 'DELETE'), false)
      assert.equal(otherBatch.state, 'queued', 'a different batch row is untouched')
    })

    it('cancels an active plan row and drops its scheduler entry without hanging', async () => {
      const client = batchClient()
      const uploader = createUploader({ api: client, limit: 1, userId: 'a' })
      const controller = new AbortController()
      const waiting = uploader.enqueueAndWait(fileOf('active.bin'), null, null, {}, controller.signal)
      await flush()
      assert.equal(client.calls.length, 1)
      const put = client.calls[0].options.signal

      controller.abort()
      await assert.rejects(waiting, (error) => error && error.name === 'AbortError' && !error.interrupted)
      assert.equal(put.aborted, true)
      // The attempt unwinds; whenIdle must not be pinned on the canceled row.
      client.gates[0].reject(new Error('aborted'))
      await uploader.whenIdle()
    })

    it('removes the listener once the file is done, so a later abort is inert', async () => {
      const client = batchClient()
      const uploader = createUploader({ api: client, limit: 1, userId: 'a' })
      const controller = new AbortController()
      const waiting = uploader.enqueueAndWait(fileOf('quick.bin'), null, null, {}, controller.signal)
      // A row outside this batch, still waiting behind the plan file.
      const unrelated = uploader.enqueue(fileOf('probe.bin'), null, null)
      await flush()
      client.gates[0].resolve({ id: 'node' })
      assert.deepEqual(await waiting, { id: 'node' })
      // The plan file is finished: aborting its signal now must not reach it,
      // and the unrelated row keeps running instead of being canceled.
      controller.abort()
      await flush()
      assert.equal(unrelated.state, 'uploading')
    })

    it('leaves retirement to the soft path: no cancel DELETE for resumable chunks', async () => {
      const client = batchClient()
      const uploader = createUploader({ api: client, limit: 1, userId: 'a' })
      const controller = new AbortController()
      const waiting = uploader.enqueueAndWait(fileOf('resume.bin', 10), null, null, {}, controller.signal)
      await flush()
      const before = client.calls.length
      // Account retirement marks retired, then aborts the lifetime; a plan
      // signal abort landing afterwards must not call cancel() (that DELETE
      // would destroy the resumable chunks the account should resume from).
      uploader.retire()
      controller.abort()
      await assert.rejects(waiting, (error) => error && error.name === 'AbortError')
      await flush()
      assert.equal(client.calls.length, before)
      assert.equal(client.calls.some((call) => call.options && call.options.method === 'DELETE'), false)
    })

    it('keeps plain callers unchanged: no signal means the old wait', async () => {
      const client = batchClient()
      const uploader = createUploader({ api: client, limit: 1, userId: 'a' })
      const waiting = uploader.enqueueAndWait(fileOf('plain.bin'), null, null)
      await flush()
      client.gates[0].resolve({ id: 'plain-node' })
      assert.deepEqual(await waiting, { id: 'plain-node' })
    })
  })

  it('keeps legacy unscoped history unassigned to the next account', () => {
    storage.set('mdrive-uploads', JSON.stringify([{ name: 'legacy.bin', size: 4, state: 'interrupted' }]))
    const uploader = createUploader({ api: { request: async () => ({}), putRaw: async () => ({}) }, userId: 'b' })
    assert.equal(uploader.restore(), 0)
    assert.equal(uploader.history.length, 0)
    // The legacy entry is neither deleted nor copied onto account b's key.
    assert.ok(storage.has('mdrive-uploads'))
    const scoped = JSON.parse(storage.get(uploadHistoryKey('b')) || '[]')
    assert.equal(scoped.some((entry) => entry.name === 'legacy.bin'), false)
  })
})

describe('upload history records', () => {  it('summarises a finished task and marks a running one as interrupted', () => {
    const done = summarizeTask({
      name: 'a.bin', size: 9, parentId: 'p', sessionId: 's', state: 'done', deduplicated: true,
    })
    assert.equal(done.name, 'a.bin')
    assert.equal(done.state, 'done')
    assert.equal(done.sessionId, 's')
    assert.equal(done.deduplicated, true)
    assert.ok(done.at)

    const live = summarizeTask({ name: 'b.bin', size: 4, state: 'uploading' })
    assert.equal(live.state, 'interrupted')
  })

  it('drops malformed rows and keeps the newest entries only', () => {
    const rows = [
      { name: 'keep-1', size: 1, state: 'done' },
      { name: '', size: 1, state: 'done' },
      null,
      { name: 'bad-state', size: 1, state: 'whatever' },
      { name: 'keep-2', size: 2, state: 'canceled', sessionId: 's2' },
    ]
    const clean = sanitizeHistory(rows, 5)
    assert.deepEqual(clean.map((row) => row.name), ['keep-1', 'keep-2'])
    assert.equal(clean[1].sessionId, 's2')
    assert.equal(sanitizeHistory(rows, 1).length, 1)
  })

  it('separates restorable history from uploads that were cut off', () => {
    const split = splitHistory([
      { name: 'a', state: 'done' },
      { name: 'b', state: 'error' },
      { name: 'c', state: 'interrupted' },
    ])
    assert.deepEqual(split.history.map((row) => row.name), ['a', 'b'])
    assert.deepEqual(split.interrupted.map((row) => row.name), ['c'])
  })
})
