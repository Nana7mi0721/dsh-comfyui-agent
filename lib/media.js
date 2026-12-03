/**
 * 同源媒体代理：GET/HEAD /comfyui/media。
 *
 * 只允许读取资产索引白名单里的文件，先尝试本机 ComfyUI 目录流式读取，
 * 目录不可用时回退到 ComfyUI 的 /view 下载。支持单段 Range（206）。
 */

import { createReadStream } from 'node:fs'
import { promises as fs } from 'node:fs'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import path from 'node:path'
import { mediaTypeForFilename } from './assets.js'

const MEDIA_TYPES = new Set(['output', 'temp', 'input'])

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  })
  res.end(body)
}

function fail(res, status, code, message) {
  sendJson(res, status, { error: { code, message } })
}

/** 校验查询里的文件名与子目录，拒绝目录穿越。 */
export function isSafeMediaQuery(filename, subfolder = '') {
  if (typeof filename !== 'string' || filename === '' || filename === '.' || filename === '..') return false
  if (filename.includes('/') || filename.includes('\\') || filename.includes('\0')) return false
  if (typeof subfolder !== 'string' || subfolder.includes('\0')) return false
  const rawSubfolder = subfolder.replace(/\\/g, '/')
  if (path.posix.isAbsolute(rawSubfolder) || /^[A-Za-z]:/.test(rawSubfolder)) return false
  const normalized = path.posix.normalize(rawSubfolder).replace(/^\/+|\/+$/g, '')
  if (normalized === '..' || normalized.startsWith('../') || path.posix.isAbsolute(normalized)) return false
  const segments = normalized === '' ? [] : normalized.split('/')
  return segments.every((segment) => segment !== '..' && segment !== '')
}

/**
 * 解析单段 Range 请求头。
 * @param {string|undefined} header - Range 头。
 * @param {number} total - 总字节数。
 * @returns {{ start: number, end: number } | 'invalid' | null}
 */
export function parseRangeHeader(header, total) {
  if (typeof header !== 'string' || header.trim() === '') return null
  if (total <= 0) return 'invalid'
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim())
  if (!match) return 'invalid'
  const [, startText, endText] = match
  if (startText === '' && endText === '') return 'invalid'
  let start
  let end
  if (startText === '') {
    const suffix = Number(endText)
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return 'invalid'
    start = Math.max(0, total - suffix)
    end = total - 1
  } else {
    start = Number(startText)
    end = endText === '' ? total - 1 : Number(endText)
  }
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start || start >= total) return 'invalid'
  return { start, end: Math.min(end, total - 1) }
}

async function readRemoteBuffer(client, file) {
  return await client.fetchMedia(file)
}

function headerValue(headers, name) {
  if (headers && typeof headers.get === 'function') return headers.get(name)
  if (headers === null || typeof headers !== 'object') return undefined
  return headers[name] ?? headers[name.toLowerCase()] ?? headers[name.toUpperCase()]
}

function mediaHeaders(filename) {
  const contentType = mediaTypeForFilename(filename)
  const headers = {
    'Content-Type': contentType,
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  }
  if (contentType === 'image/svg+xml' || contentType === 'application/octet-stream') {
    headers['Content-Security-Policy'] = "default-src 'none'; sandbox"
    headers['Content-Disposition'] = 'attachment'
  }
  return headers
}

function rangeHeaderOf(req) {
  const value = req.headers?.range ?? req.headers?.Range
  return Array.isArray(value) ? value[0] : value
}

async function sendRemoteStream(res, response, filename, method) {
  const headers = mediaHeaders(filename)
  const contentRange = headerValue(response.headers, 'content-range')
  const contentLength = headerValue(response.headers, 'content-length')
  if (contentRange !== undefined && contentRange !== null) headers['Content-Range'] = String(contentRange)
  if (contentLength !== undefined && contentLength !== null) headers['Content-Length'] = String(contentLength)
  const hasContentRange = contentRange !== undefined && contentRange !== null && contentRange !== ''
  const status = response.status === 206 || hasContentRange ? 206 : 200
  res.writeHead(status, headers)
  if (method === 'HEAD') {
    const canceled = response.body?.cancel?.()
    if (canceled && typeof canceled.catch === 'function') await canceled.catch(() => {})
    res.end()
    return
  }
  if (response.body === null || response.body === undefined) {
    res.end()
    return
  }
  try {
    await pipeline(Readable.fromWeb(response.body), res)
  } catch (error) {
    if (error?.code === 'ERR_STREAM_PREMATURE_CLOSE') return
    if (res.headersSent === false) res.writeHead(502)
    res.destroy?.(error)
  }
}

async function sendLocalStream(res, filePath, start, end) {
  const stream = createReadStream(filePath, { start, end })
  try {
    await pipeline(stream, res)
  } catch (error) {
    // 浏览器拖动进度条/关闭预览时会主动断开，这不是服务端错误。
    if (error?.code === 'ERR_STREAM_PREMATURE_CLOSE') return
    throw error
  }
}

/**
 * 生成媒体路由 handler。
 *
 * @param {{ client: any | ((instance: string) => any), assets: any | (() => any) }} options - client 与 AssetStore（或返回 store 的函数）。
 * @returns {(req: any, res: any) => Promise<void>}
 */
export function createMediaHandler(options = {}) {
  const getAssets = typeof options.assets === 'function' ? options.assets : () => options.assets
  const getClient = typeof options.client === 'function' ? options.client : () => options.client

  return async function handleMedia(req, res) {
    const method = typeof req?.method === 'string' ? req.method.toUpperCase() : 'GET'
    if (method !== 'GET' && method !== 'HEAD') {
      res.setHeader?.('Allow', 'GET, HEAD')
      fail(res, 405, 'method_not_allowed', '媒体代理只支持 GET/HEAD。')
      return
    }

    let url
    try {
      url = new URL(req.url || '/', 'http://localhost')
    } catch {
      fail(res, 400, 'bad_request', '请求 URL 不合法。')
      return
    }
    const filename = url.searchParams.get('file') ?? ''
    const subfolder = url.searchParams.get('subfolder') ?? ''
    const type = url.searchParams.get('type') || 'output'
    const requestedInstance = url.searchParams.get('instance')?.trim() || 'default'
    if (!MEDIA_TYPES.has(type) || !isSafeMediaQuery(filename, subfolder)) {
      fail(res, 400, 'invalid_media_path', '文件路径不合法。')
      return
    }

    let assets
    try {
      assets = getAssets()
      if (assets === undefined || assets === null) throw new Error('资产索引未初始化')
    } catch (error) {
      fail(res, 500, 'assets_unavailable', error instanceof Error ? error.message : String(error))
      return
    }
    let asset
    let allowed = false
    try {
      if (typeof assets.find === 'function') {
        asset = await assets.find({ filename, subfolder, type, instance: requestedInstance })
        allowed = asset !== undefined
      } else {
        allowed = await assets.has({ filename, subfolder, type })
      }
    } catch (error) {
      fail(res, 500, 'assets_unavailable', error instanceof Error ? error.message : String(error))
      return
    }
    if (!allowed) {
      fail(res, 404, 'media_not_found', '文件不在资产索引中。')
      return
    }

    let client
    try {
      client = getClient(requestedInstance)
      if (client === undefined || client === null) throw new Error(`未知实例：${requestedInstance}`)
    } catch (error) {
      fail(res, 404, 'media_not_found', error instanceof Error ? error.message : String(error))
      return
    }
    const file = { filename, subfolder, type }
    let localPath
    try {
      localPath = typeof client?.localPathOf === 'function' ? client.localPathOf(file) : undefined
    } catch {
      localPath = undefined
    }
    let stat
    if (typeof localPath === 'string' && localPath !== '') {
      stat = await fs.stat(localPath).catch(() => undefined)
    }

    let body
    let total
    if (stat?.isFile()) {
      total = stat.size
    } else {
      if (typeof client?.streamMedia === 'function') {
        let response
        try {
          response = await client.streamMedia(file, { range: rangeHeaderOf(req), method: 'GET' })
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          if (error?.status === 416) {
            res.writeHead(416, { 'Accept-Ranges': 'bytes' })
            res.end()
            return
          }
          const notFound = error?.status === 404 || /404|not found|不存在/i.test(message)
          fail(res, notFound ? 404 : 502, notFound ? 'media_not_found' : 'media_unavailable', message)
          return
        }
        await sendRemoteStream(res, response, filename, method)
        return
      }
      try {
        body = await readRemoteBuffer(client, file)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        const notFound = /404|not found|不存在/i.test(message)
        fail(res, notFound ? 404 : 502, notFound ? 'media_not_found' : 'media_unavailable', message)
        return
      }
      if (!Buffer.isBuffer(body) || body.length === 0) {
        fail(res, 404, 'media_not_found', '文件内容为空。')
        return
      }
      total = body.length
    }

    const rangeHeader = rangeHeaderOf(req)
    const range = parseRangeHeader(Array.isArray(rangeHeader) ? rangeHeader[0] : rangeHeader, total)
    if (range === 'invalid') {
      res.writeHead(416, { 'Content-Range': `bytes */${total}`, 'Accept-Ranges': 'bytes' })
      res.end()
      return
    }

    const start = range === null ? 0 : range.start
    const end = range === null ? total - 1 : range.end
    const length = total === 0 ? 0 : end - start + 1
    const headers = mediaHeaders(filename)
    headers['Content-Length'] = String(length)
    if (range !== null) headers['Content-Range'] = `bytes ${start}-${end}/${total}`
    res.writeHead(range === null ? 200 : 206, headers)
    if (method === 'HEAD' || length === 0) {
      res.end()
      return
    }

    if (stat?.isFile()) {
      await sendLocalStream(res, localPath, start, end)
      return
    }

    const slice = body.subarray(start, end + 1)
    res.end(slice)
  }
}

/**
 * 注册 /comfyui/media 精确路由。
 *
 * @param {any} webServer - DSH webServer 服务。
 * @param {{ client: any, assets: any | (() => any) }} options - 依赖。
 * @returns {() => void} disposer。
 */
export function registerMediaRoute(webServer, options = {}) {
  const dispose = webServer.register({
    kind: 'exact',
    path: '/comfyui/media',
    handler: createMediaHandler(options),
  })
  return typeof dispose === 'function' ? dispose : () => {}
}

export default registerMediaRoute
