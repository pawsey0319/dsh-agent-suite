// 双宿主一致性 · Codex 终态（R18「双分发、单核心」，t17 B1 的防回归门）。
//
// 背景：插件 plugins/dsh-task-radar/index.js 的 codexTurnState 曾经自己维护一张终态表，
// 只认 task_complete / task_failed / turn_aborted / turn_canceled / turn_cancelled /
// interrupted / error —— 漏了 `turn_complete`、`shutdown_complete`，也不认 `turn_started`。
// 于是「event_msg/task_started + 同 turn 的 turn_complete」这种真实 rollout
//   插件侧 completed=null → 永远显示 running
//   agent-radar 侧（走 core parseRolloutLines）正确判 done
// 同一份日志在两个宿主上显示成两种状态。这条用例负责同时锁住两边：
// 六种终态 + 一种非终态，两个宿主都必须给出同一个 kind / status / reason。
//
// 断言方式：给两个宿主喂**逐字节相同**的 rollout 文件，各自从自己的 feed 里读结果比对。

import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { createRadarCore, parseRolloutLines } from '../src/index.js'
import { codexAdapter } from '../../agent-radar/src/adapters/codex.js'

const THREAD = '01a2dual-0000-4000-8000-00000000c0de'
const TURN = 'turn-dual-1'

/** rollout 的一行（与真实文件同形：type + payload）。 */
const rec = (value) => JSON.stringify(value)

function dayDir(root, now = new Date()) {
  const y = now.getFullYear()
  const m = String(now.getMonth() + 1).padStart(2, '0')
  const d = String(now.getDate()).padStart(2, '0')
  return join(root, String(y), m, d)
}

function startedLine(atMs) {
  return rec({ type: 'event_msg', payload: { type: 'task_started', turn_id: TURN, started_at: Math.round(atMs / 1000) } })
}

/** §5.3 的六种终态（外加 turn_canceled/turn_cancelled/interrupted 三个历史别名归一到 turn_aborted）。 */
const TERMINALS = [
  { name: 'task_complete', kind: 'done', reason: 'task-complete' },
  { name: 'turn_complete', kind: 'done', reason: 'task-complete' },
  { name: 'turn_aborted', kind: 'failed', reason: 'aborted' },
  { name: 'turn_canceled', kind: 'failed', reason: 'aborted' },
  { name: 'turn_cancelled', kind: 'failed', reason: 'aborted' },
  { name: 'interrupted', kind: 'failed', reason: 'aborted' },
  { name: 'error', kind: 'failed', reason: 'error' },
  { name: 'shutdown_complete', kind: 'failed', reason: 'shutdown' },
  { name: 'task_failed', kind: 'failed', reason: 'task-failed' },
]

function terminalLine(name, atMs) {
  const payload = { type: name, turn_id: TURN, completed_at: Math.round(atMs / 1000) }
  if (name === 'turn_aborted' || name === 'turn_canceled' || name === 'turn_cancelled' || name === 'interrupted') {
    payload.reason = 'user interrupted'
  }
  if (name === 'task_failed') payload.error = 'network unreachable'
  if (name === 'error') payload.message = 'stream broke'
  if (name === 'task_complete' || name === 'turn_complete') payload.last_agent_message = '已经跑完了'
  // error / task_failed / shutdown_complete 在真实 rollout 里是**顶层** type；
  // 其余在 event_msg.payload.type 里。两条路径都要覆盖到（core 两个都认）。
  const topLevel = name === 'error' || name === 'task_failed' || name === 'shutdown_complete'
  return topLevel ? rec({ type: name, payload }) : rec({ type: 'event_msg', payload })
}

function rolloutFor(terminalName, atMs) {
  const lines = [
    rec({ type: 'session_meta', payload: { id: THREAD, cwd: '/tmp/dual-codex' } }),
    rec({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '跑一下这个' }] } }),
    startedLine(atMs - 30_000),
  ]
  if (terminalName !== null) lines.push(terminalLine(terminalName, atMs))
  return lines.join('\n') + '\n'
}

test('core 的六种终态分类（§5.3 表）', () => {
  const atMs = Date.now() - 5_000
  for (const entry of TERMINALS) {
    const parsed = parseRolloutLines(rolloutFor(entry.name, atMs).split('\n').filter((l) => l.trim() !== ''))
    assert.notEqual(parsed.terminal, null, `${entry.name} 必须被识别为终态`)
    assert.equal(parsed.terminal.kind, entry.kind, `${entry.name} 的 kind 应为 ${entry.kind}`)
    const reason = entry.kind === 'done'
      ? parsed.terminal.reason
      : (String(parsed.terminal.reason).startsWith('aborted:') ? 'aborted' : parsed.terminal.reason)
    assert.equal(reason, entry.reason, `${entry.name} 的 reason 应为 ${entry.reason}（实得 ${parsed.terminal.reason}）`)
  }
})

test('双宿主一致：六种终态 + 非终态在 agent-radar 与 DSH 插件上结论相同', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dual-codex-'))
  const codexRoot = join(root, 'sessions')
  const dir = dayDir(codexRoot)
  mkdirSync(dir, { recursive: true })
  const atMs = Date.now() - 5_000

  // 一个 rollout 一个终态；最后再加一个「只有 started、没有终态」的，用来钉住 running。
  const cases = TERMINALS.map((entry, index) => ({
    ...entry,
    thread: `${THREAD}-${String(index).padStart(2, '0')}`,
  }))
  const runningThread = `${THREAD}-running`
  for (const entry of cases) {
    const text = rolloutFor(entry.name, atMs).split(THREAD).join(entry.thread)
    writeFileSync(join(dir, `rollout-${entry.thread}.jsonl`), text)
  }
  writeFileSync(
    join(dir, `rollout-${runningThread}.jsonl`),
    [rec({ type: 'session_meta', payload: { id: runningThread, cwd: '/tmp/dual-codex' } }), startedLine(Date.now())].join('\n') + '\n',
  )

  let pluginRoot
  t.after(() => {
    rmSync(root, { recursive: true, force: true })
    if (pluginRoot !== undefined) rmSync(pluginRoot, { recursive: true, force: true })
  })

  // ── 宿主 A：独立包 agent-radar（core + codexAdapter）──────────────────────
  const core = createRadarCore({ log: () => {}, processAlive: () => null })
  core.registerAdapter(codexAdapter({ sessionsDir: codexRoot }))
  const feedA = await core.adapterFeed({})
  const bySessionA = new Map()
  for (const item of feedA.items) {
    if (item.agent !== 'codex') continue
    bySessionA.set(String(item.sessionRef), item)
  }

  // ── 宿主 B：DSH 插件（真 apply 到假宿主，从它自己的 feed 读）──────────────
  pluginRoot = mkdtempSync(join(tmpdir(), 'dual-codex-plugin-'))
  const bridge = join(pluginRoot, 'bridge')
  mkdirSync(bridge, { recursive: true })
  const priorBridge = process.env.DSH_AGENT_BRIDGE_DIR
  const priorCodex = process.env.DSH_TASK_RADAR_CODEX_DIR
  const priorHud = process.env.DSH_TASK_RADAR_HUD
  const priorProc = process.env.DSH_TASK_RADAR_FAKE_PROC
  process.env.DSH_AGENT_BRIDGE_DIR = bridge
  process.env.DSH_TASK_RADAR_CODEX_DIR = codexRoot
  process.env.DSH_TASK_RADAR_HUD = '0'
  // 插件与 core 的 stale-running 兜底都看进程；固定「有进程」才能验到 running 而不是 process-exited。
  process.env.DSH_TASK_RADAR_FAKE_PROC = '1'
  t.after(() => {
    for (const [key, value] of [
      ['DSH_AGENT_BRIDGE_DIR', priorBridge],
      ['DSH_TASK_RADAR_CODEX_DIR', priorCodex],
      ['DSH_TASK_RADAR_HUD', priorHud],
      ['DSH_TASK_RADAR_FAKE_PROC', priorProc],
    ]) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })

  const mod = await import('../../../plugins/dsh-task-radar/index.js')
  let captured = null
  const webServer = { port: 18199, register(spec) { captured = spec; return () => {} } }
  mod.apply({
    webServer,
    get(id) {
      if (id === 'webServer') return webServer
      if (id === 'sessionController') return { list: async () => ({ source: 'fake', items: [] }) }
      if (id === 'typertGateway') return { getPendingRemoteEvents: () => [], hasLiveClient: () => false }
      if (id === 'jobs') return { list: () => [], events: { subscribe() { return () => {} } } }
      return undefined
    },
    effect(fn) { fn(); return () => {} },
    on() { return () => {} },
  })
  assert.notEqual(captured, null, '插件未注册 webServer 资源')

  const res = await captured.resource(new Request('http://127.0.0.1:18199/x-radar/radar?cb=0'))
  const body = await res.json()
  const rowsB = (body.items ?? []).filter((item) => item.agent === 'codex')
  const bySessionB = new Map()
  for (const item of rowsB) bySessionB.set(String(item.sessionRef), item)

  const describe = (item) => (item === undefined ? 'MISSING' : `${item.kind}/${item.status}/reason=${item.reason}`)

  // ── 逐个终态对齐 ────────────────────────────────────────────────────────
  for (const entry of cases) {
    // core 的终态 kind 是 done/failed；HUD 条目把它投影成 session/run（core adapterItem，spec §2.4）。
    const wantKind = entry.kind === 'done' ? 'session' : 'run'
    const wantStatus = entry.kind === 'done' ? 'done' : 'failed'
    const a = bySessionA.get(entry.thread)
    const b = bySessionB.get(entry.thread)

    assert.notEqual(a, undefined, `agent-radar 端遗漏 ${entry.name}（thread=${entry.thread}）`)
    assert.notEqual(b, undefined, `DSH 插件端遗漏 ${entry.name}（thread=${entry.thread}）—— 这正是 B1 的原始缺陷`)
    assert.equal(a.kind, wantKind, `agent-radar 端 ${entry.name} 的 kind 应为 ${wantKind}（实得 ${describe(a)}）`)
    assert.equal(b.kind, wantKind, `DSH 插件端 ${entry.name} 的 kind 应为 ${wantKind}（实得 ${describe(b)}）—— B1 回归`)
    assert.equal(a.status, wantStatus, `agent-radar 端 ${entry.name} 的 status 应为 ${wantStatus}（实得 ${describe(a)}）`)
    assert.equal(b.status, wantStatus, `DSH 插件端 ${entry.name} 的 status 应为 ${wantStatus}（实得 ${describe(b)}）`)
    // 两端必须逐字段一致：同一份日志不允许两个宿主得出不同结论。
    assert.equal(b.kind, a.kind, `${entry.name}：两端 kind 分叉（A=${describe(a)} / B=${describe(b)}）`)
    assert.equal(b.status, a.status, `${entry.name}：两端 status 分叉（A=${describe(a)} / B=${describe(b)}）`)
    assert.equal(b.reason, a.reason, `${entry.name}：两端 reason 分叉（A=${describe(a)} / B=${describe(b)}）`)
  }

  // ── 非终态：只有 task_started 的两端都必须是 running ──────────────────────
  const aRun = bySessionA.get(runningThread)
  const bRun = bySessionB.get(runningThread)
  assert.notEqual(aRun, undefined, 'agent-radar 端遗漏 running 样本')
  assert.notEqual(bRun, undefined, 'DSH 插件端遗漏 running 样本')
  assert.equal(aRun.status, 'running', `agent-radar 端非终态应为 running（实得 ${describe(aRun)}）`)
  assert.equal(bRun.status, 'running', `DSH 插件端非终态应为 running（实得 ${describe(bRun)}）`)

  // ── 反向守卫：turn_complete 不能被当成「非终态」漏掉 ────────────────────────
  // 这是 B1 用户可见症状最直接的一条：老插件只认 task_complete，turn_complete 一律 running。
  const turnComplete = cases.find((entry) => entry.name === 'turn_complete')
  assert.notEqual(turnComplete, undefined, '夹具里必须有 turn_complete')
  assert.equal(bySessionB.get(turnComplete.thread).status, 'done', 'turn_complete 必须落 done（B1 前插件端是 running）')
})
