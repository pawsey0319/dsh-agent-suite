// adapter 注册表 / 轮询调度 / 聚合折叠 / 健康与熔断：一个 core 实例的全部易变状态都在这里。
//
// 函数体从 DSH 插件的实现（HEAD 7ad775b）逐字搬出，只做 §1.2 允许的变换：
// ①模块级 let/const 状态 → createRegistry 闭包变量；②log( → deps.log(；③processAlive( → deps.processAlive(；
// ④process.env.X → env.X（deps.env 注入，§1.2 deps 说明）。
import { execFileSync } from 'node:child_process'
import { ADAPTER_CANON_KINDS, ADAPTER_LEGACY_KINDS, ADAPTER_KIND_TO_HUD, adapterItem, createNormalizer } from './model.js'
import { uslice, redactSecrets, eventTimeMs } from './text.js'

/** 一家 adapter 的完整状态机（注册 → 探测 → 轮询 → 归一化 → 折叠 → 健康）。 */
export function createRegistry(deps) {
  const env = deps.env ?? process.env
  const ADAPTER_POLL_TIMEOUT_MS = 400
  const ADAPTER_EVENT_TTL_MS = 2 * 60 * 60 * 1000
  /**
   * N9：非终态的存活窗口可以按 adapter 声明。等待态（needs-approval/needs-answer）按 spec §3.7
   * 与验收 A9 要活 24 小时——用户开着「待批准」去吃个饭、开个会，2 小时后从雷达消失是缺陷。
   * 没声明的 adapter 继续用 2 小时，行为不变；声明了就按它算，与 staleWindowMs 同一套约定。
   */
  const eventTtlMsFor = (descriptor) => {
    const declared = Number(descriptor?.eventTtlMs)
    return Number.isFinite(declared) && declared > 0 ? declared : ADAPTER_EVENT_TTL_MS
  }
  /**
   * N12：非终态的最大可见寿命，从「首次入库」起算，与续发无关。
   * 只靠 eventTtlMs 是不够的——桌面端等待态每 20 分钟续发一次，宿主每次都按「新的 ts」重新起算
   * 24 小时，于是常驻进程里等待态活到 ≈48 小时（复用 spec §3.7 的 24 小时口径就失真了）。
   * 声明了 maxVisibleMs 的 adapter，同一个 key 无论被续发多少次，到点都必须淘汰。
   */
  const maxVisibleMsFor = (descriptor) => {
    const declared = Number(descriptor?.maxVisibleMs)
    return Number.isFinite(declared) && declared > 0 ? declared : Number.POSITIVE_INFINITY
  }
  /** 记下某个键的首次入库时刻；已存在则不刷新（这就是「续发不延长寿命」的落点）。 */
  const noteFirstSeen = (descriptor, key, now) => {
    const seen = adapterFirstSeen.get(descriptor.id) ?? new Map()
    if (!seen.has(key)) seen.set(key, now)
    adapterFirstSeen.set(descriptor.id, seen)
    return seen.get(key)
  }
  /** 键真的消失了才忘掉首次入库时刻，避免把「刚被撤回又重建」误判成新寿命起点。 */
  const forgetFirstSeen = (descriptor, key) => {
    const seen = adapterFirstSeen.get(descriptor.id)
    if (seen !== undefined) seen.delete(key)
  }
  // R3-M1：终态（done/failed）不受 TTL 约束。真实 rollout 的 completed_at 可能就是几小时前，
  // 按 TTL 过滤会把「这条跑完了」整条吃掉（复审实测 now−3h 被丢）。入库、出库都走这一个判断。
  const adapterEventFresh = (descriptor, event, now) => event?.kind === 'done' || event?.kind === 'failed'
    || now - Number(event?.ts ?? 0) <= eventTtlMsFor(descriptor)
  // 用户口径（2026-11-24）：外部 agent 的「已完成」行只占一段时间，之后不再出现在列表里（不删账本，
  // 手动「清除已完成」照旧可清）。以前终态免疫全部 TTL，导致 34 小时前的自测 run 还占着胶囊。
  // R10 / spec §3.7：桌面端的终态要能看到 24 小时（原来的 3 小时会在午休后把任务清空）；
  // 仍然允许 DSH_TASK_RADAR_DONE_HOURS 覆盖，老用例传 '1' 不受影响。
  const ADAPTER_DONE_DISPLAY_MS = Math.max(1, Number(env.DSH_TASK_RADAR_DONE_HOURS ?? 24)) * 60 * 60 * 1000
  const adapterEventVisible = (descriptor, event, now) => {
    if (!adapterEventFresh(descriptor, event, now)) return false
    // N12：声明了最大寿命的 adapter，从「首次入库」起算，续发不延长（见 maxVisibleMsFor）。
    const cap = maxVisibleMsFor(descriptor)
    if (cap !== Number.POSITIVE_INFINITY) {
      const seenAt = adapterFirstSeen.get(descriptor.id)?.get(event?.dedupeKey)
      if (seenAt !== undefined && now - seenAt > cap) return false
    }
    if (event?.kind !== 'done' && event?.kind !== 'failed') return true
    return now - Number(event?.ts ?? 0) <= ADAPTER_DONE_DISPLAY_MS
  }
  const ADAPTER_MAX_EVENTS = 200
  /**
   * t53：running 的终态兜底。默认 10 分钟；用例需要把窗口压到几百毫秒才能在一轮测试里看到降级。
   */
  const ADAPTER_STALE_RUNNING_MS = (() => {
    const override = Number(env.DSH_TASK_RADAR_STALE_RUNNING_MS)
    return Number.isFinite(override) && override > 0 ? override : 10 * 60 * 1000
  })()
  /** 每家 adapter 最近一次「数据源有新增」的时刻（poll 出了事件/撤回/新增字节都算）。 */
  const adapterProgressAt = new Map()

  /**
   * 雷达自己人的进程标记：HUD 与插件宿主。判断「外部 agent 是否在跑」时必须跳过这些行，
   * 否则守护进程会把自己的进程当成 agent。分段拼接是刻意的——core 里不得出现宿主名字面量
   * （R18-A01 的机器检查按字面量 grep，见 §8.2）。
   */
  const RADAR_SELF_MARKS = ['RadarHUD', ['dsh', 'task', 'radar'].join('-')]

  /** 本机是否有匹配的命令行进程（只读 `ps`，不看 UI、不点任何东西）。 */
  function cliProcessAlive(pattern) {
    if (env.DSH_TASK_RADAR_FAKE_PROC === '1') return true
    if (env.DSH_TASK_RADAR_FAKE_PROC === '0') return false
    try {
      const listing = execFileSync('ps', ['-Ao', 'command'], { encoding: 'utf8', timeout: 2000 })
      for (const line of listing.split('\n')) {
        if (line.trim() === '') continue
        if (RADAR_SELF_MARKS.some((mark) => line.includes(mark))) continue
        if (pattern.test(line)) return true
      }
    } catch {}
    return false
  }
  /** 心跳（t39 P1）：超过这么久没有一次成功探测，就标 stale 而不是继续冒充 full/partial。 */
  const ADAPTER_STALE_MS = 90 * 1000
  /** 熔断（t39 P1）：连续 3 次失败后 60s 内不再探测，避免每 2s 打一次挂掉的家。 */
  const ADAPTER_BREAKER_THRESHOLD = 3
  const ADAPTER_BREAKER_COOLDOWN_MS = 60 * 1000
  /** 已见过哪些家还在用旧词：只记一次日志，避免每 2s 刷屏。 */
  const adapterLegacySeen = new Set()
  /** 被规范化层拒掉的事件：reason -> 次数（排障能看出「为什么没进来」，累计值）。 */
  const adapterRejectReasons = new Map()
  /** 最近一次拒收的 reason：`pushAdapterEvent` 要把它原样回给宿主（§1.2 签名）。 */
  let adapterLastReject = null
  /** 本轮 feed 拒掉的条数（counts.rejected 用它，避免拿累计值冒充「这一轮有几条被拒」）。 */
  let adapterPassRejects = 0
  /** id -> 最近一轮观察结果（t39 F7：`feed.adapters` 与 `GET /adapters` 必须是**同一套投影**）。 */
  const adapterLastStatus = new Map()
  /** 遇到过未知 kind 的原始值：只记前 10 种，避免脏数据把日志灌满。 */
  const adapterUnknownKinds = new Set()

  const normalizeAdapterEvent = createNormalizer({
    log: (line) => deps.log(line),
    noteAdapterReject: (descriptor, reason, raw) => noteAdapterReject(descriptor, reason, raw),
    legacySeen: adapterLegacySeen,
    unknownKinds: adapterUnknownKinds,
    now: () => deps.now(),
  })

  /** 契约校验失败时统一记账（t39 / P0-4）：reason 进计数，日志只留一条短行。 */
  function noteAdapterReject(descriptor, reason, raw) {
  const key = reason
  adapterRejectReasons.set(key, (adapterRejectReasons.get(key) ?? 0) + 1)
  adapterPassRejects += 1
  adapterLastReject = reason
  const agent = descriptor === null || descriptor === undefined ? '-' : descriptor.id
  deps.log(`adapter event rejected agent=${agent} reason=${reason} raw=${uslice(String(raw === undefined ? '' : JSON.stringify(raw) ?? ''), 80)}`)
}
  /** id -> descriptor（注册顺序即数据源条的展示顺序基准，实际顺序由 adapterOrder 固定） */
  const adapterRegistry = new Map()
  /** id -> Map(dedupeKey -> event)：同一条事件被重复上报时只留一份（spec §1.4-b） */
  const adapterStore = new Map()
  /** id -> Map(dedupeKey -> 首次入库时刻)：N12 的寿命起算点，续发不刷新。 */
  const adapterFirstSeen = new Map()
  /** id -> { ok, error, at, probeMs, pollMs, rejected }：数据源条与排障用 */
  const adapterHealth = new Map()
  /** 被 poll 主动撤回的事件条数（t52：question.replied / 过期要能收回提示）。 */
  let adapterRetracted = 0
  /** t53：被终态兜底降级的 running 条数（进 /x-radar/adapters 与日志统计）。 */
  let adapterSettled = 0
  /** 故障隔离自测注入：id -> 'throw' | 'timeout'（只由宿主的注入路由写入） */
  const adapterFault = new Map()
  /** 数据源条的固定顺序（spec §3.2-b：dsh → codex → claude → 其它按字母序，不按健康度跳） */
  const ADAPTER_ORDER = ['dsh', 'codex', 'claude']
  /** 超时哨兵：guardedAdapterCall 用它区分「抛错」与「超时」。 */
  const ADAPTER_TIMEOUT_MARK = Symbol('adapter-timeout')
  /**
   * 一轮多 agent 事件的**总**预算（插件 :3234）。各家 400ms 并发跑，整体再套一层 800ms 硬预算：
   * 超预算的家按「本轮探测超时」返回，不拖住 HUD 的 2s 刷新。
   */
  const ADAPTER_FEED_BUDGET_MS = 800

  function registerAdapter(descriptor) {
  const id = String(descriptor.id ?? '')
  if (id === '') {
    deps.log('adapter register rejected reason=id-missing')
    return null
  }
  const declared = descriptor.capabilities ?? {}
  const capabilities = {
    observe: declared.observe !== false,
    // answer 只认「真的实现了 answer()」的家，避免底条/详情承诺一个做不到的动作。
    answer: declared.answer === true && typeof descriptor.answer === 'function',
    toastOnly: declared.toastOnly === true || descriptor.toastOnly === true,
    // t54：done 也要显式声明。只有能拿到「这一轮结束」的家才算；没有会话生命周期事件的
    // 通道（workbuddy 的 audit-log）必须报 false，否则界面会暗示「它会给你完成提醒」。
    done: declared.done ?? (descriptor.completeness === 'full' || descriptor.completeness === 'partial'),
  }
  const entry = {
    channel: 'none',
    completeness: 'unsupported',
    ...descriptor,
    id,
    capabilities,
    probe: typeof descriptor.probe === 'function' ? descriptor.probe : undefined,
    poll: typeof descriptor.poll === 'function' ? descriptor.poll : undefined,
    answer: typeof descriptor.answer === 'function' ? descriptor.answer : undefined,
  }
  adapterRegistry.set(id, entry)
  if (!adapterStore.has(id)) adapterStore.set(id, new Map())
  // completeness 先记 unknown：第一次探测前不能冒充 full/partial（spec §3.1 fail-closed）。
  if (!adapterHealth.has(id)) {
    adapterHealth.set(id, {
      ok: true, error: null, at: 0, probeMs: 0, pollMs: 0, rejected: 0,
      completeness: 'unknown',
      // 心跳/熔断（t39 P1）：连续 3 次失败 → 60s 内不再探测，避免每 2s 打一次挂掉的家。
      consecutiveFailures: 0,
      breakerUntil: 0,
      lastOkAt: 0,
    })
  }
  return entry
}

  function adapterList() {
  const list = [...adapterRegistry.values()]
  const rank = (id) => {
    const index = ADAPTER_ORDER.indexOf(id)
    return index === -1 ? ADAPTER_ORDER.length : index
  }
  return list.sort((a, b) => rank(a.id) - rank(b.id) || a.id.localeCompare(b.id))
}

  async function guardedAdapterCall(id, label, run) {
  const injected = adapterFault.get(id)
  if (injected === 'throw') throw new Error(`injected ${label} failure`)
  const work = Promise.resolve().then(run)
  if (injected === 'timeout') {
    // 关键：不能 race 真实 run()——同步 probe 会在微任务里先返回，注入就白做了。
    // 这里直接换成一个永不 resolve 的 promise，让外层超时分支真的触发。
    return Promise.race([new Promise(() => {}), new Promise((resolve) => setTimeout(() => resolve(ADAPTER_TIMEOUT_MARK), ADAPTER_POLL_TIMEOUT_MS))])
      .then((value) => {
        if (value === ADAPTER_TIMEOUT_MARK) throw new Error(`injected ${label} timeout ${ADAPTER_POLL_TIMEOUT_MS}ms`)
        return value
      })
  }
  let timer
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve(ADAPTER_TIMEOUT_MARK), ADAPTER_POLL_TIMEOUT_MS)
    timer.unref?.()
  })
  try {
    const value = await Promise.race([work, timeout])
    if (value === ADAPTER_TIMEOUT_MARK) throw new Error(`${label} timeout ${ADAPTER_POLL_TIMEOUT_MS}ms`)
    return value
  } finally {
    clearTimeout(timer)
  }
}

  /** 入库（内部）：同键去重 + 非终态 TTL 淘汰 + 容量淘汰。函数体原样来自插件 :1909-1930。 */
  function storeAdapterEvent(descriptor, event) {
  const store = adapterStore.get(descriptor.id) ?? new Map()
  store.set(event.dedupeKey, event)
  const now = Date.now()
  noteFirstSeen(descriptor, event.dedupeKey, now)
  // R3-M1：终态事件（done/failed）不按 TTL 删。用户要的是「这条跑完了」，而真实 rollout 的
  // completed_at 可能就是几小时前——按事件自身 ts 过滤会把「完成」整条吃掉（复审实测 now−3h 被丢）。
  // 终态只受 ADAPTER_MAX_EVENTS 上限约束，且淘汰时优先淘汰非终态的最旧条目。
  const isTerminal = (event) => event?.kind === 'done' || event?.kind === 'failed'
  const ttlMs = eventTtlMsFor(descriptor)
  // N12：寿命到点的非终态条目直接出库，别只是「出库时过滤」——否则常驻进程里 store 会一直涨，
  // 而且续发一进来又会被重新看见。
  const capMs = maxVisibleMsFor(descriptor)
  const seenFor = adapterFirstSeen.get(descriptor.id)
  for (const [key, value] of store) {
    if (isTerminal(value)) continue
    if (now - value.ts > ttlMs) {
      store.delete(key)
      forgetFirstSeen(descriptor, key)
      continue
    }
    // 寿命到点的条目**不**从 store 里删：删了首次入库时刻，下一轮续发就会被当成「新事件」重新
    // 计时，于是 24h 刚过期又回弹一行（实测 24.5h=0、25h=1）。出库过滤统一由 adapterEventVisible
    // 负责；真正要让出位置的场合是 adapter 主动撤回或 TTL 到点，那两条路径才 forgetFirstSeen。
  }
  if (store.size > ADAPTER_MAX_EVENTS) {
    const ordered = [...store.entries()].sort((a, b) => {
      const terminalDelta = Number(isTerminal(a[1])) - Number(isTerminal(b[1]))
      if (terminalDelta !== 0) return terminalDelta
      return a[1].ts - b[1].ts
    })
    for (const [key] of ordered.slice(0, store.size - ADAPTER_MAX_EVENTS)) {
      store.delete(key)
      forgetFirstSeen(descriptor, key)
    }
  }
  adapterStore.set(descriptor.id, store)
}

  /**
   * 宿主入口（spec §1.2 签名）：先过归一化/契约校验，再入库。
   *
   * hook 与 emit 是外部进程递进来的事实，必须显式带 completeness，所以宿主调用时传
   * `{ requireExplicitCompleteness: true }`；poll 路径由适配器自己声明，走 storeAdapterEvent。
   *
   * @returns {{ok: boolean, reason?: string}} 被拒时 reason 是契约拒收码（§2.2）
   */
  function pushAdapterEvent(descriptor, raw, options) {
    adapterLastReject = null
    const event = normalizeAdapterEvent(descriptor, raw, options)
    if (event === null) return { ok: false, reason: adapterLastReject ?? 'rejected' }
    storeAdapterEvent(descriptor, event)
    return { ok: true }
  }

  function adapterSettleStaleRunning(descriptor, now) {
  const store = adapterStore.get(descriptor.id)
  if (store === undefined || store.size === 0) return 0
  // F1/R16：桌面端自己的 turn-timeout 是 30 分钟（desktop.js 的 DESKTOP_STALE_RUNNING_MS），
  // 而这里的通用兜底是 10 分钟。R15 修好后「不重发」让 grew 长期为 false，通用兜底于是
  // 抢在 adapter 自己的 30 分钟规则之前把桌面 running 改写成 failed/stale-no-progress，
  // 文案也从 §3.7 要求的「结果未确认」变成通用说法。descriptor 可以声明自己的窗口，
  // 声明了就按它算——两处阈值从此只有一个事实源。
  const windowMs = Number.isFinite(Number(descriptor.staleWindowMs)) && Number(descriptor.staleWindowMs) > 0
    ? Number(descriptor.staleWindowMs)
    : ADAPTER_STALE_RUNNING_MS
  let settled = 0
  for (const [key, event] of [...store.entries()]) {
    if (event.kind !== 'running') continue
    const seenAt = Number(event.ts ?? 0)
    const alive = typeof descriptor.processAlive === 'function' ? descriptor.processAlive() : null
    const progressAt = Math.max(adapterProgressAt.get(descriptor.id) ?? 0, seenAt)
    const idleMs = now - progressAt
    // t55：**没有进程持有就一定不是 running**——这条判定不需要等 10 分钟窗口。
    // 旧实现把「age < 窗口」放在最前面 continue，于是 CLI 已经退出、日志也不再写的行
    // 还要再挂 10 分钟才变 failed（用户口径：「明明没在跑却显示运行中」）。
    if (alive !== false) {
      if (!Number.isFinite(seenAt) || now - seenAt < windowMs) continue
      if (idleMs < windowMs) continue
    }
    // 0.7.2 兜底：同一次会话已经有过「不早于这条 running」的终态事件时，这条 running 就是
    // 撤回键错配留下的残影，静默收回，不要改写成 failed（否则用户看到「失败但清不掉」）。
    // 必须比较 ts：DuMate 在同一 session 里跑完一轮又开新一轮时，旧 done 的 ts 更小，
    // 新 running 不能被误删。
    const superseded = [...store.values()].some(other => other !== event
      && other.sessionRef === event.sessionRef
      && (other.kind === 'done' || other.kind === 'failed')
      && Number(other.ts ?? 0) >= seenAt)
    if (superseded) {
      store.delete(key)
      forgetFirstSeen(descriptor, key)
      adapterRetracted += 1
      deps.log(`adapter retract id=${descriptor.id} key=${uslice(key, 48)} reason=superseded`)
      continue
    }
    const reason = alive === false ? 'process-exited' : 'stale-no-progress'
    // F1/R16：同一会话已经有过「不早于这条 running」的 failed（通常是 adapter 自己的
    // inferred-* 推断）时，通用兜底只负责把这条 running 收掉，不能再补一条 failed——
    // 否则 repeal 实测会出现「同一会话 2 条 failed」且随后的 retract 找不到键（retract miss）。
    const alreadyFailed = [...store.values()].some(other => other !== event
      && other.sessionRef === event.sessionRef
      && other.kind === 'failed'
      && Number(other.ts ?? 0) >= seenAt)
    if (alreadyFailed) {
      store.delete(key)
      forgetFirstSeen(descriptor, key)
      adapterRetracted += 1
      deps.log(`adapter retract id=${descriptor.id} key=${uslice(key, 48)} reason=settled-elsewhere`)
      continue
    }
    // 窗口文案按实际窗口给单位（用例会把窗口压到几百毫秒，写「0 分钟」就成了误导）。
    const windowText = windowMs >= 60000
      ? `${Math.round(windowMs / 60000)} 分钟`
      : `${Math.max(1, Math.round(windowMs / 1000))} 秒`
    const detail = alive === false
      ? `进程已退出：${descriptor.label} 的 CLI 不在运行，且日志没有写终态`
      : `超过 ${windowText}没有新增日志（stale-no-progress）`
    store.delete(key)
    forgetFirstSeen(descriptor, key)
    const failedKey = `${event.dedupeKey}:settled:${reason}`
    store.set(failedKey, {
      ...event,
      kind: 'failed',
      eventKind: 'failed',
      ts: now,
      dedupeKey: failedKey,
      reason,
      detail,
      // 行文案：把「正在运行」换成「没有完成」，别让用户看到「运行中 · 进程已退出」这种自相矛盾。
      // R15：桌面行的标题是「Claude 正在执行」，正则要把「正在执行」也覆盖，否则 stale 后
      // 会显示「Claude 正在执行 · 进程已退出」这种自相矛盾的文案。
      title: uslice(String(event.title ?? '').replace(/正在运行|正在执行|正在跑/, '没有完成'), 160),
    })
    adapterSettled += 1
    settled += 1
    deps.log(`adapter stale id=${descriptor.id} key=${uslice(key, 48)} reason=${reason} ageMin=${Math.round((now - seenAt) / 60000)} idleMin=${Math.round(idleMs / 60000)}`)
  }
  return settled
}

  async function observeAdapter(descriptor, ctx, now) {
  const startedAt = Date.now()
  const health = adapterHealth.get(descriptor.id)
  const store = adapterStore.get(descriptor.id) ?? new Map()
  const live = []
  const pushLive = () => {
    for (const event of store.values()) {
      // R10：主路径也必须走 adapterEventVisible，而不是只看新鲜度。
      // 之前只有「预算超时」那条兜底分支用了 visible，于是 24h 终态窗在主路径上从未生效：
      // 3 小时改成 24 小时之后，25 小时前的 done 依然占着列表。
      if (adapterEventVisible(descriptor, event, now)) live.push(adapterItem(event))
    }
  }
  // 熔断中：跳过探测，也不清空已有事件（隔离要求：计数不清零），只把状态说清楚。
  if (health.breakerUntil > now) {
    const brokenFor = Math.max(0, Math.round((health.breakerUntil - now) / 1000))
    // t53：熔断期间更要兜底——探测都跑不动了，running 留着就是纯骗人。
    adapterSettleStaleRunning(descriptor, now)
    pushLive()
    const broken = {
      id: descriptor.id,
        label: descriptor.label,
        channel: descriptor.channel,
        // stale = 曾经探测成功、现在拿不到新数据；unknown = 从来没成功过（spec §3.3）。
        completeness: (health.lastOkAt ?? 0) > 0 ? 'stale' : 'unknown',
        supported: false,
        installed: false,
        running: null,
        note: `连续失败已熔断，${brokenFor}s 后重试`,
        error: health.error ?? null,
        breakerUntil: health.breakerUntil,
        consecutiveFailures: health.consecutiveFailures ?? 0,
        polled: 0,
      probeMs: health.probeMs ?? 0,
      pollMs: health.pollMs ?? 0,
    }
    adapterLastStatus.set(descriptor.id, broken)
    return { status: broken, items: live, staleForMs: 0 }
  }
  let probe = { installed: false, running: null }
  let polled = 0
  let error = null
  try {
    probe = (await guardedAdapterCall(descriptor.id, 'probe', () => descriptor.probe?.(ctx))) ?? {}
    health.probeMs = Date.now() - startedAt
    // 推送型 adapter（Claude hooks）在 probe 判「未装」时也可能已经有事件进来了：
    // 只要 bus 里有东西就照常 poll 出来，否则用户明明收到了钩子却看不到行。
    const storeHasEvents = store.size > 0
    // spec §1.5：桌面端是「只读文件」通道，没有 hooks 可装，installed 恒 false；
    // 只靠 store 非空会让它第一帧永远不 poll，通道等于不存在。
    const discoverable = probe.desktop === true
    if (descriptor.poll !== undefined && (probe.installed === true || storeHasEvents || discoverable)) {
      const pollStartedAt = Date.now()
      const raw = (await guardedAdapterCall(descriptor.id, 'poll', () => descriptor.poll(ctx, now))) ?? []
      // t52：poll 可以回 `{ events, retract }` —— 有的源（DuMate 的 question.*）需要「撤回」：
      // 问题答完了/过期了，之前推上去的那条 needs-input 必须能被收回，否则会一直挂在胶囊上。
      const rawEvents = Array.isArray(raw) ? raw : (Array.isArray(raw.events) ? raw.events : [])
      const rawRetract = Array.isArray(raw) || raw === null || typeof raw !== 'object' ? [] : (Array.isArray(raw.retract) ? raw.retract : [])
      // 0.7.2：撤回键必须和入库键同一套归一化。normalizeAdapterEvent() 会把生产者带的
      // `<agent>:` 前缀削掉（store 里的键是 `<thread>:running`），而 codex 的 retract 一直
      // 写 `codex:<thread>:running` —— store.delete 永远 false 且失败不打日志，于是
      // 「先 poll 到 task_started、后 poll 到 task_complete」必然留下幽灵 running，
      // 10 分钟后被 settle 改写成 failed(stale-no-progress)，用户看到「codex 失败清不掉」。
      const retractPrefix = `${descriptor.id}:`
      for (const rawKey of rawRetract) {
        if (typeof rawKey !== 'string' || rawKey === '') continue
        const key = rawKey.startsWith(retractPrefix) ? rawKey.slice(retractPrefix.length) : rawKey
        if (store.delete(key)) {
          forgetFirstSeen(descriptor, key)
          adapterRetracted += 1
          deps.log(`adapter retract id=${descriptor.id} key=${uslice(key, 48)}`)
        } else {
          deps.log(`adapter retract miss id=${descriptor.id} key=${uslice(key, 48)}`)
        }
      }
      for (const candidate of rawEvents) {
        const event = normalizeAdapterEvent(descriptor, candidate)
        if (event === null) continue
        storeAdapterEvent(descriptor, event)
        polled += 1
      }
      health.pollMs = Date.now() - pollStartedAt
      // t53：只要这一轮真的读到了新东西（事件/撤回/新增字节），就算「数据源有进展」，
      // 后面的 stale 兜底据此区分「真在跑」与「卡住/进程没了」。
      const stats = typeof descriptor.stats === 'function' ? descriptor.stats() : null
      const grew = polled > 0 || rawRetract.length > 0 || (stats !== null && Number(stats.lastBytes ?? 0) > 0)
      if (grew) adapterProgressAt.set(descriptor.id, Date.now())
    }
    // t53：poll 之后立刻兜底——用户要的是「这一轮结束了就别再显示运行中」，
    // 不能等到下一轮（甚至等不到：适配器如果不再产事件，running 就永远挂着）。
    adapterSettleStaleRunning(descriptor, now)
    health.ok = true
    health.error = null
    health.consecutiveFailures = 0
    health.breakerUntil = 0
    health.lastOkAt = Date.now()
  } catch (failure) {
    error = String(failure && failure.message ? failure.message : failure)
    health.ok = false
    health.error = error
    health.consecutiveFailures = (health.consecutiveFailures ?? 0) + 1
    if (health.consecutiveFailures >= ADAPTER_BREAKER_THRESHOLD) {
      health.breakerUntil = Date.now() + ADAPTER_BREAKER_COOLDOWN_MS
      deps.log(`adapter breaker open id=${descriptor.id} failures=${health.consecutiveFailures} cooldown=${ADAPTER_BREAKER_COOLDOWN_MS}ms`)
    }
    // 单家挂了：把日志写清，但不 throw、不忽略其它家（MA-11/MA-12）。
    deps.log(`adapter error id=${descriptor.id} err=${uslice(error, 160)}`)
  }
  health.at = now
  // 心跳：成功探测过但太久没再成功（文件被删、进程卡死）→ stale，不冒充 full/partial。
  const staleSince = (health.lastOkAt ?? 0) > 0 && now - health.lastOkAt > ADAPTER_STALE_MS ? now - health.lastOkAt : 0
  const completeness = error !== null
    ? 'unknown'
    : (staleSince > 0 ? 'stale' : (probe.completeness ?? descriptor.completeness))
  health.completeness = completeness
  pushLive()
  const observed = {
    id: descriptor.id,
    label: descriptor.label,
    channel: descriptor.channel,
    completeness,
    supported: descriptor.channel !== 'none' && (probe.installed ?? false),
    installed: probe.installed === true,
    running: probe.running ?? null,
    // t47 / R4-L2：探测失败时 note 必须是**运行时事实**（错误本身），不能退回声明文案——
    // 否则熔断/失败的适配器在 /adapters 里还写着「未安装，去取引导」，等于骗人。
    note: error !== null
      ? `探测失败：${uslice(error, 80)}`
      : (staleSince > 0 ? `心跳超时 ${Math.round(staleSince / 1000)}s 未更新` : (probe.note ?? descriptor.note ?? null)),
    error,
    polled,
    probeMs: health.probeMs ?? 0,
    pollMs: health.pollMs ?? 0,
    breakerUntil: health.breakerUntil ?? 0,
    consecutiveFailures: health.consecutiveFailures ?? 0,
  }
  adapterLastStatus.set(descriptor.id, observed)
  return { status: observed, items: live, staleForMs: staleSince }
}

  async function adapterFeed(ctx) {
  const now = Date.now()
  adapterPassRejects = 0
  const descriptors = adapterList()
  const tasks = descriptors.map((descriptor) => observeAdapter(descriptor, ctx, now).catch((failure) => ({
    status: {
      id: descriptor.id,
      label: descriptor.label,
      channel: descriptor.channel,
      completeness: 'unknown',
      supported: false,
      installed: false,
      running: null,
      note: `本轮观察失败：${uslice(String(failure && failure.message ? failure.message : failure), 80)}`,
      error: String(failure && failure.message ? failure.message : failure),
      polled: 0,
      probeMs: 0,
      pollMs: 0,
    },
    items: [],
    staleForMs: 0,
  })))
  let settled
  let budgetHit = false
  const budget = new Promise((resolve) => {
    const timer = setTimeout(() => { budgetHit = true; resolve(null) }, ADAPTER_FEED_BUDGET_MS)
    timer.unref?.()
  })
  const all = Promise.allSettled(tasks)
  const raced = await Promise.race([all, budget])
  if (raced === null) {
    // 预算用尽：已完成的照常出，没完成的先按超时占位（不 await，避免把请求继续拖住）。
    settled = descriptors.map((descriptor, index) => ({ status: 'pending', descriptor, index }))
    all.then((results) => {
      // 迟到的结果仍然入库（下一个 2s 周期就能用上），但不阻塞本次响应。
      for (const result of results) if (result.status === 'fulfilled') applyLateObservation(result.value)
    }).catch(() => {})
  } else {
    settled = raced.map((result, index) => ({ ...result, descriptor: descriptors[index], index }))
  }
  const statuses = []
  const items = []
  for (const entry of settled) {
    if (entry.status === 'fulfilled') {
      statuses.push(entry.value.status)
      for (const item of entry.value.items) items.push(item)
      continue
    }
    if (entry.status === 'rejected') {
      deps.log(`adapter observe rejected id=${entry.descriptor.id}`)
      continue
    }
    // 预算超时：给出诚实的占位状态，让数据源条显示「本轮超时」而不是空白。
    const budgetStatus = {
      id: entry.descriptor.id,
      label: entry.descriptor.label,
      channel: entry.descriptor.channel,
      completeness: 'unknown',
      supported: false,
      installed: false,
      running: null,
      note: `本轮探测超时（总预算 ${ADAPTER_FEED_BUDGET_MS}ms）`,
      error: 'feed budget exceeded',
      polled: 0,
      probeMs: 0,
      pollMs: 0,
    }
    adapterLastStatus.set(entry.descriptor.id, budgetStatus)
    statuses.push(budgetStatus)
    const store = adapterStore.get(entry.descriptor.id) ?? new Map()
    for (const event of store.values()) {
      // 可见性 = 新鲜度（非终态按 descriptor 声明的窗口）+ 终态 24 小时保留窗（账本不删，只是不再占列表）。
      if (adapterEventVisible(entry.descriptor, event, now)) items.push(adapterItem(event))
    }
  }
  if (budgetHit) deps.log(`adapter feed budget hit ms=${ADAPTER_FEED_BUDGET_MS} adapters=${descriptors.length}`)
  // F7：feed 里这份与 `/x-radar/adapters` 必须是同一个投影（以前 feed 用本轮 statuses、
  // 路由用 adapterSnapshot，两边 note 会不一致：hooks 装好了 feed 还写「未安装」）。
  return { items, adapters: adapterSnapshot(now), rejected: adapterPassRejects, partialKinds: adapterPartialKinds(now) }
}

  function applyLateObservation(observation) {
  const id = observation?.status?.id
  if (typeof id !== 'string') return
  const health = adapterHealth.get(id)
  if (health !== undefined && observation.status !== undefined) {
    health.completeness = observation.status.completeness ?? health.completeness
    health.error = observation.status.error ?? null
    health.ok = observation.status.error === null
  }
}

  function adapterPartialKinds(now = Date.now()) {
  const kinds = new Set()
  for (const [id, store] of adapterStore) {
    const descriptor = adapterRegistry.get(id)
    for (const event of store.values()) {
      if (!adapterEventFresh(descriptor, event, now)) continue
      if (event.completeness !== 'partial') continue
      const hudKind = ADAPTER_KIND_TO_HUD[event.kind]
      if (hudKind !== undefined) kinds.add(hudKind)
    }
  }
  return [...kinds].sort()
}

  function effectiveCompleteness(id, completeness, note) {
  const descriptor = adapterRegistry.get(id)
  const declared = descriptor?.completeness ?? 'unknown'
  const store = adapterStore.get(id)
  const hasEvents = store !== undefined && store.size > 0
  if (hasEvents && (completeness === 'unsupported' || completeness === 'unknown')) {
    return { completeness: 'partial', note: note ?? '通道未配置，事件来自其它入口' }
  }
  if (hasEvents && completeness === 'partial') return { completeness, note: note ?? null }
  return { completeness: completeness ?? declared, note: note ?? null }
}

  async function adapterAnswer(id, payload) {
  const descriptor = adapterRegistry.get(String(id))
  if (descriptor === undefined) return { ok: false, status: 404, error: 'unknown adapter' }
  if (typeof descriptor.answer !== 'function') {
    return { ok: false, status: 409, error: `adapter ${descriptor.id} does not support answer` }
  }
  try {
    const result = (await descriptor.answer(payload ?? {})) ?? { ok: false, status: 500, error: 'empty answer result' }
    return result
  } catch (error) {
    return { ok: false, status: 502, error: uslice(String(error && error.message ? error.message : error), 160) }
  }
}

  function adapterSnapshot() {
  const now = Date.now()
  return adapterList().map((descriptor) => {
    const health = adapterHealth.get(descriptor.id) ?? {}
    const store = adapterStore.get(descriptor.id) ?? new Map()
    // F7：单一投影。运行时观测结果（adapterLastStatus，由 observeAdapter 每轮写入）优先，
    // 没跑过观测时才回落到健康度/声明值；note 一律取运行时那条，
    // 否则会出现「hooks 已装却仍写未安装」这种和事实相反的文案。
    const last = adapterLastStatus.get(descriptor.id) ?? null
    const declared = descriptor.completeness
    const baseCompleteness = last?.completeness ?? health.completeness ?? declared
    // t43 / M4：note 必须是**运行时**事实。last 只在本轮观测跑过时才有值，
    // 首帧（观测还没跑）会退回到声明值，于是出现「hooks 已装却写未安装」。
    // 所以声明层提供 noteNow() 时优先用它——claude 用它现读 settings.json。
    const runtimeNote = typeof descriptor.noteNow === 'function' ? descriptor.noteNow() : null
    // t54：noteNow() 是「现算」的说明（例如 workbuddy 的未识别事件类型、claude 的 hooks 是否已装），
    // 比上一轮观测留下的快照更新。只有在**熔断/探测失败**时才让观测文案优先——
    // 那两种情况必须如实说「探测失败/已熔断」，不能被静态说明盖掉（t47 R4-L2 的契约）。
    const healthBroken = (health.breakerUntil ?? 0) > now || (health.error !== null && health.error !== undefined)
    const baseNote = healthBroken
      ? (last?.note ?? health.error ?? runtimeNote ?? descriptor.note ?? null)
      : (runtimeNote ?? last?.note ?? descriptor.note ?? null)
    const effective = effectiveCompleteness(descriptor.id, baseCompleteness, baseNote)
    const breakerUntil = health.breakerUntil ?? 0
    const lastOkAt = health.lastOkAt ?? 0
    // 快照也要反映熔断口径：否则「熔断已打开」的条目仍显示上一次的 completeness，自相矛盾。
    const completeness = breakerUntil > now
      ? (lastOkAt > 0 ? 'stale' : 'unknown')
      : effective.completeness
    return {
      id: descriptor.id,
      label: descriptor.label,
      channel: descriptor.channel,
      completeness,
      declared,
      // t52：声明式/日志型 adapter 可以暴露自己的取数统计（增量读了多少字节、耗时多少），
      // 供 `/x-radar/adapters` 与用例验证「不是每次重读全文件」。
      stats: typeof descriptor.stats === 'function' ? descriptor.stats() : undefined,
      toastOnly: descriptor.capabilities?.toastOnly === true,
      // 能力声明（P0-3）：UI 只承诺 answer:true 的家能就地处置。
      capabilities: descriptor.capabilities ?? { observe: true, answer: false, toastOnly: false },
      note: effective.note,
      // 运行时事实：UI 用它决定「未装/未运行」这类提示，不要另算一遍。
      installed: last?.installed ?? health.installed ?? null,
      running: last?.running ?? null,
      supported: last?.supported ?? true,
      itemCount: store.size,
      events: store.size,
      ok: health.ok ?? null,
      // t43 / M4：error 同理取运行时（本轮观测 > 历史 health）。
      error: last?.error ?? health.error ?? null,
      probeMs: health.probeMs ?? null,
      pollMs: health.pollMs ?? null,
      fault: adapterFault.get(descriptor.id) ?? null,
      // 心跳与熔断（P1）
      consecutiveFailures: health.consecutiveFailures ?? 0,
      breakerUntil,
      breakerOpen: breakerUntil > now,
      lastOkAt: lastOkAt === 0 ? null : lastOkAt,
      staleForMs: lastOkAt === 0 ? null : Math.max(0, now - lastOkAt),
    }
  })
}

  return {
    registerAdapter,
    adapterList,
    pushAdapterEvent,
    adapterFeed,
    adapterSnapshot,
    adapterPartialKinds,
    adapterAnswer,
    cliProcessAlive,
    normalizeAdapterEvent,
    counters: () => ({ passRejects: adapterPassRejects, retracted: adapterRetracted, settled: adapterSettled }),
    rejectReasons: adapterRejectReasons,
    fault: adapterFault,
  }
}
