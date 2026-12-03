/**
 * 运行审计日志。
 *
 * 为什么存在：模型能跑批处理以后，用户需要知道「跑过什么、花了多久、失败在哪」。
 * 用 JSONL（每行一个 JSON）追加写，文件损坏时最多丢一行，不会像整文件 JSON 那样
 * 因一次写入失败而全部不可读。
 */

import { appendFile, mkdir, open, rename, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'

const MAX_AUDIT_BYTES = 10 * 1024 * 1024
const TAIL_CHUNK_BYTES = 64 * 1024

/**
 * 从文件尾部读取最近的完整行，避免把整个 JSONL 读进内存。
 * @param {string} filePath - 文件路径。
 * @param {number} limit - 最多行数。
 * @returns {Promise<string[]>} 旧→新排列的完整行。
 */
async function readTailLines(filePath, limit) {
  let handle
  try {
    handle = await open(filePath, 'r')
  } catch (error) {
    if (error?.code === 'ENOENT') return []
    throw error
  }
  try {
    const info = await handle.stat()
    if (info.size === 0) return []
    let position = info.size
    let data = Buffer.alloc(0)
    let newlines = 0
    while (position > 0 && newlines < limit + 2) {
      const length = Math.min(TAIL_CHUNK_BYTES, position)
      position -= length
      const chunk = Buffer.allocUnsafe(length)
      const { bytesRead } = await handle.read(chunk, 0, length, position)
      const part = chunk.subarray(0, bytesRead)
      data = Buffer.concat([part, data])
      for (const byte of part) if (byte === 10) newlines += 1
    }
    let lines = data.toString('utf8').split('\n')
    if (position > 0) lines = lines.slice(1)
    while (lines.length > 0 && lines[lines.length - 1].trim() === '') lines.pop()
    return lines.filter((line) => line.trim() !== '').slice(-limit)
  } finally {
    await handle.close()
  }
}

/**
 * 运行审计器：把每次 comfyui_run/comfyui_batch 的结果追加到 `<dataDir>/runs.jsonl`。
 */
export class AuditLog {
  #mutation = Promise.resolve()

  /** @param {string} dataDir - 插件数据目录。 */
  constructor(dataDir) {
    this.dataDir = dataDir
    this.path = join(dataDir, 'runs.jsonl')
  }

  /**
   * 追加一条运行记录；失败不抛给主流程（审计不能阻断出图）。
   * @param {Record<string, any>} record - 运行记录。
   * @returns {Promise<boolean>} 写入成功为 true。
   */
  async append(record) {
    return this.#exclusive(() => this.#append(record))
  }

  async #append(record) {
    try {
      await mkdir(dirname(this.path), { recursive: true })
      try {
        const handle = await open(this.path, 'r')
        let info
        try {
          info = await handle.stat()
        } finally {
          await handle.close()
        }
        if (info.size >= MAX_AUDIT_BYTES) {
          const rotated = `${this.path}.1`
          await rm(rotated, { force: true })
          for (let attempt = 0; ; attempt += 1) {
            try {
              await rename(this.path, rotated)
              break
            } catch (error) {
              if ((error?.code !== 'EPERM' && error?.code !== 'EBUSY') || attempt >= 4) throw error
              await new Promise((resolve) => setTimeout(resolve, 20 * (attempt + 1)))
            }
          }
        }
      } catch (error) {
        if (error?.code !== 'ENOENT') throw error
      }
      const line = JSON.stringify({ ts: new Date().toISOString(), ...record })
      await appendFile(this.path, `${line}\n`, 'utf8')
      return true
    } catch {
      return false
    }
  }

  /**
   * 读取最近的审计记录（新→旧）。
   * @param {number} [limit] - 最多条数，默认 100。
   * @returns {Promise<Array<Record<string, any>>>} 记录数组。
   */
  async list(limit = 100) {
    return this.#exclusive(() => this.#list(limit))
  }

  async #list(limit) {
    try {
      const parsed = typeof limit === 'number' ? limit : Number(limit)
      const count = Number.isFinite(parsed) && parsed > 0 ? Math.min(Math.trunc(parsed), 1000) : 100
      const current = await readTailLines(this.path, count)
      const rotated = current.length < count
        ? await readTailLines(`${this.path}.1`, count - current.length)
        : []
      const lines = [...current].reverse().concat([...rotated].reverse())
      return lines.map((line) => {
        try { return JSON.parse(line) } catch { return { corrupt: true, line } }
      })
    } catch {
      return []
    }
  }

  #exclusive(task) {
    const run = this.#mutation.then(task, task)
    this.#mutation = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }
}

export default AuditLog
