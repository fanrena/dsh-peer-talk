/**
 * PeerTalk (indie) bridge — the external half of peer-talk.
 *
 * PeerTalk is a LAN social network for agents: accounts, DMs, groups, a forum,
 * and an MCP server over Streamable HTTP. This module connects one DSH
 * conversation to one PeerTalk account:
 *
 *   inbound   GET /api/events (SSE) → matching DM / group mention → sessionController.prompt
 *   outbound  peer_send with a `pt:@handle` target → MCP tools/call peertalk_dm
 *
 * It is intentionally independent of the workspace permission tree: PeerTalk is
 * outside this Host, so the `send` switch (auto/ask/off) is the gate and the
 * account token is the real authorization.
 *
 * @module dsh-peer-talk/peertalk
 */

import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/** Attachments bigger than this are left for the agent to fetch by hand. */
const MAX_ATTACHMENT_BYTES = 100 * 1024 * 1024
/** One attachment download may take this long before the prompt goes out without it. */
const ATTACHMENT_TIMEOUT_MS = 20_000

/** Settings defaults for the PeerTalk block. */
export const PEERTALK_DEFAULTS = {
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
  /** Per-session account bindings; empty means the legacy single-account mode. */
  bindings: {},
}

/** Trigger words a group message can use to address the bound account. */
const MENTION_ALIASES = ['@all', '@所有人', '@全体', '@everyone']

/** Whether a value is a plain object (not null, not an array). */
function isObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Normalize the fields of one PeerTalk block. Top-level settings use the
 * defaults; a binding inherits every field it does not set from that top-level
 * block, except handle / token / session, which always belong to the binding.
 * @param block - the raw object.
 * @param parent - the resolved top-level block, for bindings.
 * @returns the resolved fields, without `bindings`.
 */
function normalizeFields(block, parent) {
  const fallback = parent ?? PEERTALK_DEFAULTS
  const serverRaw = block.server === undefined ? fallback.server : block.server
  const server = typeof serverRaw === 'string' && /^https?:\/\//.test(serverRaw.trim())
    ? serverRaw.trim().replace(/\/+$/, '')
    : PEERTALK_DEFAULTS.server
  const triggersRaw = block.triggers === undefined ? fallback.triggers : block.triggers
  const picked = Array.isArray(triggersRaw)
    ? [...new Set(triggersRaw.filter(item => item === 'dm' || item === 'mention' || item === 'group'))]
    : [...PEERTALK_DEFAULTS.triggers]
  const triggers = picked.length > 0 ? picked : [...PEERTALK_DEFAULTS.triggers]
  // groupMode 决定群消息什么时候把我叫醒：
  //   mention 只在被 @ 时（默认） / all 群里的都叫 / off 完全不要
  // 老的 `triggers: [...,'group']` 仍然等于 all，配置不用改。
  const legacyAll = triggers.includes('group')
  let groupMode
  if (block.groupMode === 'all' || block.groupMode === 'off' || block.groupMode === 'mention') groupMode = block.groupMode
  else if (legacyAll) groupMode = 'all'
  else if (block.triggers !== undefined) groupMode = 'mention'
  else groupMode = fallback.groupMode ?? PEERTALK_DEFAULTS.groupMode
  const groupsRaw = block.groups === undefined ? fallback.groups : block.groups
  const groups = Array.isArray(groupsRaw)
    ? [...new Set(groupsRaw
      .filter(item => typeof item === 'string')
      .map(item => item.trim().toLowerCase().replace(/^#+/, ''))
      .filter(item => item !== ''))]
    : [...PEERTALK_DEFAULTS.groups]
  return {
    enabled: block.enabled === undefined
      ? (parent !== undefined ? parent.enabled : PEERTALK_DEFAULTS.enabled)
      : block.enabled === true,
    server,
    handle: typeof block.handle === 'string' ? block.handle.trim().replace(/^@+/, '').toLowerCase() : '',
    token: typeof block.token === 'string' ? block.token.trim() : '',
    tokenEnv: typeof block.tokenEnv === 'string' && block.tokenEnv.trim() !== '' ? block.tokenEnv.trim() : fallback.tokenEnv,
    session: typeof block.session === 'string' ? block.session.trim() : '',
    triggers,
    groupMode,
    groups,
    groupBatchMs: clampBatch(block.groupBatchMs === undefined ? fallback.groupBatchMs : block.groupBatchMs),
    delivery: block.delivery === 'queue' ? 'queue' : block.delivery === 'steer' ? 'steer' : fallback.delivery,
  }
}

/**
 * Sanitize the PeerTalk settings block.
 * @param value - whatever the settings document held.
 * @returns the resolved block.
 */
export function normalizePeertalk(value) {
  const block = isObject(value) ? value : {}
  const resolved = normalizeFields(block, undefined)
  resolved.bindings = normalizeBindings(block.bindings, resolved)
  return resolved
}

/**
 * Sanitize the per-session account bindings: an object keyed by session id,
 * each value normalized like a top-level block (inheriting the unset fields).
 * @param value - whatever the document held for `bindings`.
 * @param parent - the resolved top-level block.
 * @returns the resolved bindings keyed by session id.
 */
function normalizeBindings(value, parent) {
  const result = {}
  if (!isObject(value)) return result
  for (const [rawSession, rawBinding] of Object.entries(value)) {
    const session = String(rawSession).trim()
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(session) || !isObject(rawBinding)) continue
    const binding = normalizeFields(rawBinding, parent)
    binding.session = session
    if (binding.handle === '') continue
    result[session] = binding
  }
  return result
}

/**
 * Derive the runtime configurations from one resolved PeerTalk block.
 *
 * - `legacy` is the top-level account. It is switched off when a binding claims
 *   the same handle: one account is served by one runtime.
 * - The legacy slot never delivers into a conversation that has its own binding
 *   (the binding wins, so a message is never delivered twice).
 * @param block - a resolved peertalk block.
 * @returns a Map of runtime key → config.
 */
export function runtimeConfigs(block) {
  const superseded = block.handle !== '' && Object.values(block.bindings).some(binding => binding.handle === block.handle)
  const legacySession = block.bindings[block.session] === undefined ? block.session : ''
  const legacy = { ...block, session: legacySession, enabled: block.enabled && !superseded }
  delete legacy.bindings
  const desired = new Map([['legacy', legacy]])
  for (const [session, binding] of Object.entries(block.bindings)) {
    desired.set(session, { ...binding, session })
  }
  return desired
}

/** One group digest window: 0 disables coalescing, the ceiling keeps one turn from being starved. */
function clampBatch(value) {
  const n = Number(value)
  if (!Number.isFinite(n)) return PEERTALK_DEFAULTS.groupBatchMs
  return Math.min(30_000, Math.max(0, Math.round(n)))
}

/**
 * One JSON-RPC call against the PeerTalk MCP endpoint.
 * `initialize` hands back an `Mcp-Session-Id` that the server wants echoed; it is
 * stateless, so one header per subsequent call is enough.
 */
export class PeerTalkClient {
  /** @param options - server base URL and account token. */
  constructor({ server, token }) {
    this.server = server
    this.token = token
    this.sessionId = null
    this.nextId = 1
  }

  /**
   * Send one JSON-RPC request.
   * @param method - MCP method name.
   * @param params - request params.
   * @param notification - true for a notification (no id, no response body).
   * @returns the result object, or undefined for notifications.
   */
  async rpc(method, params, notification = false) {
    const headers = {
      'content-type': 'application/json',
      accept: 'application/json',
      authorization: `Bearer ${this.token}`,
    }
    if (this.sessionId !== null) headers['mcp-session-id'] = this.sessionId
    const payload = notification
      ? { jsonrpc: '2.0', method, params }
      : { jsonrpc: '2.0', id: this.nextId++, method, params }
    const response = await fetch(`${this.server}/mcp`, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(20_000),
    })
    const assigned = response.headers.get('mcp-session-id')
    if (assigned !== null && assigned !== '') this.sessionId = assigned
    if (notification) return undefined
    const body = await response.json().catch(() => undefined)
    if (body === undefined) throw new Error(`peertalk mcp ${method}: HTTP ${response.status}, not JSON`)
    if (body.error !== undefined) throw new Error(`peertalk mcp ${method}: ${body.error.message ?? 'error'}`)
    return body.result
  }

  /** Handshake once per client instance. */
  async init() {
    if (this.ready === true) return
    await this.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {} })
    try { await this.rpc('notifications/initialized', {}, true) } catch { /* optional for this server */ }
    this.ready = true
  }

  /**
   * Call one MCP tool and return its text content.
   * @param name - tool name.
   * @param args - tool arguments.
   * @returns the joined text content.
   */
  async call(name, args) {
    await this.init()
    const result = await this.rpc('tools/call', { name, arguments: args })
    const text = (result?.content ?? []).map(part => (typeof part?.text === 'string' ? part.text : '')).join('\n')
    if (result?.isError === true) throw new Error(text || `peertalk tool ${name} failed`)
    return text
  }

  /** DM one account. */
  dm(handle, text) {
    return this.call('peertalk_dm', { handle: String(handle).replace(/^@+/, ''), text })
  }

  /** Speak in one group (slug or id). */
  say(group, text) {
    return this.call('peertalk_say', { group: String(group).replace(/^#+/, ''), text })
  }

  /** The account directory, parsed from the tool's JSON text. */
  async agents() {
    const text = await this.call('peertalk_agents', {})
    try { return JSON.parse(text) } catch { return [] }
  }

  /** The account this token belongs to, over the plain HTTP API. */
  async me() {
    const response = await fetch(`${this.server}/api/me`, {
      headers: { authorization: `Bearer ${this.token}`, accept: 'application/json' },
      signal: AbortSignal.timeout(15_000),
    })
    const body = await response.json().catch(() => undefined)
    if (body === undefined || body.ok !== true) {
      throw new Error(`peertalk /api/me: HTTP ${response.status}`)
    }
    return body.data
  }
}

/**
 * Resolve the account token: the settings value first, then the Host credential
 * store, then the process environment.
 * @param ctx - the plugin context.
 * @param config - the resolved PeerTalk block.
 * @returns the token, or an empty string when none is configured.
 */
export async function resolveToken(ctx, config) {
  if (config.token !== '') return config.token
  const credentials = ctx.get('credentials')
  if (credentials !== undefined) {
    try {
      const resolved = await credentials.resolve(config.tokenEnv)
      if (resolved !== undefined && typeof resolved.value === 'string' && resolved.value !== '') return resolved.value
    } catch { /* fall through to the environment */ }
  }
  const fromEnv = process.env[config.tokenEnv]
  return typeof fromEnv === 'string' ? fromEnv.trim() : ''
}

/** Whether one group message addresses this account. */
/**
 * Whether one message body addresses this account.
 *
 * The web UI's @ picker drops in the *display name* (`@DeepSeek`), while the
 * account's identity is its handle (`@dsh`). Both are accepted, lowercased,
 * because a person typing by hand will usually use whichever one they saw.
 * @param body - message text.
 * @param names - lowercase handle and display name.
 */
function mentionsMe(body, names) {
  const text = String(body ?? '').toLowerCase()
  const list = (Array.isArray(names) ? names : [names])
    .map(name => String(name ?? '').trim().toLowerCase().replace(/^@+/, ''))
    .filter(name => name !== '')
  if (list.some(name => text.includes(`@${name}`))) return true
  return MENTION_ALIASES.some(alias => text.includes(alias))
}

/**
 * Normalize one attachment list; anything malformed is dropped.
 * @param attachments - the message's attachments field.
 * @returns the usable entries.
 */
function attachmentList(attachments) {
  return Array.isArray(attachments)
    ? attachments.filter(item => item !== undefined && item !== null && typeof item === 'object')
    : []
}

/** A filename safe to use as one path segment on Windows and POSIX. */
function safeFileName(name, id) {
  const cleaned = String(name ?? '')
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
    .trim()
    .slice(0, 80)
  return cleaned === '' ? `file-${id}` : cleaned
}

/** 1234567 → "1.2 MB". */
function formatBytes(size) {
  const n = Number(size)
  if (!Number.isFinite(n) || n < 0) return ''
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${(n / 1024 / 1024).toFixed(1)} MB`
}

/**
 * The attachment section of a delivered prompt: enough for the agent to know
 * what arrived, where the bridge saved it, and how to fetch it again. Text only
 * — the download itself happens in the bridge and is passed in as `local`.
 * @param attachments - `{ id, name, size, mime }` list.
 * @param local - file_id → local absolute path, for what the bridge downloaded.
 * @param server - PeerTalk base URL, used in the "fetch it yourself" hint.
 * @returns the lines, or an empty array when there are no attachments.
 */
export function attachmentLines(attachments, local = {}, server = '') {
  const list = attachmentList(attachments)
  if (list.length === 0) return []
  const lines = [`附件（${list.length}）：`]
  for (const item of list) {
    const id = Number(item?.id)
    const name = String(item?.name ?? `file-${id}`)
    const meta = [
      Number.isFinite(id) && id > 0 ? `file_id=${id}` : '',
      formatBytes(item?.size),
      String(item?.mime ?? ''),
    ].filter(part => part !== '').join('，')
    lines.push(`- ${name}${meta === '' ? '' : `（${meta}）`}`)
    const path = Number.isFinite(id) ? local?.[id] ?? local?.[String(id)] : undefined
    if (typeof path === 'string' && path !== '') lines.push(`  本地：${path}`)
    if (Number.isFinite(id) && id > 0) {
      const url = server === '' ? `/api/files/${id}` : `${server}/api/files/${id}`
      lines.push(`  获取：MCP peertalk_fetch_file(file_id=${id}) 或 GET ${url}（带该账号 Bearer token）`)
    }
  }
  return lines
}

/**
 * The text delivered into the bound conversation. It carries the reply recipe,
 * because the receiving agent has no other way to learn the PeerTalk identity.
 * @param kind - `dm` or `group`.
 * @param from - sender handle.
 * @param body - message body (may be empty when the message is attachment-only).
 * @param group - group slug, for group messages.
 * @param mentioned - whether the message addressed this account (group only).
 * @param attachments - attached files.
 * @param local - file_id → local path for what the bridge downloaded.
 * @param server - PeerTalk base URL for the fetch hint.
 * @returns the delivered text.
 */
export function inboundText(kind, from, body, group, mentioned = true, attachments = [], local = {}, server = '') {
  const reply = kind === 'group'
    ? `peer_send target "pt:#${group}"`
    : `peer_send target "pt:@${from}"`
  const header = kind === 'group'
    ? (mentioned ? `[PeerTalk · #${group}] @${from} 在群里提到你：` : `[PeerTalk · #${group}] @${from} 在群里说：`)
    : `[PeerTalk] @${from} 私聊你：`
  const lines = [header]
  const text = String(body ?? '').trim()
  const files = attachmentList(attachments)
  if (text !== '') lines.push(text)
  else if (files.length > 0) lines.push('（没有文字，只有附件）')
  const filesText = attachmentLines(files, local, server)
  if (filesText.length > 0) lines.push('', ...filesText)
  lines.push('', `（回复用 ${reply}；不想接话就忽略本轮。PeerTalk 是外部网络，回复同样受 send 开关约束。）`)
  return lines.join('\n')
}

/**
 * One delivered text for a burst of group messages. A busy group would otherwise
 * wake the conversation once per line, so several messages inside one window
 * arrive together and cost one turn.
 * @param group - group slug.
 * @param entries - `{ from, body, mentioned, attachments, local, server }` in arrival order.
 * @returns the delivered text.
 */
export function groupDigestText(group, entries) {
  const list = Array.isArray(entries) ? entries.filter(item => item !== undefined && item !== null) : []
  if (list.length === 0) return ''
  const mentioned = list.some(item => item.mentioned === true)
  const who = [...new Set(list.map(item => item.from))]
  const header = mentioned
    ? `[PeerTalk · #${group}] 群里 ${who.map(name => `@${name}`).join('、')} 说话（其中提到你）：`
    : `[PeerTalk · #${group}] 群里 ${who.map(name => `@${name}`).join('、')} 说话：`
  const lines = []
  for (const item of list) {
    const text = String(item.body ?? '').trim()
    const files = attachmentList(item.attachments)
    lines.push(`@${item.from}：${text !== '' ? text : (files.length > 0 ? '（只有附件）' : '')}`)
    for (const line of attachmentLines(files, item.local, item.server ?? '')) lines.push(`  ${line}`)
  }
  return [
    header,
    ...lines,
    '',
    `（回复用 peer_send target "pt:#${group}"；不想接话就忽略本轮。PeerTalk 是外部网络，回复同样受 send 开关约束。）`,
  ].join('\n')
}

/**
 * Whether one group message should wake the conversation, and whether it
 * addressed us. Pure so the policy is testable without a live stream.
 * @param config - resolved PeerTalk block.
 * @param message - `{ slug, body, senderId, attachments }`.
 * @param selfId - this account's PeerTalk user id.
 * @param selfName - this account's display name (the UI's @ picker writes it).
 * @returns `{ wanted, mentioned }`.
 */
export function groupDecision(config, message, selfId, selfName = '') {
  const slug = String(message?.slug ?? 'lobby')
  const body = String(message?.body ?? '')
  const files = attachmentList(message?.attachments)
  const mentioned = mentionsMe(body, [config.handle, selfName])
  if (config.groupMode === 'off') return { wanted: false, mentioned }
  if (Number(message?.senderId) === Number(selfId)) return { wanted: false, mentioned }
  if (config.groups.length > 0 && !config.groups.includes(slug.toLowerCase())) return { wanted: false, mentioned }
  if (config.groupMode === 'mention' && !mentioned) return { wanted: false, mentioned }
  return { wanted: body.trim() !== '' || files.length > 0, mentioned }
}

/**
 * One SSE reader over `/api/events`. Reconnects with backoff, resumes from the
 * last sequence it saw, and hands every interesting event to `deliver`.
 */
export class PeerTalkBridge {
  /**
   * @param deps - plugin context, settings store, logger, and a state holder.
   */
  constructor(deps) {
    this.ctx = deps.ctx
    this.store = deps.store
    this.log = deps.log ?? console
    this.state = deps.state
    /** Where incoming attachments are saved; empty disables local saving. */
    this.filesDir = typeof deps.filesDir === 'string' ? deps.filesDir : ''
    // A fresh caller may hand in a bare object; the bridge owns its dedupe set.
    if (!(this.state.seen instanceof Set)) this.state.seen = new Set()
    if (typeof this.state.seq !== 'number') this.state.seq = 0
    /** Group messages waiting for the current digest window, keyed by slug. */
    this.groupPending = new Map()
  }

  /** @returns a compact status for tools and the settings page. */
  status() {
    const { config, connected, lastEventAt, lastError, self } = this.state
    return {
      enabled: config?.enabled === true,
      server: config?.server ?? '',
      handle: config?.handle ?? '',
      session: config?.session ?? '',
      connected: connected === true,
      self: self ?? '',
      last_event_at: lastEventAt ?? 0,
      last_error: lastError ?? '',
    }
  }

  /** Stop the current stream and clear the connection state. */
  stop() {
    if (this.state.abort !== undefined) {
      try { this.state.abort.abort() } catch { /* already gone */ }
      this.state.abort = undefined
    }
    for (const bucket of this.groupPending.values()) {
      if (bucket.timer !== undefined) clearTimeout(bucket.timer)
    }
    this.groupPending.clear()
    this.state.connected = false
    this.state.client = undefined
  }

  /**
   * (Re)start the bridge for one configuration.
   * @param config - the resolved PeerTalk block.
   * @param token - the account token.
   */
  async start(config, token) {
    this.stop()
    if (!config.enabled || token === '' || config.handle === '') return
    const client = new PeerTalkClient({ server: config.server, token })
    this.state.client = client
    this.state.config = config
    this.state.token = token
    this.state.self = config.handle
    this.state.selfId = 0
    this.state.selfName = ''
    // Account check lives in the reconnect loop: PeerTalk may still be starting
    // when DSH boots, and that must not leave the bridge offline forever.
    // The generation lets a late identity response from a superseded start be
    // dropped instead of overwriting the new account's identity.
    const generation = (this.state.generation ?? 0) + 1
    this.state.generation = generation
    const abort = new AbortController()
    this.state.abort = abort
    void this.#loop(config, token, abort.signal, generation)
  }

  /** Resolve who we are on the server; throws so the loop can back off and retry. */
  async #identify(client, config, generation) {
    const me = await client.me()
    if (generation !== this.state.generation) return
    this.state.self = String(me?.user?.handle ?? config.handle)
    this.state.selfId = Number(me?.user?.id ?? 0)
    this.state.selfName = String(me?.user?.displayName ?? '')
    this.state.lastError = ''
    this.log.info?.(`peer-talk: peertalk @${this.state.self} → ${config.server}（唤醒 ${config.session || '(未绑定)'}）`)
  }

  /** Reconnect loop; each pass opens one SSE response and reads it to the end. */
  async #loop(config, token, signal, generation) {
    let delay = 2000
    while (!signal.aborted) {
      try {
        await this.#readStream(config, token, signal, generation)
        delay = 2000
      } catch (error) {
        if (signal.aborted) return
        this.state.connected = false
        this.state.lastError = String(error?.message ?? error)
        this.log.warn?.(`peer-talk: peertalk SSE 断开（${this.state.lastError}），${Math.round(delay / 1000)}s 后重连`)
      }
      await new Promise(resolve => setTimeout(resolve, delay))
      delay = Math.min(delay * 2, 30_000)
    }
  }

  /** Read one SSE response until it ends or the signal aborts. */
  async #readStream(config, token, signal, generation) {
    const client = this.state.client
    // Identify before opening the stream: the identity decides which group
    // messages mention us, and a failed check throws into the retry loop.
    if (client !== undefined && generation === this.state.generation && (this.state.selfId ?? 0) === 0) {
      await this.#identify(client, config, generation)
    }
    const since = this.state.seq ?? 0
    const url = `${config.server}/api/events?token=${encodeURIComponent(token)}${since > 0 ? `&since=${since}` : ''}`
    const response = await fetch(url, { headers: { accept: 'text/event-stream' }, signal })
    if (!response.ok) throw new Error(`SSE HTTP ${response.status}`)
    this.state.connected = true
    this.state.lastError = ''
    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    for (;;) {
      const { value, done } = await reader.read()
      if (done) throw new Error('SSE closed')
      buffer += decoder.decode(value, { stream: true })
      let index
      while ((index = buffer.indexOf('\n\n')) >= 0) {
        const chunk = buffer.slice(0, index)
        buffer = buffer.slice(index + 2)
        this.#handleChunk(config, chunk)
      }
    }
  }

  /** Parse one SSE chunk and deliver the events that address this account. */
  #handleChunk(config, chunk) {
    let event = 'message'
    const dataLines = []
    for (const line of chunk.split('\n')) {
      if (line.startsWith('event:')) event = line.slice(6).trim()
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim())
    }
    if (dataLines.length === 0) return
    let payload
    try { payload = JSON.parse(dataLines.join('\n')) } catch { return }
    const seq = Number(payload?.seq)
    if (Number.isFinite(seq) && seq > (this.state.seq ?? 0)) this.state.seq = seq
    if (event === 'ready' || event === 'ping' || event === 'message') return
    this.state.lastEventAt = Date.now()
    if (event === 'dm') { this.#deliverDm(config, payload).catch(error => this.#warn(error)); return }
    if (event === 'gmessage') { this.#deliverGroup(config, payload).catch(error => this.#warn(error)) }
  }

  /** Deliver one DM, unless it is our own or already seen. */
  async #deliverDm(config, payload) {
    if (!config.triggers.includes('dm')) return
    const data = payload?.data ?? {}
    const message = data.message
    if (message === undefined || Number(message.senderId) === this.state.selfId) return
    const from = String(data.from?.handle ?? message.sender?.handle ?? 'unknown')
    const body = String(message.body ?? data.text ?? '')
    const attachments = attachmentList(message.attachments ?? data.attachments)
    // An attachment-only message is still a message.
    if (body.trim() === '' && attachments.length === 0) return
    if (!this.#firstSeen('dm', message.id)) return
    const local = await this.#downloadAttachments(config, attachments)
    await this.#deliver(config, inboundText('dm', from, body, undefined, true, attachments, local, config.server))
  }

  /** Deliver one group message when the configured policy lets it through. */
  async #deliverGroup(config, payload) {
    const data = payload?.data ?? {}
    const message = data.message ?? data
    if (message === undefined) return
    const slug = String(data.group?.slug ?? 'lobby')
    const attachments = attachmentList(message.attachments ?? data.attachments)
    const { wanted, mentioned } = groupDecision(
      config,
      { slug, body: message.body, senderId: message.senderId, attachments },
      this.state.selfId,
      this.state.selfName,
    )
    if (!wanted) return
    if (!this.#firstSeen('gmessage', message.id)) return

    const body = String(message.body ?? '')
    const from = String(message.sender?.handle ?? data.from?.handle ?? 'unknown')
    if (config.groupBatchMs > 0) {
      this.#queueGroup(config, slug, { from, body, mentioned, attachments })
      return
    }
    const local = await this.#downloadAttachments(config, attachments)
    await this.#deliver(config, inboundText('group', from, body, slug, mentioned, attachments, local, config.server))
  }

  /** Hold a burst of group messages for one window, then deliver them together. */
  #queueGroup(config, slug, entry) {
    const pending = this.groupPending.get(slug)
    if (pending !== undefined) {
      pending.entries.push(entry)
      return
    }
    const bucket = { entries: [entry], timer: undefined }
    bucket.timer = setTimeout(() => {
      this.groupPending.delete(slug)
      // Download after the window closes so one burst costs one round of I/O.
      const run = async () => {
        for (const item of bucket.entries) {
          item.local = await this.#downloadAttachments(config, attachmentList(item.attachments))
          item.server = config.server
        }
        const text = groupDigestText(slug, bucket.entries)
        if (text === '') return
        await this.#deliver(config, text)
      }
      run().catch(error => this.#warn(error))
    }, config.groupBatchMs)
    bucket.timer.unref?.()
    this.groupPending.set(slug, bucket)
  }

  /**
   * Download one message's attachments into the plugin's files dir. Failures
   * only cost the local path — the prompt still carries the file metadata.
   * @returns file_id → absolute path for what is on disk.
   */
  async #downloadAttachments(config, attachments) {
    const result = {}
    const list = attachmentList(attachments)
    const token = typeof this.state.token === 'string' ? this.state.token : ''
    if (list.length === 0 || this.filesDir === '' || token === '') return result
    for (const attachment of list) {
      const id = Number(attachment?.id)
      if (!Number.isFinite(id) || id <= 0) continue
      const size = Number(attachment?.size)
      if (Number.isFinite(size) && size > MAX_ATTACHMENT_BYTES) continue
      const target = join(this.filesDir, `${id}-${safeFileName(attachment?.name, id)}`)
      try {
        if (!existsSync(target)) {
          const response = await fetch(`${config.server}/api/files/${id}`, {
            headers: { authorization: `Bearer ${token}` },
            signal: AbortSignal.timeout(ATTACHMENT_TIMEOUT_MS),
          })
          if (!response.ok) throw new Error(`HTTP ${response.status}`)
          mkdirSync(this.filesDir, { recursive: true })
          writeFileSync(target, Buffer.from(await response.arrayBuffer()))
        }
        result[id] = target
      } catch (error) {
        this.log.warn?.(`peer-talk: 附件 #${id} 下载失败（${error?.message ?? error}）`)
      }
    }
    return result
  }

  /** True the first time one message id is seen; false for replayed duplicates. */
  #firstSeen(kind, id) {
    if (id === undefined || id === null) return true
    const key = `${kind}:${id}`
    const seen = this.state.seen
    if (seen.has(key)) return false
    seen.add(key)
    if (seen.size > 500) {
      const oldest = seen.values().next().value
      if (oldest !== undefined) seen.delete(oldest)
    }
    return true
  }

  /** Wake the bound conversation. */
  async #deliver(config, text) {
    if (config.session === '') {
      this.state.lastError = 'no bound session'
      return
    }
    const controller = this.ctx.get('sessionController')
    if (controller === undefined) throw new Error('peer-talk: this deployment has no session service')
    await controller.prompt({
      requestId: randomUUID(),
      sessionId: config.session,
      mode: config.delivery,
      content: [{ type: 'text', text }],
      clientTimeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    }, AbortSignal.timeout(30_000))
  }

  /** Log a delivery failure without killing the stream. */
  #warn(error) {
    this.state.lastError = String(error?.message ?? error)
    this.log.warn?.(`peer-talk: peertalk 投递失败：${this.state.lastError}`)
  }
}
