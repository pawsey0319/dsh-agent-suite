// 增量读取：按字节 offset + inode 只读新增内容，避免每 2s 重读整个日志。
import { statSync, openSync, readSync, closeSync } from 'node:fs'

/**
 * 一个 tailer 实例 = 一份 offset 表。宿主为每家 adapter 建一份，
 * 状态不再躺在模块级 `adapterOffsets` 里（§1.2）。
 *
 * R9：`maxBytes` 由调用方决定（spec §1.3 要每块 ≤1 MiB）；默认值保持 512 KiB 不变，
 * 免得动了别人的读法。
 * R12：调用方需要知道「这一轮是不是从头回放、中间跳过了多少字节、文件是不是轮转了」，
 * 光有文本没法区分「增量 3 行」和「轮转后整份 300 行」——所以多给一份 `readDetailed()`。
 * `read()` 的签名与返回值保持原样，老调用方不受影响。
 */
export function createTailer() {
  const offsets = new Map()
  const generations = new Map()

  /**
   * 读新增内容并连带报告读取元信息。
   *
   * @returns {{text: string, size: number, ino: number, offset: number, from: number, skipped: boolean, rotated: boolean, generation: number}}
   *   `from` 是 `text` 在文件里的起始字节；`skipped` 表示这次没有接在上次的 offset 后面
   *   （首次读、或尾部窗口把开头截掉了），此时 `text` 的第一行可能是半行；
   *   `rotated` 表示文件被替换（inode 变）或被截短（size 变小），`generation` 随之 +1。
   */
  function readDetailed(path, maxBytes = 512 * 1024) {
    const empty = { text: '', size: 0, ino: 0, offset: 0, from: 0, skipped: false, rotated: false, generation: generations.get(path) ?? 0 }
    let info
    try {
      info = statSync(path)
    } catch {
      return empty
    }
    const previous = offsets.get(path)
    const rotated = previous !== undefined && (previous.ino !== info.ino || info.size < previous.offset)
    if (rotated) generations.set(path, (generations.get(path) ?? 0) + 1)
    const generation = generations.get(path) ?? 0
    let offset = previous !== undefined && !rotated && previous.offset <= info.size ? previous.offset : 0
    if (info.size - offset > maxBytes) offset = info.size - maxBytes
    const from = offset
    // 与旧实现同口径：`from > 上次 offset` 说明这次没接在字节边界后面，`text` 的第一行是半行。
    // 首次读（之前没有 offset）以 0 为基准；轮转后从头读，文件头就是行边界，不算半行。
    const skipped = from > (previous === undefined || rotated ? 0 : previous.offset)
    let text = ''
    try {
      const fd = openSync(path, 'r')
      try {
        const length = Math.min(info.size - offset, maxBytes)
        if (length > 0) {
          const buffer = Buffer.alloc(length)
          readSync(fd, buffer, 0, length, offset)
          text = buffer.toString('utf8')
        }
      } finally {
        closeSync(fd)
      }
    } catch {
      return { ...empty, size: info.size, ino: info.ino, generation }
    }
    offsets.set(path, { offset: info.size, ino: info.ino })
    return { text, size: info.size, ino: info.ino, offset, from, skipped, rotated, generation }
  }

  /** 从偏移处读新增内容（只读、不写、不改 mtime）。文件被轮转（变小/inode 变）时从头读。 */
  function read(path, maxBytes = 512 * 1024) {
    return readDetailed(path, maxBytes).text
  }

  return { read, readDetailed, offsets, generations }
}
