/**
 * ComfyUI HTTP 客户端 + 本机目录访问。
 *
 * 为什么存在：插件的全部能力（跑工作流、取图、列模型、读用户保存的画布）
 * 都收敛到这一层，工具层不再自己拼 URL；同时本机跑着 ComfyUI 时，
 * 直接读它的目录比走 API 更可靠（用户保存的画布 ComfyUI 没有对应的读取接口，
 * 只有 `/userdata/{file}` 能拿到）。
 */

import { readdir, readFile, realpath, stat } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { randomUUID } from 'node:crypto'

/** 一次运行产出的媒体文件。 @typedef {{ filename: string, subfolder: string, type: string, kind: 'image'|'video'|'audio'|'file', path?: string }} MediaFile */

const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp'])
const VIDEO_EXT = new Set(['.mp4', '.webm', '.mkv', '.mov', '.avi'])
const AUDIO_EXT = new Set(['.mp3', '.wav', '.flac', '.ogg', '.m4a'])

/**
 * 按扩展名判断媒体种类。
 * @param {string} name - 文件名。
 * @returns {'image'|'video'|'audio'|'file'} 种类。
 */
export function mediaKind(name) {
  const index = name.lastIndexOf('.')
  const ext = index < 0 ? '' : name.slice(index).toLowerCase()
  if (IMAGE_EXT.has(ext)) return 'image'
  if (VIDEO_EXT.has(ext)) return 'video'
  if (AUDIO_EXT.has(ext)) return 'audio'
  return 'file'
}

/** 按扩展名给 ContentBlock 用的 MIME；覆盖图片、视频、音频与文本。 */
export function mediaTypeOf(name) {
  const index = name.lastIndexOf('.')
  const ext = index < 0 ? '' : name.slice(index).toLowerCase()
  return (
    {
      '.png': 'image/png',
      '.jpg': 'image/jpeg',
      '.jpeg': 'image/jpeg',
      '.webp': 'image/webp',
      '.gif': 'image/gif',
      '.bmp': 'image/bmp',
      '.avif': 'image/avif',
      '.tif': 'image/tiff',
      '.tiff': 'image/tiff',
      '.svg': 'image/svg+xml',
      '.mp4': 'video/mp4',
      '.webm': 'video/webm',
      '.mov': 'video/quicktime',
      '.mkv': 'video/x-matroska',
      '.avi': 'video/x-msvideo',
      '.mp3': 'audio/mpeg',
      '.wav': 'audio/wav',
      '.flac': 'audio/flac',
      '.ogg': 'audio/ogg',
      '.m4a': 'audio/mp4',
      '.txt': 'text/plain',
      '.json': 'application/json',
    }[ext] ?? 'application/octet-stream'
  )
}

/** ComfyUI 客户端。 */
/**
 * 把文本里可能出现的 API key 替换成占位符。
 * @param {unknown} text - 原始文本。
 * @param {string} secret - 需要抹掉的密钥。
 * @returns {string} 不含密钥的文本。
 */
function stripUrlUserinfo(value) {
  const text = String(value ?? '')
  try {
    const url = new URL(text)
    if (url.username !== '' || url.password !== '') {
      url.username = 'redacted'
      url.password = 'redacted'
    }
    return url.toString()
  } catch {
    return text
  }
}

function redactText(text, secret) {
  let value = String(text ?? '').replace(/\bhttps?:\/\/[^\s"'<>]+/gi, (match) => {
    const suffix = /[),.;:!?]+$/.exec(match)?.[0] ?? ''
    const url = suffix === '' ? match : match.slice(0, -suffix.length)
    return `${stripUrlUserinfo(url)}${suffix}`
  })
  if (secret) value = value.split(secret).join('[REDACTED]')
  return value
}

/**
 * 抹掉 URL 里的 userinfo 与密钥，错误信息可以安全展示。
 * @param {unknown} value - 原始 URL。
 * @param {string} secret - 需要抹掉的密钥。
 * @returns {string} 脱敏后的 URL。
 */
function redactUrl(value, secret) {
  return redactText(stripUrlUserinfo(value), secret)
}

function redactValue(value, secret, seen, depth) {
  if (typeof value === 'string') return redactText(value, secret)
  if (value instanceof Error) return redactError(value, secret, seen)
  if (value === null || typeof value !== 'object') return value
  if (depth >= 3 || seen.has(value)) return value
  seen.add(value)
  if (Array.isArray(value)) return value.map((item) => redactValue(item, secret, seen, depth + 1))
  const proto = Object.getPrototypeOf(value)
  if (proto !== Object.prototype && proto !== null) return value
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, redactValue(item, secret, seen, depth + 1)]))
}

/**
 * 把错误信息里可能出现的 API key 替换成占位符，保证异常链/日志不泄露密钥。
 * @param {unknown} error - 原始错误。
 * @param {string} secret - 需要抹掉的密钥。
 * @returns {unknown} 不含密钥的错误。
 */
function redactError(error, secret, seen = new WeakSet()) {
  if (error !== null && typeof error === 'object') {
    if (seen.has(error)) return error
    seen.add(error)
  }
  const message = error instanceof Error ? error.message : String(error)
  const redactedMessage = redactText(message, secret)
  const redactedUrl = error?.url === undefined ? undefined : redactUrl(error.url, secret)
  const redactedDetails = typeof error?.details === 'string' ? redactText(error.details, secret) : error?.details
  const cause = error?.cause
  const redactedCause = cause === undefined ? undefined : redactValue(cause, secret, seen, 0)
  if (
    redactedMessage === message &&
    redactedUrl === error?.url &&
    redactedDetails === error?.details &&
    redactedCause === cause
  ) return error
  const redacted = new Error(redactedMessage)
  redacted.name = error instanceof Error ? error.name : 'Error'
  for (const key of ['status', 'code']) {
    if (error?.[key] !== undefined) redacted[key] = error[key]
  }
  if (redactedUrl !== undefined) redacted.url = redactedUrl
  if (redactedDetails !== undefined) redacted.details = redactedDetails
  if (redactedCause !== undefined) redacted.cause = redactedCause
  return redacted
}

/**
 * 判断 target 是否位于 root 内部（含 root 自身）；Windows 下大小写不敏感。
 * @param {string} root - 允许的根目录。
 * @param {string} target - 待检查的绝对路径。
 * @returns {boolean} 在内部为 true。
 */
function isPathInside(root, target) {
  const normalize = (value) => (process.platform === 'win32' ? resolve(value).toLowerCase() : resolve(value))
  const rootPath = normalize(root)
  const targetPath = normalize(target)
  return targetPath === rootPath || targetPath.startsWith(rootPath.endsWith(sep) ? rootPath : `${rootPath}${sep}`)
}

/**
 * 校验一个本机文件是否可以上传：realpath 解析后必须落在允许的根目录内。
 * @param {string} filePath - 待上传文件路径（绝对或相对 cwd）。
 * @param {string[]} roots - 允许的根目录列表。
 * @param {boolean} allowUpload - 配置是否允许上传。
 * @returns {Promise<string>} 解析后的真实绝对路径。
 */
async function assertUploadPathInRoots(filePath, roots, allowUpload) {
  if (!allowUpload) throw new Error('插件配置 allowUpload=false，禁止上传本机文件。')
  if (typeof filePath !== 'string' || filePath.trim() === '') throw new Error('上传文件路径不能为空。')
  let realFile
  try {
    realFile = await realpath(resolve(filePath))
  } catch {
    throw new Error(`上传文件不存在或不可访问：${filePath}`)
  }
  const info = await stat(realFile).catch(() => undefined)
  if (!info?.isFile()) throw new Error(`上传路径不是文件：${filePath}`)
  const allowed = []
  for (const root of roots) {
    if (typeof root !== 'string' || root.trim() === '') continue
    allowed.push(await realpath(resolve(root)).catch(() => resolve(root)))
  }
  if (!allowed.some((root) => isPathInside(root, realFile))) {
    throw new Error(`拒绝上传：${filePath} 不在允许的 uploadRoots 内（${allowed.join('、')}）。`)
  }
  return realFile
}

/**
 * 把用户/模型给的图片参数洗成 input 目录里的文件名。
 * ComfyUI 的 LoadImage 只认 input 目录下的名字，但界面上显示、日志里复述时经常带上 `input:` 前缀
 * （有时是中文全角冒号）或方括号写法，直接塞回去就会得到 "Invalid image file"。
 * @param {string} value - 原始值。
 * @returns {string} 去掉注解与引号后的文件名。
 */
export function normalizeInputImageName(value) {
  if (typeof value !== 'string') return ''
  return value
    .trim()
    .replace(/^\[input\]/i, '')
    .replace(/^input\s*[:：]\s*/i, '')
    .replace(/^["']+|["']+$/g, '')
    .trim()
}

/**
 * 并发受限地映射数组。目录扫描里的 `stat` 属于 I/O 等待，串行扫几千个文件会把
 * 一次 status 查询拖到不可接受；这里固定 32 个并发，兼顾速度与文件句柄压力。
 * @template T, U
 * @param {T[]} items - 输入。
 * @param {number} limit - 最大并发数。
 * @param {(item: T, index: number) => Promise<U>} mapper - 异步映射。
 * @returns {Promise<U[]>} 与输入同序的结果。
 */
async function mapLimit(items, limit, mapper) {
  const results = new Array(items.length)
  let next = 0
  const workers = Array.from({ length: Math.min(Math.max(1, limit), items.length) }, async () => {
    for (;;) {
      const index = next++
      if (index >= items.length) return
      results[index] = await mapper(items[index], index)
    }
  })
  await Promise.all(workers)
  return results
}

/**
 * 模型目录不可用（与「目录为空」区分）。status/模板层可以据 code 或 status 展示
 * “接口不可用/旧版 ComfyUI”而不是误报“没有模型”。
 */
export class ModelDirectoryError extends Error {
  /**
   * @param {string} folder - 模型目录名。
   * @param {string} message - 可读错误。
   * @param {{ status?: number, cause?: unknown }} [options] - 原始状态码/错误。
   */
  constructor(folder, message, options = {}) {
    super(message)
    this.name = 'ModelDirectoryError'
    this.code = 'COMFY_MODELS_UNAVAILABLE'
    this.folder = folder
    if (options.status !== undefined) this.status = options.status
    if (options.cause !== undefined) this.cause = options.cause
  }
}

export class ComfyClient {
  /**
   * @param {() => {
   *   baseUrl?: string, apiKey?: string, apiKeyHeader?: boolean, requestTimeoutMs?: number,
   *   pollIntervalMs?: number, runTimeoutMs?: number, comfyuiDirs?: string[], comfyuiDir?: string,
   *   outputDir?: string, workflowsDir?: string, inputDir?: string, tempDir?: string,
   *   uploadRoots?: string[], allowUpload?: boolean,
   * }} configOf - 现读配置（设置页可热改），由 normalizeConfig 产出的完整对象。
   */
  constructor(configOf) {
    this.configOf = configOf
    /** 记住前缀学习结果：裸路由 404 时改用 /api 前缀。 */
    this.routePrefix = ''
    /** routePrefix 属于哪个 baseUrl；baseUrl 热改后必须重新学习（R-12）。 */
    this.routePrefixBase = ''
    this.clientId = randomUUID()
  }

  /** @returns {string} 去掉尾斜杠的 baseUrl。 */
  get base() {
    return String(this.configOf()?.baseUrl ?? 'http://127.0.0.1:8188').replace(/\/+$/, '')
  }

  /** @returns {number} 规范化后的单次 HTTP 请求超时（毫秒）。 */
  get requestTimeoutMs() {
    const config = this.configOf() ?? {}
    const primary = Number(config.requestTimeoutMs)
    if (Number.isFinite(primary) && primary >= 1000) return primary
    // 直接使用旧配置对象（未经 normalizeConfig）时也认 timeoutMs。
    const legacy = Number(config.timeoutMs)
    return Number.isFinite(legacy) && legacy >= 1000 ? legacy : 120000
  }

  /**
   * 发一个请求，自动处理 `/api` 前缀回退。
   * @param {string} route - 形如 `/object_info`。
   * @param {{ method?: string, body?: any, raw?: BodyInit, headers?: Record<string,string>, timeoutMs?: number, responseType?: 'json'|'text'|'buffer'|'stream' }} [options] - 请求选项。
   * @returns {Promise<any>} 解析后的响应。
   */
  async request(route, options = {}) {
    const config = this.configOf() ?? {}
    const timeoutMs = options.timeoutMs ?? this.requestTimeoutMs
    const apiKey = typeof config.apiKey === 'string' ? config.apiKey.trim() : ''
    const useAuth = apiKey !== '' && config.apiKeyHeader !== false
    const base = this.base

    // R-12：前缀是 baseUrl 的属性；用户热改 baseUrl（或同一客户端切服务器）后必须重新学习，
    // 不能把上一个服务器学到的 `/api` 带过去。
    if (this.routePrefixBase !== base) {
      this.routePrefix = ''
      this.routePrefixBase = base
    }

    // 认证头只在配置了 apiKey 且 apiKeyHeader=true 时添加；调用方显式给的 Authorization 优先。
    let headers = options.headers ? { ...options.headers } : undefined
    const setHeader = (name, value) => {
      if (!headers) headers = {}
      const exists = Object.keys(headers).some((key) => key.toLowerCase() === name.toLowerCase())
      if (!exists) headers[name] = value
    }
    if (options.raw === undefined && options.body !== undefined) setHeader('content-type', 'application/json')
    if (useAuth) setHeader('Authorization', `Bearer ${apiKey}`)

    const method = options.method ?? 'GET'
    const attempts = this.routePrefix === '' ? ['', '/api'] : [this.routePrefix]
    let lastError
    for (let attempt = 0; attempt < attempts.length; attempt++) {
      const prefix = attempts[attempt]
      const url = `${base}${prefix}${route}`
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), timeoutMs)
      try {
        const response = await fetch(url, {
          method,
          body: options.raw ?? (options.body === undefined ? undefined : JSON.stringify(options.body)),
          headers,
          signal: controller.signal,
        })
        // 只有「裸路由 404」才值得试 /api；网络错误、超时、500 都不重试，避免双倍耗时。
        if (response.status === 404 && prefix === '' && attempt === 0) {
          const text = await response.text().catch(() => '')
          const detail = text ? `：${redactText(text, apiKey).slice(0, 400)}` : ''
          lastError = new Error(`ComfyUI ${method} ${url} 返回 404${detail}`)
          lastError.status = 404
          lastError.url = url
          continue
        }
        if (!response.ok) {
          const text = await response.text().catch(() => '')
          const detail = text ? `：${redactText(text, apiKey).slice(0, 400)}` : ''
          const error = new Error(`ComfyUI ${method} ${url} 返回 ${response.status}${detail}`)
          error.status = response.status
          error.url = url
          throw error
        }
        this.routePrefix = prefix
        this.routePrefixBase = base
        if (options.responseType === 'stream') return response
        if (options.responseType === 'buffer') return Buffer.from(await response.arrayBuffer())
        const text = await response.text()
        if (options.responseType === 'text') return text
        // ComfyUI 的 POST /queue、/interrupt 等成功时返回空 body 200；空 body 不是 JSON，
        // 不能直接 response.json()（否则会抛 Unexpected end of JSON input，并误触发 /api 前缀回退）。
        if (text.trim() === '') return undefined
        try {
          return JSON.parse(text)
        } catch {
          throw new Error(`ComfyUI ${method} ${url} 返回了无法解析的 JSON（${text.slice(0, 200)}）`)
        }
      } catch (error) {
        lastError = error
        if (error?.name === 'AbortError') {
          throw redactError(new Error(`ComfyUI 请求超时（${timeoutMs}ms）：${url}`), apiKey)
        }
        // 已经是本方法生成的 HTTP 错误（带 status）时原样抛出，避免二次包装丢失 status/url。
        if (typeof error?.status === 'number') throw redactError(error, apiKey)
        // 网络错误也要带完整 URL，排查时才知道到底连的是哪个实例；同时不再重试另一个前缀。
        const wrapped = new Error(`ComfyUI ${method} ${url} 请求失败：${error instanceof Error ? error.message : String(error)}`)
        wrapped.cause = error
        throw redactError(wrapped, apiKey)
      } finally {
        clearTimeout(timer)
      }
    }
    throw redactError(lastError ?? new Error(`ComfyUI 请求失败：${base}${route}`), apiKey)
  }

  /** 服务器是否在线。 @returns {Promise<{ ok: boolean, version?: string, error?: string }>} 探测结果。 */
  async ping() {
    try {
      const stats = await this.request('/system_stats', { timeoutMs: Math.min(8000, this.requestTimeoutMs) })
      return { ok: true, version: stats?.system?.comfyui_version ?? stats?.system?.os ?? 'unknown' }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
  }

  /** @returns {Promise<any>} system_stats 原文。 */
  async systemStats() {
    return await this.request('/system_stats')
  }

  /** @returns {Promise<Record<string, any>>} 全部节点定义（object_info）。 */
  async objectInfo() {
    return await this.request('/object_info')
  }

  /**
   * 列某个模型目录下的文件（ComfyUI 0.3+ 的 `/models/{folder}`）。
   *
   * 空目录返回 `[]`；接口 404/500/网络错误抛 `ModelDirectoryError`，两者不再混为一谈。
   * @param {string} folder - 目录名，如 `checkpoints`。
   * @returns {Promise<string[]>} 文件名清单。
   * @throws {ModelDirectoryError} 模型接口不可用时。
   */
  async models(folder) {
    if (typeof folder !== 'string' || folder.trim() === '') {
      throw new ModelDirectoryError(String(folder ?? ''), '模型目录名不能为空。')
    }
    try {
      const list = await this.request(`/models/${encodeURIComponent(folder)}`)
      if (!Array.isArray(list)) {
        throw new ModelDirectoryError(folder, `读取模型目录「${folder}」失败：接口返回的不是数组。`)
      }
      return list.map(String)
    } catch (error) {
      if (error instanceof ModelDirectoryError) throw error
      throw new ModelDirectoryError(folder, `读取模型目录「${folder}」失败：${error instanceof Error ? error.message : String(error)}`, {
        status: typeof error?.status === 'number' ? error.status : undefined,
        cause: error,
      })
    }
  }

  /** @returns {Promise<any>} 队列状态。 */
  async queue(options = {}) {
    return await this.request('/queue', options)
  }

  /**
   * 提交一个 API 工作流。
   * @param {Record<string, any>} prompt - API prompt。
   * @returns {Promise<{ promptId: string, number?: number, nodeErrors?: any }>} 提交结果。
   */
  async queuePrompt(prompt) {
    const body = { prompt, client_id: this.clientId }
    try {
      const result = await this.request('/prompt', { method: 'POST', body })
      if (result?.node_errors && Object.keys(result.node_errors).length > 0) return { promptId: result.prompt_id, number: result.number, nodeErrors: result.node_errors }
      return { promptId: result?.prompt_id ?? '', number: result?.number }
    } catch (error) {
      // ComfyUI 的校验错误在 400 响应体里，request 已经把正文带进错误消息了
      throw new Error(`提交失败：${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /**
   * 中断当前执行。
   * @returns {Promise<void>} 无。
   */
  async interrupt() {
    await this.request('/interrupt', { method: 'POST', body: {} })
  }

  /**
   * 等一次运行结束。
   * @param {string} promptId - prompt_id。
   * @param {{ onTick?: (info: { elapsedMs: number, queueRemaining?: number, running?: boolean }) => void }} [options] - 轮询回调。
   * @returns {Promise<any>} history 里该 prompt 的条目。
   */
  /**
   * 这个 prompt_id 是否真的存在（在队列里，或已在历史记录里）。
   * @param {string} promptId - 任务 id。
   * @param {{ timeoutMs?: number }} [options] - 查询超时（等待流程会传入较短的轮询超时）。
   * @returns {Promise<boolean>} 存在为 true。
   */
  async promptExists(promptId, options = {}) {
    const timeoutMs = options.timeoutMs
    const history = await this.request(`/history/${encodeURIComponent(promptId)}`, timeoutMs === undefined ? undefined : { timeoutMs })
    if (history && typeof history === 'object' && history[promptId]) return true
    const queue = await this.request('/queue', timeoutMs === undefined ? undefined : { timeoutMs })
    return [...(queue?.queue_pending ?? []), ...(queue?.queue_running ?? [])].some((item) => Array.isArray(item) && item[1] === promptId)
  }

  /**
   * 等到任务跑完，返回它在 /history 里的条目。
   * @param {string} promptId - 任务 id。
   * @param {object} [options] - assumeExists 为 true 表示"这个 id 是我们刚提交的"，此时不做提交前的存在性
   *   硬判定（见下方竞态说明）；resume 用户给的 id 时保持默认的严格判定，拼错立刻报错。
   */
  async waitForCompletion(promptId, options = {}) {
    const { pollIntervalMs = 1000, runTimeoutMs = 900000 } = this.configOf() ?? {}
    const assumeExists = options.assumeExists === true
    const graceChecks = typeof options.graceChecks === 'number' && options.graceChecks > 0 ? options.graceChecks : 5
    // 轮询请求单独限时：默认 requestTimeoutMs 可能是 120s，若断连时每个 history 查询都等
    // 两分钟，要等好几个才能判定“连不上”，与 runTimeout 30 分钟没有实际区别（R-18）。
    const pollTimeoutMs = Math.max(
      1000,
      Math.min(
        this.requestTimeoutMs,
        Number.isFinite(Number(options.pollTimeoutMs)) && Number(options.pollTimeoutMs) >= 1000
          ? Number(options.pollTimeoutMs)
          : Math.max(5000, pollIntervalMs * 5),
      ),
    )
    const startedAt = Date.now()
    // 先确认 prompt_id 真的存在。不做这一步的话，拼错的 id 会一直轮询到 runTimeoutMs（默认 30 分钟）才报错，
    // 白白把会话挂住；连不上服务器时也应该立刻说清楚，而不是陪它耗。
    if (!assumeExists) {
      let known
      try {
        known = await this.promptExists(promptId, { timeoutMs: pollTimeoutMs })
      } catch (error) {
        throw new Error(`查不到 prompt_id=${promptId} 的状态：连不上 ComfyUI（${error instanceof Error ? error.message : String(error)}）。`)
      }
      if (!known) throw new Error(`找不到 prompt_id=${promptId}：它既不在队列里，也不在 ComfyUI 的历史记录里（可能拼错了、或该任务已被清理）。可以调 comfyui_status 看当前队列。`)
    }
    let failures = 0
    let failureStartedAt = 0
    // 刚提交的任务不能用"队列/历史里查不到"来立刻判死：ComfyUI 有个毫秒级竞态 —— 缓存命中的任务可能在
    // 我们第一次查询之前就已经从队列弹出、而历史条目还没落盘，两边都查不到（实测缓存全命中的模板运行
    // 只用约 10ms）。所以这里改成"连续若干轮都查不到"才认定它真的丢了。
    let invisible = 0
    for (;;) {
      await new Promise((resolve) => setTimeout(resolve, pollIntervalMs))
      const elapsedMs = Date.now() - startedAt
      if (elapsedMs > runTimeoutMs) throw new Error(`等待 ComfyUI 运行超时（${Math.round(runTimeoutMs / 1000)} 秒）：prompt_id=${promptId}。可以调 comfyui_status 看队列，或在 ComfyUI 界面里确认。`)
      let history
      try {
        history = await this.request(`/history/${encodeURIComponent(promptId)}`, { timeoutMs: pollTimeoutMs })
        failures = 0
        failureStartedAt = 0
      } catch (error) {
        failures++
        if (failureStartedAt === 0) failureStartedAt = Date.now()
        const disconnectedMs = Date.now() - failureStartedAt
        // 连续失败要结合“持续多久”判断：三次以上快速失败，或累计失败窗口超过阈值，
        // 都说明不是短暂抖动，立即报“连不上”，而不是等到 runTimeout。
        const failureWindowMs = Math.min(30_000, Math.max(3_000, pollIntervalMs * 5))
        if (failures >= 3 && (disconnectedMs >= failureWindowMs || failures >= 5)) {
          throw new Error(`连不上 ComfyUI（连续 ${failures} 次请求失败，约 ${Math.max(1, Math.round(disconnectedMs / 1000))} 秒），没法继续等 prompt_id=${promptId}：${error instanceof Error ? error.message : String(error)}`)
        }
        options.onTick?.({ elapsedMs })
        continue
      }
      const entry = history?.[promptId]
      if (entry) {
        const status = entry.status ?? {}
        if (status.status_str === 'error' || status.completed === false) {
          const messages = (status.messages ?? []).map((item) => (Array.isArray(item) ? item[1] : item))
          const failure = [...messages].reverse().find((message) => message?.exception_message || message?.exception_type)
          const detail = failure ? `${failure.exception_type ?? '执行错误'}：${failure.exception_message ?? ''}`.slice(0, 800) : JSON.stringify(messages).slice(0, 800)
          throw new Error(`ComfyUI 执行失败：${detail}`)
        }
        return entry
      }
      let queueRemaining
      let running
      let queueOk = false
      let queued = false
      try {
        const queue = await this.queue({ timeoutMs: pollTimeoutMs })
        const items = [...(queue?.queue_pending ?? []), ...(queue?.queue_running ?? [])]
        queueRemaining = items.length
        running = (queue?.queue_running ?? []).some((item) => item?.[1] === promptId)
        queued = items.some((item) => Array.isArray(item) && item[1] === promptId)
        queueOk = true
      } catch {}
      if (assumeExists && queueOk) {
        if (queued) invisible = 0
        else if (++invisible >= graceChecks) {
          throw new Error(`prompt_id=${promptId} 提交之后既不在队列里、也没进历史记录（连查 ${graceChecks} 次、约 ${Math.round((graceChecks * pollIntervalMs) / 1000)} 秒）。ComfyUI 可能把这个任务丢了，可以调 comfyui_status 看当前队列。`)
        }
      }
      options.onTick?.({ elapsedMs, queueRemaining, running })
    }
  }

  /**
   * 从 history 条目里收集产出文件。
   * @param {any} entry - history 条目。
   * @returns {MediaFile[]} 媒体清单。
   */
  collectMedia(entry) {
    const out = []
    const outputs = entry?.outputs ?? {}
    for (const nodeOutput of Object.values(outputs)) {
      const groups = [nodeOutput?.images, nodeOutput?.gifs, nodeOutput?.videos, nodeOutput?.audio, nodeOutput?.files]
      for (const group of groups) {
        if (!Array.isArray(group)) continue
        for (const item of group) {
          if (!item || typeof item.filename !== 'string') continue
          out.push({
            filename: item.filename,
            subfolder: typeof item.subfolder === 'string' ? item.subfolder : '',
            type: typeof item.type === 'string' ? item.type : 'output',
            kind: mediaKind(item.filename),
          })
        }
      }
    }
    return out
  }

  /**
   * 下载一个产出文件。
   * @param {MediaFile} file - 媒体引用。
   * @returns {Promise<Buffer>} 字节。
   */
  async fetchMedia(file) {
    const query = new URLSearchParams({ filename: file.filename, subfolder: file.subfolder, type: file.type })
    const buffer = await this.request(`/view?${query.toString()}`, { responseType: 'buffer', timeoutMs: Math.max(60_000, this.requestTimeoutMs) })
    if (!Buffer.isBuffer(buffer) || buffer.length === 0) throw new Error(`取回文件失败（空内容）：${file.filename}`)
    return buffer
  }

  /**
   * 打开远程媒体响应，供媒体代理流式转发 Range。
   * @param {{ filename: string, subfolder?: string, type?: string }} file - 媒体引用。
   * @param {{ range?: string, method?: string }} [options] - 原始 Range 与 HTTP 方法。
   * @returns {Promise<Response>} fetch 原始响应。
   */
  async streamMedia(file, options = {}) {
    const query = new URLSearchParams({
      filename: file.filename,
      subfolder: file.subfolder ?? '',
      type: file.type ?? 'output',
    })
    const headers = typeof options.range === 'string' && options.range !== '' ? { Range: options.range } : undefined
    return await this.request(`/view?${query.toString()}`, {
      method: options.method ?? 'GET',
      headers,
      responseType: 'stream',
      timeoutMs: Math.max(60_000, this.requestTimeoutMs),
    })
  }

  /**
   * 上传一张图到 ComfyUI 的 input 目录（img2img / 参考图用）。
   * @param {{ data: Uint8Array, filename: string }} input - 字节与文件名。
   * @returns {Promise<{ name: string, subfolder: string, type: string }>} 上传结果。
   */
  async uploadImage(input) {
    const config = this.configOf() ?? {}
    if (config.allowUpload === false) throw new Error('插件配置 allowUpload=false，禁止上传文件到 ComfyUI。')
    const data = input?.data
    const bytes = typeof data?.byteLength === 'number'
      ? data.byteLength
      : typeof data?.size === 'number'
        ? data.size
        : typeof data?.length === 'number'
          ? data.length
          : 0
    const configuredMax = Number(config.maxUploadBytes)
    const maxBytes = Number.isFinite(configuredMax) && configuredMax > 0 ? configuredMax : 50 * 1024 * 1024
    if (bytes > maxBytes) throw new Error(`拒绝上传：文件 ${bytes} 字节，超过上限 ${maxBytes} 字节。`)
    const form = new FormData()
    const mime = mediaTypeOf(String(input.filename ?? ''))
    form.append('image', new Blob([input.data], { type: mime }), input.filename)
    form.append('overwrite', 'true')
    form.append('type', 'input')
    return await this.request('/upload/image', { method: 'POST', raw: form })
  }

  /**
   * 校验并解析一个待上传的本机文件：必须在 uploadRoots（空则 comfyuiDirs + cwd）内。
   * runtime 工具层在 `comfyui_show { action:"upload" }` 读文件之前调用它，返回 realpath 后的绝对路径。
   * @param {string} filePath - 待上传文件路径（绝对路径或相对 cwd）。
   * @returns {Promise<string>} 真实绝对路径。
   */
  async assertUploadPath(filePath) {
    const config = this.configOf() ?? {}
    const configuredRoots = Array.isArray(config.uploadRoots)
      ? config.uploadRoots.filter((root) => typeof root === 'string' && root.trim() !== '')
      : []
    const roots = configuredRoots.length > 0 ? configuredRoots : [...this.comfyuiDirs, process.cwd()]
    return await assertUploadPathInRoots(filePath, roots, config.allowUpload !== false)
  }

  /** @returns {string[]} 本机 ComfyUI 安装目录列表（兼容旧配置的单值 comfyuiDir）。 */
  get comfyuiDirs() {
    const config = this.configOf() ?? {}
    const dirs = (Array.isArray(config.comfyuiDirs) ? config.comfyuiDirs : []).filter((dir) => typeof dir === 'string' && dir.trim() !== '')
    if (dirs.length > 0) return dirs
    const legacy = typeof config.comfyuiDir === 'string' ? config.comfyuiDir.trim() : ''
    return legacy === '' ? [] : [legacy]
  }

  /** @returns {string} ComfyUI 的本体目录（第一个安装目录，如 `<ComfyUI>`）。 */
  get comfyuiDir() {
    return this.comfyuiDirs[0] ?? ''
  }

  /** @returns {string} 画布工作流目录（配置优先；否则找 user/default/workflows、workflows）。 */
  get workflowsDir() {
    const config = this.configOf() ?? {}
    const configured = typeof config.workflowsDir === 'string' ? config.workflowsDir.trim() : ''
    if (configured !== '') return configured
    const dir = this.comfyuiDir
    if (dir === '') return ''
    const candidates = [join(dir, 'user', 'default', 'workflows'), join(dir, 'workflows')]
    return candidates.find((candidate) => existsSync(candidate)) ?? candidates[0]
  }

  /** @returns {string} ComfyUI 的 output 目录。 */
  get outputDir() {
    const configured = typeof this.configOf()?.outputDir === 'string' ? this.configOf().outputDir.trim() : ''
    if (configured !== '') return configured
    return this.comfyuiDir === '' ? '' : join(this.comfyuiDir, 'output')
  }

  /** @returns {string} ComfyUI 的 temp 目录（PreviewImage 之类写这里）。 */
  get tempDir() {
    const configured = typeof this.configOf()?.tempDir === 'string' ? this.configOf().tempDir.trim() : ''
    if (configured !== '') return configured
    return this.comfyuiDir === '' ? '' : join(this.comfyuiDir, 'temp')
  }

  /** @returns {string} ComfyUI 的 input 目录（上传的参考图放这里）。 */
  get inputDir() {
    const configured = typeof this.configOf()?.inputDir === 'string' ? this.configOf().inputDir.trim() : ''
    if (configured !== '') return configured
    return this.comfyuiDir === '' ? '' : join(this.comfyuiDir, 'input')
  }

  /**
   * input 目录里是否真有这张图。LoadImage 的 `image` 必须是 input 目录里的文件名，写错了 ComfyUI 只会
   * 回一句 "Invalid image file: ..."，所以在提交前先替用户把话说清楚。
   * @param {string} name - 文件名（可含子目录，如 `sub/a.png`）。
   * @returns {boolean} 存在为 true。
   */
  inputImageExists(name) {
    if (typeof name !== 'string' || name.length === 0 || name.includes('..')) return false
    const dir = this.inputDir
    if (dir === '') return false
    return existsSync(join(dir, ...name.split(/[\\/]+/)))
  }

  /**
   * 一个产出文件在本机的真实路径。
   * history 里的 `type` 决定它落在 output / temp / input 哪个目录，不能一律按 output 拼：
   * PreviewImage 写的 `ComfyUI_temp_*.png` 在 `ComfyUI/temp/` 下，拼成 output 会给出不存在的路径。
   * @param {{ filename: string, subfolder?: string, type?: string }} file - 媒体引用。
   * @returns {string} 绝对路径。
   */
  localPathOf(file) {
    const type = file?.type ?? 'output'
    let dir
    if (type === 'temp') dir = this.tempDir
    else if (type === 'input') dir = this.inputDir
    else if (type === 'output') dir = this.outputDir
    else throw new Error(`未知的 ComfyUI 文件类型「${type}」：只支持 output / temp / input。`)
    // 远程实例通常没有本机 ComfyUI 目录。此时不能返回相对 cwd 的路径，
    // 否则媒体代理可能误读到工作目录里的同名文件。
    if (dir === '') return ''
    // subfolder 可能来自 API 的 `/`，也可能来自用户手写的 Windows `\`；统一拆成段再按
    // 当前平台的 sep 用 path.join 拼，避免 `a/b\\c.png` 这种混合分隔符打不开（R-34）。
    const filename = typeof file?.filename === 'string' ? file.filename : ''
    if (filename.includes('..') || /[\\/]/.test(filename)) {
      throw new Error(`拒绝非法的媒体文件名：${filename}`)
    }
    const subfolder = typeof file?.subfolder === 'string'
      ? file.subfolder.split(/[\\/]+/).filter((part) => part !== '' && part !== '.')
      : []
    if (subfolder.includes('..')) throw new Error(`拒绝越界的媒体子目录：${file?.subfolder ?? ''}`)
    const target = join(dir, ...subfolder, filename)
    if (!isPathInside(dir, target)) throw new Error(`拒绝越界的媒体路径：${file?.subfolder ?? ''}/${filename}`)
    return target
  }

  /**
   * 列用户保存的画布工作流（含子目录，名字用 `子目录/名字`）。
   * ComfyUI 的工作流浏览器允许建文件夹，所以这里要递归；只列顶层会让子目录里的工作流"看不见"。
   *
   * 大目录保护（R-17）：默认最多 8 层、5000 个文件；先收集文件项再用有界并发 stat，
   * 不再用一个文件一个文件地串行等待 I/O。`limit/offset` 在按修改时间排序后分页。
   * @param {{ maxDepth?: number, maxFiles?: number, limit?: number, offset?: number, filter?: string }} [options] - 分页/过滤。
   * @returns {Promise<Array<{ name: string, file: string, bytes: number, modified: number }>>} 清单（名字去 `.json`）。
   */
  async listWorkflowFiles(options = {}) {
    const dir = this.workflowsDir
    if (!existsSync(dir)) return []
    const maxDepth = Number.isInteger(options.maxDepth) && options.maxDepth >= 0 ? options.maxDepth : 8
    const maxFiles = Number.isInteger(options.maxFiles) && options.maxFiles > 0 ? options.maxFiles : 5000
    const filter = typeof options.filter === 'string' ? options.filter.toLowerCase() : ''
    const candidates = []
    const walk = async (current, prefix, depth) => {
      if (depth > maxDepth || candidates.length >= maxFiles) return
      const entries = await readdir(current, { withFileTypes: true }).catch(() => [])
      for (const entry of entries) {
        if (candidates.length >= maxFiles) return
        if (entry.isDirectory()) {
          await walk(join(current, entry.name), `${prefix}${entry.name}/`, depth + 1)
          continue
        }
        if (!entry.name.toLowerCase().endsWith('.json')) continue
        const name = `${prefix}${entry.name.replace(/\.json$/i, '')}`
        if (filter && !name.toLowerCase().includes(filter)) continue
        candidates.push({ name, file: join(current, entry.name) })
      }
    }
    await walk(dir, '', 0)
    const out = await mapLimit(candidates, 32, async (item) => {
      const info = await stat(item.file).catch(() => undefined)
      return { ...item, bytes: info?.size ?? 0, modified: info?.mtimeMs ?? 0 }
    })
    out.sort((a, b) => b.modified - a.modified)
    const offset = Number.isInteger(options.offset) && options.offset >= 0 ? options.offset : 0
    const limit = Number.isInteger(options.limit) && options.limit >= 0 ? options.limit : out.length
    return out.slice(offset, offset + limit)
  }

  /**
   * 读一个画布工作流文件。文件名可以是绝对路径，也可以是工作流目录下的名字。
   * @param {string} nameOrPath - 名字或路径。
   * @returns {Promise<{ graph: any, file: string }>} 画布 JSON 与真实路径。
   */
  async readWorkflow(nameOrPath) {
    const direct = resolve(nameOrPath)
    const candidates = isAbsolute(nameOrPath)
      ? [direct]
      : [join(this.workflowsDir, nameOrPath), join(this.workflowsDir, `${nameOrPath}.json`), direct]
    const found = candidates.find((candidate) => existsSync(candidate) && candidate.toLowerCase().endsWith('.json'))
    if (!found) throw new Error(`找不到画布工作流「${nameOrPath}」。可用 comfyui_workflows action:list 看有哪些。`)
    await this.assertWorkflowPath(found)
    const text = await readFile(found, 'utf8')
    return {
      graph: JSON.parse(text),
      file: found,
      name: String(nameOrPath).replace(/\.json$/i, ''),
    }
  }

  /**
   * 校验一个工作流文件是否可以读取：只允许 workflowsDir 与 uploadRoots 内的文件。
   * `comfyui_workflows save { path }` 与绝对路径读取都走这里，避免插件绕过宿主文件边界。
   * @param {string} filePath - 文件路径。
   * @returns {Promise<string>} realpath 后的绝对路径。
   */
  async assertWorkflowPath(filePath) {
    if (typeof filePath !== 'string' || filePath.trim() === '') throw new Error('工作流文件路径不能为空。')
    const config = this.configOf() ?? {}
    const roots = [
      this.workflowsDir,
      ...(Array.isArray(config.uploadRoots) ? config.uploadRoots : []),
    ].filter((root) => typeof root === 'string' && root.trim() !== '')
    const target = await realpath(resolve(filePath)).catch(() => resolve(filePath))
    const realRoots = await Promise.all(roots.map(async (root) => {
      const resolved = resolve(root)
      return await realpath(resolved).catch(() => resolved)
    }))
    if (realRoots.length === 0 || !realRoots.some((root) => isPathInside(root, target))) {
      throw new Error(`拒绝读取工作流：${filePath} 不在 workflowsDir 或 uploadRoots 内。`)
    }
    return target
  }

  /**
   * 列 output 目录里的产出文件（按时间倒序）。
   *
   * 大目录保护（R-17）：递归深度/文件数有上限，stat 用有界并发；`filter` 同时匹配文件名和
   * 相对子目录，`type` 可按 image/video/audio/file 过滤，`limit/offset` 支持分页。
   * @param {{ limit?: number, offset?: number, filter?: string, type?: string, maxDepth?: number, maxFiles?: number }} [options] - 筛选/分页。
   * @returns {Promise<Array<{ filename: string, subfolder: string, type: string, kind: string, path: string, bytes: number, modified: number }>>} 文件清单。
   */
  async listOutputs(options = {}) {
    const dir = this.outputDir
    if (!existsSync(dir)) return []
    const maxDepth = Number.isInteger(options.maxDepth) && options.maxDepth >= 0 ? options.maxDepth : 5
    const maxFiles = Number.isInteger(options.maxFiles) && options.maxFiles > 0 ? options.maxFiles : 5000
    const filter = typeof options.filter === 'string' ? options.filter.toLowerCase() : ''
    const type = typeof options.type === 'string' ? options.type.toLowerCase() : ''
    const candidates = []
    const walk = async (current, depth) => {
      if (depth > maxDepth || candidates.length >= maxFiles) return
      const entries = await readdir(current, { withFileTypes: true }).catch(() => [])
      for (const entry of entries) {
        if (candidates.length >= maxFiles) return
        const full = join(current, entry.name)
        if (entry.isDirectory()) {
          await walk(full, depth + 1)
          continue
        }
        if (!entry.isFile()) continue
        const subfolder = relative(dir, current).split(/[\\/]+/).filter((part) => part !== '.' && part !== '').join('/')
        const haystack = `${subfolder}/${entry.name}`.toLowerCase()
        if (filter && !haystack.includes(filter)) continue
        const kind = mediaKind(entry.name)
        if (type && type !== 'output' && kind !== type) continue
        candidates.push({ filename: entry.name, subfolder, kind, path: full })
      }
    }
    await walk(dir, 0)
    const out = await mapLimit(candidates, 32, async (item) => {
      const info = await stat(item.path).catch(() => undefined)
      return {
        ...item,
        type: 'output',
        bytes: info?.size ?? 0,
        modified: info?.mtimeMs ?? 0,
      }
    })
    out.sort((a, b) => b.modified - a.modified)
    const offset = Number.isInteger(options.offset) && options.offset >= 0 ? options.offset : 0
    const limit = Number.isInteger(options.limit) && options.limit >= 0 ? options.limit : 20
    return out.slice(offset, offset + limit)
  }

  /**
   * 从 `/history` 读取最近的产出，供远程实例没有本机 output 目录时回退。
   *
   * ComfyUI 的 history 响应是 `{ [promptId]: { prompt: [number, ...], outputs } }`；
   * 这里按队列序号倒序展开 outputs，并复用 collectMedia 的媒体归一化。
   * @param {{ limit?: number, maxItems?: number, filter?: string, type?: string }} [options] - 过滤/分页。
   * @returns {Promise<Array<{ filename: string, subfolder: string, type: string, kind: string, path: string, promptId: string, bytes: number, modified: number }>>} 文件清单。
   */
  async listHistoryOutputs(options = {}) {
    const maxItems = Number.isInteger(options.maxItems) && options.maxItems > 0
      ? Math.min(options.maxItems, 100)
      : 100
    const history = await this.request(`/history?max_items=${maxItems}`)
    if (history === null || typeof history !== 'object') return []

    const filter = typeof options.filter === 'string' ? options.filter.toLowerCase() : ''
    const type = typeof options.type === 'string' ? options.type.toLowerCase() : ''
    const entries = Object.entries(history)
      .map(([promptId, entry], index) => {
        const number = Array.isArray(entry?.prompt) ? Number(entry.prompt[0]) : Number.NaN
        return { promptId, entry, order: Number.isFinite(number) ? number : index }
      })
      .sort((left, right) => right.order - left.order)
      .map((item, rank) => ({ ...item, rank }))

    const files = []
    const seen = new Set()
    const now = Date.now()
    for (const { promptId, entry, rank } of entries) {
      for (const file of this.collectMedia(entry)) {
        const key = `${file.filename}\0${file.subfolder ?? ''}\0${file.type ?? 'output'}`
        if (seen.has(key)) continue
        seen.add(key)
        const haystack = `${file.subfolder ?? ''}/${file.filename}`.toLowerCase()
        if (filter && !haystack.includes(filter)) continue
        if (type && type !== 'output' && file.kind !== type) continue
        let path = ''
        try {
          path = this.localPathOf(file)
        } catch {
          // 远程实例可能没有本机目录；即使有，history 里的路径也要先过安全校验。
        }
        files.push({
          ...file,
          type: file.type ?? 'output',
          path,
          promptId,
          bytes: 0,
          // history 不返回文件修改时间；按最近队列顺序给出稳定排序时间。
          modified: now - rank,
        })
      }
    }

    const limit = Number.isInteger(options.limit) && options.limit >= 0 ? options.limit : files.length
    return files.slice(0, limit)
  }
}
