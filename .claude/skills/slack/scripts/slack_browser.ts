// Only the dedicated Slack Chrome instance is eligible for discovery, mode changes and API calls.
import childProcess from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { HOME, type Json } from './core.ts'
import { SlackError, TEAM } from './slack_base.ts'

const profile = join(HOME, 'Library/Application Support/Slack Agents')
const endpoint = join(profile, 'DevToolsActivePort')
const workspace = `https://app.slack.com/client/${TEAM}`
// The window opens as a second Chrome icon in the Dock. Slack may offer its desktop app first.
const where = 'A separate Chrome window titled Slack opens in front (a second Chrome icon in the Dock). ' +
  'Sign in there; if Slack offers the desktop app, choose "use Slack in your browser". The window may be closed after Slack loads.'
const signIn = where + ' Run `slack setup wait` (in the background, --timeout 300): it switches to headless mode once Slack loads.'
const login = 'With approval, run `slack setup login --wait --timeout 300` in the background. ' + where
const recover = 'Check only the dedicated Slack Agents profile. Quit that instance cleanly, then run `slack setup start`.'
const loading = 'Wait a few seconds and check `slack setup status`. If loading persists, check your network or VPN.'

function problem(detail: string, fix?: string): SlackError {
  return new SlackError('BROWSER', detail, undefined, fix)
}

function chrome(create = false): string {
  if (process.platform !== 'darwin') {
    throw problem('Slack browser setup requires macOS', 'Use a Mac with Google Chrome installed.')
  }
  const app = ['/Applications', join(HOME, 'Applications')]
    .map(dir => join(dir, 'Google Chrome.app'))
    .find(path => {
      try {
        fs.accessSync(join(path, 'Contents/MacOS/Google Chrome'), fs.constants.X_OK)
        return true
      } catch { return false }
    })
  if (!app) {
    throw problem('Google Chrome for macOS is missing or not executable',
      'Install Google Chrome from https://www.google.com/chrome/ in Applications or use `brew install --cask google-chrome`. ' + login)
  }
  try {
    let dir = fs.lstatSync(profile, { throwIfNoEntry: false })
    if (!dir) {
      if (!create) throw problem('The dedicated Slack Chrome profile is missing (state: signed-out)', login)
      fs.mkdirSync(profile, { recursive: true, mode: 0o700 })
      dir = fs.lstatSync(profile)
    }
    if (!dir.isDirectory() || dir.uid !== process.getuid?.() || dir.mode & 0o022) {
      throw problem('Unsafe Slack Agents profile', 'Use a real directory owned by you and writable only by you at ~/Library/Application Support/Slack Agents.')
    }
    fs.accessSync(profile, fs.constants.R_OK | fs.constants.W_OK | fs.constants.X_OK)
  } catch (error) {
    if (error instanceof SlackError) throw error
    throw problem('Cannot access the Slack profile', 'Check your permissions on ~/Library/Application Support/Slack Agents.')
  }
  return app
}

// Direct loopback HTTP only. No proxy, redirects, unbounded bodies or raw DevTools diagnostics.
function metadata(port: number, path: string): Promise<Json | undefined> {
  return new Promise((resolve, reject) => {
    const fail = () => reject(problem('Cannot read dedicated Chrome metadata', recover))
    const req = http.get({ host: '127.0.0.1', port, path, agent: false, signal: AbortSignal.timeout(3000) }, res => {
      let body = ''
      res.on('error', fail)
      res.setEncoding('utf8').on('data', chunk => {
        body += chunk
        if (body.length > 4_000_000) { res.destroy(); fail() }
      })
      res.on('end', () => {
        if (res.statusCode !== 200) return fail()
        try { resolve(JSON.parse(body)) } catch { fail() }
      })
    })
    req.on('error', error => {
      if ((error as NodeJS.ErrnoException).code === 'ECONNREFUSED') resolve(undefined)
      else fail()
    })
  })
}

type Browser = { ws: string, headless: boolean, pages: Json[], tab?: Json }

async function browser(): Promise<Browser | undefined> {
  let lines: string[]
  try {
    const file = fs.lstatSync(endpoint, { throwIfNoEntry: false })
    if (!file) return
    if (!file.isFile() || file.nlink !== 1 || file.uid !== process.getuid?.() || file.size > 256) throw Error()
    lines = fs.readFileSync(endpoint, 'utf8').trim().split('\n')
  } catch { throw problem('Cannot safely read the Slack Chrome endpoint', recover) }
  const [number, path] = lines
  if (lines.length !== 2 || !/^[1-9]\d{0,4}$/.test(number) || +number > 65535 ||
      !/^\/devtools\/browser\/[a-f0-9-]+$/.test(path)) {
    throw problem('Invalid Slack Chrome endpoint', recover)
  }
  const version = await metadata(+number, '/json/version')
  if (version === undefined) return
  const host = `ws://127.0.0.1:${number}`
  const ws = host + path
  const ua = version?.['User-Agent']
  if (version?.webSocketDebuggerUrl !== ws || typeof ua !== 'string' || !/\b(?:Headless)?Chrome\//.test(ua)) {
    throw problem('Chrome identity or mode does not match the dedicated profile', recover)
  }
  const targets = await metadata(+number, '/json/list')
  if (!Array.isArray(targets) || !targets.every(t => typeof t?.type === 'string')) {
    throw problem('Cannot verify Slack Chrome tabs', recover)
  }
  const pages = targets.filter(t => t.type === 'page')
  for (const page of pages) {
    if (typeof page.url !== 'string' || typeof page.id !== 'string' || !/^[A-Fa-f0-9]+$/.test(page.id) ||
        page.webSocketDebuggerUrl !== `${host}/devtools/page/${page.id}`) {
      throw problem('Invalid Chrome page endpoint', recover)
    }
  }
  const tab = pages.find(t => t.url === workspace || t.url.startsWith(workspace + '/'))
  return { ws, pages, tab, headless: ua.includes('HeadlessChrome/') }
}

function cdp(ws: string, command: 'Browser.close' | { expression: string, method: string }): Promise<Json> {
  return new Promise((resolve, reject) => {
    const failed = problem('Dedicated Chrome DevTools connection failed')
    let socket: WebSocket
    try { socket = new WebSocket(ws) } catch { return reject(failed) }
    const finish = (error?: SlackError, result: Json = {}) => {
      clearTimeout(timer)
      socket.onclose = socket.onerror = socket.onmessage = socket.onopen = null
      socket.close()
      if (error) reject(error)
      else resolve(result)
    }
    let timer = setTimeout(() => finish(failed), 5000)
    socket.onerror = socket.onclose = () => finish(failed)
    socket.onopen = () => {
      clearTimeout(timer)
      const closing = command === 'Browser.close'
      timer = closing ? setTimeout(() => finish(failed), 5000) :
        setTimeout(() => finish(new SlackError('NETWORK', 'The Slack tab gave no answer in 25s', command.method)), 25000)
      try {
        socket.send(JSON.stringify(closing ? { id: 1, method: command } : {
          id: 1, method: 'Runtime.evaluate', params: { expression: command.expression, awaitPromise: true, returnByValue: true },
        }))
        if (closing) socket.onclose = () => finish()
      } catch { finish(failed) }
    }
    socket.onmessage = event => {
      try {
        const reply = JSON.parse(String(event.data))
        if (reply.id !== 1) return
        if (reply.error || reply.result?.exceptionDetails) throw Error()
        if (command === 'Browser.close') return finish()
        const value = JSON.parse(reply.result.result.value)
        if (!value || typeof value !== 'object') throw Error()
        finish(undefined, value)
      } catch {
        finish(command === 'Browser.close' ? failed : new SlackError('API_CHANGED', 'Slack in-page call failed', command.method))
      }
    }
  })
}

function locked(): boolean {
  // Chrome's SingletonLock is normally a dangling symlink to HOST-PID. Chrome leaves it behind when it
  // crashes or is killed; a lock whose process is gone is stale and would block every start.
  const lock = join(profile, 'SingletonLock')
  try {
    if (!fs.lstatSync(lock, { throwIfNoEntry: false })) return false
    const pid = Number(/-(\d+)$/.exec(fs.readlinkSync(lock))?.[1])
    if (pid > 0 && !alive(pid)) {
      fs.unlinkSync(lock)
      return false
    }
    return true
  } catch { throw problem('Cannot check the dedicated profile lock', recover) }
}

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true }
  catch (error) { return (error as NodeJS.ErrnoException).code !== 'ESRCH' }
}

async function stop(instance: Browser): Promise<void> {
  if (instance.pages.some(p => p.url !== 'about:blank' && !/^https:\/\/([\w-]+\.)*slack\.com\//.test(p.url))) {
    throw problem('Other tabs or an active SSO flow prevent switching', 'Finish SSO and close unrelated tabs in the dedicated window before switching modes.')
  }
  await quit(instance)
}

async function quit(instance: Browser): Promise<void> {
  await cdp(instance.ws, 'Browser.close')
  for (let i = 0; i < 60; i++) {
    await wait(200)
    if (!locked() && !await browser()) return
  }
  throw problem('Slack Chrome did not quit cleanly', recover)
}

async function launch(app: string, headed: boolean): Promise<Browser> {
  if (locked()) throw problem('The dedicated Slack profile is in use but DevTools is unavailable', recover)
  try {
    childProcess.execFileSync('/usr/bin/open', [
      headed ? '-na' : '-gjna', app, '--args', `--user-data-dir=${profile}`,
      '--no-first-run', '--no-default-browser-check', '--disable-sync',
      '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0',
      ...(headed ? [] : ['--headless=new', '--window-size=1440,1000']), workspace,
    ], { timeout: 10000, stdio: 'ignore' })
  } catch { throw problem('Cannot open Google Chrome for Slack', 'Check that Google Chrome opens on this Mac and allows local remote debugging.') }
  for (let i = 0; i < 60; i++) {
    await wait(250)
    const b = await browser()
    if (!b) continue
    if (b.headless === headed) throw problem('Slack Chrome started in the wrong mode', recover)
    if (headed) return front(app, b)
    if (b.tab || b.pages.some(p => p.url && p.url !== 'about:blank')) return b
  }
  throw problem('Slack Chrome did not finish starting in 15s', loading)
}

// A Chrome started by a background process can open behind other windows. Opening the same profile again hands
// a blank tab to the running instance, which activates it; that tab is then closed. Best effort only.
async function front(app: string, b: Browser): Promise<Browser> {
  try {
    childProcess.execFileSync('/usr/bin/open', ['-na', app, '--args', `--user-data-dir=${profile}`, 'about:blank'],
      { timeout: 10000, stdio: 'ignore' })
    for (let i = 0; i < 20; i++) {
      await wait(250)
      const now = await browser()
      const blank = now?.pages.find(p => p.url === 'about:blank' && !b.pages.some(old => old.id === p.id))
      if (!now || !blank) continue
      const port = new URL(now.ws).port
      await new Promise(done => http.get({ host: '127.0.0.1', port, path: `/json/close/${blank.id}`, agent: false,
        signal: AbortSignal.timeout(3000) }, res => res.resume().on('end', done)).on('error', done))
      break
    }
  } catch { /* The window still works when it stays behind; the message names the Dock icon. */ }
  return await browser() ?? b
}

// After a launch the tab first shows the bare workspace URL. It then either loads a channel (signed in)
// or redirects to a sign-in page, so only a URL below the workspace proves sign-in.
const loaded = (b?: Browser) => !!b?.tab?.url.startsWith(workspace + '/')
const pending = (b: Browser) => b.pages.some(p => /^https:\/\/app\.slack\.com\/client(\/T\w+)?\/?$/.test(p.url))

async function settle(b: Browser): Promise<Browser> {
  for (let i = 0; i < 60 && !loaded(b) && pending(b); i++) {
    await wait(250)
    b = await browser() ?? b
  }
  return b
}

const signedInHeadless = (b?: Browser) => !!b && b.headless && loaded(b)

function headlessTab(b?: Browser): Json {
  if (!b) throw problem('The dedicated Slack Chrome profile is stopped (state: stopped)', 'Run `slack setup start`. It opens no window and says whether sign-in is still needed.')
  if (!b.headless) throw problem('Slack Chrome is open for manual sign-in (state: waiting-in-window)', signIn)
  if (b.tab) return b.tab
  if (b.pages.every(p => !p.url || p.url === 'about:blank' || /^https:\/\/app\.slack\.com\/client\/?$/.test(p.url))) {
    throw problem('The Slack tab is still loading', loading)
  }
  throw new SlackError('TOKEN_EXPIRED', `No signed-in Slack tab for workspace ${TEAM} (state: signed-out)`)
}

const signedIn = (b?: Browser) => !!b && !b.headless && !!b.tab?.url.startsWith(workspace + '/')

// Polls the headed sign-in window and switches to headless once the workspace has loaded twice in a row.
// A closed window is fine when the profile is signed in: the headless check below decides.
async function waitForSignIn(seconds: number): Promise<Json> {
  const app = chrome()
  let seen = 0
  for (const end = Date.now() + seconds * 1000; Date.now() < end; await wait(3000)) {
    const b = await browser()
    if (b?.headless) return setup('status')
    if (!b) return afterClose(app)
    // On macOS Chrome keeps running when its last window is closed.
    if (!b.pages.length) { await quit(b); return afterClose(app) }
    seen = signedIn(b) ? seen + 1 : 0
    if (seen >= 2) return setup('resume')
  }
  throw new SlackError('BROWSER', `Still waiting for Slack sign-in after ${seconds}s (state: waiting-in-window)`, undefined,
    'Ask the user whether the window is visible and sign-in is done. ' + where + ' Then run `slack setup wait` again.')
}

async function afterClose(app: string): Promise<Json> {
  for (let i = 0; i < 20 && locked(); i++) await wait(250)
  const b = await settle(await launch(app, false))
  if (signedInHeadless(b)) return signedInResult('The sign-in window was closed after Slack loaded.')
  throw new SlackError('TOKEN_EXPIRED', 'The sign-in window was closed before Slack finished signing in (state: window-closed)', undefined,
    'Tell the user the window closed too early. ' + login)
}

const signedInResult = (note?: string): Json => ({
  mode: 'headless', state: 'signed-in', team: TEAM, ...(note ? { note } : {}),
  next: 'Run `slack doctor` to verify sign-in and read access.',
})

// Signs these tools out of Slack: quits the dedicated Chrome and deletes its profile. The user's own Chrome is untouched.
async function logout(confirm: boolean): Promise<Json> {
  const exists = !!fs.lstatSync(profile, { throwIfNoEntry: false })
  if (!confirm) {
    return {
      action: 'logout', profile: '~/Library/Application Support/Slack Agents', exists,
      next: exists ? 'This quits the dedicated Slack Chrome and deletes its profile, so Slack must be signed in again. Only after approval repeat with `slack setup logout --confirm`.' : 'Already signed out.',
    }
  }
  const b = await browser()
  if (b) await quit(b)
  fs.rmSync(profile, { recursive: true, force: true })
  return { mode: 'signed-out', next: login }
}

export async function setup(action: string, options: { timeout?: number, confirm?: boolean, wait?: boolean } = {}): Promise<Json> {
  if (!['status', 'login', 'wait', 'resume', 'start', 'logout'].includes(action)) {
    throw new SlackError('USAGE', 'Expected status, login, wait, resume, start or logout', undefined, 'See `slack setup --help`.')
  }
  const timeout = options.timeout ?? 100
  if (action === 'wait') return waitForSignIn(timeout)
  if (action === 'logout') return logout(!!options.confirm)
  const headed = action === 'login'
  const app = chrome(headed)
  let b = await browser()
  if (headed) {
    // A signed-in profile needs no window, even when the user asks again after closing one.
    if (!b) b = await settle(await launch(app, false))
    if (signedInHeadless(b)) return signedInResult('Already signed in; no window was opened.')
    // A headless instance holds no user work, so it may quit even on an SSO redirect.
    if (b?.headless) { await quit(b); b = undefined }
    if (b && !b.headless) {
      await front(app, b)
      return options.wait ? waitForSignIn(timeout) : { mode: 'headed', state: 'waiting-in-window', team: TEAM, next: signIn }
    }
  }
  if (b && ((headed && b.headless) || (action === 'resume' && !b.headless))) {
    if (!headed && !signedIn(b)) {
      throw problem(`Waiting for Slack sign-in to ${TEAM} (state: waiting-in-window)`, signIn)
    }
    await stop(b)
    b = undefined
  }
  if (!b && action !== 'status') b = await launch(app, headed)
  if (b && !b.headless && (headed || action === 'status')) {
    if (headed && options.wait) return waitForSignIn(timeout)
    return { mode: 'headed', state: 'waiting-in-window', team: TEAM, next: signIn }
  }
  if (b && action !== 'status') b = await settle(b)
  headlessTab(b)
  return signedInResult()
}

// Re-check location inside the tab in case it navigated after discovery. Credentials stay
// in Chrome. A redirect must never forward the form body to a sign-in page or another host.
export async function callInTab(method: string, params: Json, me: string): Promise<Json> {
  chrome()
  const tab = headlessTab(await browser())
  const fields = Object.entries(params).map(([key, value]) => [key, String(value)])
  const expression = `(async () => {
    const here = location.origin + location.pathname
    if (here !== '${workspace}' && !here.startsWith('${workspace}/')) return '{"moved":true}'
    const cfg = JSON.parse(localStorage.localConfig_v2 || '{}').teams?.['${TEAM}']
    if (!cfg?.token) return document.readyState === 'complete' ? '{"noToken":true}' : '{"loading":true}'
    const me = ${JSON.stringify(me)}
    if (me && cfg.user_id && cfg.user_id !== me) return '{"moved":true}'
    const body = new URLSearchParams(${JSON.stringify(fields)})
    body.set('token', cfg.token)
    try {
      const r = await fetch('https://app.slack.com/api/' + ${JSON.stringify(method)}, {
        method: 'POST', body, redirect: 'manual', signal: AbortSignal.timeout(23000)
      })
      const json = await r.json().catch(e => { if (e.name !== 'SyntaxError') throw e })
      return JSON.stringify({status:r.status, redirected:r.type === 'opaqueredirect',
        retryAfter:Number(r.headers.get('retry-after')), json}, (key, value) => {
          if (/token|cookie|authorization|password|secret/i.test(key)) return undefined
          return typeof value === 'string' ? value.replaceAll(cfg.token, '[redacted]') : value
        })
    } catch { return '{"thrown":true}' }
  })()`
  const answer = await cdp(tab.webSocketDebuggerUrl, { expression, method })
  if (answer.moved) throw problem('Slack changed workspace or account during the command', login)
  if (answer.loading) throw problem('The Slack tab is still loading', loading)
  if (answer.noToken) throw new SlackError('TOKEN_EXPIRED', 'Slack is signed out', method)
  if (answer.thrown) throw new SlackError('NETWORK', 'Slack page request failed', method)
  return answer
}
