// radar-core：唯一核心。只接受注入的 log / processAlive / env / now，不认识任何宿主。
import { EVENT_MODEL_VERSION, CORE_VERSION } from './version.js'
import { createRegistry } from './registry.js'

export { EVENT_MODEL_VERSION, CORE_VERSION } from './version.js'
export { uslice, redactSecrets, eventFingerprint, humanText, eventTimeMs } from './text.js'
export { ADAPTER_CANON_KINDS, normalizeAdapterEvent, adapterItem } from './model.js'
export { writeJsonAtomic, readJsonSafe } from './ledger.js'
export { parseHookPayload, CLAUDE_EVENT_KIND } from './parsers/claude.js'
export { parseRolloutLines, CODEX_TERMINAL_TYPES } from './parsers/codex.js'
export { workbuddyVerdict, workbuddyPreview, WORKBUDDY_NOTE } from './parsers/workbuddy.js'
export { createTailer } from './tail.js'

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
