// Codex rollout-jsonl 解析（纯函数，无 IO）：注意本文件只吃「行数组」，不吃路径。
import { uslice, eventTimeMs } from '../text.js'

/** §5.3 的六种终态（按出现的最后一条为准）。值为该终态归一化后的 kind。 */
export const CODEX_TERMINAL_TYPES = new Map([
  ['task_complete', 'done'],
  ['turn_complete', 'done'],
  ['turn_aborted', 'failed'],
  ['turn_canceled', 'failed'],
  ['turn_cancelled', 'failed'],
  ['interrupted', 'failed'],
  ['error', 'failed'],
  ['shutdown_complete', 'failed'],
  ['task_failed', 'failed'],
])

/** 归一到 §5.3 表里的六个规范名（历史别名折回 turn_aborted）。 */
const CODEX_CANON_TYPE = new Map([
  ['turn_canceled', 'turn_aborted'],
  ['turn_cancelled', 'turn_aborted'],
  ['interrupted', 'turn_aborted'],
])

const CODEX_REASON = {
  task_complete: 'task-complete',
  turn_complete: 'task-complete',
  error: 'error',
  shutdown_complete: 'shutdown',
  task_failed: 'task-failed',
}

/**
 * 解析一个 rollout 的行数组（spec §5.3）。
 *
 * 返回 `{threadId, cwd, prompt, started, terminal}`：
 *   - `threadId`：session_meta 的 id/session_id
 *   - `started`：最后一个 task_started / turn_started `{ts, turn}`，没有就 null
 *   - `terminal`：最后一个终态 `{type, kind, reason, ts, turn, text}`，没有就 null
 *   - `prompt`：该 rollout 里第一条**真人** user 输入（跳过 environment_context 之类注入），截 40
 */
export function parseRolloutLines(lines) {
  const list = Array.isArray(lines)
    ? lines.filter((line) => typeof line === 'string' && line.trim() !== '')
    : []
  const tail = list.slice(-40)
  let threadId = ''
  let delegated = false
  let cwd = ''
  let started = null
  let terminal = null
  let prompt = ''

  // 第一遍：threadId（session_meta 可能在很前面，tail 看不到）+ 第一条真人提问。
  for (const line of list) {
    let record
    try {
      record = JSON.parse(line)
    } catch {
      continue
    }
    if (String(record.type ?? '') === 'session_meta') {
      const meta = record.payload ?? {}
      const candidate = String(meta.id ?? meta.session_id ?? '')
      if (threadId === '' && candidate !== '') threadId = candidate
      const source = meta.source
      delegated ||= source === 'subagent' || (source !== null && typeof source === 'object' && Object.hasOwn(source, 'subagent'))
    }
    if (prompt !== '') continue
    if (String(record.type ?? '') !== 'response_item') continue
    const item = record.payload ?? {}
    if (String(item.type ?? '') !== 'message' || String(item.role ?? '') !== 'user') continue
    const parts = Array.isArray(item.content) ? item.content : []
    const body = parts
      .filter((part) => part !== null && typeof part === 'object' && typeof part.text === 'string')
      .map((part) => String(part.text))
      .join('\n')
      .trim()
    if (body === '') continue
    // 注入块：`<environment_context>` / `<skills_instructions>` 之类，不是用户的问题。
    if (body.startsWith('<') && body.indexOf('>') > 0) continue
    prompt = uslice(body.replace(/\s+/g, ' ').trim(), 40)
  }

  // 第二遍：只看尾巴 40 行里的轮次状态（t53/t55 的判定口径，逐字沿用）。
  for (const line of tail) {
    let record
    try {
      record = JSON.parse(line)
    } catch {
      continue
    }
    const type = String(record.type ?? '')
    const payload = record.payload ?? {}
    if (type === 'turn_context' && typeof payload.cwd === 'string') cwd = payload.cwd
    // 终态可能出现在顶层 type（error / task_failed / shutdown_complete），
    // 也可能在 event_msg 的 payload.type 里（task_complete / turn_aborted / …）。
    const candidates = type === 'event_msg' ? [String(payload.type ?? '')] : [type, String(payload.type ?? '')]
    for (const candidate of candidates) {
      if (!CODEX_TERMINAL_TYPES.has(candidate)) continue
      const canonType = CODEX_CANON_TYPE.get(candidate) ?? candidate
      const kind = CODEX_TERMINAL_TYPES.get(candidate)
      // shutdown_complete 只有「有未结束轮次」时才算失败终态（spec §5.3 第 5 行）。
      if (canonType === 'shutdown_complete' && started === null) continue
      const reason = canonType === 'turn_aborted'
        ? `aborted:${String(payload.reason ?? payload.message ?? 'interrupted')}`
        : (CODEX_REASON[canonType] ?? canonType)
      terminal = {
        type: canonType,
        kind,
        reason,
        ts: eventTimeMs(payload.completed_at_ms, payload.completed_at, Date.parse(record.timestamp) || Date.now()),
        turn: String(payload.turn_id ?? ''),
        text: typeof payload.last_agent_message === 'string' ? payload.last_agent_message : '',
      }
    }
    if (type !== 'event_msg') continue
    const inner = String(payload.type ?? '')
    if (inner === 'task_started' || inner === 'turn_started') {
      started = {
        ts: eventTimeMs(payload.started_at_ms, payload.started_at, Date.now()),
        turn: String(payload.turn_id ?? ''),
      }
    }
  }
  return { threadId, delegated, cwd, prompt, started, terminal }
}
