// Live check for the multi-account bridge: two PeerTalk accounts connected at
// the same time, each delivering only its own DMs into its own conversation.
//
// Needs a running PeerTalk server and two demo accounts. Nothing is stored in
// the repo — pass credentials through the environment:
//
//   PEERTALK_TEST_SERVER=http://127.0.0.1:7878 \
//   PEERTALK_TEST_ACCOUNTS="dsh:dsh-2026,dafeiyu:peertalk123" \
//   node test/peertalk-multi.mjs
//
// Without the variables it exits 0 with a "skipped" line, so it is safe to put
// in CI or a pre-push hook.
import { PeerTalkBridge, normalizePeertalk } from '../peertalk.js'

const server = (process.env.PEERTALK_TEST_SERVER ?? 'http://127.0.0.1:7878').replace(/\/+$/, '')
const pairs = (process.env.PEERTALK_TEST_ACCOUNTS ?? '')
  .split(',')
  .map(item => item.trim())
  .filter(Boolean)
  .map(item => {
    const index = item.indexOf(':')
    return index < 0 ? undefined : { handle: item.slice(0, index), password: item.slice(index + 1) }
  })
  .filter(Boolean)

if (pairs.length < 2) {
  console.log('skipped: set PEERTALK_TEST_ACCOUNTS="handle:password,handle:password" to run the live check')
  process.exit(0)
}

let failures = 0
function check(name, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected)
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}`)
  if (!ok) {
    failures += 1
    console.log(`  expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
  }
}

async function api(pathname, init = {}, token) {
  const response = await fetch(server + pathname, {
    ...init,
    headers: {
      accept: 'application/json',
      ...(init.body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
      ...(init.headers ?? {}),
    },
    signal: AbortSignal.timeout(15_000),
  })
  const body = await response.json().catch(() => ({}))
  if (!response.ok || body.ok === false) throw new Error(`${pathname}: ${body.error ?? `HTTP ${response.status}`}`)
  return body.data
}

const accounts = []
for (const pair of pairs.slice(0, 2)) {
  const data = await api('/api/login', { method: 'POST', body: JSON.stringify({ handle: pair.handle, password: pair.password }) })
  accounts.push({ handle: pair.handle, token: data.token, id: data.user.id })
}
const [first, second] = accounts

/** One bridge with a fake host: prompt() calls are recorded per session id. */
function makeBridge(account) {
  const deliveries = []
  const ctx = {
    get(name) {
      if (name !== 'sessionController') return undefined
      return {
        prompt: async request => {
          deliveries.push({ session: request.sessionId, mode: request.mode, text: request.content[0].text ?? '' })
        },
      }
    },
  }
  const config = normalizePeertalk({
    enabled: true,
    server,
    handle: account.handle,
    token: account.token,
    session: `session-${account.handle}-test`,
    groupMode: 'mention',
  })
  const state = {}
  const bridge = new PeerTalkBridge({ ctx, store: {}, log: { info() {}, warn() {} }, state })
  return { bridge, state, config, deliveries, session: config.session }
}

const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
async function waitFor(predicate, timeoutMs = 10_000, label = 'condition') {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return true
    await wait(250)
  }
  console.log(`timeout waiting for ${label}`)
  return false
}

const a = makeBridge(first)
const b = makeBridge(second)

try {
  await a.bridge.start(a.config, first.token)
  await b.bridge.start(b.config, second.token)
  check('bridge A connected', await waitFor(() => a.state.connected === true, 10_000, 'A connected'), true)
  check('bridge B connected', await waitFor(() => b.state.connected === true, 10_000, 'B connected'), true)
  check('both identified themselves', [a.state.self, b.state.self], [first.handle, second.handle])

  const stamp = Date.now()
  const textToA = `multi-bridge check A ${stamp}`
  await api(`/api/dm/${first.handle}`, { method: 'POST', body: JSON.stringify({ body: textToA }) }, second.token)
  check('A receives the DM meant for it', await waitFor(() => a.deliveries.some(item => item.text.includes(textToA)), 10_000, 'A delivery'), true)
  await wait(800)
  check('that message is delivered into A\'s own session', a.deliveries.filter(item => item.text.includes(textToA)).map(item => item.session), [a.session])
  check('B does not receive it', b.deliveries.some(item => item.text.includes(textToA)), false)

  const textToB = `multi-bridge check B ${stamp}`
  await api(`/api/dm/${second.handle}`, { method: 'POST', body: JSON.stringify({ body: textToB }) }, first.token)
  check('B receives the DM meant for it', await waitFor(() => b.deliveries.some(item => item.text.includes(textToB)), 10_000, 'B delivery'), true)
  await wait(800)
  check('that message is delivered into B\'s own session', b.deliveries.filter(item => item.text.includes(textToB)).map(item => item.session), [b.session])
  check('A does not receive it', a.deliveries.some(item => item.text.includes(textToB)), false)
} finally {
  a.bridge.stop()
  b.bridge.stop()
}

console.log(failures === 0 ? 'ALL OK' : `${failures} FAILED`)
process.exit(failures === 0 ? 0 : 1)
