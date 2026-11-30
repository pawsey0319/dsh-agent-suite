// 文本层：截断 / 脱敏 / 指纹 / 人话化 / 时间归一。全部纯函数，无宿主依赖。
// 函数体从 DSH 插件的实现（HEAD 7ad775b）逐字搬出，只做 §1.2 允许的变换。

/** Unicode 字符截断（不是字节、不是 UTF-16 码元）：标题里 emoji 不能切成半个。 */
export function uslice(value, count) {
  if (Array.isArray(value)) return value.slice(0, count)
  const text = value === null || value === undefined ? '' : String(value)
  const chars = Array.from(text)
  return chars.length > count ? chars.slice(0, count).join('') : text
}

/** 出站脱敏（t39 / P0-5）：凭据形状一律遮蔽。宁可少显示，也不把 token 印在屏幕上。 */
export const ADAPTER_REDACT_RULES = [
  [/sk-[A-Za-z0-9_-]{8,}/g, '<redacted>'],
  [/Bearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer <redacted>'],
  [/gh[pousr]_[A-Za-z0-9]{8,}/g, '<redacted>'],
  [/xox[baprs]-[A-Za-z0-9-]{8,}/g, '<redacted>'],
  // 长 base64/hex 串（>=32）：常见于把整个 token/证书塞进 title 的日志
  [/\b[A-Za-z0-9+/]{32,}={0,2}\b/g, '<redacted>'],
  [/\b[a-f0-9]{40,}\b/gi, '<redacted>'],
]

export function redactSecrets(text) {
  if (typeof text !== 'string' || text === '') return text
  let out = text
  for (const [pattern, replacement] of ADAPTER_REDACT_RULES) out = out.replace(pattern, replacement)
  return out
}

/**
 * 事件指纹（t39 F3）：同一会话的两条不同批准必须共存。
 *
 * 只用 `sid + kind` 做键时，「Bash: make build」会被后到的「git push --force」顶掉，
 * 而且 counts/rejected 都不动——用户永远看不到第一条（t37 已实测复现）。
 * 这里把「工具名 + 命令/问题摘要」折成 32 位 hash 塞进键里（djb2，不引依赖）。
 */
export function eventFingerprint(parts) {
  const text = parts.map((part) => String(part ?? '')).join('\u0001')
  let hash = 5381
  for (let i = 0; i < text.length; i += 1) hash = ((hash * 33) ^ text.charCodeAt(i)) >>> 0
  return hash.toString(36)
}

/** 把 Detail 里可能是 JSON 的东西折成一句人话（HUD 失败页直接显示它）。 */
export function humanText(raw) {
  if (raw === undefined || raw === null) return undefined
  const text = typeof raw === 'string' ? raw : String(raw)
  const trimmed = text.trim()
  if (trimmed === '') return undefined
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed)
      const candidate = parsed?.error?.message ?? parsed?.error ?? parsed?.message ?? parsed?.detail ?? parsed?.reason
      if (typeof candidate === 'string' && candidate.trim() !== '') return uslice(candidate.trim(), 200)
    } catch {}
  }
  return uslice(trimmed.split('\n')[0], 200)
}

/** 各种时间字段（毫秒 / 秒 / ISO 串）归一到毫秒；全给不出就是 0。 */
export function eventTimeMs(ms, seconds, fallback) {
  const millis = Number(ms)
  if (Number.isFinite(millis) && millis > 0) return millis
  const secs = Number(seconds)
  if (Number.isFinite(secs) && secs > 0) return secs * 1000
  return fallback
}
