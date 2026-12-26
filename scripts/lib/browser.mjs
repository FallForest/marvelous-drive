/**
 * Shared harness for the browser-driven checks.
 *
 * Eleven check scripts used to carry their own copy of the same 80 lines:
 * find a Chrome binary, spawn it, poll /json/version, open a page, speak the
 * DevTools protocol, collect console errors, print ok/FAIL. The copies drifted
 * (different flags, different error capture, different exit codes), so the
 * drift was the bug surface.
 *
 * This module owns that machinery once. A check script keeps only what makes it
 * a check: the seed data, the page interactions, and the assertions.
 *
 *   import { runBrowserCheck } from './lib/browser.mjs'
 *   await runBrowserCheck({ title: 'Upload check' }, async (page, check) => {
 *     const token = await page.signUp()
 *     check('signed in', Boolean(token))
 *   })
 */

import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, openSync, closeSync, writeFileSync } from 'node:fs'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

/** Where screenshots land unless a caller names its own directory. */
const DEFAULT_SHOTS_DIR = resolve('.tmp/shots')

/**
 * How long a graceful Browser.close may take before the owned child is killed,
 * and how long removal of the owned profile is retried on Windows. Chrome
 * sometimes holds a file for a moment after exiting; a short retry is the
 * difference between a clean run and a profile left behind.
 */
const CLOSE_DEADLINE_MS = 4000
const EXIT_GRACE_MS = 1500
const REMOVE_RETRIES = 10
const REMOVE_RETRY_MS = 150
const MAX_CHROME_LOG_BYTES = 16 * 1024

/**
 * Per-step bounds for DevTools bootstrap. A port that is published but never
 * answers must fail the check quickly instead of hanging it until the CI timeout.
 */
const DEVTOOLS_TIMEOUT_MS = 10000
const DEVTOOLS_POLL_MS = 100
const DEVTOOLS_STARTUP_MS = 30000

/**
 * Chromium candidates, in order of preference.
 *
 * Windows paths first because that is where this project is developed, but the
 * Linux names are what CI uses, so both must stay.
 */
const CHROME_CANDIDATES = [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
]

function findChrome() {
  return CHROME_CANDIDATES.find((candidate) => existsSync(candidate)) || null
}

/** Exposed for the lifecycle regression, which needs a real binary to exist. */
export { findChrome }

/** Reads `--flag value` from argv. Every check takes --server and a few take more. */
export function flag(name, fallback) {
  const args = process.argv.slice(2)
  const index = args.indexOf('--' + name)
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback
}

export const serverUrl = () => flag('server', process.env.MDRIVE_SERVER || 'http://127.0.0.1:4400').replace(/\/+$/, '')

/**
 * A page driven over the DevTools protocol.
 *
 * The socket is the only stateful part: `pending` maps a protocol id to the
 * promise that resolves when the reply arrives. Everything else is a thin,
 * testable wrapper over one protocol call.
 */
class Page {
  constructor(socket, version, shotsDir = DEFAULT_SHOTS_DIR, profile = null) {
    this.socket = socket
    this.version = version
    this.shotsDir = shotsDir
    /**
     * The owned Chrome profile this page belongs to. Downloads are put inside it
     * (see downloadDirectory) so teardown removes them with the profile.
     */
    this.profile = profile
    /** False once the socket closed, so callers skip work that cannot finish. */
    this.connected = true
    this.consoleErrors = []
    this.failedRequests = []
    // Every URL the page actually asked for, in order, with the answer's status
    // and whether the browser served it from its own cache. Checks about
    // "this route, once" need the evidence, not a guess.
    this.networkRequests = []
    /** URLs the browser answered without touching the network. */
    this.cachedRequests = []
    this._requestUrls = new Map()
    this.nextId = 1
    this.pending = new Map()
    /** Called once, with the reason, if the socket drops unexpectedly. */
    this.onclose = null
    this.logPageConsole = false

    socket.onmessage = (event) => {
      const message = JSON.parse(event.data)
      const entry = message.id ? this.pending.get(message.id) : null
      if (entry) {
        this.pending.delete(message.id)
        if (message.error) entry.reject(new Error(message.error.message))
        else entry.resolve(message.result)
        return
      }
      this.onEvent(message)
    }

    // A socket that drops leaves every in-flight protocol call unresolved, and
    // whoever is awaiting one (a failing body, a teardown) would hang. Reject
    // them here so the run fails promptly and cleanup still gets its turn.
    socket.onclose = () => this._drop(new Error('the DevTools socket closed'))
  }

  /**
   * Marks the page disconnected, fails everything still waiting and tells the
   * owner once. `expected` is set by the harness's own `close()`, so the drop that
   * follows a deliberate close is not reported as a lost connection.
   */
  _drop(error, expected = false) {
    const wasConnected = this.connected
    this.connected = false
    for (const entry of this.pending.values()) entry.reject(error)
    this.pending.clear()
    if (wasConnected && !expected && this.onclose) this.onclose(error)
  }

  /** Protocol events: the two things every check cares about, plus optional logging. */
  onEvent(message) {
    if (message.method === 'Runtime.exceptionThrown') {
      const detail = message.params.exceptionDetails
      this.consoleErrors.push(detail.exception?.description || detail.text)
      return
    }
    if (message.method === 'Runtime.consoleAPICalled') {
      const text = message.params.args.map((arg) => arg.value ?? arg.description ?? '').join(' ')
      if (this.logPageConsole) console.log('  [page ' + message.params.type + ']', text)
      if (message.params.type === 'error') this.consoleErrors.push(text)
      return
    }
    if (message.method === 'Network.loadingFailed' && !message.params.canceled) {
      this.failedRequests.push(message.params.errorText)
      return
    }
    if (message.method === 'Network.requestWillBeSent') {
      const { requestId, request } = message.params
      if (request && request.url) this._requestUrls.set(requestId, request.url)
      return
    }
    if (message.method === 'Network.responseReceived') {
      const url = message.params.response?.url
      if (!url) return
      const cacheHeaders = message.params.response?.fromDiskCache || message.params.response?.fromMemoryCache
      this.networkRequests.push(url)
      if (cacheHeaders) this.cachedRequests.push(url)
    }
  }

  send(method, params = {}) {
    if (!this.connected) return Promise.reject(new Error('the DevTools socket is closed'))
    return new Promise((resolvePromise, rejectPromise) => {
      const id = this.nextId++
      this.pending.set(id, { resolve: resolvePromise, reject: rejectPromise })
      try {
        this.socket.send(JSON.stringify({ id, method, params }))
      } catch (error) {
        this.pending.delete(id)
        rejectPromise(error)
      }
    })
  }

  /** Evaluates an expression and returns its value; page exceptions become errors. */
  async evaluate(expression) {
    const result = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
    if (result.exceptionDetails) {
      const detail = result.exceptionDetails
      throw new Error(detail.exception?.description || detail.text)
    }
    return result.result.value
  }

  /**
   * Runs a function inside the page with JSON arguments.
   *
   * Arguments travel as JSON rather than by string interpolation, so a value
   * containing a quote or a newline cannot break the call — which is exactly
   * what happened when a file name was pasted into an expression.
   */
  run(fn, ...params) {
    return this.evaluate('(' + fn.toString() + ').apply(null, ' + JSON.stringify(params) + ')')
  }

  /** Polls an expression until it is truthy. Throws on timeout. */
  async waitFor(expression, { timeout = 10000, label = expression } = {}) {
    const started = Date.now()
    while (Date.now() - started < timeout) {
      if (await this.evaluate('Boolean(' + expression + ')')) return true
      await sleep(100)
    }
    throw new Error('timed out waiting for ' + label)
  }

  /**
   * Absolute downloads directory inside this run's owned profile, created on
   * demand. Teardown deletes the profile and the downloads with it. The path is
   * absolute because Chrome, not this process, resolves a CDP download path.
   */
  downloadDirectory() {
    if (!this.profile) throw new Error('this page has no owned profile to download into')
    const directory = join(this.profile, 'downloads')
    mkdirSync(directory, { recursive: true })
    return directory
  }

  /** Captures a screenshot into the page's shots directory. Returns the path. */
  async shot(name) {
    mkdirSync(this.shotsDir, { recursive: true })
    const result = await this.send('Page.captureScreenshot', { format: 'png' })
    const path = join(this.shotsDir, name + '.png')
    writeFileSync(path, Buffer.from(result.data, 'base64'))
    return path
  }

  async navigate(url, { settle = 1200 } = {}) {
    await this.send('Page.navigate', { url })
    await sleep(settle)
  }

  async reload({ ignoreCache = true, settle = 1800 } = {}) {
    await this.send('Page.reload', { ignoreCache })
    await sleep(settle)
  }

  /** Enables the domains a check needs; Network is optional because not all do. */
  async start({ network = false } = {}) {
    await this.send('Page.enable')
    await this.send('Runtime.enable')
    if (network) await this.send('Network.enable')
  }

  /**
   * Marks the page disconnected and closes the socket. Deliberate, so the drop
   * that follows is not reported as an unexpected disconnect.
   */
  close() {
    this._drop(new Error('the page was closed'), true)
    try { this.socket.close() } catch { /* already closed */ }
  }
}

/** The ok/FAIL tally every check prints, and the exit code it produces. */
function createRecorder() {
  let passed = 0
  const failures = []
  const check = (name, ok, detail) => {
    if (ok) {
      passed += 1
      console.log('  ok   ' + name)
    } else {
      failures.push(name + (detail ? ': ' + detail : ''))
      console.log('  FAIL ' + name + (detail ? ': ' + detail : ''))
    }
  }
  return { check, failures, count: () => passed }
}

/**
 * A Chrome instance this harness owns, and nothing else.
 *
 * Every run gets a fresh profile from the OS temp directory, so a check never
 * touches the project tree, the user's real profile, or a profile another run
 * (or an earlier, failed run) left behind. The profile path is the identity: it
 * is the only thing this module will ever delete, and the only Chrome it will
 * ever signal. The old harness put the profile in `.tmp/chrome-*` and called
 * `chrome.kill()` unconditionally, which left the project full of empty profile
 * directories and could leave a real Chrome running.
 *
 * `remote-debugging-port=0` lets Chrome pick a free port and publish it in its
 * own `DevToolsActivePort` file. Reading the port from the owned profile beats
 * scanning a guessed port range: no collision with another instance, no race
 * with an unrelated process that happens to answer.
 */
class OwnedChrome {
  constructor({ profile, logPath, process: child }) {
    this.profile = profile
    this.logPath = logPath
    this.process = child
    this.page = null
    this.stderr = null
    this.spawnError = null
    this.exited = new Promise((resolvePromise) => {
      child.once('exit', (code) => resolvePromise({ code }))
      child.once('error', () => resolvePromise({ code: null }))
    })
    // The spawn is asynchronous: a missing or inaccessible binary surfaces as an
    // 'error' event, not a throw. Keep a listener attached from the start so the
    // event is never unhandled, and so teardown can tell "never started" apart.
    child.on('error', (error) => { this.spawnError = error })
    if (child.pid === undefined) this.spawnError = this.spawnError || new Error('Chrome did not start')
  }

  /** True while the owned process exists and has not reported exit. */
  get alive() {
    return this.process.pid !== undefined && this.process.exitCode === null && !this.spawnError
  }

  /**
   * The CDP port for this instance, or null until Chrome writes it.
   *
   * Chrome writes the port and the browser WebSocket path to `DevToolsActivePort`
   * inside the profile it was given. Only this instance's profile is read.
   */
  async devtoolsPort() {
    const file = join(this.profile, 'DevToolsActivePort')
    let text
    try {
      text = await readFile(file, 'utf8')
    } catch {
      return null
    }
    const port = Number(text.split('\n')[0].trim())
    return Number.isInteger(port) && port > 0 ? port : null
  }

  /** A short, bounded excerpt of Chrome's own stderr, for a startup failure. */
  async stderrTail() {
    try {
      const info = await stat(this.logPath)
      const bytes = Math.min(info.size, MAX_CHROME_LOG_BYTES)
      const text = await readFile(this.logPath, 'utf8')
      return text.slice(-bytes).trim()
    } catch {
      return ''
    }
  }

  async _closeStderr() {
    if (this.stderr === null) return
    try { closeSync(this.stderr) } catch { /* already closed */ }
    this.stderr = null
  }

  /**
   * Stops only this instance and removes only its profile.
   *
   * Order matters. A graceful `Browser.close` lets Chrome finish its own writes,
   * but it may be refused and it must not be trusted to happen: wait for the
   * owned child to actually exit against a deadline, and only then fall back to
   * signalling that exact child. Nothing else is killed — not another run's
   * browser, not the user's. Teardown is safe to call twice and from a failure
   * path, so a launch that never reached the page cannot orphan a process.
   */
  async dispose() {
    if (this.alive) {
      await settledWithin(this._browserClose(), CLOSE_DEADLINE_MS)
      // Arming the exit watcher before killing closes the window where a child
      // exits between the check and the listener and the wait never resolves.
      const exited = settledWithin(this.exited, EXIT_GRACE_MS)
      if (!(await exited)) {
        try { this.process.kill() } catch { /* already gone */ }
        await settledWithin(this.exited, EXIT_GRACE_MS)
      }
    }
    // A page whose browser was already gone, or a second dispose, still gets its
    // socket closed so nothing is left waiting on it.
    if (this.page) {
      const page = this.page
      this.page = null
      page.close()
    }
    // Read the log before the profile that contains it is removed.
    this.diagnostics = await this.stderrTail()
    await this._closeStderr()
    await removeProfile(this.profile)
  }

  /**
   * Asks Chrome to close over the page socket the harness is already holding.
   *
   * `Browser.close` terminates the browser and, as here, may never answer: any
   * non-refused send counts as asked, and the caller's exit deadline decides what
   * happens next. Reopens nothing and fetches nothing — a shut-down port has no
   * `/json/list` left to answer.
   */
  async _browserClose() {
    const page = this.page
    this.page = null
    if (!page || !page.connected) return false
    try {
      // Not awaited: the reply, if any, races the browser going away.
      page.send('Browser.close').catch(() => {})
      return true
    } catch {
      return false
    } finally {
      page.close()
    }
  }
}

/** True when `promise` resolves before `timeout`; never rejects. */
function settledWithin(promise, timeout) {
  return new Promise((resolvePromise) => {
    const timer = setTimeout(() => resolvePromise(false), timeout)
    timer.unref?.()
    promise.then(() => { clearTimeout(timer); resolvePromise(true) }, () => { clearTimeout(timer); resolvePromise(true) })
  })
}

/**
 * Removes one owned profile, retrying on Windows.
 *
 * Chrome's helper processes can hold a handle on a file for a few milliseconds
 * after the browser exits; an immediate `rm` then fails with EBUSY/ENOTEMPTY and
 * the profile is left behind. A bounded retry turns that into a clean run without
 * weakening anything: the path is still exactly the profile this run created.
 */
async function removeProfile(profile) {
  if (!profile) return true
  let lastError = null
  for (let attempt = 0; attempt < REMOVE_RETRIES; attempt += 1) {
    try {
      await rm(profile, { recursive: true, force: true, maxRetries: 0 })
      return true
    } catch (error) {
      lastError = error
      await sleep(REMOVE_RETRY_MS)
    }
  }
  // User-facing: a profile left in the OS temp directory should not be silent.
  console.warn('  warn   could not remove the temporary browser profile ' + profile + ': ' + lastError.message)
  return false
}

/**
 * Makes one `fetch` call with a short bound and checks the status.
 *
 * A published port that never answers, or answers with an error page, must fail
 * the check promptly with the HTTP status rather than hang or parse HTML.
 */
async function fetchJson(url, { method = 'GET', timeout = DEVTOOLS_TIMEOUT_MS } = {}) {
  const response = await fetch(url, { method, signal: AbortSignal.timeout(timeout) })
  if (!response.ok) throw new Error(method + ' ' + url + ' answered ' + response.status)
  return response.json()
}

/** Opens the page target's protocol socket, bounded so a dead port cannot hang. */
function openPageSocket(url, timeout = DEVTOOLS_TIMEOUT_MS) {
  const socket = new WebSocket(url)
  return new Promise((resolvePromise, rejectPromise) => {
    const timer = setTimeout(() => {
      try { socket.close() } catch { /* already closed */ }
      rejectPromise(new Error('the DevTools page socket did not open in ' + timeout + 'ms'))
    }, timeout)
    socket.onopen = () => { clearTimeout(timer); resolvePromise(socket) }
    socket.onerror = () => { clearTimeout(timer); rejectPromise(new Error('the DevTools page socket could not open')) }
  })
}

/**
 * Launches Chrome, opens a page, runs the body, and reports.
 *
 * `body(page, check, recorder)` gets the live page. Throwing is safe: the error
 * is recorded as a harness failure, a screenshot is taken, and the exit code is
 * still correct — a check that crashes must never look like a check that passed.
 *
 * Resolves to the process exit code instead of calling process.exit, so a caller
 * that wants two checks in one process can. The CLI wrapper at the bottom of
 * each script is what actually exits.
 *
 * `options.shotsDir` overrides where screenshots land (a test points it at its
 * own scratch directory; production keeps the shared `.tmp/shots`).
 *
 * `options.launch` is a seam that receives the argv and spawn options and returns
 * a child process; it exists so a test could substitute one. Production never
 * passes it, and the lifecycle test drives the real binary.
 */
export async function runBrowserCheck(options, body) {
  const {
    title, network = false, viewport = { width: 1440, height: 960 },
    launch = spawn, shotsDir = DEFAULT_SHOTS_DIR,
  } = options
  const chromeBinary = findChrome()
  if (!chromeBinary) {
    console.error('No Chrome or Edge found; skipping ' + (title || 'the browser check') + '.')
    return 2
  }

  mkdirSync(shotsDir, { recursive: true })

  // The profile is an absolute path under the OS temp directory, never the
  // project. Chrome's own scratch files (crash dumps, shader cache, component
  // updater data) go to TEMP/TMP/TMPDIR; confining them to the private profile
  // keeps Windows from leaking ACL-protected directories next to unrelated temp
  // data, and keeps the child from writing anywhere this module would not remove.
  const profile = resolve(await mkdtemp(join(tmpdir(), 'mdrive-chrome-')))
  const logPath = join(profile, 'chrome-stderr.log')
  const env = { ...process.env, TEMP: profile, TMP: profile, TMPDIR: profile }
  let chrome
  let stderr = null
  try {
    stderr = openSync(logPath, 'w')
    chrome = new OwnedChrome({
      profile,
      logPath,
      process: launch(chromeBinary, [...chromeArgs(profile, viewport), 'about:blank'], {
        stdio: ['ignore', 'ignore', stderr],
        env,
      }),
    })
    chrome.stderr = stderr
  } catch (error) {
    // The startup log is opened here, so a failure to open it — or to spawn —
    // must not leave the profile behind.
    if (stderr !== null) {
      try { closeSync(stderr) } catch { /* already closed */ }
    }
    await removeProfile(profile)
    throw error
  }

  const recorder = createRecorder()
  const { check, failures } = recorder
  let page = null
  let startupFailed = false

  try {
    const port = await waitForDevtools(chrome)
    const version = await fetchJson('http://127.0.0.1:' + port + '/json/version')
    const target = await fetchJson('http://127.0.0.1:' + port + '/json/new?about:blank', { method: 'PUT' })
    const socket = await openPageSocket(target.webSocketDebuggerUrl)

    page = new Page(socket, version, shotsDir, profile)
    chrome.page = page
    console.log((title || 'Browser check') + ' via ' + version.Browser + '\n')
    // An unexpected disconnect must not leave the body's in-flight calls hanging:
    // they reject from the socket handler, and the body then fails normally.
    page.onclose = (error) => { console.log('  [harness] the page socket was lost: ' + error.message) }
    await page.start({ network })
    await page.send('Emulation.setDeviceMetricsOverride', { ...viewport, deviceScaleFactor: 1, mobile: false })

    await body(page, check, recorder)
  } catch (error) {
    failures.push('harness: ' + error.message)
    console.log('  FAIL harness: ' + error.message)
    // Only worth capturing while the socket is still there to answer.
    if (page && page.connected) {
      try { await page.shot('99-failure') } catch { /* nothing to capture */ }
    }
    // A startup failure is diagnosed from Chrome's own words, which otherwise
    // only exist in the throwaway profile about to be deleted.
    startupFailed = !page
  } finally {
    // The page socket stays open for dispose: Browser.close goes out on it.
    await chrome.dispose()
    if (page) page.close()
  }

  if (startupFailed && chrome.diagnostics) {
    console.log('\nChrome said:\n' + chrome.diagnostics)
  }

  console.log('\n' + recorder.count() + ' checks passed, ' + failures.length + ' failed')
  if (failures.length) {
    for (const failure of failures) console.log('  - ' + failure)
    return 1
  }
  return 0
}

/**
 * Chromium switches for a disposable, headless, single-instance profile.
 *
 * The background-networking and component-updater switches matter beyond speed:
 * in a confined environment those updaters can fail to create ACL-protected cache
 * directories, and they would otherwise download data the checks never use.
 */
function chromeArgs(profile, viewport) {
  return [
    '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    '--remote-debugging-port=0', '--user-data-dir=' + profile,
    '--window-size=' + viewport.width + ',' + viewport.height, '--hide-scrollbars',
    '--disable-background-networking', '--disable-component-update', '--disable-sync',
    '--disable-default-apps', '--disable-extensions', '--disable-background-timer-throttling',
    '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding',
    '--no-pings', '--metrics-recording-only', '--password-store=basic', '--use-mock-keychain',
  ]
}

/**
 * Waits for the instance to publish its own DevTools port, failing fast if the
 * owned process dies or cannot start, and reports why instead of a bare timeout.
 */
async function waitForDevtools(chrome) {
  const deadline = Date.now() + DEVTOOLS_STARTUP_MS
  while (Date.now() < deadline) {
    if (chrome.spawnError) {
      throw new Error('Chrome could not start: ' + (chrome.spawnError.message || chrome.spawnError.code))
    }
    const port = await chrome.devtoolsPort()
    if (port) return port
    if (!chrome.alive) {
      const tail = await chrome.stderrTail()
      throw new Error('Chrome exited before publishing its DevTools port' + (tail ? ': ' + tail.split('\n').pop() : '.'))
    }
    await sleep(DEVTOOLS_POLL_MS)
  }
  const tail = await chrome.stderrTail()
  throw new Error('Chrome did not publish its DevTools port' + (tail ? ': ' + tail.split('\n').pop() : ' before the deadline.'))
}

/**
 * Registers a throwaway account through the page's own fetch and stores the
 * token where the client looks for it. Every check needs this; none of them
 * should be re-deriving it.
 */
export async function signUpInPage(page, { prefix = 'check', password = 'check password', name = null } = {}) {
  const email = prefix + '-' + Date.now() + '@example.com'
  const token = await page.run(async (emailAddress, secretWord, displayName) => {
    const body = JSON.stringify({ email: emailAddress, password: secretWord, ...(displayName ? { name: displayName } : {}) })
    const headers = { 'content-type': 'application/json' }
    const registered = await fetch('/api/v1/auth/register', { method: 'POST', headers, body })
    if (registered.status !== 201 && registered.status !== 409) return null
    const login = await fetch('/api/v1/auth/login', { method: 'POST', headers, body }).then((response) => response.json())
    if (!login.token) return null
    localStorage.setItem('mdrive-token', login.token)
    return login.token
  }, email, password, name)
  return { email, password, token }
}

export { sleep }
