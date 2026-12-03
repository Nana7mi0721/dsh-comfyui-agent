/**
 * ComfyUI 队列与历史服务。
 *
 * 为什么存在：`comfyui_run` 只负责提交与等待，`comfyui_queue` 需要在不进入 run
 * 的情况下查看运行状态、取消任务、清空等待队列、浏览历史。这些操作都直接对应
 * ComfyUI 的 HTTP API，不能依赖进程内的 jobs Map——用户可能查询的是上一次进程
 * 提交的任务，或从别处（ComfyUI 界面）提交的任务。
 *
 * API 对照：
 *  - GET  /queue                     → { queue_running: [...], queue_pending: [...] }
 *  - GET  /history?max_items=N       → { [promptId]: entry }
 *  - GET  /history/{promptId}        → { [promptId]: entry }（status 用，精确查询）
 *  - POST /queue { delete: [id] }    → 删除等待中的任务
 *  - POST /queue { clear: true }     → 清空等待队列（不影响正在运行的任务）
 *  - POST /interrupt { prompt_id }   → 只中断指定 prompt（旧服务忽略多余字段）
 */

import { mediaKind } from './comfy.js'

/** history 默认条数。 */
const DEFAULT_HISTORY_LIMIT = 10
/** history 最多条数，防止把整段历史塞进上下文。 */
const MAX_HISTORY_LIMIT = 100

/**
 * 规范化 history 的 limit。
 * @param {unknown} value - 用户传入的 limit。
 * @param {number} [fallback] - 缺省值。
 * @returns {number} 1..100 的整数。
 */
export function normalizeHistoryLimit(value, fallback = DEFAULT_HISTORY_LIMIT) {
  const parsed = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback
  return Math.min(MAX_HISTORY_LIMIT, Math.max(1, Math.trunc(parsed)))
}

/**
 * 把 ComfyUI 的队列元组 `[number, prompt_id, prompt, extra_data, outputs]`
 * 或部分网关返回的对象统一成内部结构。
 * @param {any} item - 队列项。
 * @returns {{ promptId?: string, number?: number, prompt?: Record<string, any> }} 解析结果。
 */
function queueTuple(item) {
  if (Array.isArray(item)) {
    return {
      ...(typeof item[1] === 'string' ? { promptId: item[1] } : {}),
      ...(Number.isInteger(item[0]) ? { number: item[0] } : {}),
      ...(item[2] !== null && typeof item[2] === 'object' ? { prompt: item[2] } : {}),
    }
  }
  if (item !== null && typeof item === 'object') {
    const promptId = typeof item.prompt_id === 'string' ? item.prompt_id : typeof item.promptId === 'string' ? item.promptId : undefined
    const number = Number.isInteger(item.number) ? item.number : Number.isInteger(item.queue_number) ? item.queue_number : undefined
    const prompt = item.prompt !== null && typeof item.prompt === 'object' ? item.prompt : undefined
    return {
      ...(promptId === undefined ? {} : { promptId }),
      ...(number === undefined ? {} : { number }),
      ...(prompt === undefined ? {} : { prompt }),
    }
  }
  return {}
}

/**
 * 生成一个队列项摘要。
 * @param {any} item - 原始队列项。
 * @param {'pending'|'running'} status - 状态。
 * @param {number} [position] - 等待队列中的 1 基位置。
 * @returns {Record<string, any>} 摘要。
 */
function queueItem(item, status, position) {
  const parsed = queueTuple(item)
  return {
    ...(parsed.promptId === undefined ? {} : { promptId: parsed.promptId }),
    status,
    ...(parsed.number === undefined ? {} : { number: parsed.number }),
    ...(parsed.prompt === undefined ? {} : { nodeCount: Object.keys(parsed.prompt).length }),
    ...(position === undefined ? {} : { position }),
  }
}

/**
 * 从 history entry 里提取产出文件列表。
 * @param {any} entry - /history 返回的单个 entry。
 * @returns {Array<{ filename: string, subfolder: string, type: string, kind: string }>} 文件列表。
 */
function outputFiles(entry) {
  const outputs = entry?.outputs
  if (outputs === null || typeof outputs !== 'object') return []
  const files = []
  for (const nodeOutput of Object.values(outputs)) {
    if (nodeOutput === null || typeof nodeOutput !== 'object') continue
    for (const [key, value] of Object.entries(nodeOutput)) {
      if (!Array.isArray(value)) continue
      for (const item of value) {
        if (item !== null && typeof item === 'object' && typeof item.filename === 'string') {
          files.push({
            filename: item.filename,
            subfolder: typeof item.subfolder === 'string' ? item.subfolder : '',
            type: typeof item.type === 'string' ? item.type : key,
            kind: mediaKind(item.filename),
          })
        }
      }
    }
  }
  return files
}

/**
 * 从 history entry 的 status.messages 里找最具体的执行错误。
 * @param {any} status - entry.status。
 * @returns {string|undefined} 错误文本。
 */
function historyError(status) {
  const messages = Array.isArray(status?.messages) ? status.messages : []
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const item = Array.isArray(messages[index]) ? messages[index][1] : messages[index]
    if (item === null || typeof item !== 'object') continue
    if (typeof item.exception_message === 'string' && item.exception_message !== '') {
      return `${typeof item.exception_type === 'string' ? item.exception_type : '执行错误'}：${item.exception_message}`
    }
    if (typeof item.exception_type === 'string' && item.exception_type !== '') return item.exception_type
  }
  return status?.status_str === 'error' ? 'ComfyUI 执行失败（没有返回详细错误）' : undefined
}

/**
 * 判断 history entry 的状态。
 * @param {any} entry - history entry。
 * @returns {'completed'|'failed'} 状态。
 */
function historyStatus(entry) {
  const status = entry?.status
  if (status === null || typeof status !== 'object') return 'completed'
  if (status.status_str === 'error') return 'failed'
  if (status.status_str === 'success') return 'completed'
  if (status.completed === false) return 'failed'
  return 'completed'
}

/**
 * 把 history entry 压成工具层直接可用的摘要。
 * @param {string} promptId - prompt id。
 * @param {any} entry - history entry。
 * @param {boolean} includeOutputs - 是否带 outputs。
 * @returns {Record<string, any>} 摘要。
 */
function historyItem(promptId, entry, includeOutputs) {
  const status = historyStatus(entry)
  const prompt = Array.isArray(entry?.prompt) ? entry.prompt : undefined
  const error = status === 'failed' ? historyError(entry?.status) : undefined
  return {
    promptId,
    status,
    completed: status === 'completed',
    ...(Number.isInteger(prompt?.[0]) ? { number: prompt[0] } : {}),
    ...(error === undefined ? {} : { error }),
    ...(includeOutputs ? { outputs: outputFiles(entry) } : {}),
  }
}

/**
 * 创建队列服务。
 * @param {{ request: (route: string, options?: any) => Promise<any> }} client - ComfyClient 实例。
 * @returns {{ list: () => Promise<any>, status: (promptId: string) => Promise<any>, cancel: (promptId: string) => Promise<any>, clear: () => Promise<any>, history: (limit?: number) => Promise<any> }} 队列服务。
 */
export function createQueueService(client) {
  if (client === null || typeof client !== 'object' || typeof client.request !== 'function') {
    throw new TypeError('createQueueService 需要一个带 request(route, options) 的 ComfyClient')
  }

  /**
   * 读一次 /queue，并把 running/pending 分好。
   * @returns {Promise<{ running: Array<Record<string, any>>, pending: Array<Record<string, any>> }>} 队列快照。
   */
  async function list() {
    const raw = await client.request('/queue')
    const running = Array.isArray(raw?.queue_running) ? raw.queue_running.map((item) => queueItem(item, 'running')) : []
    const pending = Array.isArray(raw?.queue_pending) ? raw.queue_pending.map((item, index) => queueItem(item, 'pending', index + 1)) : []
    return { running, pending }
  }

  /**
   * 查一个 prompt 的当前状态：先看运行/等待队列，再查 history。
   * @param {string} promptId - prompt id。
   * @returns {Promise<Record<string, any>>} 状态摘要。
   */
  async function status(promptId) {
    if (typeof promptId !== 'string' || promptId.trim() === '') throw new Error('promptId 不能为空')
    const id = promptId.trim()
    const queue = await client.request('/queue')
    const runningItems = Array.isArray(queue?.queue_running) ? queue.queue_running : []
    const runningIndex = runningItems.findIndex((item) => queueTuple(item).promptId === id)
    if (runningIndex >= 0) return queueItem(runningItems[runningIndex], 'running')
    const pendingItems = Array.isArray(queue?.queue_pending) ? queue.queue_pending : []
    const pendingIndex = pendingItems.findIndex((item) => queueTuple(item).promptId === id)
    if (pendingIndex >= 0) return queueItem(pendingItems[pendingIndex], 'pending', pendingIndex + 1)

    let history
    try {
      history = await client.request(`/history/${encodeURIComponent(id)}`)
    } catch (error) {
      // 不同 ComfyUI 版本对“这个 prompt 不在历史里”有 200 + {} 和 404 两种行为。
      if (/返回\s*404|not\s*found/i.test(error instanceof Error ? error.message : String(error))) {
        return { promptId: id, status: 'not_found' }
      }
      throw error
    }
    const entry = history !== null && typeof history === 'object' ? history[id] : undefined
    if (entry === undefined) return { promptId: id, status: 'not_found' }
    return historyItem(id, entry, true)
  }

  /**
   * 取消一个任务：等待中的从队列删除；正在运行的发送 interrupt。
   * 已完成/不存在的任务返回 cancelled:false，不误伤其他任务。
   * @param {string} promptId - prompt id。
   * @returns {Promise<Record<string, any>>} 取消结果。
   */
  async function cancel(promptId) {
    const current = await status(promptId)
    if (current.status === 'pending') {
      await client.request('/queue', { method: 'POST', body: { delete: [current.promptId ?? promptId] } })
      return { promptId: current.promptId ?? promptId, cancelled: true, status: 'pending', message: '已从等待队列移除。' }
    }
    if (current.status === 'running') {
      const id = current.promptId ?? promptId
      await client.request('/interrupt', { method: 'POST', body: { prompt_id: id } })
      return { promptId: id, cancelled: true, status: 'running', message: '已发送针对该任务的中断请求。' }
    }
    const reason = current.status === 'completed' ? '任务已经完成，无法取消。' : current.status === 'failed' ? '任务已经失败，无法取消。' : 'ComfyUI 里找不到这个 prompt_id。'
    return { promptId, cancelled: false, status: current.status, message: reason }
  }

  /**
   * 清空等待队列（ComfyUI 的 clear 不会停止正在运行的任务）。
   * @returns {Promise<{ cleared: boolean, count: number }>} 清空结果。
   */
  async function clear() {
    const queue = await client.request('/queue')
    const count = Array.isArray(queue?.queue_pending) ? queue.queue_pending.length : 0
    await client.request('/queue', { method: 'POST', body: { clear: true } })
    return { cleared: true, count }
  }

  /**
   * 列最近的 history。
   * @param {number} [limit] - 条数，默认 10，最多 100。
   * @returns {Promise<{ items: Array<Record<string, any>>, count: number }>} 历史摘要。
   */
  async function history(limit = DEFAULT_HISTORY_LIMIT) {
    const count = normalizeHistoryLimit(limit)
    const raw = await client.request(`/history?max_items=${count}`)
    const entries = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? Object.entries(raw) : []
    const items = entries.map(([promptId, entry]) => historyItem(promptId, entry, true))
    // ComfyUI 的 history 字典顺序并不保证按时间；有队列序号时按序号倒序，保证“最近”在前。
    items.sort((left, right) => (right.number ?? 0) - (left.number ?? 0))
    return { items, count: items.length }
  }

  return { list, status, cancel, clear, history }
}
