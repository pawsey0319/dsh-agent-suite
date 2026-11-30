// 账本读写：原子写 + 容错读。宿主只传路径，不传实现。
import { mkdirSync, writeFileSync, renameSync, unlinkSync, readFileSync } from 'node:fs'
import { dirname } from 'node:path'

export function writeJsonAtomic(file, value) {
  mkdirSync(dirname(file), { recursive: true })
  const tmp = `${file}.tmp-${process.pid}`
  writeFileSync(tmp, JSON.stringify(value))
  try {
    renameSync(tmp, file)
  } catch (error) {
    try { unlinkSync(tmp) } catch {}
    throw error
  }
}

/** 读 JSON，任何异常都退回落值（旧账本坏掉不能让面板整块挂掉）。 */
export function readJsonSafe(path, fallback) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return fallback
  }
}
