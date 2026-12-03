// radar-core：唯一核心。只接受注入的 log / processAlive / env / now，不认识任何宿主。
import { EVENT_MODEL_VERSION, CORE_VERSION } from './version.js'
import { createRegistry } from './registry.js'

export { EVENT_MODEL_VERSION, CORE_VERSION } from './version.js'
export { uslice, stripControl, redactSecrets, eventFingerprint, humanText, eventTimeMs } from './text.js'
export { ADAPTER_CANON_KINDS, normalizeAdapterEvent, adapterItem } from './model.js'
export { writeJsonAtomic, readJsonSafe } from './ledger.js'
export { parseHookPayload, parseDesktopAuditRow, CLAUDE_EVENT_KIND } from './parsers/claude.js'
export { parseRolloutLines, CODEX_TERMINAL_TYPES } from './parsers/codex.js'
export { workbuddyVerdict, workbuddyPreview, WORKBUDDY_NOTE } from './parsers/workbuddy.js'
export { createTailer } from './tail.js'
// 桌面端（Cowork）只读通道：状态机放 core 里，两个宿主注入 root/log 共用一份（R13）。
export {
  DESKTOP_ROOT,
  DESKTOP_AGENT_LABEL,
  DESKTOP_INFERRED_REASONS,
  DESKTOP_EVENT_TTL_MS,
  DESKTOP_MAX_VISIBLE_MS,
  DESKTOP_STALE_RUNNING_MS,
  scanDesktopAudits,
  checkClaudeProcess,
  createDesktopSessions,
} from './desktop.js'

/**
 * 建一个 core 实例。两个宿主各建各的：插件传自己的 log/processAlive，守护进程传写 daemon.log 的。
 *
 * @param {object} deps
 * @param {(line: string) => void} deps.log
 * @param {(pid: number) => boolean|null} deps.processAlive
 * @param {Record<string, string|undefined>} [deps.env]
 * @param {() => number} [deps.now]
 */
export function createRadarCore(deps) {
  const log = typeof deps?.log === 'function' ? deps.log : (line) => console.error(line)
  const processAlive = typeof deps?.processAlive === 'function' ? deps.processAlive : () => null
  const registry = createRegistry({
    log,
    processAlive,
    env: deps?.env ?? process.env,
    now: typeof deps?.now === 'function' ? deps.now : () => Date.now(),
  })
  return {
    ...registry,
    version: CORE_VERSION,
    eventModel: EVENT_MODEL_VERSION,
  }
}
