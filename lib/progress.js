/**
 * ComfyUI WebSocket 进度跟踪。
 *
 * ComfyUI 的 /queue 只给任务列表，不提供采样进度；/ws 会推送
 * execution_start、progress、executing、execution_success/error 等事件。
 * 这里只维护内存快照，供面板 API 附加到 running 队列项上。
 */

import { isLoopbackUrl } from './config.js'

const DEFAULT_STALE_MS = 10 * 60 * 1000
const MAX_ENTRIES = 200

function websocketUrl(baseUrl, clientId) {
  try {
    const url = new URL(String(baseUrl))
    if (url.protocol === 'http:') url.protocol = 'ws:'
    else if (url.protocol === 'https:') url.protocol = 'wss:'
    else if (url.protocol !== 'ws:' && url.protocol !== 'wss:') return ''
    url.pathname = `${url.pathname.replace(/\/+$/, '')}/ws`
    url.search = new URLSearchParams({ clientId }).toString()
    return url.toString()
  } catch {
    return ''
  }
}

function onEvent(target, name, handler) {
  if (typeof target?.addEventListener === 'function') {
    target.addEventListener(name, handler)
  } else if (target !== null && typeof target === 'object') {
    target[`on${name}`] = handler
  }
}

function percentOf(value, max) {
  if (!Number.isFinite(value) || !Number.isFinite(max) || max <= 0) return undefined
  return Math.round(Math.max(0, Math.min(1, value / max)) * 1000) / 10
}

function stateOf(node) {
  if (node === null || typeof node !== 'object') return ''
  return String(node.state ?? node.status ?? node.phase ?? '').toLowerCase()
}

/** 跟踪一个 ComfyUI 实例的 WebSocket 执行进度。 */
export class ComfyProgress {
  /**
   * @param {{ base?: string, clientId?: string }} client - ComfyClient（至少提供 base/clientId）。
   * @param {{ WebSocketImpl?: any, reconnectMs?: number, staleMs?: number }} [options] - 可注入测试与调参。
   */
  constructor(client, options = {}) {
    if (client === null || typeof client !== 'object') throw new TypeError('ComfyProgress 需要 ComfyClient')
    this.client = client
    this.WebSocketImpl = Object.hasOwn(options, 'WebSocketImpl') ? options.WebSocketImpl : globalThis.WebSocket
    this.reconnectMs = Number.isFinite(Number(options.reconnectMs)) ? Math.max(250, Number(options.reconnectMs)) : 1000
    this.staleMs = Number.isFinite(Number(options.staleMs)) ? Math.max(1000, Number(options.staleMs)) : DEFAULT_STALE_MS
    this.connected = false
    this.closed = false
    this.socket = undefined
    this.reconnectTimer = undefined
    this.reconnectDelay = this.reconnectMs
    this.entries = new Map()
    this.activePromptId = undefined
    this.queueRemaining = undefined
    this.lastError = undefined
    this.lastMessageAt = 0
  }

  /** @returns {boolean} 当前运行环境是否有可用的 WebSocket。 */
  get available() {
    return typeof this.WebSocketImpl === 'function'
  }

  /**
   * 按需建立连接；失败时静默，调用方仍可回退到 HTTP 轮询。
   * @returns {boolean} 已存在连接或本次已发起连接为 true。
   */
  ensureConnected() {
    if (this.closed || !this.available) return false
    const blocked = this.#connectionBlockedReason()
    if (blocked !== '') {
      this.lastError = blocked
      return false
    }
    if (this.socket !== undefined) return true
    if (this.reconnectTimer !== undefined) return false
    const clientId = typeof this.client.clientId === 'string' && this.client.clientId !== ''
      ? this.client.clientId
      : 'dsh-comfyui-agent'
    const url = websocketUrl(this.client.base, clientId)
    if (url === '') return false
    let socket
    try {
      socket = new this.WebSocketImpl(url)
    } catch (error) {
      this.lastError = error instanceof Error ? error.message : String(error)
      this.#scheduleReconnect()
      return false
    }
    this.socket = socket
    onEvent(socket, 'open', () => {
      this.connected = true
      this.reconnectDelay = this.reconnectMs
      this.lastError = undefined
    })
    onEvent(socket, 'message', (event) => {
      void this.#consume(event?.data)
    })
    onEvent(socket, 'error', (event) => {
      this.lastError = event?.message ?? event?.error?.message ?? 'WebSocket error'
    })
    onEvent(socket, 'close', () => {
      this.connected = false
      this.socket = undefined
      this.#scheduleReconnect()
    })
    return true
  }

  /**
   * 标准 WebSocket 无法附加 Authorization 头；远程连接必须显式放行，
   * 且带 API key 的远程实例不在后台制造周期性重连失败。
   * @returns {string} 禁止连接的原因；空串表示允许。
   */
  #connectionBlockedReason() {
    const config = typeof this.client?.configOf === 'function' ? this.client.configOf() ?? {} : {}
    const instance = this.client?.instance !== null && typeof this.client?.instance === 'object'
      ? this.client.instance
      : {}
    const baseUrl = String(config.baseUrl ?? instance.baseUrl ?? this.client?.base ?? '')
    if (isLoopbackUrl(baseUrl)) return ''
    const allowRemote = config.allowRemote ?? instance.allowRemote
    if (allowRemote !== true) return `远程实例需 allowRemote:true 才能连接 WebSocket：${baseUrl}`
    const apiKey = String(config.apiKey ?? instance.apiKey ?? '')
    const apiKeyHeader = config.apiKeyHeader ?? instance.apiKeyHeader ?? true
    if (apiKey !== '' && apiKeyHeader !== false) {
      return `远程实例使用 API key 鉴权时不建立 WebSocket 进度连接：${baseUrl}`
    }
    return ''
  }

  /**
   * 读取某个 prompt 的最新进度快照。
   * @param {string} [promptId] - 不传时使用最近活跃任务。
   * @returns {Record<string, any>|undefined} 没有记录时返回 undefined。
   */
  snapshot(promptId) {
    this.#prune()
    const id = typeof promptId === 'string' && promptId !== '' ? promptId : this.activePromptId
    if (id === undefined) return undefined
    const entry = this.entries.get(id)
    if (entry === undefined) return undefined
    return {
      connected: this.connected,
      promptId: id,
      ...(this.queueRemaining === undefined ? {} : { queueRemaining: this.queueRemaining }),
      ...(entry.value === undefined ? {} : { value: entry.value }),
      ...(entry.max === undefined ? {} : { max: entry.max }),
      ...(entry.percent === undefined ? {} : { percent: entry.percent }),
      ...(entry.node === undefined ? {} : { node: entry.node }),
      ...(entry.error === undefined ? {} : { error: entry.error }),
      status: entry.status,
      updatedAt: new Date(entry.updatedAt).toISOString(),
    }
  }

  /** 关闭连接并停止重连。 */
  close() {
    this.closed = true
    this.connected = false
    if (this.reconnectTimer !== undefined) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = undefined
    }
    const socket = this.socket
    this.socket = undefined
    if (socket !== undefined && typeof socket.close === 'function') {
      try {
        socket.close()
      } catch {}
    }
  }

  #entry(promptId) {
    const id = typeof promptId === 'string' ? promptId : ''
    if (id === '') return undefined
    let entry = this.entries.get(id)
    if (entry === undefined) {
      entry = { status: 'running', updatedAt: Date.now() }
      this.entries.set(id, entry)
    }
    entry.updatedAt = Date.now()
    this.activePromptId = id
    this.lastMessageAt = entry.updatedAt
    if (this.entries.size > MAX_ENTRIES) this.#prune(true)
    return entry
  }

  async #consume(raw) {
    let text = raw
    if (typeof raw !== 'string') {
      if (raw instanceof ArrayBuffer) text = Buffer.from(raw).toString('utf8')
      else if (ArrayBuffer.isView(raw)) text = Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength).toString('utf8')
      else if (raw !== null && typeof raw === 'object' && typeof raw.text === 'function') text = await raw.text()
      else return
    }
    let message
    try {
      message = JSON.parse(String(text))
    } catch {
      return
    }
    if (message === null || typeof message !== 'object') return
    const type = typeof message.type === 'string' ? message.type : ''
    const data = message.data !== null && typeof message.data === 'object' ? message.data : {}
    const promptId = typeof data.prompt_id === 'string' ? data.prompt_id : this.activePromptId
    if (type === 'status') {
      const remaining = data.status?.exec_info?.queue_remaining
      if (Number.isFinite(Number(remaining))) this.queueRemaining = Number(remaining)
      return
    }
    if (type === 'execution_start') {
      const entry = this.#entry(promptId)
      if (entry !== undefined) {
        entry.status = 'running'
        entry.percent = 0
      }
      return
    }
    if (type === 'execution_cached') {
      const entry = this.#entry(promptId)
      if (entry !== undefined && entry.status === 'running') entry.percent ??= 0
      return
    }
    if (type === 'executing') {
      const entry = this.#entry(promptId)
      if (entry === undefined) return
      if (data.node === null || data.node === undefined) {
        entry.status = 'completed'
        entry.percent = 100
        if (this.activePromptId === promptId) this.activePromptId = undefined
      } else {
        entry.status = 'running'
        entry.node = String(data.node)
        entry.percent ??= 0
      }
      return
    }
    if (type === 'progress') {
      const entry = this.#entry(promptId)
      if (entry === undefined) return
      const value = Number(data.value)
      const max = Number(data.max)
      if (Number.isFinite(value)) entry.value = value
      if (Number.isFinite(max)) entry.max = max
      const percent = percentOf(value, max)
      if (percent !== undefined) entry.percent = percent
      if (data.node !== undefined && data.node !== null) entry.node = String(data.node)
      entry.status = 'running'
      return
    }
    if (type === 'progress_state') {
      const entry = this.#entry(promptId)
      if (entry === undefined) return
      const nodes = data.nodes !== null && typeof data.nodes === 'object' ? Object.entries(data.nodes) : []
      if (nodes.length === 0) return
      let finished = 0
      let fraction = 0
      for (const [nodeId, node] of nodes) {
        const state = stateOf(node)
        if (['finished', 'success', 'completed', 'cached'].includes(state)) finished += 1
        else if (state === 'running' || node?.value !== undefined) {
          const current = percentOf(Number(node?.value), Number(node?.max))
          if (current !== undefined) fraction = current / 100
          entry.node = String(nodeId)
          if (Number.isFinite(Number(node?.value))) entry.value = Number(node.value)
          if (Number.isFinite(Number(node?.max))) entry.max = Number(node.max)
        }
      }
      entry.percent = Math.round(((finished + fraction) / nodes.length) * 1000) / 10
      entry.status = entry.percent >= 100 ? 'completed' : 'running'
      return
    }
    if (type === 'execution_success' || type === 'executed') {
      const entry = this.#entry(promptId)
      if (entry === undefined) return
      if (type === 'execution_success') {
        entry.status = 'completed'
        entry.percent = 100
        if (this.activePromptId === promptId) this.activePromptId = undefined
      }
      return
    }
    if (type === 'execution_error') {
      const entry = this.#entry(promptId)
      if (entry === undefined) return
      entry.status = 'error'
      entry.error = String(data.exception_message ?? data.exception_type ?? 'ComfyUI 执行错误')
      if (this.activePromptId === promptId) this.activePromptId = undefined
    }
  }

  #prune(force = false) {
    const cutoff = Date.now() - this.staleMs
    for (const [id, entry] of this.entries) {
      if (entry.status === 'running') continue
      if (entry.updatedAt < cutoff) this.entries.delete(id)
    }
    if (!force || this.entries.size <= MAX_ENTRIES) return
    const removable = [...this.entries.entries()]
      .filter(([, entry]) => entry.status !== 'running')
      .sort((left, right) => left[1].updatedAt - right[1].updatedAt)
    for (const [id] of removable) {
      if (this.entries.size <= MAX_ENTRIES) break
      this.entries.delete(id)
    }
  }

  #scheduleReconnect() {
    if (this.closed || this.reconnectTimer !== undefined) return
    const delay = this.reconnectDelay
    this.reconnectDelay = Math.min(15_000, Math.max(this.reconnectMs, this.reconnectDelay * 2))
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined
      this.ensureConnected()
    }, delay)
    this.reconnectTimer.unref?.()
  }
}

export default ComfyProgress
