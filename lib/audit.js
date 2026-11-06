/**
 * 运行审计日志。
 *
 * 为什么存在：模型能跑批处理以后，用户需要知道「跑过什么、花了多久、失败在哪」。
 * 用 JSONL（每行一个 JSON）追加写，文件损坏时最多丢一行，不会像整文件 JSON 那样
 * 因一次写入失败而全部不可读。
 */

import { appendFile, mkdir, readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

/**
 * 运行审计器：把每次 comfyui_run/comfyui_batch 的结果追加到 `<dataDir>/runs.jsonl`。
 */
export class AuditLog {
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
    try {
      await mkdir(dirname(this.path), { recursive: true })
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
    try {
      const text = await readFile(this.path, 'utf8')
      const lines = text.split('\n').filter((line) => line.trim() !== '')
      return lines.slice(-Math.max(1, Math.min(Math.trunc(limit), 1000))).map((line) => {
        try { return JSON.parse(line) } catch { return { corrupt: true, line } }
      }).reverse()
    } catch {
      return []
    }
  }
}

export default AuditLog
