/**
 * shared-memory — Hermes-style cross-conversation memory for this DSH deployment.
 *
 * Mounted as a host-level plugin row from ~/.dsh/profiles/web/cordis.patch.yml.
 * It contributes two things, both at global scope (root context), so every
 * session of every workspace shares one memory:
 *
 *   1. A system-prompt section (order -50, name "memory:shared") whose text is
 *      re-read from disk at every prompt assembly — a new conversation's system
 *      prompt therefore contains everything earlier conversations saved.
 *   2. A `memory` tool (add / replace / remove / list) so any agent can
 *      maintain the shared files.
 *
 * Storage: $DSH_HOME/memories/MEMORY.md (agent notes) and USER.md (user
 * profile), entries separated by lines holding only `§` (Hermes-compatible).
 *
 * Since 2026-08-17 the store is layered (index + on-demand topic files):
 *   - MEMORY.md / USER.md stay resident-injected (hot memory, small).
 *   - Detailed work data lives in $DSH_HOME/memories/topics/<name>.md and is
 *     NOT resident-injected. The injected section lists every topic file with
 *     its size + first-line summary so any conversation knows when to read it;
 *     the `memory` tool targets topics via target: 'topic:<name>'.
 *
 * Pure Node ESM with no harness package imports, so the module resolves from
 * anywhere (relative row names resolve beside the profile's cordis.yml).
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export const name = 'shared-memory'
// webServer is a hard dependency: at cold boot the HTTP carrier may not exist
// yet when this fiber would otherwise activate, and the API route would be
// silently skipped (only HMR re-application had kept /api/shared-memory alive).
export const inject = ['tools', 'webServer']

/** Default char budgets; override with DSH_MEMORY_CHAR_LIMIT / DSH_MEMORY_USER_CHAR_LIMIT / DSH_MEMORY_TOPIC_CHAR_LIMIT. */
const MEMORY_CHAR_LIMIT = readEnvInt('DSH_MEMORY_CHAR_LIMIT', 8000)
const USER_CHAR_LIMIT = readEnvInt('DSH_MEMORY_USER_CHAR_LIMIT', 4000)
const TOPIC_CHAR_LIMIT = readEnvInt('DSH_MEMORY_TOPIC_CHAR_LIMIT', 12000)

/** Resolve the harness home exactly like @deepseek-ai/dsh-home-paths: $DSH_HOME (blank = unset) else ~/.dsh. */
function dshHome() {
  const env = process.env.DSH_HOME
  if (typeof env === 'string' && env.trim().length > 0) return env.trim()
  return join(homedir(), '.dsh')
}

/** Read a positive integer from the environment with a fallback. */
function readEnvInt(name, fallback) {
  const raw = process.env[name]
  if (raw === undefined) return fallback
  const parsed = Number.parseInt(raw, 10)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback
}

const memoriesDir = join(dshHome(), 'memories')
const topicsDir = join(memoriesDir, 'topics')

const FIXED_STORES = {
  memory: { file: 'MEMORY.md', limit: MEMORY_CHAR_LIMIT, label: 'MEMORY.md（agent 笔记）' },
  user: { file: 'USER.md', limit: USER_CHAR_LIMIT, label: 'USER.md（用户画像）' },
}

/** Allow only safe topic file names (no path separators / traversal). */
const TOPIC_NAME_RE = /^[A-Za-z0-9_-]{1,64}$/

/** Resolve a target string to a store descriptor; throws on invalid targets. */
function resolveStore(target) {
  if (target === 'memory' || target === 'user') return FIXED_STORES[target]
  if (typeof target === 'string' && target.startsWith('topic:')) {
    const name = target.slice('topic:'.length).trim()
    if (!TOPIC_NAME_RE.test(name)) {
      throw new Error(`memory: invalid topic name ${JSON.stringify(name)}; use letters/digits/_/- only`)
    }
    return { file: join('topics', `${name}.md`), limit: TOPIC_CHAR_LIMIT, label: `topics/${name}.md（主题）`, topic: name }
  }
  throw new Error(`memory: unknown target ${JSON.stringify(target)}; use 'memory', 'user', or 'topic:<name>'`)
}

/** List every topic file currently on disk: { name, chars, summary } sorted by name. */
function listTopics() {
  if (!existsSync(topicsDir)) return []
  const out = []
  let names = []
  try {
    names = readdirSync(topicsDir)
  } catch {
    return []
  }
  for (const name of names.filter((n) => n.endsWith('.md')).sort()) {
    const path = join(topicsDir, name)
    let text = ''
    try {
      text = readFileSync(path, 'utf8')
    } catch {
      continue
    }
    const first = text.split(/\n\s*§\s*\n/).map((s) => s.trim()).find((s) => s.length > 0) || ''
    out.push({ name, chars: text.length, summary: first.slice(0, 80) })
  }
  return out
}

/** Parse a memory file into trimmed non-empty entries. */
function readEntries(store) {
  const path = join(memoriesDir, store.file)
  if (!existsSync(path)) return []
  let raw
  try {
    raw = readFileSync(path, 'utf8')
  } catch {
    // Unreadable file must not break prompt assembly or tool calls.
    return []
  }
  return raw.split(/\n\s*§\s*\n/).map(entry => entry.trim()).filter(entry => entry.length > 0)
}

/** Persist entries, creating the directory on demand. */
function writeEntries(store, entries) {
  mkdirSync(memoriesDir, { recursive: true })
  if (store.topic) mkdirSync(topicsDir, { recursive: true })
  const path = join(memoriesDir, store.file)
  writeFileSync(path, entries.length > 0 ? entries.join('\n§\n') + '\n' : '', 'utf8')
}

/** Serialized entry size including the separators. */
function countChars(entries) {
  return entries.length > 0 ? entries.join('\n§\n').length + 1 : 0
}

/** Locate the single entry containing `needle`; ambiguous or missing matches throw. */
function findUnique(entries, needle) {
  const hits = []
  for (let index = 0; index < entries.length; index++) {
    if (entries[index].includes(needle)) hits.push(index)
  }
  if (hits.length === 0) {
    throw new Error(`memory: no entry contains ${JSON.stringify(needle)}`)
  }
  if (hits.length > 1) {
    throw new Error(`memory: ${hits.length} entries contain ${JSON.stringify(needle)}; use a more specific old_text`)
  }
  return hits[0]
}

/** A process-wide promise chain serializes all memory writes across sessions. */
let writeQueue = Promise.resolve()
function withLock(fn) {
  const run = writeQueue.then(fn, fn)
  writeQueue = run.catch(() => {})
  return run
}

/** Execute one memory operation under the write lock. */
function runAction(args) {
  const target = args.target === 'user' ? 'user' : (typeof args.target === 'string' && args.target.startsWith('topic:') ? args.target : 'memory')
  const store = resolveStore(target)
  const action = args.action
  const entries = readEntries(store)
  const usage = () => `${countChars(entries)}/${store.limit} chars`

  if (action === 'list') {
    return { success: true, message: `memory(${target}): ${entries.length} entries, ${usage()}`, usage: usage(), current_entries: entries }
  }

  if (action === 'add') {
    const text = typeof args.text === 'string' ? args.text.trim() : ''
    if (text.length === 0) throw new Error('memory add requires a non-empty `text`')
    const next = [...entries, text]
    const size = countChars(next)
    if (size > store.limit) {
      const preview = JSON.stringify(entries).slice(0, 2000)
      throw new Error(
        `memory(${target}) is at ${countChars(entries)}/${store.limit} chars; adding ${text.length} chars would exceed the limit. `
        + `Consolidate now: use replace to merge overlapping entries into shorter ones or remove stale entries, then retry this add. `
        + `Current entries: ${preview}`,
      )
    }
    writeEntries(store, next)
    return { success: true, message: `memory(${target}): added (${size}/${store.limit} chars, ${next.length} entries)`, usage: `${size}/${store.limit} chars`, current_entries: next }
  }

  if (action === 'replace') {
    const needle = typeof args.old_text === 'string' ? args.old_text : ''
    const newText = typeof args.new_text === 'string' ? args.new_text.trim() : ''
    if (needle.length === 0) throw new Error('memory replace requires `old_text`')
    if (newText.length === 0) throw new Error('memory replace requires a non-empty `new_text`')
    const index = findUnique(entries, needle)
    const next = [...entries]
    next[index] = newText
    writeEntries(store, next)
    return { success: true, message: `memory(${target}): replaced entry ${index + 1} (${countChars(next)}/${store.limit} chars)`, usage: `${countChars(next)}/${store.limit} chars`, current_entries: next }
  }

  if (action === 'remove') {
    const needle = typeof args.old_text === 'string' ? args.old_text : ''
    if (needle.length === 0) throw new Error('memory remove requires `old_text`')
    const index = findUnique(entries, needle)
    const next = [...entries]
    next.splice(index, 1)
    writeEntries(store, next)
    return { success: true, message: `memory(${target}): removed entry ${index + 1} (${next.length} entries left)`, usage: `${countChars(next)}/${store.limit} chars`, current_entries: next }
  }

  throw new Error(`memory: unknown action ${JSON.stringify(action)}`)
}

/** Render one store's file for the prompt, tolerating a missing or unreadable file. */
function readFileText(store) {
  const path = join(memoriesDir, store.file)
  if (!existsSync(path)) return ''
  try {
    return readFileSync(path, 'utf8')
  } catch {
    return ''
  }
}

/** Keep prompt-template braces out of injected content (strict {{variable}} interpolation would throw). */
function sanitize(text) {
  return text.replaceAll('{{', '{ {').replaceAll('}}', '} }')
}

/** Compose the injected memory section: guidance + resident stores + topic index. */
function buildSectionText() {
  const memory = readFileText(FIXED_STORES.memory).trim()
  const user = readFileText(FIXED_STORES.user).trim()
  const topics = listTopics()
  const lines = [
    '## 跨对话共享记忆（Shared cross-conversation memory）',
    `Persisted at ${memoriesDir} and injected into every conversation's system prompt. New conversations know what earlier conversations saved here.`,
    '',
    `### ${FIXED_STORES.memory.label}（上限 ${FIXED_STORES.memory.limit} 字符）`,
    memory.length > 0 ? memory : '（空）',
    '',
    `### ${FIXED_STORES.user.label}（上限 ${FIXED_STORES.user.limit} 字符）`,
    user.length > 0 ? user : '（空）',
  ]
  if (topics.length > 0) {
    lines.push('', '### 主题库 topics/（按需 read 加载，不常驻注入）')
    for (const t of topics) {
      lines.push(`- ${t.name}（${t.chars} 字符）：${t.summary}`)
    }
    lines.push('涉及上述主题时先用 read 工具加载对应文件；维护用 memory 工具 target=\'topic:<文件名>\'。')
  }
  lines.push(
    '',
    '维护规则（硬性，写入前自检）：',
    '- 用 memory 工具（add/replace/remove/list）维护；target 支持 memory / user / topic:<文件名>；本段落每次模型请求时重新读取，改完立即在下一个请求生效。',
    '- 只写三类：①用户的原则/偏好/决策方式/纠正；②工作数据（Base ID、账号、文档/wiki token、本地路径、联系人）；③环境与项目的持久事实。',
    '- 禁止写：一次性/临时内容（本次任务的操作过程、调试过程、中间产物、待办）、实现细节与操作方法（命令/配置/机制/打包安装步骤——细节进技能或项目文档）、易重新获取或与技能库重复的信息。',
    '- 自检："未来的某个无关对话还需要知道这个吗？" 拿不准就不写。',
    '- 条目保持精简；容量紧张时先合并/删除旧条目，不堆新条目。',
  )
  return sanitize(lines.join('\n'))
}

/** The memory tool definition (plain JSON schema, no harness imports needed). */
const memoryTool = {
  name: 'memory',
  description:
    'Maintain the shared cross-conversation memory. MEMORY.md (agent notes) and USER.md (user profile) are injected into the system prompt of EVERY conversation, so anything saved here is known to new conversations. '
    + 'Topic files (target \'topic:<name>\', e.g. topic:feishu) are on-demand stores: NOT resident-injected, load them with the read tool and maintain them here. '
    + 'Actions: add (append a new entry), replace (rewrite the one entry found by a unique old_text substring), remove (delete the one entry found by a unique old_text substring), list (show entries and usage). '
    + 'STRICT write rules — only save what a FUTURE UNRELATED conversation still needs: 1) the user\'s durable principles, preferences, decisions, corrections; 2) work data (Base IDs, accounts, doc/wiki tokens, local paths, contacts); 3) persistent environment/project facts. '
    + 'NEVER save: one-time or transient content (this task\'s steps, debugging process, intermediate artifacts, todos), implementation details or how-to operations (commands, config, mechanisms, packaging/install steps — those belong in skills or project docs), or anything easily rediscoverable or already covered by the skill catalog. '
    + 'Ask yourself: would a future unrelated conversation still need this? When in doubt, do not write. Keep entries compact; when the store is full, consolidate or remove old entries first instead of adding more. Prefer a classification prefix like [发现]/[决策]/[偏好]/[纠正].',
  parameters: {
    type: 'object',
    additionalProperties: false,
    properties: {
      action: {
        type: 'string',
        enum: ['add', 'replace', 'remove', 'list'],
        description: 'Operation to perform.',
      },
      target: {
        type: 'string',
        description: 'Which store: memory = agent notes (MEMORY.md), user = user profile (USER.md), or topic:<name> for an on-demand topic file (e.g. topic:feishu). Default: memory.',
      },
      text: {
        type: 'string',
        description: 'New entry text for action=add.',
      },
      old_text: {
        type: 'string',
        description: 'Unique substring identifying the single entry to change for action=replace/remove.',
      },
      new_text: {
        type: 'string',
        description: 'Replacement entry text for action=replace.',
      },
    },
    required: ['action'],
  },
  output: {
    schema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        success: { type: 'boolean' },
        message: { type: 'string', description: 'Human-readable outcome.' },
        usage: { type: 'string', description: 'Current char usage of the touched store.' },
        current_entries: { type: 'array', items: { type: 'string' }, description: 'Entries after the operation.' },
      },
      required: ['success', 'message'],
    },
    render(args, value) {
      return [{ type: 'text', text: value.message }]
    },
  },
  execute(args) {
    return withLock(() => runAction(args))
  },
  presentCall(args) {
    return { card: 'generic', title: 'Memory', kind: 'other', rawInput: args.action }
  },
}

/**
 * Serve the memory GUI's HTTP API. The persistent client plugin (package
 * `@local/dsh-memory-ui`, registered below) reads and writes the memory files
 * through these same-origin routes instead of session-scoped RPC, so the
 * button survives page reloads, new conversations, and server restarts.
 */
async function handleMemoryApi(req, res) {
  const json = (status, body) => {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify(body))
  }
  try {
    if (req.method === 'GET') {
      const topics = listTopics().map((t) => ({ ...t, content: readFileText({ file: join('topics', `${t.name}`) }) }))
      json(200, {
        dir: memoriesDir,
        memory: { content: readFileText(FIXED_STORES.memory), limit: FIXED_STORES.memory.limit },
        user: { content: readFileText(FIXED_STORES.user), limit: FIXED_STORES.user.limit },
        topics,
        topicLimit: TOPIC_CHAR_LIMIT,
      })
      return
    }
    if (req.method === 'POST') {
      let raw = ''
      for await (const chunk of req) raw += chunk
      let args
      try {
        args = JSON.parse(raw)
      } catch {
        json(400, { ok: false, error: 'invalid JSON body' })
        return
      }
      const target = args && args.target === 'user' ? 'user' : (args && typeof args.target === 'string' && args.target.startsWith('topic:') ? args.target : 'memory')
      const store = resolveStore(target)
      const content = typeof args.content === 'string' ? args.content : ''
      const limit = store.limit
      if (content.length > limit) {
        json(413, { ok: false, error: `memory(${target}) exceeds the ${limit}-char limit (${content.length} chars); consolidate entries first` })
        return
      }
      writeEntries(store, content.split(/\n\s*§\s*\n/).map((s) => s.trim()).filter((s) => s.length > 0))
      json(200, { ok: true })
      return
    }
    json(405, { ok: false, error: 'method not allowed' })
  } catch (error) {
    json(500, { ok: false, error: error instanceof Error ? error.message : String(error) })
  }
}

/** Register the global prompt section, the memory tool, and the GUI API routes. */
export function apply(ctx) {
  ctx.inject(['systemPrompt'], (scoped) => {
    try {
      scoped.systemPrompt.section({
        name: 'memory:shared',
        order: -50,
        text: () => buildSectionText(),
      })
    } catch {
      // Section already live from an earlier mount — identical content.
    }
  })
  try {
    ctx.tools.register(memoryTool)
  } catch {
    // Tool already registered from an earlier mount — identical definition.
  }
  const webServer = ctx.get('webServer')
  if (webServer !== undefined) {
    // Register the API route idempotently and never dispose it. webServer
    // routes live in a path-keyed shared table and the disposer deletes BY
    // PATH, so a remounted fiber's deferred disposal can delete the current
    // route while the new fiber survives (the memory tool and prompt section
    // are service-scoped and do not notice). The handler is module-stable, so
    // an already-live route keeps serving; duplicates are tolerated and the
    // route effectively lives for the whole process.
    try {
      webServer.register({
        kind: 'exact',
        path: '/api/shared-memory',
        handler: handleMemoryApi,
      })
    } catch {
      // Route already live from an earlier mount — keep serving it.
    }
  }
}
