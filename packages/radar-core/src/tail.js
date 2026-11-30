// 增量读取：按字节 offset + inode 只读新增内容，避免每 2s 重读整个日志。
import { statSync, openSync, readSync, closeSync } from 'node:fs'

/**
 * 一个 tailer 实例 = 一份 offset 表。宿主为每家 adapter 建一份，
 * 状态不再躺在模块级 `adapterOffsets` 里（§1.2）。
 */
export function createTailer() {
  const offsets = new Map()

  /** 从偏移处读新增内容（只读、不写、不改 mtime）。文件被轮转（变小/inode 变）时从头读。 */
  function read(path, maxBytes = 512 * 1024) {
    let info
    try {
      info = statSync(path)
    } catch {
      return ''
    }
    const previous = offsets.get(path)
    let offset = previous !== undefined && previous.ino === info.ino && previous.offset <= info.size ? previous.offset : 0
    if (info.size - offset > maxBytes) offset = info.size - maxBytes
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
      return ''
    }
    offsets.set(path, { offset: info.size, ino: info.ino })
    return text
  }

  return { read, offsets }
}
