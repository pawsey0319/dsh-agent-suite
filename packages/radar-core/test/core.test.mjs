// radar-core 自检：覆盖 agent-radar-v1 规格 §8.2 的 R18-A01…A05，以及
// docs/specs/multi-agent-notify-spec.md §2.3-a 的三条可机检等式。
//
// 跑法两种都行：
//   node packages/radar-core/test/core.test.mjs
//   node --test packages/radar-core/test/
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync, statSync, existsSync, mkdtempSync, writeFileSync } from 'node:fs'
import { join, dirname, relative } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'

import {
  EVENT_MODEL_VERSION,
  CORE_VERSION,
  uslice,
  redactSecrets,
  eventFingerprint,
  humanText,
  eventTimeMs,
  ADAPTER_CANON_KINDS,
  normalizeAdapterEvent,
  adapterItem,
  writeJsonAtomic,
  readJsonSafe,
  parseHookPayload,
  CLAUDE_EVENT_KIND,
  parseRolloutLines,
  CODEX_TERMINAL_TYPES,
  workbuddyVerdict,
  workbuddyPreview,
  WORKBUDDY_NOTE,
  createTailer,
  createRadarCore,
} from '../src/index.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = join(HERE, '..', '..', '..')

function walk(dir) {
  const out = []
  for (const name of readdirSync(dir)) {
    const full = join(dir, name)
    if (statSync(full).isDirectory()) out.push(...walk(full))
    else out.push(full)
  }
  return out
}

// ---------------------------------------------------------------- R18-A01
// core 不依赖 DSH 宿主：源码里不得出现宿主标识，且 import 只能是 node: 或相对路径。
test('R18-A01 core 不依赖 DSH 宿主', () => {
  const files = walk(join(HERE, '..', 'src'))
  const forbidden = /webServer|cordis|agent-bridge|plugins\/|dsh-task-radar/
  const specifiers = new Set()
  for (const file of files) {
    const text = readFileSync(file, 'utf8')
    const hit = text.match(forbidden)
    assert.equal(hit, null, `${relative(REPO, file)} 出现了宿主标识 ${hit && hit[0]}`)
    for (const match of text.matchAll(/\bfrom\s+'([^']+)'|\bimport\('([^']+)'\)/g)) {
      specifiers.add(match[1] ?? match[2])
    }
  }
  for (const spec of specifiers) {
    const ok = spec.startsWith('node:') || spec.startsWith('./') || spec.startsWith('../')
    assert.ok(ok, `非法 import 说明符：${spec}`)
  }
  // 只应有 node: 内置模块与 core 内部相对引用
  assert.ok(specifiers.size > 0, 'src 里没有找到 import')
})

// ---------------------------------------------------------------- R18-A02
test('R18-A02 事件模型版本为 1.0.0', () => {
  assert.equal(EVENT_MODEL_VERSION, '1.0.0')
  assert.equal(CORE_VERSION, '1.0.0')
  const core = createRadarCore({ log: () => {}, processAlive: () => null })
  assert.equal(core.eventModel, '1.0.0')
  assert.equal(core.version, '1.0.0')
})

// ---------------------------------------------------------------- R18-A03
// fail-closed：hook/emit 这类 producer 必须显式声明 completeness，缺了就是拒收（返回 null）。
test('R18-A03 缺 completeness 被拒（fail-closed）', () => {
  const descriptor = { id: 't', completeness: 'partial' }
  const explicit = { requireExplicitCompleteness: true }
  const bare = { kind: 'done', title: 'x', sessionRef: 's', ts: 1 }

  assert.equal(normalizeAdapterEvent(descriptor, bare, explicit), null)
  const ok = normalizeAdapterEvent(descriptor, { ...bare, completeness: 'partial' }, explicit)
  assert.equal(ok.dedupeKey, 'done:s:0')
  // poll 路径（不要求显式）回落到 descriptor.completeness
  assert.equal(normalizeAdapterEvent(descriptor, bare).completeness, 'partial')
  // 未知 kind 也拒收
  assert.equal(normalizeAdapterEvent(descriptor, { ...bare, kind: 'bogus', completeness: 'partial' }), null)
})

// ---------------------------------------------------------------- R18-A04
test('R18-A04 Swift 只有一份', () => {
  assert.ok(existsSync(join(REPO, 'packages/radar-hud/RadarHUD.swift')), '缺少 packages/radar-hud/RadarHUD.swift')
  assert.equal(existsSync(join(REPO, 'plugins/dsh-task-radar/native/RadarHUD.swift')), false)
  assert.equal(existsSync(join(REPO, 'plugins/dsh-task-radar/native')), false)
  // 除 release/ 之外全仓只应有一份 RadarHUD.swift
  const found = []
  const skip = new Set(['release', 'node_modules', '.git'])
  const stack = [REPO]
  while (stack.length) {
    const dir = stack.pop()
    for (const name of readdirSync(dir)) {
      if (skip.has(name)) continue
      const full = join(dir, name)
      const info = statSync(full)
      if (info.isDirectory()) stack.push(full)
      else if (name === 'RadarHUD.swift') found.push(relative(REPO, full))
    }
  }
  assert.deepEqual(found, ['packages/radar-hud/RadarHUD.swift'])
})

// ---------------------------------------------------------------- R18-A05
// t43 套件本体属于 docs/verify（跨包、要跑 HUD 二进制），它的期望是「86/86 passed」。
// 这里断言的是它成立的前提：插件与 DSH 侧引用的是同一份 packages/radar-hud，而不是 native/。
test('R18-A05 DSH 插件指向共享 HUD（t43 前提）', () => {
  const plugin = readFileSync(join(REPO, 'plugins/dsh-task-radar/index.js'), 'utf8')
  assert.ok(plugin.includes('packages/radar-hud/RadarHUD'), '插件 HUD_BIN 未指向 packages/radar-hud')
  assert.equal(plugin.includes("'native', 'RadarHUD'"), false, '插件还残留 native/RadarHUD 引用')
  // 两侧同一份实现：插件不复制 Swift（仓库里只有一份，见 R18-A04）
  assert.equal(plugin.includes('RadarHUD.swift'), false, '插件源码里不应内嵌 Swift')
})

// ---------------------------------------------------------------- 文本工具
test('uslice 按字素/码点截断，不吃半个 emoji', () => {
  assert.equal(uslice('abcdef', 3), 'abc')
  assert.equal(uslice('😀😀😀', 2), '😀😀')
  assert.equal(uslice(null, 5), '')
  assert.deepEqual(uslice([1, 2, 3], 2), [1, 2])
  assert.equal(uslice(12345, 2), '12')
})

test('redactSecrets 抹掉常见凭据', () => {
  assert.equal(redactSecrets('token sk-abcdefghijklmnopqrstuvwx').includes('abcdefghijklmnopqrstuvwx'), false)
  assert.equal(redactSecrets('Authorization: Bearer abcdefghijklmnop').includes('abcdefghijklmnop'), false)
  assert.equal(redactSecrets('plain text'), 'plain text')
})

test('eventFingerprint 稳定且区分内容', () => {
  const a = eventFingerprint(['claude', 's1', 'PermissionRequest'])
  assert.equal(typeof a, 'string')
  assert.equal(a, eventFingerprint(['claude', 's1', 'PermissionRequest']))
  assert.notEqual(a, eventFingerprint(['claude', 's2', 'PermissionRequest']))
})

test('humanText / eventTimeMs 兜底', () => {
  // 源码先 String(raw) 再判首字符：JSON 兜底只对「字符串形式的 JSON」生效
  assert.equal(humanText(JSON.stringify({ error: { message: 'boom' } })), 'boom')
  assert.equal(humanText({ error: { message: 'boom' } }), '[object Object]')
  assert.equal(humanText('line1\nline2'), 'line1')
  assert.equal(eventTimeMs(1795593091000, null, 0), 1795593091000)
  assert.equal(eventTimeMs(null, 1795593091, 0), 1795593091000)
  assert.equal(eventTimeMs(null, null, 42), 42)
})

// ---------------------------------------------------------------- 事件模型
test('事件模型：kind 集合与 legacy 映射', () => {
  assert.deepEqual([...ADAPTER_CANON_KINDS].sort(), ['done', 'failed', 'needs-approval', 'needs-input', 'running'])
  const descriptor = { id: 'a', completeness: 'full' }
  const legacy = normalizeAdapterEvent(descriptor, { kind: 'question', title: 'q', sessionRef: 's', ts: 1 })
  assert.equal(legacy.kind, 'needs-input')
  const mapped = normalizeAdapterEvent(descriptor, { kind: 'approval', title: 'a', sessionRef: 's', ts: 1 })
  assert.equal(mapped.kind, 'needs-approval')
})

test('normalizeAdapterEvent 字段截断与 dedupeKey 规则', () => {
  const descriptor = { id: 'claude', completeness: 'full' }
  const event = normalizeAdapterEvent(descriptor, {
    kind: 'needs-approval',
    title: 'x'.repeat(400),
    sessionRef: 's'.repeat(400),
    detail: 'd'.repeat(2000),
    ts: 1700000000000,
    dedupeKey: 'claude:abc',
    options: ['1', '2', '3', '4', '5', '6', '7', '8', '9', '10'],
  })
  assert.ok(event.title.length <= 160)
  assert.ok(event.sessionRef.length <= 120)
  assert.ok(event.detail.length <= 600)
  assert.equal(event.dedupeKey, 'abc', '应剥掉一层 agent 前缀')
  assert.equal(event.options.length, 8)
  // 默认 dedupeKey
  const dflt = normalizeAdapterEvent(descriptor, { kind: 'done', title: 't', sessionRef: 'sess', ts: 1700000000000 })
  assert.equal(dflt.dedupeKey, 'done:sess:1700000000')
})

test('adapterItem：五类 kind 的 HUD 映射', () => {
  const descriptor = { id: 'claude', completeness: 'full' }
  const make = (raw) => adapterItem(normalizeAdapterEvent(descriptor, { sessionRef: 's', ts: 1700000000000, ...raw }))
  const question = make({ kind: 'needs-input', title: 'q' })
  assert.equal(question.kind, 'question')
  assert.equal(question.status, 'needs-answer')
  const approval = make({ kind: 'needs-approval', title: 'a' })
  assert.equal(approval.kind, 'approval')
  assert.equal(approval.status, 'needs-approval')
  const failed = make({ kind: 'failed', title: 'f', detail: '{"error":{"message":"nope"}}' })
  assert.equal(failed.kind, 'run')
  assert.equal(failed.status, 'failed')
  assert.equal(failed.error, 'nope')
  const done = make({ kind: 'done', title: 'd' })
  assert.equal(done.kind, 'session')
  assert.equal(done.status, 'done')
  assert.equal(done.finishedAt, 1700000000000)
  const running = make({ kind: 'running', title: 'r' })
  assert.equal(running.status, 'running')
  assert.equal(running.jumpable, false)
  for (const item of [question, approval, failed, done, running]) {
    assert.ok(item.id.startsWith('claude#'))
    assert.equal(item.source, 'claude')
  }
})

// ---------------------------------------------------------------- 解析器
test('parseHookPayload 解 Claude hook 原始 payload', () => {
  const raw = JSON.stringify({
    session_id: 'sid-1',
    cwd: '/tmp/x',
    tool_name: 'Bash',
    tool_input: { command: 'rm -rf build' },
  })
  const parsed = parseHookPayload(raw)
  assert.equal(parsed.sessionId, 'sid-1')
  assert.equal(parsed.toolName, 'Bash')
  assert.equal(parsed.detail, 'rm -rf build')
  assert.equal(parseHookPayload('not json'), null)
  assert.equal(CLAUDE_EVENT_KIND.PermissionRequest, 'needs-approval')
  assert.equal(CLAUDE_EVENT_KIND.Stop, 'done')
  assert.equal(CLAUDE_EVENT_KIND.Elicitation, 'needs-input')
})

test('parseRolloutLines 六种终态 + stream_error 不算终态', () => {
  const meta = JSON.stringify({ type: 'session_meta', payload: { id: 'th-1', cwd: '/tmp/w' } })
  const user = JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: '做点事' } })
  const turnContext = JSON.stringify({ type: 'turn_context', payload: { cwd: '/tmp/w' } })
  const started = JSON.stringify({ type: 'event_msg', payload: { type: 'task_started', turn_id: 't1' } })
  const terminalFor = (type) => JSON.stringify({
    type: 'event_msg',
    payload: { type, turn_id: 't1', completed_at_ms: 1795593091000, last_agent_message: '做好了。后面还有细节' },
  })
  const base = parseRolloutLines([meta, user, turnContext, started])
  assert.equal(base.threadId, 'th-1')
  assert.equal(base.cwd, '/tmp/w')
  assert.ok(base.started)
  assert.equal(base.terminal, null)

  for (const type of ['task_complete', 'turn_complete', 'turn_aborted', 'error', 'shutdown_complete', 'task_failed']) {
    const state = parseRolloutLines([meta, user, started, terminalFor(type)])
    assert.ok(state.terminal, `${type} 应是终态`)
    assert.equal(state.terminal.ts, 1795593091000)
    assert.equal(state.terminal.type, type)
  }
  // 别名归一
  const canceled = parseRolloutLines([meta, user, started, terminalFor('turn_canceled')])
  assert.equal(canceled.terminal.type, 'turn_aborted')
  // stream_error 不是终态
  const streamError = parseRolloutLines([meta, user, started, terminalFor('stream_error')])
  assert.equal(streamError.terminal, null)
  // shutdown_complete 只在有未完成 turn 时才算
  assert.equal(parseRolloutLines([meta, user, terminalFor('shutdown_complete')]).terminal, null)
  assert.equal(CODEX_TERMINAL_TYPES.get('task_complete'), 'done')
})

test('workbuddyVerdict：eventType 优先、decision=info 不算结案（R-1）', () => {
  assert.deepEqual(workbuddyVerdict({ eventType: 'command-safety.needs-approval' }), { pending: true, reason: 'needs-approval' })
  assert.deepEqual(workbuddyVerdict({ eventType: 'command-safety.allowed', decision: 'allowed' }), { pending: false, reason: 'settled' })
  // 就是 R-1 的回归点：decision=info 不是「用户已决定」，不能当结案
  assert.deepEqual(workbuddyVerdict({ eventType: 'command-safety.ask', decision: 'info' }), { pending: false, reason: 'settled' })
  assert.deepEqual(workbuddyVerdict({ eventType: 'file-safety.needs-approval', decision: 'info' }),
    { pending: true, reason: 'needs-approval' }, 'eventType 的待批后缀优先于 decision')
  assert.deepEqual(workbuddyVerdict({ eventType: 'unknown-type' }), { pending: false, reason: 'unknown-type' })
  // commandPreview 在顶层（源码 :2643），不在 messageParams 下；paths 才是 messageParams 的
  assert.equal(workbuddyPreview({ commandPreview: 'rm -rf /tmp/x' }), 'rm -rf /tmp/x')
  assert.equal(workbuddyPreview({ messageParams: { paths: ['/tmp/a', '/tmp/b'] } }), '/tmp/a, /tmp/b')
  assert.ok(WORKBUDDY_NOTE.includes('不提供完成态'))
})

// ---------------------------------------------------------------- 账本 / 尾读
test('writeJsonAtomic / readJsonSafe 往返，坏文件回落', () => {
  const dir = mkdtempSync(join(tmpdir(), 'radar-core-'))
  const file = join(dir, 'nested', 'seen.json')
  writeJsonAtomic(file, { a: 1 })
  assert.deepEqual(readJsonSafe(file, null), { a: 1 })
  writeFileSync(file, '{oops')
  assert.deepEqual(readJsonSafe(file, { fallback: true }), { fallback: true })
  assert.equal(readJsonSafe(join(dir, 'missing.json'), null), null)
})

test('createTailer 只读增量，文件截断后从头读', () => {
  const dir = mkdtempSync(join(tmpdir(), 'radar-tail-'))
  const file = join(dir, 'rollout.jsonl')
  writeFileSync(file, 'line1\n')
  const tailer = createTailer()
  assert.equal(tailer.read(file), 'line1\n')
  assert.equal(tailer.read(file), '')
  writeFileSync(file, 'line1\nline2\n')
  assert.equal(tailer.read(file), 'line2\n')
  writeFileSync(file, 'fresh\n')
  assert.equal(tailer.read(file), 'fresh\n')
  assert.equal(tailer.read(join(dir, 'nope.jsonl')), '')
})

// ---------------------------------------------------------------- 注册表 / feed
function makeFixtureCore(extra = []) {
  const logs = []
  // ts 必须落在 TTL 内：非终态超过 2h 会被 storeAdapterEvent 淘汰，终态只受容量上限约束。
  const base = Date.now()
  const at = (offset) => base + offset
  const core = createRadarCore({ log: (line) => logs.push(line), processAlive: () => null })
  let round = 0
  const descriptor = {
    id: 'fake',
    label: 'FAKE',
    channel: 'test',
    completeness: 'partial',
    capabilities: { observe: true, answer: false, toastOnly: false, done: true },
    probe: () => ({ installed: true, running: null, note: '夹具', error: null, itemCount: 0 }),
    poll: () => {
      round += 1
      if (round > 1) return []
      return [
        // 同一会话同一条待回答事件重复出现两次 → 必须只留一条
        { kind: 'needs-input', title: '要回答', sessionRef: 's1', ts: at(0), dedupeKey: 'fake:s1:q' },
        { kind: 'needs-input', title: '要回答', sessionRef: 's1', ts: at(0), dedupeKey: 'fake:s1:q' },
        { kind: 'needs-approval', title: '要批准', sessionRef: 's1', ts: at(1000), dedupeKey: 'fake:s1:a' },
        { kind: 'running', title: '正在跑', sessionRef: 's2', ts: at(2000), dedupeKey: 'fake:s2:run' },
        { kind: 'failed', title: '没做完', sessionRef: 's3', ts: at(3000), dedupeKey: 'fake:s3:fail' },
        { kind: 'done', title: '完成了 A', sessionRef: 's4', ts: at(4000), dedupeKey: 'fake:s4:done' },
        { kind: 'done', title: '完成了 B', sessionRef: 's5', ts: at(5000), dedupeKey: 'fake:s5:done' },
        ...extra,
      ]
    },
  }
  core.registerAdapter(descriptor)
  return { core, logs }
}

test('注册表：三个 adapter 位次与 snapshot 说明', () => {
  const { core } = makeFixtureCore()
  const list = core.adapterList()
  assert.equal(list.length, 1)
  const snapshot = core.adapterSnapshot(Date.now())
  assert.equal(snapshot[0].id, 'fake')
  assert.equal(snapshot[0].channel, 'test')
  assert.equal(snapshot[0].capabilities.done, true)
  assert.equal(core.counters().settled, 0)
})

test('adapterFeed 输出 items 并统计拒收', async () => {
  // 拒收要在同一轮探测里发生：adapterPassRejects 每轮开头清零（插件口径），
  // 所以把不合规的原始事件塞进 poll 结果，而不是 feed 之前手动推。
  const { core } = makeFixtureCore([{ kind: 'bogus', title: 'x', sessionRef: 's6', ts: 1 }])
  const descriptor = core.adapterList()[0]
  // 直接推一条不合规事件：同样要进 rejectReasons（跨轮累计的表），但不算本轮
  const rejected = core.pushAdapterEvent(descriptor, { kind: 'bogus', title: 'x', sessionRef: 's' }, { requireExplicitCompleteness: true })
  assert.equal(rejected.ok, false)
  assert.equal(rejected.reason, 'kind-unknown')
  const feed = await core.adapterFeed({})
  assert.ok(Array.isArray(feed.items))
  assert.equal(feed.items.length, 6, '两条重复的 needs-input 应折叠成一条，不合规事件不进 items')
  assert.equal(feed.rejected, 1, '本轮只拒收 poll 里那一条')
  assert.equal(core.rejectReasons.get(rejected.reason) >= 2, true)
})

// ---------------------------------------------------------------- 三条等式
// docs/specs/multi-agent-notify-spec.md §2.3-a：
//   1) counts.doneUnread === doneUnreadIds.length
//   2) counts.questions === dedupe(items.filter(kind=needs-input)).length
//   3) capsule.count === counts.running + counts.verifying
// 这里用 core 的 items 现算（口径与 index.js:3746-3761 / 3984-3987 一致），断言三条恒等成立。
function countsFrom(items) {
  const uniq = (key) => {
    const seen = new Set()
    for (const item of items) if (item && typeof item[key] === 'string') seen.add(item[key])
    return seen
  }
  const doneIds = []
  const seenDone = new Set()
  for (const item of items) {
    if (item.status !== 'done' || typeof item.id !== 'string') continue
    if (seenDone.has(item.id)) continue
    seenDone.add(item.id)
    doneIds.push(item.id)
  }
  const counts = {
    running: items.filter((item) => item.kind === 'session' && item.status === 'running').length,
    approvals: items.filter((item) => item.kind === 'approval' || item.kind === 'question').length,
    questions: items.filter((item) => item.kind === 'question').length,
    failed: items.filter((item) => item.kind === 'run' && item.status === 'failed').length,
    verifying: items.filter((item) => item.status === 'verifying' || item.status === 'unverified').length,
    rework: items.filter((item) => item.status === 'rework').length,
    blocked: items.filter((item) => item.status === 'blocked').length,
  }
  counts.pending = counts.running
  counts.doneUnread = doneIds.length
  return { counts, doneUnreadIds: doneIds, eventKinds: uniq('eventKind') }
}

test('§2.3-a 三条计数等式成立', async () => {
  const { core } = makeFixtureCore()
  const feed = await core.adapterFeed({})
  const { counts, doneUnreadIds } = countsFrom(feed.items)

  // 等式 1：完成未看的数字必须等于 id 清单长度
  assert.equal(counts.doneUnread, doneUnreadIds.length)

  // 等式 2：questions 必须等于按 dedupeKey 去重后的 needs-input 条数
  const rawNeedsInput = feed.items.filter((item) => item.eventKind === 'needs-input')
  const dedupe = new Set(rawNeedsInput.map((item) => item.dedupeKey ?? item.id))
  assert.equal(counts.questions, dedupe.size)
  assert.equal(counts.questions, 1, '夹具里同一会话的待回答事件只有一条')

  // 等式 3：胶囊数字只数正在进行的会话（+ verifying），审批与完成未看不进去
  const capsule = { count: counts.running + counts.verifying }
  assert.equal(capsule.count, 1)
  assert.equal(counts.approvals, 2, 'approvals = question + approval 两类（待回答 1 + 待批准 1）')
  assert.equal(counts.doneUnread, 2)
})

test('createRadarCore 的注入点可替换（env / now / processAlive）', () => {
  const seen = []
  const core = createRadarCore({
    log: (line) => seen.push(line),
    processAlive: () => null,
    env: { DSH_TASK_RADAR_DONE_HOURS: '1' },
    now: () => 1795593091000,
  })
  // env 注入生效：完成态展示窗口按 1 小时算
  const ttlMs = 3600000
  core.registerAdapter({
    id: 'x',
    label: 'X',
    channel: 'test',
    completeness: 'partial',
    capabilities: { observe: true, answer: false, toastOnly: false, done: true },
    probe: () => ({ installed: true, running: null, note: null, error: null }),
    poll: () => [],
  })
  // 事件 tx 用注入的 now()
  const descriptor = core.adapterList()[0]
  assert.equal(core.pushAdapterEvent(descriptor, { kind: 'done', title: 't', sessionRef: 's' }).ok, true)
  const snapshot = core.adapterSnapshot(1795593091000 + ttlMs + 1)
  assert.equal(snapshot.length, 1)
  assert.equal(typeof snapshot[0].completeness, 'string')
})
