// WorkBuddy audit-log 解析（纯函数，无 IO）。
//
// 只读 `~/.workbuddy/audit-log/YYYY-MM-DD.jsonl`：那里只有安全决策事件，没有会话生命周期事件。
import { uslice, redactSecrets } from '../text.js'

/** 安全决策里「需要人处理」的 decision 取值（真机观测到 allowed/info/approved，
 *  denied/needs-approval/blocked 来自 WorkBuddy 的拒绝/待批/拦截分支）。 */
const WORKBUDDY_PENDING_DECISIONS = new Set(['denied', 'needs-approval', 'blocked', 'ask-matched'])
/** 落定只认这三种证据（decision 为 info / pending / 缺失都**不是**落定证据，见 spec §6.3 W-8）。 */
const WORKBUDDY_SETTLED_SUFFIXES = ['.approved', '.allow-listed', '.sandbox-executed']
const WORKBUDDY_PENDING_SUFFIXES = ['.needs-approval', '.denied', '.blocked', '.ask-matched']

/**
 * 从一条 audit-log 记录判定它是不是「等人处理」的安全决策。
 *
 * 修正 R-1（spec §6.3）：**先看 eventType 尾段，再看 decision**。旧实现先查 decision 是否
 * 属于 settled 集合（allowed、approved、info），于是真机里 decision=`info` 的
 * `file-safety.needs-approval` 行被当成已落定，真实待批永远不出条目（W-6/W-8 实测）。
 *
 * 返回 `{pending, reason}`：
 *   - 非安全类 category → `{pending:false, reason:'unknown-type'}`
 *   - eventType 以 .needs-approval/.denied/.blocked/.ask-matched 结尾 → 待批，reason 取尾段
 *   - decision ∈ {denied, needs-approval, blocked, ask-matched} → 待批，reason 取 decision
 *   - 其余 → `{pending:false, reason:'settled'}`
 */
export function workbuddyVerdict(record) {
  if (record === null || typeof record !== 'object') return { pending: false, reason: 'unknown-type' }
  const eventType = String(record.eventType ?? '')
  const category = String(record.category ?? (eventType.includes('.') ? eventType.slice(0, eventType.indexOf('.')) : eventType))
  const decision = String(record.decision ?? '')
  if (category !== 'command-safety' && category !== 'file-safety') return { pending: false, reason: 'unknown-type' }
  const pendingSuffix = WORKBUDDY_PENDING_SUFFIXES.find((suffix) => eventType.endsWith(suffix))
  if (pendingSuffix !== undefined) return { pending: true, reason: pendingSuffix.slice(1) }
  if (WORKBUDDY_PENDING_DECISIONS.has(decision)) return { pending: true, reason: decision }
  return { pending: false, reason: 'settled' }
}

/** 这条记录是否「已经落定」（用于撤回同 toolCallId 的待批条目）。 */
export function workbuddySettled(record) {
  if (record === null || typeof record !== 'object') return false
  const eventType = String(record.eventType ?? '')
  const decision = String(record.decision ?? '')
  if (decision === 'allowed' || decision === 'approved') return true
  return WORKBUDDY_SETTLED_SUFFIXES.some((suffix) => eventType.endsWith(suffix))
}

/** 待批条目的一行人话：命令预览 → 文件路径 → 命中规则，都脱敏截 300。 */
export function workbuddyPreview(record) {
  const preview = String(record?.commandPreview ?? '').trim()
  if (preview !== '') return uslice(redactSecrets(preview), 300)
  const paths = record?.messageParams?.paths ?? record?.messageParams?.path ?? ''
  const text = Array.isArray(paths) ? paths.join(', ') : String(paths)
  if (text !== '') return uslice(redactSecrets(text), 300)
  const rule = String(record?.messageParams?.matchedRule ?? '')
  return rule === '' ? '' : uslice(redactSecrets(rule), 300)
}

/** 数据源条的固定说明（spec W-5，逐字）：must not claim a done state. */
export const WORKBUDDY_NOTE = '只读 audit-log：只有安全决策事件，没有会话生命周期事件，因此不提供完成态'
