// 统一事件模型：词表、归一化（13 字段 + completeness）、HUD 条目映射。
// 函数体从 DSH 插件的实现（HEAD 7ad775b）逐字搬出，只做 §1.2 允许的变换：
// 模块级状态改成闭包变量（createNormalizer）、log( 改 deps.log(、ts 兜底改 deps.now()。
import { uslice, redactSecrets, humanText } from './text.js'

// ── 事件词表（t39 / P0-2）────────────────────────────────────────────────
// 规格 §1.2：提醒态只有四类 needs-input | needs-approval | done | failed，另外允许
// running 作为**非提醒态**（只表达「在跑」，不进红/黄呼吸、不算未读）。
// 旧词 question / approval 仍被接受，但会映射到新词并**记一条弃用日志**（不再静默拒绝）。
export const ADAPTER_CANON_KINDS = new Set(['needs-input', 'needs-approval', 'done', 'failed', 'running'])
export const ADAPTER_LEGACY_KINDS = new Map([['question', 'needs-input'], ['approval', 'needs-approval']])

/** 胶囊与数据源条共用的降级口径：哪些 kind 存在 partial 数据（spec §3.2）。
 *  内部按规范词表统计，对外仍回 HUD 认识的 `question` / `approval`（展示层词表没变）。 */
export const ADAPTER_KIND_TO_HUD = { 'needs-input': 'question', 'needs-approval': 'approval' }

/**
 * 归一化器的工厂：把一个实例的易变状态（旧词去重集合、未知 kind 集合、拒收记账）注入进来，
 * 因此同一进程里可以有多个互不干扰的 core 实例（插件一个、守护进程一个）。
 */
export function createNormalizer({ log, noteAdapterReject, legacySeen, unknownKinds, now }) {
  const deps = { log, now }
  function normalizeAdapterEvent(descriptor, raw, options) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    noteAdapterReject(descriptor, 'not-object', raw)
    return null
  }
  const rawKind = String(raw.kind ?? '')
  let kind = rawKind
  if (ADAPTER_LEGACY_KINDS.has(rawKind)) {
    kind = ADAPTER_LEGACY_KINDS.get(rawKind)
    const legacyKey = `${descriptor === null || descriptor === undefined ? '-' : descriptor.id}:${rawKind}`
    if (!legacySeen.has(legacyKey)) {
      legacySeen.add(legacyKey)
      deps.log(`adapter kind deprecated agent=${descriptor === null || descriptor === undefined ? '-' : descriptor.id} from=${rawKind} to=${kind}`)
    }
  }
  if (!ADAPTER_CANON_KINDS.has(kind)) {
    if (!unknownKinds.has(rawKind) && unknownKinds.size < 10) {
      unknownKinds.add(rawKind)
      deps.log(`adapter kind unknown value=${uslice(rawKind, 32)}`)
    }
    noteAdapterReject(descriptor, 'kind-unknown', raw)
    return null
  }
  const rawTitle = typeof raw.title === 'string' ? raw.title.trim() : ''
  if (rawTitle === '') {
    noteAdapterReject(descriptor, 'title-missing', raw)
    return null
  }
  const sessionRef = typeof raw.sessionRef === 'string' ? raw.sessionRef.trim() : ''
  if (sessionRef === '') {
    noteAdapterReject(descriptor, 'session-missing', raw)
    return null
  }
  // t43 / M1：hook 入口与 poll 入口共用这一个校验函数，但**契约要求不同**：
  // poll 是适配器自己的观测，允许回落到声明值；hook 是外部进程递进来的事实，
  // 必须自带 completeness，否则就是幽灵行（宿主里根本没有这条待办）。
  const declaredCompleteness = descriptor === null || descriptor === undefined ? undefined : descriptor.completeness
  const explicitCompleteness = raw.completeness === 'partial' || raw.completeness === 'full' ? raw.completeness : null
  const requireExplicit = options !== null && options !== undefined && options.requireExplicitCompleteness === true
  const completeness = explicitCompleteness !== null
    ? explicitCompleteness
    : (requireExplicit ? null : (declaredCompleteness === 'partial' || declaredCompleteness === 'full' ? declaredCompleteness : null))
  if (completeness === null) {
    noteAdapterReject(descriptor, 'completeness-missing', raw)
    return null
  }
  const agent = descriptor === null || descriptor === undefined ? String(raw.agent ?? 'unknown') : descriptor.id
  const ts = Number.isFinite(raw.ts) ? Number(raw.ts) : deps.now()
  // dedupeKey 缺省不再带 agent 前缀：item.id 已经是 `<agent>#<dedupeKey>`，
  // 再拼一次会得到 `claude:claude:…` 这种重复前缀（t39 P0-1）。
  const agentPrefix = `${agent}:`
  let dedupeKey = typeof raw.dedupeKey === 'string' && raw.dedupeKey !== ''
    ? uslice(redactSecrets(raw.dedupeKey), 160)
    : `${kind}:${sessionRef}:${Math.round(ts / 1000)}`
  // 生产者常把 agent 名拼进 dedupeKey；item.id 是 `<agent>#<dedupeKey>`，再留一次就成
  // `codex#codex:…` 的重复前缀（t39 P0-1 明确点名这条）。这里削掉一次。
  if (dedupeKey.startsWith(agentPrefix)) dedupeKey = dedupeKey.slice(agentPrefix.length)
  const detail = typeof raw.detail === 'string' && raw.detail.trim() !== ''
    ? uslice(redactSecrets(raw.detail), 600)
    : null
  return {
    agent,
    kind,
    eventKind: kind,
    title: uslice(redactSecrets(rawTitle), 160),
    // detail 可选；没有就保持 null，让 HUD 不画空占位（t39 P0-4）。
    detail,
    sessionRef: uslice(sessionRef, 120),
    ts,
    dedupeKey,
    options: Array.isArray(raw.options) ? raw.options.slice(0, 8).map((option) => redactSecrets(String(option))) : undefined,
    // R3-H1：声明式 adapter 若自己带回了回执通道（answerRequest/answerToken/approvalId），
    // 必须原样带到 item 上——否则折叠成一个桶后，桶里那些待办就再也点不动了。
    answerRequest: typeof raw.answerRequest === 'string' && raw.answerRequest !== '' ? uslice(raw.answerRequest, 80) : undefined,
    answerToken: typeof raw.answerToken === 'string' && raw.answerToken !== '' ? uslice(raw.answerToken, 80) : undefined,
    approvalId: typeof raw.approvalId === 'string' && raw.approvalId !== '' ? uslice(raw.approvalId, 120) : undefined,
    // t52：DuMate 的 question ID（que_…）——HUD 用它做「复制问题 ID」与排障关联。
    questionRef: typeof raw.questionRef === 'string' && raw.questionRef !== '' ? uslice(raw.questionRef, 80) : undefined,
    // 别家若给出了对应的 DSH 会话（例如从 DSH 派出去的任务），点击优先跳 DSH。
    dshSession: typeof raw.dshSession === 'string' && raw.dshSession !== '' ? uslice(raw.dshSession, 120) : undefined,
    // t53：降级/终止原因（task-complete / task-failed / aborted / process-exited / stale-no-progress）。
    // 它决定了行文案与日志，不能让所有失败都写成同一个 `adapter-failed`。
    reason: typeof raw.reason === 'string' && raw.reason !== '' ? uslice(raw.reason, 40) : undefined,
    // R7：展示名必须在归一化这一步就活下来。之前它只活在 adapter 的原始事件里，
    // 归一化后丢掉，导致 question/done/running 三态在 feed 里退化成裸 agent 名。
    agentLabel: typeof raw.agentLabel === 'string' && raw.agentLabel !== '' ? uslice(raw.agentLabel, 40) : undefined,
    completeness,
    toastOnly: raw.toastOnly === true,
  }
}
  return normalizeAdapterEvent
}

/** 缺省实例：仅供模块级独立导出的 `normalizeAdapterEvent` 使用（宿主必须用自己 createRadarCore 的实例）。 */
const defaultNormalizer = createNormalizer({
  log: (line) => console.error(line),
  noteAdapterReject: () => {},
  legacySeen: new Set(),
  unknownKinds: new Set(),
  now: () => Date.now(),
})

/** 独立导出的归一化器：绑定在缺省实例上（§1.2）。 */
export function normalizeAdapterEvent(descriptor, raw, options) {
  return defaultNormalizer(descriptor, raw, options)
}

/** 归一化事件 → HUD 条目（纯函数，无状态）。 */
export function adapterItem(event) {
  // item.id 用 `#` 连接：规范事件里 dedupeKey 已不含 agent 前缀，这里再拼 agent 才是全局唯一，
  // 也不会出现 `agent:agent:` 的重复前缀（t39 P0-1）。
  const id = `${event.agent}#${event.dedupeKey}`
  const base = {
    id,
    agent: event.agent,
    source: event.agent,
    // 规范词表随行下发（HUD 仍用 kind/status 的展示口径，两者不冲突）。
    eventKind: event.eventKind,
    completeness: event.completeness,
    // 别家的会话不能按 DSH 的 sessionId 跳转：HUD 据此把「跳到会话」换成「看详情」。
    jumpable: false,
    sessionRef: event.sessionRef,
    // t52：点击时要用它「复制问题 ID」；没有就是 undefined（不画空占位）。
    questionRef: event.questionRef,
    // R7：展示名跟着行一起走。之前只有 needs-approval 分支给，question/done/running 三态
    // 在 feed 里会退化成裸 agent 名（`claude`），桌面端行因此看不出「这是 Claude 桌面端」。
    agentLabel: String(event.agentLabel ?? event.agent ?? ''),
    // t53：终态原因（task-complete / task-failed / aborted / process-exited / stale-no-progress）。
    // done 行也要带——「这条为什么算完成」同样需要可复盘。
    reason: event.reason,
    dshSession: event.dshSession,
    updatedAt: event.ts,
  }
  if (event.kind === 'needs-input') {
    return {
      ...base,
      kind: 'question',
      status: 'needs-answer',
      title: event.title,
      detail: event.detail,
      // 有回执通道才「就地可答」；没有就只能是「回原工具里答」。
      answerRequest: event.answerRequest,
      answerToken: event.answerToken,
      // 有回执通道才「就地可答」；没有就只能是「回原工具里答」（与 DSH 插件同形）。
      answerChannel: typeof event.answerRequest === 'string' && event.answerRequest !== '' ? 'inline' : 'jump',
      dedupKey: `${id}#needs-input`,
      questions: event.options === undefined
        ? undefined
        : [{ id: event.dedupeKey, question: event.title, options: event.options }],
    }
  }
  if (event.kind === 'needs-approval') {
    return {
      ...base,
      kind: 'approval',
      status: 'needs-approval',
      title: event.title,
      detail: event.detail,
      answerRequest: event.answerRequest,
      answerToken: event.answerToken,
      approvalId: event.approvalId,
      // 除 DSH 桥审批外，adapter 的「等批准」都是**只读**的（WorkBuddy 只写审计日志，
      // 没有可回执的审批对象）。HUD 据此不画批准/拒绝，只画「回 <Agent> 里处理」，
      // 否则用户点批准必然落到「没拿到回执通道」。
      decideChannel: typeof event.approvalId === 'string' && event.approvalId !== '' ? 'host' : 'jump',
      dedupKey: `${id}#needs-approval`,
    }
  }
  if (event.kind === 'failed') {
    // F9：字段统一。adapter 事件只有 `detail`；feed 里失败行历史上用 `error`（HUD 的失败页读它），
    // 所以这里同时给两份：`detail` 是规范字段，`error` 是给 HUD 的兼容别名，不是第二套语义。
    // F9 + R3-H2：detail 是规范字段、error 是给 HUD 的兼容别名；两者都必须是**人话**。
    const readable = humanText(event.detail)
    return { ...base, kind: 'run', status: 'failed', title: event.title, detail: readable, error: readable, reason: event.reason ?? 'adapter-failed', dedupKey: `${id}#failed` }
  }
  if (event.kind === 'done') {
    // done 的 dedupKey 必须与 HUD 的 doneKey 同形：`<id>#<finishedAt 毫秒>`（HUD 用它判「这条提醒过没」）。
    return { ...base, kind: 'session', status: 'done', title: event.title, detail: event.detail, finishedAt: event.ts, dedupKey: `${id}#${Math.round(event.ts)}` }
  }
  return { ...base, kind: 'session', status: 'running', title: event.title, dedupKey: `${id}#running` }
}
