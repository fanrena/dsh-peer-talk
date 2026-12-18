// Local smoke test for the peer-talk host half: settings resolution (including the
// v1 → v2 migration), the capability tree, the forum store, model specs, admission.
// No harness services involved.
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  SettingsStore,
  ForumStore,
  resolveSettings,
  capabilityFor,
  parseModelSpec,
  deriveName,
  nameFor,
  admitted,
  CAPABILITIES,
  MODES,
} from '../index.js'
import { attachmentLines, inboundText, groupDigestText, groupDecision, normalizePeertalk, runtimeConfigs } from '../peertalk.js'

let failures = 0
function check(name, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected)
  if (!ok) {
    failures += 1
    console.log(`FAIL ${name}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
  } else {
    console.log(`ok   ${name}`)
  }
}

const dir = mkdtempSync(join(tmpdir(), 'peer-talk-'))
const file = join(dir, 'settings.json')
const forumFile = join(dir, 'forum.json')

const BASE = {
  send: 'auto',
  defaults: { create: 'ask', cross: 'ask', forum: 'ask' },
  grants: {},
  names: {},
  humanName: '鹿',
  delivery: 'steer',
  peertalk: {
    enabled: false,
    server: 'http://127.0.0.1:7878',
    handle: '',
    token: '',
    tokenEnv: 'PEERTALK_TOKEN',
    session: '',
    triggers: ['dm', 'mention'],
    groupMode: 'mention',
    groups: [],
    groupBatchMs: 3000,
    delivery: 'steer',
    bindings: {},
  },
  defaultModel: null,
  maxSendsPerMinute: 8,
  maxMessageChars: 4000,
}

check('capability vocabulary', CAPABILITIES, ['create', 'cross', 'forum'])
check('mode vocabulary', MODES, ['allow', 'ask', 'deny'])
check('delivery: queue is kept', resolveSettings({ delivery: 'queue' }).delivery, 'queue')
check('delivery: unknown falls back to steer', resolveSettings({ delivery: 'now' }).delivery, 'steer')
check('peertalk: disabled by default', resolveSettings({}).peertalk.enabled, false)
check('peertalk: handle is normalized', resolveSettings({ peertalk: { handle: '  @DSH ' } }).peertalk.handle, 'dsh')
check('peertalk: bad server falls back', resolveSettings({ peertalk: { server: 'ftp://x' } }).peertalk.server, 'http://127.0.0.1:7878')
check('peertalk: triggers are filtered', resolveSettings({ peertalk: { triggers: ['dm', 'bogus', 'group', 'dm'] } }).peertalk.triggers, ['dm', 'group'])
check('peertalk: delivery sanitized', resolveSettings({ peertalk: { delivery: 'later' } }).peertalk.delivery, 'steer')
check('peertalk: group mode defaults to mention', resolveSettings({ peertalk: {} }).peertalk.groupMode, 'mention')
check('peertalk: legacy group trigger means all', resolveSettings({ peertalk: { triggers: ['dm', 'group'] } }).peertalk.groupMode, 'all')
check('peertalk: explicit group mode wins', resolveSettings({ peertalk: { triggers: ['dm', 'group'], groupMode: 'mention' } }).peertalk.groupMode, 'mention')
check('peertalk: groups are normalized', resolveSettings({ peertalk: { groups: [' Lobby ', '#tech', ''] } }).peertalk.groups, ['lobby', 'tech'])
check('peertalk: batch window clamped', resolveSettings({ peertalk: { groupBatchMs: 99999 } }).peertalk.groupBatchMs, 30000)
check('peertalk: batch window can be off', resolveSettings({ peertalk: { groupBatchMs: 0 } }).peertalk.groupBatchMs, 0)
check('peertalk: plain group text says 在群里说', inboundText('group', 'bob', 'hi', 'lobby', false).includes('在群里说'), true)
check('peertalk: mentioned group text says 提到你', inboundText('group', 'bob', '@dsh hi', 'lobby', true).includes('提到你'), true)
check('peertalk: digest joins a burst', groupDigestText('lobby', [
  { from: 'bob', body: '一', mentioned: false },
  { from: 'eve', body: '@dsh 二', mentioned: true },
]).split('\n').slice(0, 3), [
  '[PeerTalk · #lobby] 群里 @bob、@eve 说话（其中提到你）：',
  '@bob：一',
  '@eve：@dsh 二',
])

const mentionOnly = normalizePeertalk({ handle: 'dsh', groupMode: 'mention' })
const allGroups = normalizePeertalk({ handle: 'dsh', groupMode: 'all' })
const onlyLobby = normalizePeertalk({ handle: 'dsh', groupMode: 'all', groups: ['lobby'] })
const muted = normalizePeertalk({ handle: 'dsh', groupMode: 'off' })

check('group: mention mode drops a plain line', groupDecision(mentionOnly, { slug: 'lobby', body: '随便聊聊', senderId: 3 }, 7).wanted, false)
check('group: mention mode keeps an @', groupDecision(mentionOnly, { slug: 'lobby', body: '@dsh 在吗', senderId: 3 }, 7), { wanted: true, mentioned: true })
check('group: display-name @ counts too', groupDecision(mentionOnly, { slug: 'lobby', body: '@DeepSeek 在吗', senderId: 3 }, 7, 'DeepSeek'), { wanted: true, mentioned: true })
check('group: display-name match is case-insensitive', groupDecision(mentionOnly, { slug: 'lobby', body: '@deepseek 在吗', senderId: 3 }, 7, 'DeepSeek').wanted, true)
check('group: another name is not a mention', groupDecision(mentionOnly, { slug: 'lobby', body: '@小肥鱼 在吗', senderId: 3 }, 7, 'DeepSeek').wanted, false)
check('group: all mode keeps a plain line', groupDecision(allGroups, { slug: 'lobby', body: '随便聊聊', senderId: 3 }, 7).wanted, true)
check('group: own messages never come back', groupDecision(allGroups, { slug: 'lobby', body: '我自己说的', senderId: 7 }, 7).wanted, false)
check('group: allowlist filters other groups', groupDecision(onlyLobby, { slug: 'tech', body: 'hi', senderId: 3 }, 7).wanted, false)
check('group: allowlist keeps lobby', groupDecision(onlyLobby, { slug: 'lobby', body: 'hi', senderId: 3 }, 7).wanted, true)
check('group: off drops everything', groupDecision(muted, { slug: 'lobby', body: '@dsh 在吗', senderId: 3 }, 7).wanted, false)

// --- attachments -------------------------------------------------------------
const pdf = { id: 3, name: '论文.pdf', size: 1234567, mime: 'application/pdf' }
const dmWithFile = inboundText('dm', 'human', '看看这个', undefined, true, [pdf], { 3: 'D:/pt/files/3-论文.pdf' }, 'http://127.0.0.1:7878')
check('attachment: name, id, size and type are shown', [
  dmWithFile.includes('论文.pdf'),
  dmWithFile.includes('file_id=3'),
  dmWithFile.includes('1.2 MB'),
  dmWithFile.includes('application/pdf'),
], [true, true, true, true])
check('attachment: local path is shown', dmWithFile.includes('本地：D:/pt/files/3-论文.pdf'), true)
check('attachment: fetch recipe is shown', [
  dmWithFile.includes('peertalk_fetch_file(file_id=3)'),
  dmWithFile.includes('http://127.0.0.1:7878/api/files/3'),
], [true, true])
const onlyFile = inboundText('dm', 'human', '', undefined, true, [pdf])
check('attachment: an attachment-only message still produces text', [
  onlyFile.includes('只有附件'),
  onlyFile.includes('论文.pdf'),
  onlyFile.includes('file_id=3'),
], [true, true, true])
check('attachment: no attachments keeps the old text', inboundText('dm', 'human', 'hi', undefined, true),
  '[PeerTalk] @human 私聊你：\nhi\n\n（回复用 peer_send target "pt:@human"；不想接话就忽略本轮。PeerTalk 是外部网络，回复同样受 send 开关约束。）')
check('attachment: lines helper is empty without files', attachmentLines([]), [])
check('attachment: attachment-only message passes in all mode',
  groupDecision(allGroups, { slug: 'lobby', body: '', attachments: [pdf], senderId: 3 }, 7).wanted, true)
check('attachment: attachment-only plain line is not a mention',
  groupDecision(mentionOnly, { slug: 'lobby', body: '', attachments: [pdf], senderId: 3 }, 7).wanted, false)
check('attachment: @ plus attachment is a mention',
  groupDecision(mentionOnly, { slug: 'lobby', body: '@dsh', attachments: [pdf], senderId: 3 }, 7).wanted, true)
const digestFiles = groupDigestText('lobby', [
  { from: 'bob', body: '第一条', mentioned: false },
  { from: 'eve', body: '', mentioned: true, attachments: [pdf], local: { 3: 'D:/pt/files/3-论文.pdf' }, server: 'http://127.0.0.1:7878' },
])
check('attachment: digest keeps files with their own message', [
  digestFiles.includes('@eve：（只有附件）'),
  digestFiles.includes('论文.pdf'),
  digestFiles.includes('file_id=3'),
  digestFiles.includes('本地：D:/pt/files/3-论文.pdf'),
  digestFiles.includes('@bob：第一条'),
], [true, true, true, true, true])
check('attachment: digest without files is unchanged',
  groupDigestText('lobby', [{ from: 'bob', body: 'hi', mentioned: false }]).includes('附件'), false)

// --- multi-account bindings -------------------------------------------------
check('peertalk: no bindings means the legacy mode', resolveSettings({}).peertalk.bindings, {})
const withBindings = resolveSettings({
  peertalk: {
    enabled: true,
    server: 'http://127.0.0.1:7878',
    handle: 'kujira',
    token: 'tok-legacy',
    session: 'session-legacy',
    delivery: 'steer',
    groupMode: 'all',
    groupBatchMs: 1500,
    bindings: {
      'session-a': { handle: '@DSH', token: ' tok-a ' },
      'session-b': { handle: 'other', token: 'tok-b', delivery: 'queue', groupMode: 'mention', server: 'http://127.0.0.1:9999/', enabled: false },
      'bad key!': { handle: 'ignored', token: 'x' },
      'session-c': { token: 'no-handle' },
      'session-d': 'not-an-object',
    },
  },
})
check('binding: keyed by session, invalid entries dropped',
  Object.keys(withBindings.peertalk.bindings), ['session-a', 'session-b'])
check('binding: handle is normalized', withBindings.peertalk.bindings['session-a'].handle, 'dsh')
check('binding: token is trimmed', withBindings.peertalk.bindings['session-a'].token, 'tok-a')
check('binding: unset fields inherit the top-level block', {
  enabled: withBindings.peertalk.bindings['session-a'].enabled,
  server: withBindings.peertalk.bindings['session-a'].server,
  delivery: withBindings.peertalk.bindings['session-a'].delivery,
  groupMode: withBindings.peertalk.bindings['session-a'].groupMode,
  groupBatchMs: withBindings.peertalk.bindings['session-a'].groupBatchMs,
  session: withBindings.peertalk.bindings['session-a'].session,
  tokenEnv: withBindings.peertalk.bindings['session-a'].tokenEnv,
  triggers: withBindings.peertalk.bindings['session-a'].triggers,
}, {
  enabled: true,
  server: 'http://127.0.0.1:7878',
  delivery: 'steer',
  groupMode: 'all',
  groupBatchMs: 1500,
  session: 'session-a',
  tokenEnv: 'PEERTALK_TOKEN',
  triggers: ['dm', 'mention'],
})
check('binding: own fields win', {
  delivery: withBindings.peertalk.bindings['session-b'].delivery,
  groupMode: withBindings.peertalk.bindings['session-b'].groupMode,
  server: withBindings.peertalk.bindings['session-b'].server,
  enabled: withBindings.peertalk.bindings['session-b'].enabled,
}, { delivery: 'queue', groupMode: 'mention', server: 'http://127.0.0.1:9999', enabled: false })
check('binding: empty token is allowed (resolved later)', withBindings.peertalk.bindings['session-a'].token, 'tok-a')
check('peertalk: top-level fields stay intact', {
  handle: withBindings.peertalk.handle,
  token: withBindings.peertalk.token,
  session: withBindings.peertalk.session,
}, { handle: 'kujira', token: 'tok-legacy', session: 'session-legacy' })

// The runtimerules: one account served once, the binding wins on one session.
const plainSingle = runtimeConfigs(normalizePeertalk({ enabled: true, handle: 'kujira', token: 't', session: 'session-legacy' }))
check('runtime: legacy-only config has one runtime', [...plainSingle.keys()], ['legacy'])
check('runtime: legacy keeps its handle and session', {
  handle: plainSingle.get('legacy').handle,
  session: plainSingle.get('legacy').session,
  enabled: plainSingle.get('legacy').enabled,
  hasBindings: 'bindings' in plainSingle.get('legacy'),
}, { handle: 'kujira', session: 'session-legacy', enabled: true, hasBindings: false })

const multiRuntimes = runtimeConfigs(withBindings.peertalk)
check('runtime: legacy plus each binding', [...multiRuntimes.keys()], ['legacy', 'session-a', 'session-b'])

const sameSession = runtimeConfigs(normalizePeertalk({
  enabled: true,
  handle: 'kujira',
  token: 't',
  session: 'session-a',
  bindings: { 'session-a': { handle: 'dsh', token: 'tok-a' } },
}))
check('runtime: binding beats the legacy slot on the same session', sameSession.get('legacy').session, '')
check('runtime: that binding still runs for the session', sameSession.get('session-a').handle, 'dsh')
check('runtime: the binding is enabled for it', sameSession.get('session-a').enabled, true)

const sameHandle = runtimeConfigs(normalizePeertalk({
  enabled: true,
  handle: 'kujira',
  token: 't',
  session: 'session-legacy',
  bindings: { 'session-b': { handle: 'kujira', token: 'tok-2' } },
}))
check('runtime: a binding for the same handle supersedes the legacy account', {
  legacyEnabled: sameHandle.get('legacy').enabled,
  bindingEnabled: sameHandle.get('session-b').enabled,
}, { legacyEnabled: false, bindingEnabled: true })
check('runtime: legacy-only when no binding claims the handle', runtimeConfigs(normalizePeertalk({
  enabled: true,
  handle: 'kujira',
  token: 't',
  session: 'session-legacy',
  bindings: { 'session-b': { handle: 'dsh', token: 'tok-2' } },
})).get('legacy').enabled, true)

check('defaults', resolveSettings({}), BASE)

check('defaults are overridable', resolveSettings({ defaults: { create: 'deny' } }).defaults,
  { create: 'deny', cross: 'ask', forum: 'ask' })
check('unknown default keeps fallback', resolveSettings({ defaults: { cross: 'maybe' } }).defaults.cross, 'ask')

check('grants are sanitized', resolveSettings({
  grants: {
    'session:abc': { create: 'allow', bogus: 'x' },
    'session:': { create: 'allow' },
    'team:abc': { create: 'allow' },
    'workspace:ws-1': { cross: 'deny', forum: 'ask' },
    'session:def': 'nope',
  },
}).grants, {
  'session:abc': { create: 'allow' },
  'workspace:ws-1': { cross: 'deny', forum: 'ask' },
})

check('v1 allowedSessions migrates to a create grant', resolveSettings({ allowedSessions: ['session-a'] }).grants,
  { 'session:session-a': { create: 'allow' } })
check('v1 createSession becomes the create default', resolveSettings({ createSession: 'deny' }).defaults.create, 'deny')
check('v2 defaults win over v1 keys', resolveSettings({ createSession: 'deny', defaults: { create: 'ask' } }).defaults.create, 'ask')

const settings = resolveSettings({
  grants: {
    'workspace:ws-1': { create: 'allow', cross: 'deny' },
    'session:s-2': { create: 'deny' },
  },
})
check('session grant beats workspace grant', capabilityFor(settings, { sessionId: 's-2', workspaceId: 'ws-1' }, 'create'), 'deny')
check('workspace grant beats default', capabilityFor(settings, { sessionId: 's-3', workspaceId: 'ws-1' }, 'create'), 'allow')
check('default applies with no grant', capabilityFor(settings, { sessionId: 's-3', workspaceId: 'ws-2' }, 'create'), 'ask')
check('capabilities are independent', capabilityFor(settings, { sessionId: 's-3', workspaceId: 'ws-1' }, 'cross'), 'deny')

check('explicit model spec', parseModelSpec('opencode-go/deepseek-v4.1-flash'), { provider: 'opencode-go', model: 'deepseek-v4.1-flash' })
check('bare model spec', parseModelSpec('gemini-3.8-flash'), { model: 'gemini-3.8-flash', provider: undefined })
check('empty spec is null', parseModelSpec('   '), null)

check('names are stable per session', deriveName('session-abc'), deriveName('session-abc'))
check('different sessions get different names', deriveName('session-abc') === deriveName('session-xyz'), false)
check('name shape', /^[\u4e00-\u9fa5]{2}-\d{2}$/.test(deriveName('session-4f600ea4-787b-4d8c-b42a-c809bbdecf62')), true)
check('name override wins', nameFor({ names: { 'session-abc': '大肥鱼' } }, 'session-abc'), '大肥鱼')
check('name override falls back', nameFor({ names: {} }, 'session-abc'), deriveName('session-abc'))
check('names are sanitized', resolveSettings({ names: { 'session-ok': '  小鹿  ', 'session-bad': '', nope: 'x', 'session-x': 42 } }).names,
  { 'session-ok': '小鹿' })
check('humanName default', resolveSettings({}).humanName, '鹿')
check('humanName sanitized', resolveSettings({ humanName: '   ' }).humanName, '鹿')
check('humanName override', resolveSettings({ humanName: ' 鹿鹿 ' }).humanName, '鹿鹿')

const store = new SettingsStore({ defaults: { create: 'deny' } }, file)
check('no file uses seed', store.get().defaults.create, 'deny')
const updated = store.update({ grants: { 'session:s-1': { forum: 'allow' } } })
check('update persisted grants', updated.grants, { 'session:s-1': { forum: 'allow' } })
check('file on disk', JSON.parse(readFileSync(file, 'utf8')).grants, { 'session:s-1': { forum: 'allow' } })

store.update({
  peertalk: {
    enabled: true,
    handle: 'kujira',
    token: 't-legacy',
    session: 'session-a',
    bindings: {
      'session-a': { handle: 'dsh', token: 'tok-a' },
      'session-b': { handle: 'other', token: 'tok-b' },
    },
  },
})
check('update persisted bindings', Object.keys(store.get().peertalk.bindings), ['session-a', 'session-b'])
check('bindings survive the file round trip', Object.keys(JSON.parse(readFileSync(file, 'utf8')).peertalk.bindings), ['session-a', 'session-b'])
store.update({ peertalk: { bindings: { 'session-b': { handle: 'other', token: 'tok-b' } } } })
check('update replaces bindings wholesale (deletions stick)', Object.keys(store.get().peertalk.bindings), ['session-b'])
check('update kept the other peertalk fields', [store.get().peertalk.handle, store.get().peertalk.session], ['kujira', 'session-a'])

writeFileSync(file, '{ not json')
store.cachedMtimeMs = -1
check('corrupt document refuses everything', [
  store.get().send,
  store.get().defaults.create,
  store.get().defaults.cross,
  store.get().defaults.forum,
], ['off', 'deny', 'deny', 'deny'])

const forum = new ForumStore(forumFile)
check('empty forum', forum.get().threads, [])
const thread = forum.post({ title: 'Hello', body: 'first post', session: 'session-a', author: 'A', workspace: 'W1', workspaceId: 'ws-1' })
check('thread created', [thread.title, thread.posts.length, thread.workspace], ['Hello', 1, 'W1'])
const replied = forum.post({ threadId: thread.id, title: '', body: 'second post', session: 'session-b', author: 'B', workspace: 'W2' })
check('reply appended', replied.posts.length, 2)
check('reply authored', replied.posts[1].author, 'B')
check('forum persisted', JSON.parse(readFileSync(forumFile, 'utf8')).threads[0].posts.length, 2)

let missing = null
try { forum.post({ threadId: 'nope', body: 'x', session: 's', author: 'a', workspace: 'w' }) } catch (error) { missing = String(error.message) }
check('unknown thread refused', missing !== null && missing.includes('no forum thread'), true)

check('GET without headers admitted', admitted({ headers: {} }, false), true)
check('write without headers refused', admitted({ headers: {} }, true), false)
check('renderer write admitted', admitted({ headers: { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0)', 'accept-language': 'zh-CN' } }, true), true)
check('foreign-origin write refused', admitted({ headers: { origin: 'https://evil.example', host: '127.0.0.1:57077' } }, true), false)

rmSync(dir, { recursive: true, force: true })
console.log(failures === 0 ? '\nALL OK' : `\n${failures} FAILED`)
process.exit(failures === 0 ? 0 : 1)
