// Claude Code hook 载荷解析（纯函数，无 IO）。
import { uslice } from '../text.js'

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
  // R5-M3：真实 StopFailure payload 把原因放在**顶层**（`error` / `error.message` /
  // `stop_reason` / `reason`），并没有 tool_input。旧代码只认 tool_input，于是
  // 「优先取 error.message」这条路径在真机上永远走不到。候选顺序写在 spec §5-d。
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
