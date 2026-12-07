// 「这条会话是不是用户发起的」——用会话文件里的事实回答，不维护插件黑名单。
//
// DSH 把每条会话写成 `~/.dsh/sessions/<workspace-token>/<session-id>/session.v4.jsonl.zstd`：
// 第一帧是 header，之后每一帧是一段追加的 JSONL 记录（`user/message`、`turn/start`、
// `assistant/attempt` …）。同一条消息由谁塞进来写在 `data.source.kind` 上：
//   - 用户亲手输入 / 主动确认：`user`、`user-approval`、`skill-invocation`、`agent-teams-command`
//   - 宿主或插件注入：`time-context`、`dsh-ops:*`、`dsh-mnemon`、`agent-teams`、`agent-message`、
//     `runtime-context`、`compact-checkpoint` …
// 所以判据是「文件里有没有一条用户来源的消息」，而不是「id 像不像某个插件」，
// 也不是「投影里的 blank / lastPromptAt」——那两个都会误伤历史会话。
//
// 只读文件，不改任何东西；解析失败一律返回 null（未知），由调用方决定怎么兜底。

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { zstdDecompressSync } from 'node:zlib'

const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])

/** `data.source.kind` 里代表「用户自己动手」的那几个值。 */
export const USER_INPUT_SOURCES = Object.freeze([
  'user',
  'user-approval',
  'skill-invocation',
  'agent-teams-command',
])

const USER_INPUT_SOURCE_SET = new Set(USER_INPUT_SOURCES)

const DEFAULT_SESSION_FILE = 'session.v4.jsonl.zstd'
const DEFAULT_MAX_BYTES = 4 * 1024 * 1024
const INDEX_TTL_MS = 30_000
const RECHECK_MS = 60_000

function isUserMessage(record) {
  return record?.type === 'user/message'
}

function isUserRecord(record) {
  if (!isUserMessage(record)) return false
  const source = record.data?.source
  if (!source || typeof source !== 'object') return false
  return USER_INPUT_SOURCE_SET.has(String(source.kind ?? ''))
}

/**
 * 扫一个会话文件的所有 zstd 帧，返回解析出的记录（坏帧/截断帧跳过）。
 * 只读，不改文件。
 */
export function readSessionRecords(buffer) {
  const starts = []
  let cursor = 0
  while (cursor < buffer.length) {
    const at = buffer.indexOf(ZSTD_MAGIC, cursor)
    if (at === -1) break
    starts.push(at)
    cursor = at + 4
  }
  const records = []
  for (const start of starts) {
    let text
    try {
      text = zstdDecompressSync(buffer.subarray(start)).toString('utf8')
    } catch {
      continue // 帧被截断（读到一半）或不是真帧头，跳过
    }
    const lines = text.split('\n').filter(Boolean)
    if (lines.length === 0) continue
    let allJson = true
    const parsed = []
    for (const line of lines) {
      try {
        parsed.push(JSON.parse(line))
      } catch {
        allJson = false
        break
      }
    }
    if (!allJson) continue
    records.push(...parsed)
    if (records.length > 4000) break // 只为判来源，不必读全份
  }
  return records
}

/**
 * 判定一个会话文件属于哪一类。**只看文件内容**：
 *   'child'          header 有 `parentSession` ⇒ 它是某条会话派出去的子会话，不是用户任务
 *   'user'           有用户来源消息（`source.kind ∈ USER_INPUT_SOURCES`）
 *   'empty'          整份没有一条 `user/message` ⇒ 插件建壳派活
 *   'injected-only'  有 user/message 但全是注入来源 ⇒ 可能是老会话（旧版本不打 kind=user）
 *   'unknown'        读到的字节不足以判断
 * 判据顺序把 child 放在 user 之前：子会话里也可能有 `kind=user` 的注入文本
 * （mnemon 的 delegated review 就是这么写的），不能因此当成人开的会话。
 */
export function classifySessionBuffer(buffer, complete) {
  const records = readSessionRecords(buffer)
  if (records.length === 0) return 'unknown'
  const header = records.find((record) => record?.type === 'session')
  const parent = header?.parentSession ?? header?.parentSessionId
  if (parent !== undefined && parent !== null && parent !== '') return 'child'
  if (records.some(isUserRecord)) return 'user'
  const sawUserMessage = records.some(isUserMessage)
  if (!complete) return 'unknown'
  return sawUserMessage ? 'injected-only' : 'empty'
}

/** 读文件并分类（早退：一旦发现用户消息就不再看后面的帧）。 */
export function classifySessionFile(file, { maxBytes = DEFAULT_MAX_BYTES } = {}) {
  let size
  try {
    size = statSync(file).size
  } catch {
    return null
  }
  const cap = Math.min(size, maxBytes)
  let buffer
  try {
    const fd = readFileSync(file)
    buffer = fd.length > cap ? fd.subarray(0, cap) : fd
  } catch {
    return null
  }
  if (buffer.length === 0) return 'unknown'
  const complete = buffer.length >= size
  return classifySessionBuffer(buffer, complete)
}

/**
 * 建一个带缓存与索引的解析器。
 * - 第一次见到某个会话时读文件；结论缓存。
 * - 'user' 永不复核（用户说过话就不会变回没说）。
 * - 'programmatic' 在 RECHECK_MS 之后按 mtime 变化才复核，避免每轮轮询都读盘。
 */
export function createSessionOriginResolver(options = {}) {
  const root = options.sessionsRoot ?? join(homedir(), '.dsh', 'sessions')
  const log = typeof options.log === 'function' ? options.log : () => {}
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES
  const now = typeof options.now === 'function' ? options.now : Date.now
  const cache = new Map() // id -> { verdict, at, size, mtimeMs }
  const pending = new Set() // 正在后台读的 id，避免重复排队
  let index = null
  let indexAt = 0

  function buildIndex() {
    const next = new Map()
    let workspaces = []
    try {
      workspaces = readdirSync(root)
    } catch {
      index = next
      indexAt = now()
      return next
    }
    for (const workspace of workspaces) {
      const dir = join(root, workspace)
      let entries = []
      try {
        entries = readdirSync(dir)
      } catch {
        continue
      }
      for (const id of entries) {
        const file = join(dir, id, DEFAULT_SESSION_FILE)
        if (!existsSync(file)) continue
        if (!next.has(id)) next.set(id, file)
      }
    }
    index = next
    indexAt = now()
    return next
  }

  function lookup(id) {
    if (index === null || now() - indexAt > INDEX_TTL_MS) buildIndex()
    const hit = index?.get(id)
    if (hit) return hit
    buildIndex()
    return index?.get(id) ?? null
  }

  /**
   * 只读缓存，不做任何磁盘 IO——雷达每 1s 的构建路径必须保持这个性质
   * （第一版同步读 900KB 会话把一次构建拖到 4122ms，超预算 800ms 五倍）。
   */
  function verdict(id) {
    const key = String(id ?? '')
    if (!key) return null
    return cache.get(key)?.verdict ?? null
  }

  function schedule(id) {
    const key = String(id)
    if (pending.has(key)) return
    const cached = cache.get(key)
    if (cached && (cached.verdict === 'user' || cached.verdict === 'empty') && now() - cached.at < RECHECK_MS) return
    pending.add(key)
    setImmediate(async () => {
      try {
        const file = lookup(key)
        if (!file) {
          cache.set(key, { verdict: null, at: now(), size: -1, mtimeMs: 0 })
          return
        }
        let size = -1
        let mtimeMs = 0
        try {
          const stat = statSync(file)
          size = stat.size
          mtimeMs = stat.mtimeMs
        } catch {
          return
        }
        if (cached && cached.verdict === 'empty' && cached.size === size && cached.mtimeMs === mtimeMs) {
          cache.set(key, { ...cached, at: now() })
          return
        }
        const cap = Math.min(size, maxBytes)
        const buffer = await readFile(file)
        const slice = buffer.length > cap ? buffer.subarray(0, cap) : buffer
        const next = slice.length === 0 ? 'unknown' : classifySessionBuffer(slice, slice.length >= size)
        cache.set(key, { verdict: next, at: now(), size, mtimeMs })
        if (next === 'empty' || next === 'user' || next === 'injected-only') {
          log(`session origin id=${key} verdict=${next} bytes=${size}`)
        }
      } catch (error) {
        log(`session origin failed id=${key} ${error?.message ?? error}`)
      } finally {
        pending.delete(key)
      }
    })
  }

  /** 给一批会话 id 排后台判定；同一 id 在途/刚判过就跳过。 */
  function warm(ids) {
    for (const id of ids ?? []) schedule(id)
  }

  return {
    verdict,
    warm,
    /** 测试用：同步判定一次（会阻塞，别在轮询路径里用） */
    probe(id) {
      const file = lookup(String(id))
      return file === null ? null : classifySessionFile(file, { maxBytes })
    },
    /** 测试用：清空缓存与索引 */
    reset() {
      cache.clear()
      pending.clear()
      index = null
      indexAt = 0
    },
  }
}
