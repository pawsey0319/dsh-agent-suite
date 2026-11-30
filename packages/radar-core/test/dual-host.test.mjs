// 双宿主一致性（R18「双分发、单核心」，t6 B-1 的防回归门）。
//
// 背景：插件 plugins/dsh-task-radar/index.js 与独立包 packages/agent-radar 曾经各带一份
// WorkBuddy 判定，两边的「decision=info 算不算结案」结论相反——
//   · 旧插件：WORKBUDDY_SETTLED_DECISIONS 含 'info' → 判 settled，不出条目
//   · core：按 eventType 后缀优先 → file-safety.needs-approval 判 pending，出「等批准」
// 真机 W-6 采样到的正是 `{eventType:'file-safety.needs-approval', decision:'info'}`，
// 于是同一份 audit-log 在两个宿主上显示成两种状态。B-1 把判定收敛进 core 之后，
// 这条用例负责**同时**锁住两个宿主的结论，谁再分叉谁失败。
//
// 断言方式刻意选「同一份记录 → 同一结论」：不比对实现细节，也不要求插件再导出一份判定，
// 而是让插件真的 apply 到一个假宿主上，再从它自己的 /x-radar/radar 响应里读结果。

import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { createRadarCore, workbuddyVerdict } from '../src/index.js'
import { workbuddyAdapter } from '../../agent-radar/src/adapters/workbuddy.js'

// timestamp 必须是「现在」：事件 TTL 2h（spec §2.4），写死的历史时间戳会被 adapter 当过期丢弃。
// 这条是 t6 M-2 的教训——规格正文里照抄 fixed 时间戳的验收命令一度全部复现不了。
function pendingRecord(now = Date.now()) {
  return {
    category: 'file-safety',
    eventType: 'file-safety.needs-approval',
    decision: 'info',
    toolCallId: 'call-b1',
    sessionId: 'sess-b1',
    timestamp: now,
  }
}

function todayAuditName(now = new Date()) {
  const y = now.getFullYear()
  const m = String(now.getMonth() + 1).padStart(2, '0')
  const d = String(now.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}.jsonl`
}

test('core 判 pending：decision=info 不是用户已决定（R-1 的原始结论）', () => {
  assert.deepEqual(workbuddyVerdict(pendingRecord()), { pending: true, reason: 'needs-approval' })
})

test('双宿主一致：同一份 audit 记录在 agent-radar 与 DSH 插件上都是「等批准」', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dual-host-'))
  const audit = join(root, 'audit-log')
  mkdirSync(audit, { recursive: true })
  writeFileSync(join(audit, todayAuditName()), JSON.stringify(pendingRecord()) + '\n')

  let pluginRoot
  let captured = null
  t.after(() => {
    if (pluginRoot !== undefined) rmSync(pluginRoot, { recursive: true, force: true })
    rmSync(root, { recursive: true, force: true })
  })

  // ── 宿主 A：独立包 agent-radar（直接用 adapter + core）───────────────────
  const core = createRadarCore({ log: () => {}, processAlive: () => null })
  const descriptor = core.registerAdapter(workbuddyAdapter({ auditDir: audit }))
  const feedA = await core.adapterFeed({})
  const pendingA = feedA.items.filter((item) => item.agent === 'workbuddy')

  assert.equal(pendingA.length, 1, 'agent-radar 宿主：file-safety.needs-approval + decision=info 必须出 1 条待批')
  assert.equal(pendingA[0].status, 'needs-approval')
  assert.equal(pendingA[0].kind, 'approval')
  assert.equal(descriptor.capabilities.done, false, 'workbuddy 不提供完成态（fail-closed）')

  // ── 宿主 B：DSH 插件（真 apply 到假宿主，从它自己的 feed 读）──────────────
  // 每个宿主用自己的临时 bridge 目录：t43 那类用例的隔离口径，避免污染 ~/.dsh/agent-bridge。
  pluginRoot = mkdtempSync(join(tmpdir(), 'dual-host-plugin-'))
  const bridge = join(pluginRoot, 'bridge')
  mkdirSync(bridge, { recursive: true })
  const priorBridge = process.env.DSH_AGENT_BRIDGE_DIR
  const priorAudit = process.env.DSH_TASK_RADAR_WORKBUDDY_AUDIT
  const priorHud = process.env.DSH_TASK_RADAR_HUD
  process.env.DSH_AGENT_BRIDGE_DIR = bridge
  process.env.DSH_TASK_RADAR_WORKBUDDY_AUDIT = audit
  process.env.DSH_TASK_RADAR_HUD = '0'
  t.after(() => {
    for (const [key, value] of [
      ['DSH_AGENT_BRIDGE_DIR', priorBridge],
      ['DSH_TASK_RADAR_WORKBUDDY_AUDIT', priorAudit],
      ['DSH_TASK_RADAR_HUD', priorHud],
    ]) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })

  const mod = await import('../../../plugins/dsh-task-radar/index.js')
  const webServer = { port: 18199, register(spec) { captured = spec; return () => {} } }
  const ctx = {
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
  }
  mod.apply(ctx)
  assert.notEqual(captured, null, '插件未注册 webServer 资源')

  const res = await captured.resource(new Request('http://127.0.0.1:18199/x-radar/radar?cb=0'))
  const body = await res.json()
  const pendingB = (body.items ?? []).filter((item) => item.agent === 'workbuddy')

  assert.equal(pendingB.length, 1, 'DSH 插件宿主：同一条记录也必须是 1 条待批（B-1 前这里是 0）')
  assert.equal(pendingB[0].status, 'needs-approval')
  assert.equal(pendingB[0].kind, 'approval')

  // ── 一致性：两个宿主的结论必须逐字段可对齐 ──────────────────────────────
  assert.equal(pendingB[0].status, pendingA[0].status, '两端 status 分叉')
  assert.equal(pendingB[0].kind, pendingA[0].kind, '两端 kind 分叉')
  assert.equal(pendingB[0].sessionRef, pendingA[0].sessionRef, '两端 sessionRef 分叉')

  // 只读审批的路由：WorkBuddy 没有可回执的审批对象 → 只能跳回原 App。
  assert.equal(pendingB[0].decideChannel, 'jump', '只读审批必须标 jump（否则 HUD 会画批准按钮，点了必然落空）')
  assert.equal(pendingB[0].decideChannel, pendingA[0].decideChannel ?? 'jump', '两端 decideChannel 分叉')
})
