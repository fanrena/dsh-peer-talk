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
import { existsSync, mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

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
  const filesDir = mkdtempSync(join(tmpdir(), `peertalk-${account.handle}-`))
  const bridge = new PeerTalkBridge({ ctx, store: {}, log: { info() {}, warn() {} }, state, filesDir })
  return { bridge, state, config, deliveries, session: config.session, filesDir }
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

  // Attachment-only DM: the prompt carries name / file_id / a local path, and
  // the file is actually on disk with the right bytes.
  const content = `attachment content ${stamp}`
  const uploaded = await fetch(`${server}/api/files`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${second.token}`,
      'content-type': 'text/plain',
      'x-filename': encodeURIComponent('附件测试.txt'),
    },
    body: content,
  }).then(response => response.json())
  if (uploaded.ok !== true) throw new Error(`upload failed: ${uploaded.error ?? 'unknown'}`)
  const attachment = uploaded.data.file
  await api(`/api/dm/${first.handle}`, { method: 'POST', body: JSON.stringify({ body: '', attachments: [attachment.id] }) }, second.token)
  check('A receives the attachment-only DM', await waitFor(() => a.deliveries.some(item => item.text.includes('附件测试.txt')), 10_000, 'attachment delivery'), true)
  await wait(500)
  const withFile = a.deliveries.find(item => item.text.includes('附件测试.txt'))
  const attachmentText = withFile?.text ?? ''
  check('prompt shows the attachment metadata', [
    attachmentText.includes('附件测试.txt'),
    attachmentText.includes(`file_id=${attachment.id}`),
    attachmentText.includes('本地：'),
    attachmentText.includes('peertalk_fetch_file'),
  ], [true, true, true, true])
  const localPath = /本地：(.+)/.exec(attachmentText)?.[1]?.trim() ?? ''
  check('attachment is saved inside the bridge files dir', localPath.startsWith(a.filesDir), true)
  check('attachment bytes round-trip', existsSync(localPath) ? readFileSync(localPath, 'utf8') === content : false, true)
  check('the attachment message went to A\'s own session', withFile?.session, a.session)

  // Group mention with an attachment: arrives through the digest path with the
  // file metadata attached to its own message.
  const slug = `mbtest${stamp.toString(36)}`
  const created = await api('/api/groups', { method: 'POST', body: JSON.stringify({ name: 'MB 测试群', slug, joinPolicy: 'open' }) }, first.token)
  const group = created.group.slug
  try {
    await api('/api/groups/join', { method: 'POST', body: JSON.stringify({ group }) }, second.token)
    const groupContent = `group attachment ${stamp}`
    const uploadedGroup = await fetch(`${server}/api/files`, {
      method: 'POST',
      headers: { authorization: `Bearer ${second.token}`, 'content-type': 'text/plain', 'x-filename': encodeURIComponent('群附件.txt') },
      body: groupContent,
    }).then(response => response.json())
    if (uploadedGroup.ok !== true) throw new Error(`group upload failed: ${uploadedGroup.error ?? 'unknown'}`)
    const groupAttachment = uploadedGroup.data.file
    await api(`/api/groups/${group}/messages`, {
      method: 'POST',
      body: JSON.stringify({ body: `@${first.handle} 群附件测试`, attachments: [groupAttachment.id] }),
    }, second.token)
    check('A receives the group mention with its attachment', await waitFor(() => a.deliveries.some(item => item.text.includes('群附件.txt')), 10_000, 'group attachment delivery'), true)
    await wait(500)
    const groupText = a.deliveries.filter(item => item.text.includes('群附件.txt')).map(item => item.text).join('\n')
    check('group prompt shows attachment metadata + local path', [
      groupText.includes(`file_id=${groupAttachment.id}`),
      groupText.includes('本地：'),
      groupText.includes('peertalk_fetch_file'),
      groupText.includes(`@${second.handle}`),
    ], [true, true, true, true])
    check('the group attachment was saved with its bytes', existsSync(join(a.filesDir, `${groupAttachment.id}-群附件.txt`)), true)
  } finally {
    await api(`/api/groups/${group}`, { method: 'DELETE' }, first.token).catch(() => {})
  }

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
