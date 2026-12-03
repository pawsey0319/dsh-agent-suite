// Claude Code hook 载荷解析（纯函数，无 IO）。
import { stripControl, uslice } from '../text.js'

/** 摘要上限（spec §2.3：detail ≤240 Unicode 字符，选项摘要还要留出结尾提示的位置）。 */
const ASK_QUESTIONS_MAX = 2
const ASK_OPTIONS_MAX = 3
const ASK_SUMMARY_MAX = 200
/** result 行正文上限（spec §2.3 detail ≤240；F2 复审要求 240 与 desktopDetail 齐平）。 */
const RESULT_TEXT_MAX = 240

/** 把 hook 的 stdin JSON 解析成 {event, sessionId, toolName, detail, cwd}；解析不出来就是 null。 */
export function parseHookPayload(raw) {
  if (typeof raw !== 'string' || raw.trim() === '') return null
  let data
  try {
    data = JSON.parse(uslice(raw, 20000))
  } catch {
    return null
  }
  if (data === null || typeof data !== 'object') return null
  const toolInput = data.tool_input ?? data.toolInput ?? null
  const command = typeof toolInput === 'string'
    ? toolInput
    : toolInput !== null && typeof toolInput === 'object'
      ? (toolInput.command ?? toolInput.description ?? toolInput.question ?? toolInput.prompt ?? JSON.stringify(toolInput))
      : ''
  // R5-M3：真实 StopFailure 把原因放**顶层**（error/error.message/stop_reason/reason），没有
  // tool_input；只认 tool_input 的话「优先取 error.message」在真机永远走不到（spec §5-d）。
  const topLevelDetail = data.error?.message ?? data.error ?? data.stop_reason ?? data.reason
  return {
    event: uslice(String(data.hook_event_name ?? data.event ?? ''), 40),
    sessionId: uslice(String(data.session_id ?? data.sessionId ?? ''), 80),
    toolName: uslice(String(data.tool_name ?? data.toolName ?? ''), 80),
    detail: uslice(String(topLevelDetail ?? command ?? ''), 240),
    cwd: uslice(String(data.cwd ?? ''), 200),
  }
}

// 规范词表（t39 P0-2）：内置生产者直接产出 needs-input / needs-approval / done / failed / running。
// 旧词 question / approval 仍被 normalizeAdapterEvent 接受（给外部/声明式 adapter 的弃用映射）。
export const CLAUDE_EVENT_KIND = {
  PermissionRequest: 'needs-approval',
  Elicitation: 'needs-input',
  Stop: 'done',
  StopFailure: 'failed',
  Notification: 'done',
}

/**
 * Claude 桌面端 audit.jsonl 单行 → 语义事实（纯函数，无 IO）。
 *
 * 只做「这一行说了什么」，不做状态决策（决策在 agent-radar 的 applyDesktopRecord）：
 * ① 绝不看 subtype（真机上恒为 "success"，失败靠 is_error/terminal_reason）；
 * ② 缺失 is_error 时返回 null 而不是 false（不能把「没说」当成功）；
 * ③ 时间只认行内 ISO-8601，且必须带 Z 或显式偏移；
 * ④ R1：带上内层 session_id —— 桌面会话的 audit 行里它是 claude-code 的会话 id，
 *    hooks 事件带的也是这个 id，只有把它带出来别名合并才可能发生；
 * ⑤ R5：一切要展示的文本先过 stripControl（\u0000 / ESC 序列不得进 detail）；
 * ⑥ R14：AskUserQuestion 要把「问题 + 选项」折成一句摘要，不能再只留第一句问题。
 */
export function parseDesktopAuditRow(row) {
  if (row === null || typeof row !== 'object' || Array.isArray(row)) return null
  const iso = typeof row._audit_timestamp === 'string' ? row._audit_timestamp : typeof row.timestamp === 'string' ? row.timestamp : ''
  const parsed = /(Z|[+-]\d{2}:?\d{2})$/.test(iso) ? Date.parse(iso) : NaN
  const ts = Number.isFinite(parsed) ? parsed : null
  const type = uslice(String(row.type ?? ''), 40)
  const subtype = uslice(String(row.subtype ?? ''), 40)
  const isError = typeof row.is_error === 'boolean' ? row.is_error : null
  const base = {
    type,
    subtype,
    ts,
    isError,
    terminalReason: stripControl(uslice(String(row.terminal_reason ?? ''), 60)),
    toolName: stripControl(uslice(String(row.tool_name ?? ''), 80)),
    uuid: uslice(String(row.uuid ?? ''), 80),
    subTask: uslice(String(row.tool_use_id ?? row.parent_tool_use_id ?? ''), 80),
    // R1：内层 claude-code 会话 id。hooks 事件带的也是它，别名合并全靠这个字段。
    sessionId: uslice(String(row.session_id ?? ''), 80),
    // F2/R18：result 正文只在 row.result 里，不带出来 detail 恒为 null（真机 152 条 100% 有值）。
    resultText: stripControl(uslice(String(row.result ?? ''), RESULT_TEXT_MAX)),
  }
  if (type === 'result' || type === 'user') return base
  if (type === 'system' && subtype === 'status') return { ...base, status: uslice(String(row.status ?? ''), 40) }
  if (type === 'system' && subtype === 'thinking_tokens') return base
  if (type === 'system' && subtype === 'task_notification') {
    return { ...base, taskStatus: uslice(String(row.status ?? ''), 20), summary: stripControl(uslice(String(row.summary ?? ''), 200)) }
  }
  if (type === 'system' && subtype === 'permission_request') {
    return { ...base, question: askQuestionSummary(row.tool_input?.questions) }
  }
  return null
}

/**
 * AskUserQuestion 的请求摘要（spec §2.3：最多 2 个问题、每个最多 3 个选项、超出用 `…`）。
 *
 * 输出形如 `第一版的范围是什么？（测试版收尾 / 正式版一 / …）；要不要保留旧接口？（保留 / 删除）`。
 * 没有可读问题时返回空串，由调用方回落到「Claude 正在等待你的回答」。
 */
export function askQuestionSummary(questions) {
  if (!Array.isArray(questions)) return ''
  const parts = []
  for (const item of questions.slice(0, ASK_QUESTIONS_MAX)) {
    const question = stripControl(uslice(String(item?.question ?? ''), 120))
    if (question === '') continue
    const all = Array.isArray(item?.options) ? item.options : []
    const labels = all.slice(0, ASK_OPTIONS_MAX)
      .map((option) => stripControl(uslice(String(option?.label ?? ''), 40)))
      .filter((label) => label !== '')
    const more = all.length > ASK_OPTIONS_MAX
    const optionText = labels.length === 0 ? '' : `（${labels.join(' / ')}${more ? ' / …' : ''}）`
    parts.push(`${question}${optionText}`)
  }
  if (questions.length > ASK_QUESTIONS_MAX) parts.push('…')
  return uslice(parts.join('；'), ASK_SUMMARY_MAX)
}
