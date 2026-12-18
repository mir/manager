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
const signIn = 'Sign in yourself in the dedicated Slack window and leave it open. Run `slack setup wait`: it returns to headless mode once Slack loads.'
const login = 'With approval, run `slack setup login`. ' + signIn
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
      if (!create) throw problem('The dedicated Slack Chrome profile is missing', login)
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
  // Chrome's SingletonLock is normally a dangling symlink.
  try { return !!fs.lstatSync(join(profile, 'SingletonLock'), { throwIfNoEntry: false }) }
  catch { throw problem('Cannot check the dedicated profile lock', recover) }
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
    if (headed || b.tab || b.pages.some(p => p.url && p.url !== 'about:blank')) return b
  }
  throw problem('Slack Chrome did not finish starting in 15s', loading)
}

function headlessTab(b?: Browser): Json {
  if (!b) throw problem('The dedicated Slack Chrome profile is stopped', 'Run `slack setup start`.')
  if (!b.headless) throw problem('Slack Chrome is headed for manual sign-in', signIn)
  if (b.tab) return b.tab
  if (b.pages.every(p => !p.url || p.url === 'about:blank' || /^https:\/\/app\.slack\.com\/client\/?$/.test(p.url))) {
    throw problem('The Slack tab is still loading', loading)
  }
  throw new SlackError('TOKEN_EXPIRED', `No signed-in Slack tab for workspace ${TEAM}`)
}

const signedIn = (b?: Browser) => !!b && !b.headless && !!b.tab?.url.startsWith(workspace + '/')

// Polls the headed sign-in window and switches to headless once the workspace has loaded twice in a row.
async function waitForSignIn(seconds: number): Promise<Json> {
  chrome()
  let seen = 0
  for (const end = Date.now() + seconds * 1000; Date.now() < end; await wait(3000)) {
    const b = await browser()
    if (b?.headless) return setup('status')
    if (!b) throw problem('The Slack sign-in window is closed', login)
    seen = signedIn(b) ? seen + 1 : 0
    if (seen >= 2) return setup('resume')
  }
  throw problem(`Still waiting for Slack sign-in after ${seconds}s`, 'Ask the user whether sign-in is done, then run `slack setup wait` again.')
}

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

export async function setup(action: string, options: { timeout?: number, confirm?: boolean } = {}): Promise<Json> {
  if (!['status', 'login', 'wait', 'resume', 'start', 'logout'].includes(action)) {
    throw new SlackError('USAGE', 'Expected status, login, wait, resume, start or logout', undefined, 'See `slack setup --help`.')
  }
  if (action === 'wait') return waitForSignIn(options.timeout ?? 100)
  if (action === 'logout') return logout(!!options.confirm)
  const headed = action === 'login'
  const app = chrome(headed)
  let b = await browser()
  if (b && ((headed && b.headless) || (action === 'resume' && !b.headless))) {
    if (!headed && !signedIn(b)) {
      throw problem(`Waiting for Slack sign-in to ${TEAM}`, signIn)
    }
    await stop(b)
    b = undefined
  }
  if (!b && action !== 'status') b = await launch(app, headed)
  if (b && !b.headless && (headed || action === 'status')) return { mode: 'headed', team: TEAM, next: signIn }
  headlessTab(b)
  return { mode: 'headless', team: TEAM, next: 'Run `slack doctor` to verify sign-in and read access.' }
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
