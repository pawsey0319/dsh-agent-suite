// Claude 桌面端（Cowork）只读通道（spec §1–§3）：只读 audit.jsonl，不碰 ~/.claude、不依赖 hooks。
// 状态机放 core 是因为有两个消费者（独立版守护进程 + 只带 core 的插件 bundle），两份实现必然漂移。
import { existsSync, readdirSync, statSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'

import { parseDesktopAuditRow } from './parsers/claude.js'
import { createTailer } from './tail.js'
import { stripControl, uslice } from './text.js'

// 目录可被环境变量顶替：守卫/单测必须能在**没有真实桌面会话**的机器上跑，
// 否则用户本人今天的一条真实 failed 行会混进夹具，把用例判红（2026-12-07 R3-M2 现场）。
export const DESKTOP_ROOT = process.env.DSH_TASK_RADAR_CLAUDE_DESKTOP_DIR || join(homedir(), 'Library', 'Application Support', 'Claude-3p', 'local-agent-mode-sessions')
const DESKTOP_SEEN_LIMIT = 400
const DESKTOP_SCAN_MS = 5 * 1000
// 必须能被宿主读到（descriptor.staleWindowMs），否则通用 10 分钟兜底会抢跑（F1/R16）。
export const DESKTOP_STALE_RUNNING_MS = 30 * 60 * 1000
const DESKTOP_TERMINAL_KEEP_MS = 24 * 60 * 60 * 1000
const DESKTOP_APP_EXIT_MS = 10 * 1000
const DESKTOP_GONE_MS = 10 * 1000
// R2 / spec §3.6：刚起来的头 15 秒退出判断不可靠（pgrep 与 audit 都还没热）。
const DESKTOP_STARTUP_GRACE_MS = 15 * 1000
// R2 / spec §3.5：文件重建后给 30 秒长出有效状态，再决定要不要判失败。
const DESKTOP_REBUILD_GRACE_MS = 30 * 1000
// R9 / spec §1.3：每文件每轮 ≤1 MiB；单行上限 16 MiB，超长整行丢弃并计入 counters.oversize。
const DESKTOP_READ_BYTES = 1024 * 1024
const DESKTOP_LINE_MAX_BYTES = 16 * 1024 * 1024
// F3：别名未确认时残留 hook 行的登记上限，防止指向别的机器时无限增长。
const ORPHAN_LIMIT = 200
// N9：等待态按 spec §3.7 / A9 要活 24 小时（用户开着「待批准」去吃个饭不该消失）。
// 必须能被宿主读到（descriptor.eventTtlMs），与 staleWindowMs 同一套约定：声明了就按它算。
export const DESKTOP_EVENT_TTL_MS = 24 * 60 * 60 * 1000
/**
 * N12：非终态的最大可见寿命（spec §3.7 / A9 的 24 小时口径）。
 * 与 DESKTOP_EVENT_TTL_MS 的区别：那个是「多久没动静算过期」，续发能续命；
 * 这个是「从第一次露面算起最多活多久」，续发不续命——常驻进程里否则会活到 ≈2×24h。
 */
export const DESKTOP_MAX_VISIBLE_MS = 24 * 60 * 60 * 1000
// R15：没变就不重复下发，但每 20 分钟续一次防淘汰——续发时 ts 取最后观察时刻（见 emit 里 N9 那段），
// 否则续发出来的还是旧时间戳，入库当场被删。须小于 staleWindowMs(30m) 留余量。
const DESKTOP_REFRESH_MS = 20 * 60 * 1000
// spec §2.3：detail ≤240 Unicode 字符。
const DESKTOP_DETAIL_MAX = 240
/** 桌面行统一的人话标签（R7 / spec §2.1）：插件与独立版两侧都必须叫这个。 */
export const DESKTOP_AGENT_LABEL = 'Claude 桌面端'
/** 推断失败的四类原因（R3 / spec §3.4–§3.7）：前缀固定，验收按前缀判。 */
export const DESKTOP_INFERRED_REASONS = Object.freeze({
  appExited: 'inferred-app-exited',
  staleRunning: 'inferred-stale-running',
  sourceGone: 'inferred-source-gone',
  rebuildTimeout: 'inferred-rebuild-timeout',
  turnTimeout: 'inferred-turn-timeout',
})

/** detail 统一收口：先清洗控制字符，再按 240 字符截断（spec §2.3）。 */
function desktopDetail(text) {
  const clean = stripControl(String(text ?? ''))
  return clean === '' ? undefined : uslice(clean, DESKTOP_DETAIL_MAX)
}

/** 桌面 audit 候选文件：只认 <account>/00000000/<session>/audit.jsonl 三层，跳过符号链接。 */
export function scanDesktopAudits(root = DESKTOP_ROOT) {
  const out = []
  const dirs = (dir) => {
    try {
      return readdirSync(dir, { withFileTypes: true }).filter((item) => item.isDirectory() && !item.isSymbolicLink())
    } catch {
      return [] // 根不存在 = 没有可发现的桌面会话，不是故障（spec §1.1）
    }
  }
  for (const account of dirs(root)) {
    const bucket = join(root, account.name, '00000000')
    for (const session of dirs(bucket)) {
      const file = join(bucket, session.name, 'audit.jsonl')
      try {
        if (statSync(file).isFile()) out.push({ account: account.name, session: session.name, file })
      } catch {
        // 目录里没有 audit.jsonl 的会话不算候选
      }
    }
  }
  return out.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0))
}

/** 一行语义事实 → 会话投影；null = 这一行不改变状态（spec §2.4 行内优先级）。 */
function applyDesktopRecord(state, f) {
  if (f === null) return null
  const hit = (kind, title, detail, terminal, reason) => ({ kind, title, detail: desktopDetail(detail), ts: f.ts, terminal, reason })
  if (f.subtype === 'task_notification' && f.taskStatus === 'failed') {
    // 带子任务标识且父会话已有终态时，不能拿子任务失败改写父会话（spec §2.4）。
    if (f.subTask !== '' && state.terminal !== null) return null
    // R14：失败要有「为什么」，不能只有标题。
    return hit('failed', 'Claude 任务失败', f.summary !== '' ? f.summary : '任务报告失败', true, 'task-failed')
  }
  if (f.type === 'result') {
    // 只看 is_error：真机上 subtype 恒为 "success"（spec §3.1）。
    if (f.isError === true) {
      const why = f.resultText !== '' ? f.resultText : f.terminalReason !== '' ? f.terminalReason : '任务报告失败'
      return hit('failed', 'Claude 任务失败', why, true, 'task-failed')
    }
    if (f.isError === false) {
      // R14：done 的 detail 不能是 0 长度，没有结果正文就用兜底文案。
      return hit('done', 'Claude 任务完成', f.resultText !== '' ? f.resultText : '任务已完成', true)
    }
    return null // 没说 ≠ 成功
  }
  if (f.subtype === 'permission_request') {
    if (f.toolName === 'AskUserQuestion') {
      // R14：问题 + 选项摘要 + 固定收尾提示（spec §2.2）。
      const body = f.question !== '' ? f.question : 'Claude 正在等待你的回答'
      return hit('needs-input', 'Claude 等待回答', `${body} · 请回 Claude 回答`, false)
    }
    const tool = f.toolName !== '' ? f.toolName : ''
    // permission_request 行没有 summary（那是 task_notification 的字段），这里只认字符串。
    const summary = typeof f.summary === 'string' ? f.summary : ''
    // F7：缺 tool_name 时不能拼出「工具请求：工具请求」——tool 空就整段省略。
    const body = summary !== ''
      ? (tool !== '' ? `${tool}：${summary}` : `工具请求：${summary}`)
      : (tool !== '' ? `工具请求：${tool}` : '工具请求')
    return hit('needs-approval', 'Claude 等待批准', `${body} · 请回 Claude 批准或拒绝`, false)
  }
  if (f.subtype === 'thinking_tokens' || (f.subtype === 'status' && f.status === 'requesting')) {
    // 终态之后不回退成 running，除非那是更早的行（后到覆盖先到）。
    if (state.terminal !== null && f.ts !== null && state.ts !== null && f.ts < state.ts) return null
    // R14：running 也要说清楚在干什么。
    return hit('running', 'Claude 正在执行', f.subtype === 'thinking_tokens' ? '正在思考' : '正在请求模型', false)
  }
  return null
}

/** Claude 桌面端主进程在跑吗：只认主可执行文件，不认 Helper / CLI（spec §3.6）。 */
export function checkClaudeProcess(run = execFileSync) {
  try {
    // 不给 encoding 时 execFileSync 回 Buffer，`.trim` 会抛 TypeError → 探测永远「未知」。
    return String(run('/usr/bin/pgrep', ['-f', '^/Applications/Claude[.]app/Contents/MacOS/'], { encoding: 'utf8' })).trim() !== ''
  } catch (error) {
    return error?.status === 1 ? false : null // 1=没匹配；其它=命令本身失败，不能当退出
  }
}


export function createDesktopSessions({ root = DESKTOP_ROOT, now = Date.now, log, run } = {}) {
  const tailer = createTailer()
  const sessions = new Map()
  const pending = new Map() // 会话 → 未写完的半行（spec §1.3）
  // R1：内层 claude-code session_id → 桌面主键；认了它，同一任务的两条来源才能收敛成一行。
  const aliases = new Map()
  // F3/R1：hook 先到、audit 后到时那行按内层 id 建的；记下它占的 dedupeKey，别名一确认就精确撤回。
  const orphanHooks = new Map()
  // 目录全扫 5s 一次、已知文件增量 1s 一次（spec §1.4）：每轮都 readdir 纯属浪费。
  let scannedAt = 0
  let scanned = []
  const startedAt = now()
  const counters = { badJson: 0, oversize: 0, known: 0 }
  /** 主键：claude:desktop:<account>:<session>（spec §1.6；inode 变化不改主键）。 */
  const keyOf = (entry) => `claude:desktop:${encodeURIComponent(entry.account)}:${encodeURIComponent(entry.session)}`
  /** R1：把 hooks 事件里的内层 session_id 翻成桌面主键；没认过就是 null。 */
  const aliasFor = (sessionRef) => aliases.get(String(sessionRef ?? '')) ?? null
  /**
   * F3/R1 残余：hook 先于 audit 到达时，路由建的那一行用的是内层 id（别名表此刻还是空的）。
   * 这里把它**确切的 dedupeKey** 记成「孤儿行」，别名一确认就精确撤回——
   * 不按前缀猜键，避免误撤回同前缀的其它会话。
   */
  const noteHookRow = (sessionRef, dedupeKey) => {
    const key = String(sessionRef ?? '')
    const rowKey = String(dedupeKey ?? '')
    if (key === '' || rowKey === '' || aliases.has(key)) return false
    const list = orphanHooks.get(key) ?? []
    if (!list.includes(rowKey)) list.push(rowKey)
    // 别名迟迟不确认时（hooks 指向的是别的机器的会话），别让这张表无限长。
    if (list.length > ORPHAN_LIMIT) list.splice(0, list.length - ORPHAN_LIMIT)
    orphanHooks.set(key, list)
    if (orphanHooks.size > ORPHAN_LIMIT) orphanHooks.delete(orphanHooks.keys().next().value)
    return true
  }
  /**
   * hooks 送来的终态喂进同一个状态机：由 emit 统一撤旧键换新键，所以整个会话恒为一行。
   * 但 spec §0.3「audit 终态优先」——hook 终态只能补空、不能翻案；返回 'blocked' 让调用方
   * 连「另立一行」都不做（否则失败会被标成完成、完成会被标成失败）。
   */
  const noteHookTerminal = (sessionRef, kind, title, detail, ts) => {
    const state = sessions.get(String(sessionRef ?? ''))
    if (state === undefined || (kind !== 'done' && kind !== 'failed')) return false
    if (state.terminal !== null && state.terminalSource === 'audit') return 'blocked'
    state.kind = kind
    state.title = title
    // §2.2：hook 终态常常没有正文（Stop 只有事件名），detail 必须退回固定说法而不是留空。
    state.detail = desktopDetail(detail) ?? (kind === 'failed' ? '任务报告失败' : '任务已完成')
    state.reason = kind === 'failed' ? 'task-failed' : undefined
    state.terminal = ts
    // 记来源：只有 audit 能盖掉 hook，hook 盖不掉 audit（见上）。
    state.terminalSource = 'hook'
    state.ts = ts
    state.inferred = undefined
    state.rebuildAt = null
    return 'merged'
  }
  /**
   * N1：把宿主侧「hook 先到」的待办缓存与桌面状态机对齐。
   *
   * 为什么要进 core：插件的 claudeLive 每轮 poll 都会把缓存原样推回 feed，
   * 别名一确认就把孤儿行撤掉，下一轮又被推回来——撤回被抵消，用户看到两行。
   * 只删那一次是不够的，必须**每次 poll 都对齐**：已归位的内层 sid 名下条目一律作废。
   * 返回要撤回的 dedupeKey（只针对 `claude:<内层 sid>:` 形状的孤儿键，桌面主键的行不许撤）。
   */
  const retireLive = (live) => {
    const retired = []
    if (live === null || typeof live?.entries !== 'function') return retired
    for (const [liveKey, row] of [...live.entries()]) {
      const sessionRef = row?.sessionRef ?? String(liveKey).split('|')[0]
      const owner = ownerHooks.get(sessionRef) ?? aliases.get(sessionRef)
      if (owner === undefined) continue
      live.delete(liveKey)
      const dedupeKey = typeof row?.dedupeKey === 'string' ? row.dedupeKey : ''
      if (dedupeKey.startsWith(`claude:${sessionRef}:`)) retired.push(dedupeKey)
    }
    return retired
  }
  /** 别名确认瞬间：把该内层 id 名下残留的 hook 行交给 retract（spec §1.6 ③）。 */
  const claimAlias = (inner, key) => {
    if (inner === '' || aliases.get(inner) === key) return
    aliases.set(inner, key)
    // N1：让宿主知道这个内层 id 已归位，它应当清掉自己缓存里的对应待办。
    ownerHooks.set(inner, key)
    const rows = orphanHooks.get(inner)
    if (rows === undefined) return
    orphanHooks.delete(inner)
    for (const rowKey of rows) retractSink.add(rowKey)
  }
  // 别名回捞产生的撤回键：sync() 每轮末尾取走并清空（路由侧同时也有一条同步撤回）。
  const retractSink = new Set()
  /**
   * N1：别名一确认，先前按内层 id 建的行就必须作废，而**不只是一次性撤回**——
   * 插件侧把待办缓存进自己的 claudeLive，每轮 poll 又原样推回来，撤回会被立刻抵消。
   * 这里登记「这个内层 id 已经归到桌面主键」，由宿主的 poll 在下一轮据此清掉自己的缓存并撤回。
   */
  const ownerHooks = new Map()
  const retiredAt = (sessionRef) => ownerHooks.get(String(sessionRef ?? ''))

  function readEntry(entry, state, at) {
    // R9/R12：要 readDetailed 才能知道「这轮是不是轮转/跳读了」，光有文本区分不了。
    const info = tailer.readDetailed(entry.file, DESKTOP_READ_BYTES)
    // R12：截短/换 inode 时上一轮的半行属于旧文件，拼上去只会得到坏 JSON，真实 done 行会被吞掉。
    if (info.rotated || info.skipped) pending.delete(state.key)
    if (info.rotated) {
      state.generation = info.generation
      // spec §3.5 第 4 步：非终态先清成「无状态」交给重建宽限，已有终态的按第 7 步保持。
      if (state.terminal === null) {
        state.kind = null
        state.rebuildAt = null
        state.terminalSource = null
      }
    }
    if (info.text === '') return
    const lines = ((info.skipped ? '' : (pending.get(state.key) ?? '')) + info.text).split('\n')
    pending.set(state.key, lines.pop() ?? '')
    if (info.skipped) {
      // F4/R9：跳读窗口时开头那半行读不全，按 §1.3 丢弃并计数；只计数不逐条 log（必命中，会刷屏）。
      const dropped = lines.shift()
      if (dropped !== undefined && dropped !== '') counters.oversize += 1
    }
    for (const line of lines) {
      // F4/R9 / §1.3：单行上限 16 MiB，超长行丢弃并计数（此前这条计数只声明不递增）。
      if (Buffer.byteLength(line, 'utf8') > DESKTOP_LINE_MAX_BYTES) {
        counters.oversize += 1
        if (typeof log === 'function') log(`adapter skip agent=claude file=${basename(dirname(entry.file))} reason=oversize-line`)
        continue
      }
      let next
      let row
      try {
        row = JSON.parse(line)
        next = applyDesktopRecord(state, parseDesktopAuditRow(row))
      } catch {
        counters.badJson += 1
        // 只记会话键与原因，不记原始行正文（spec §1.3）。
        if (typeof log === 'function') log(`adapter skip agent=claude file=${basename(dirname(entry.file))} reason=bad-json`)
        continue
      }
      // R1：hooks 事件带的就是这个内层 id，记进别名表才能收敛到同一个桌面主键。
      const inner = String(row?.session_id ?? '')
      // F3：别名确认的瞬间顺手把「hook 先到」留下的残影交给 retract（spec §1.6 ③）。
      if (inner !== '') claimAlias(inner, state.key)
      if (next === null) continue
      counters.known += 1
      // R11：只要出现新的有效活动行，就清掉「推断终态」标记，允许它重新变成 running。
      state.inferred = undefined
      state.rebuildAt = null
      Object.assign(state, { kind: next.kind, title: next.title, detail: next.detail, reason: next.reason })
      state.ts = next.ts ?? state.ts ?? at
      state.terminal = next.terminal ? state.ts : null
      state.terminalSource = next.terminal ? 'audit' : null
    }
  }

  /** 一轮增量 + 维护。返回 {events, retract}（registry 先入库 events 再执行 retract）。 */
  function sync() {
    const events = []
    const retract = []
    const at = now()
    // 目录全扫 5s 一次、已知文件增量 1s 一次（spec §1.4）：每轮都 readdir 纯属浪费。
    if (at - scannedAt >= DESKTOP_SCAN_MS) {
      scannedAt = at
      scanned = scanDesktopAudits(root)
    }
    for (const entry of scanned) {
      const key = keyOf(entry)
      let state = sessions.get(key)
      state ??= {
        key, file: entry.file, ts: null, kind: null, title: null, detail: null, terminal: null, reason: undefined,
        at, exitAt: null, goneAt: null, lastKey: undefined, sentSig: undefined, sentAt: 0,
        inferred: undefined, generation: 0, rebuildAt: null, terminalSource: null,
      }
      sessions.set(key, state)
      state.at = at
      state.goneAt = null
      readEntry(entry, state, at)
    }
    const running = checkClaudeProcess(run === undefined ? execFileSync : run)
    // 推断失败是 Radar 自己的结论（§3.4/§3.6/§3.7）：reason 一律 inferred-*，detail 以「结果未确认」开头。
    // R4/R11：就地写进 state，下一轮沿用同一 dedupeKey——不重复 retract+重发、重启不漂回 running。
    const infer = (state, reason, detail) => {
      state.inferred = reason
      state.kind = 'failed'
      state.title = 'Claude 任务结果未确认'
      state.detail = desktopDetail(detail)
      state.reason = reason
      state.terminal = null
      state.terminalSource = null
    }
    // R15：没变就不重复下发（否则通用 stale 兜底永不生效），但每 20 分钟续一次防注册表淘汰。
    const emit = (state) => {
      // R1：非终态用「会话主键 + kind」当键——hooks 与 audit 只要认了别名就落在同一个键上。
      // 终态保留时间戳（每一轮完成都该是新的一行）；推断态用 reason 当键，稳定且不重发。
      const generationSuffix = state.generation > 0 ? `:g${state.generation}` : ''
      const dedupeKey = state.inferred !== undefined
        ? `${state.key}:inferred:${state.inferred}`
        : state.terminal !== null
          ? `${state.key}:${state.kind}${generationSuffix}:${Math.round((state.ts ?? 0) / 1000)}`
          : `${state.key}:${state.kind}${generationSuffix}`
      const label = {
        agent: 'claude',
        kind: state.kind,
        title: state.title,
        detail: state.detail ?? undefined,
        sessionRef: state.key,
        // N9：续发的意义是「我还活着」，所以非终态的 ts 必须取**最后观察时刻**。
        // 以前这里取 state.ts（行内那条 audit 的时间），于是 2.1 小时后那次续发仍然带着
        // 2.1 小时前的旧时间戳，入库当场又被 TTL 删掉——「每 20 分钟续一次」等于没生效。
        // 终态相反：ts 是「任务什么时候完成的」，跟着事件走，不能随观察时刻漂。
        ts: state.terminal !== null ? (state.ts ?? at) : at,
        completeness: 'partial',
        reason: state.reason,
        // R7：两侧（独立版 feed 与插件投影）都必须看到「Claude 桌面端」。
        agentLabel: DESKTOP_AGENT_LABEL,
        dedupeKey,
      }
      // 一个会话只留一行（spec §6 A3）：投影变了先撤旧键，否则旧 running 会挂在胶囊上。
      if (state.lastKey !== undefined && state.lastKey !== dedupeKey) retract.push(state.lastKey)
      state.lastKey = dedupeKey
      // N6：只比 dedupeKey 不够——同秒到达的 hook 终态与 audit 终态会撞同一个键，而「键相同」不等于
      // 「内容相同」：audit 的正文会被 hook 的兜底文案压住最长 20 分钟（§2.2 明确错误 > 兜底）。
      // 已发送指纹把终态来源与正文一并算进去，任一变化都算新投影；键没变，所以是原地改写同一行。
      const sentSig = [dedupeKey, state.terminalSource ?? '', state.reason ?? '', state.title ?? '', state.detail ?? ''].join('\u0000')
      if (state.sentSig === sentSig && at - state.sentAt < DESKTOP_REFRESH_MS) return
      events.push(label)
      state.sentSig = sentSig
      state.sentAt = at
    }
    for (const [key, state] of sessions) {
      if (!existsSync(state.file)) {
        // R3 / spec §3.4：文件消失也要给一条推断失败，不能静默 delete 掉（用户会以为任务没了）。
        if (state.terminal === null && state.kind !== null && state.inferred === undefined) {
          state.goneAt = state.goneAt ?? at
          if (at - state.goneAt < DESKTOP_GONE_MS) continue
          infer(state, DESKTOP_INFERRED_REASONS.sourceGone, '结果未确认：会话数据已消失。此失败为 Radar 推断，请回 Claude 查看。')
          emit(state)
          continue
        }
        if (state.inferred !== undefined) {
          // 推断态跟着文件消失一起清：再留一行指向不存在的会话没有意义。
          if (state.lastKey !== undefined) retract.push(state.lastKey)
          sessions.delete(key)
          pending.delete(key)
          continue
        }
        sessions.delete(key)
        pending.delete(key)
        continue
      }
      // R2 / spec §3.5 第 6 步：文件刚重建、还没长出有效状态时，先保留旧投影，给 30 秒。
      if (state.generation > 0 && state.kind === null) {
        state.rebuildAt = state.rebuildAt ?? at
        if (at - state.rebuildAt < DESKTOP_REBUILD_GRACE_MS) continue
        if (state.inferred === undefined) {
          infer(state, DESKTOP_INFERRED_REASONS.rebuildTimeout, '结果未确认：会话记录正在重建，未能在宽限期内恢复状态。')
          emit(state)
        }
        continue
      }
      state.rebuildAt = null
      if (state.kind === null) continue
      state.goneAt = null
      const age = state.ts === null ? 0 : at - state.ts
      if (state.kind === 'done' || state.kind === 'failed') {
        if (age > DESKTOP_TERMINAL_KEEP_MS) {
          // N12：推断失败（inferred-*）的 ts 取的是「最后观察时刻」，续发会一直把它续命，
          // 于是宿主的终态窗从最后一次续发起算，常驻进程里活到 ≈2×24h。到界同样要主动撤回。
          if (state.lastKey !== undefined) {
            retract.push(state.lastKey)
            if (typeof log === 'function') log(`adapter ttl-expired agent=claude key=${uslice(state.key, 48)} reason=ttl-expired kind=${state.kind} hours=${Math.round(age / 3600000)}`)
          }
          sessions.delete(key)
          pending.delete(key)
          continue
        }
        emit(state)
        continue
      }
      if (state.kind !== 'running' && age > DESKTOP_TERMINAL_KEEP_MS) {
        // 等待态超时：只从输出里隐藏，绝不伪造 done/failed（spec §3.7）。
        // N12：光 continue 不够——已经发布出去的键会一直挂在宿主 store 里，而续发又让宿主的
        // 可见窗口从「最后一次续发」重新起算，常驻进程里等待态因此活到 ≈2×24h。到界必须主动
        // 撤回已发布的键，并把发送指纹清掉：之后再出现有效活动行能正常恢复，不会被旧指纹挡住。
        if (state.lastKey !== undefined) {
          retract.push(state.lastKey)
          if (typeof log === 'function') log(`adapter ttl-expired agent=claude key=${uslice(state.key, 48)} reason=ttl-expired hours=${Math.round(age / 3600000)}`)
          state.lastKey = undefined
        }
        state.sentSig = undefined
        state.sentAt = 0
        continue
      }
      // R2 / spec §3.6：Radar 刚起来的头 15 秒不做退出判断（pgrep 与 audit 都还没热）。
      const startupWarm = at - startedAt >= DESKTOP_STARTUP_GRACE_MS
      // 确认退出要连续覆盖 ≥10s，避免启动/重启瞬间误判（spec §3.6）。
      state.exitAt = running === false && startupWarm ? (state.exitAt ?? at) : null
      if (state.exitAt !== null && at - state.exitAt >= DESKTOP_APP_EXIT_MS) {
        infer(state, DESKTOP_INFERRED_REASONS.appExited, '结果未确认：Claude 桌面端已退出。')
        emit(state)
        continue
      }
      // R3 / spec §3.7：30 分钟没有新活动就判 turn-timeout。
      // R2/A10：启动宽限内同样不许推断——冷启动把几个月前的陈旧会话打成 failed 是最刺眼的误判。
      if (state.kind === 'running' && age > DESKTOP_STALE_RUNNING_MS && startupWarm) {
        infer(state, DESKTOP_INFERRED_REASONS.turnTimeout, '结果未确认：长时间未收到状态，Radar 无法确认结果。')
        emit(state)
        continue
      }
      emit(state)
    }
    // 会话数上限：最久没动静的先丢，避免长期运行把内存撑爆。
    if (sessions.size > DESKTOP_SEEN_LIMIT) {
      const drop = [...sessions.values()].sort((a, b) => a.at - b.at).slice(0, sessions.size - DESKTOP_SEEN_LIMIT)
      for (const state of drop) {
        sessions.delete(state.key)
        pending.delete(state.key)
      }
    }
    // F3：撤回键必须在**本轮末尾**取——别名是上面 readEntry 才确认的，取早了会漏掉本轮的孤儿行。
    for (const key of retractSink) retract.push(key)
    retractSink.clear()
    return { events, retract }
  }

  return { sync, sessions, tailer, aliases, aliasFor, noteHookRow, noteHookTerminal, retireLive, owners: ownerHooks, retiredAt, counters, startedAt }
}


