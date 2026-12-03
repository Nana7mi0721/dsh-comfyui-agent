/**
 * 资产索引：把 ComfyUI 产出文件记录到 dataDir/assets.json。
 *
 * 只保存索引，不复制/移动媒体文件本身；删除也仅删除索引。媒体代理
 * （lib/media.js）依赖这里的白名单，因此索引之外的路径一律不可读。
 */

import { mkdirSync } from 'node:fs'
import { promises as fs } from 'node:fs'
import { randomUUID } from 'node:crypto'
import path from 'node:path'

const ASSET_TYPES = new Set(['output', 'temp', 'input'])

const MIME_BY_EXTENSION = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
  '.svg': 'image/svg+xml',
  '.avif': 'image/avif',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.mkv': 'video/x-matroska',
  '.avi': 'video/x-msvideo',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.flac': 'audio/flac',
  '.m4a': 'audio/mp4',
  '.txt': 'text/plain; charset=utf-8',
  '.json': 'application/json',
}

const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.svg', '.avif'])
const VIDEO_EXTENSIONS = new Set(['.mp4', '.webm', '.mov', '.mkv', '.avi'])
const AUDIO_EXTENSIONS = new Set(['.mp3', '.wav', '.ogg', '.flac', '.m4a'])

function clone(value) {
  if (typeof structuredClone === 'function') return structuredClone(value)
  return JSON.parse(JSON.stringify(value))
}

function extensionOf(filename) {
  return path.extname(String(filename ?? '')).toLowerCase()
}

/** 根据扩展名推断 MIME；未知类型退回 application/octet-stream。 */
export function mediaTypeForFilename(filename) {
  return MIME_BY_EXTENSION[extensionOf(filename)] ?? 'application/octet-stream'
}

/** 根据扩展名推断媒体大类（image/video/audio/file）。 */
export function kindForFilename(filename) {
  const extension = extensionOf(filename)
  if (IMAGE_EXTENSIONS.has(extension)) return 'image'
  if (VIDEO_EXTENSIONS.has(extension)) return 'video'
  if (AUDIO_EXTENSIONS.has(extension)) return 'audio'
  return 'file'
}

function normalizeSubfolder(value) {
  if (typeof value !== 'string') return ''
  return value.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
}

function safeFilename(value) {
  return typeof value === 'string' && value !== '' && !value.includes('/') && !value.includes('\\') && !value.includes('\0')
}

function normalizeType(value) {
  return ASSET_TYPES.has(value) ? value : 'output'
}

function normalizeInstance(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : 'default'
}

function dedupeKey(filename, subfolder, type, bytes, instance = 'default') {
  return `${instance}\0${filename}\0${subfolder}\0${type}\0${bytes}`
}

function mediaUrl(filename, subfolder, type, instance = 'default') {
  const query = new URLSearchParams({ file: filename, subfolder, type })
  query.set('instance', normalizeInstance(instance))
  return `/comfyui/media?${query.toString()}`
}

function normalizeLimit(value, fallback) {
  const number = Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.max(0, Math.min(1000, Math.trunc(number)))
}

/**
 * 资产索引存储。
 */
export class AssetStore {
  #dataDir
  #filePath
  /** 进程内写队列：record/remove 串行执行，避免并发读改写丢记录。 */
  #mutation = Promise.resolve()

  /**
   * @param {string} dataDir - 插件数据目录；会自动创建。
   */
  constructor(dataDir) {
    if (typeof dataDir !== 'string' || dataDir.trim() === '') {
      throw new Error('AssetStore 需要 dataDir（资产索引目录）')
    }
    this.#dataDir = path.resolve(dataDir)
    this.#filePath = path.join(this.#dataDir, 'assets.json')
    try {
      mkdirSync(this.#dataDir, { recursive: true })
    } catch (error) {
      throw new Error(`无法创建资产索引目录 ${this.#dataDir}：${error.message}`)
    }
  }

  get dataDir() {
    return this.#dataDir
  }

  get filePath() {
    return this.#filePath
  }

  /**
   * 记录一批产出文件；按 filename+subfolder+type+bytes 去重。
   *
   * @param {{ promptId?: string, workflowId?: string, source?: string, files?: any[], media?: any[] }} input
   * @returns {Promise<Array<object>>} 本次新增的记录（重复项不返回）。
   */
  async record(input = {}) {
    return this.#exclusive(() => this.#record(input))
  }

  async #record(input = {}) {
    const files = Array.isArray(input.files) ? input.files : []
    if (files.length === 0) return []

    // media 是工具层拿到的 ImageAttachmentRef；用文件名匹配 files，补 width/height/bytes。
    const mediaByName = new Map()
    for (const item of Array.isArray(input.media) ? input.media : []) {
      const name = typeof item?.name === 'string' ? item.name : typeof item?.filename === 'string' ? item.filename : undefined
      if (name !== undefined) mediaByName.set(name, item)
    }

    const instance = normalizeInstance(input.instance)
    const data = await this.#read()
    const existing = new Set(data.assets.map((asset) => dedupeKey(asset.filename, asset.subfolder, asset.type, asset.bytes, normalizeInstance(asset.instance))))
    const added = []

    for (const file of files) {
      if (file === null || typeof file !== 'object') continue
      const filename = typeof file.filename === 'string' ? file.filename : ''
      if (!safeFilename(filename)) continue
      const subfolder = normalizeSubfolder(file.subfolder)
      const type = normalizeType(file.type)
      let bytes = Number.isFinite(Number(file.bytes)) ? Number(file.bytes) : undefined
      if (bytes === undefined && typeof file.path === 'string' && file.path !== '') {
        const info = await fs.stat(file.path).catch(() => undefined)
        if (info?.isFile()) bytes = info.size
      }
      const media = mediaByName.get(filename) ?? mediaByName.get(path.basename(filename))
      if (bytes === undefined && Number.isFinite(Number(media?.bytes))) bytes = Number(media.bytes)
      if (bytes === undefined) bytes = 0

      const key = dedupeKey(filename, subfolder, type, bytes, instance)
      if (existing.has(key)) continue

      const record = {
        id: `asset-${randomUUID()}`,
        promptId: typeof input.promptId === 'string' ? input.promptId : '',
        instance,
        ...(typeof file.nodeId === 'string' || typeof file.nodeId === 'number' ? { nodeId: String(file.nodeId) } : {}),
        filename,
        subfolder,
        type,
        mediaType: typeof file.mediaType === 'string' ? file.mediaType : mediaTypeForFilename(filename),
        kind: typeof file.kind === 'string' ? file.kind : kindForFilename(filename),
        bytes,
        ...(Number.isFinite(Number(media?.width)) && Number(media.width) > 0 ? { width: Number(media.width) } : {}),
        ...(Number.isFinite(Number(media?.height)) && Number(media.height) > 0 ? { height: Number(media.height) } : {}),
        ...(typeof input.workflowId === 'string' && input.workflowId !== '' ? { workflowId: input.workflowId } : {}),
        ...(typeof input.source === 'string' && input.source !== '' ? { source: input.source } : {}),
        createdAt: new Date().toISOString(),
        url: mediaUrl(filename, subfolder, type, instance),
      }
      existing.add(key)
      data.assets.push(record)
      added.push(record)
    }

    if (added.length > 0) await this.#write(data.assets)
    return added.map((asset) => clone(asset))
  }

  /**
   * @param {{ kind?: string, workflowId?: string, limit?: number }} [filters]
   * @returns {Promise<Array<object>>}
   */
  async list(filters = {}) {
    const data = await this.#read()
    let assets = data.assets
    if (typeof filters.kind === 'string' && filters.kind !== '') {
      assets = assets.filter((asset) => asset.kind === filters.kind)
    }
    if (typeof filters.workflowId === 'string' && filters.workflowId !== '') {
      assets = assets.filter((asset) => asset.workflowId === filters.workflowId)
    }
    if (typeof filters.instance === 'string' && filters.instance !== '') {
      assets = assets.filter((asset) => normalizeInstance(asset.instance) === filters.instance)
    }
    const limit = normalizeLimit(filters.limit, assets.length)
    return assets.slice(0, limit).map((asset) => clone(asset))
  }

  /**
   * 白名单查询：媒体代理只允许索引里存在的文件。
   *
   * 支持 `has({filename, subfolder, type})` 与 `has(filename, subfolder, type)` 两种写法。
   * @param {string|object} input - 文件名或查询对象。
   * @param {string} [subfolder] - 子目录。
   * @param {string} [type] - output/temp/input。
   * @returns {Promise<boolean>}
   */
  async has(input, subfolder = '', type = 'output') {
    const query = typeof input === 'object' && input !== null
      ? { filename: input.filename, subfolder: input.subfolder, type: input.type }
      : { filename: input, subfolder, type }
    if (!safeFilename(query.filename)) return false
    const data = await this.#read()
    const folder = normalizeSubfolder(query.subfolder)
    const expectedType = normalizeType(query.type)
    return data.assets.some((asset) => asset.filename === query.filename && asset.subfolder === folder && asset.type === expectedType)
  }

  /**
   * 查找媒体对应的资产记录，供媒体代理选用正确的实例。
   * @param {{ filename?: string, subfolder?: string, type?: string, instance?: string }} query - 查询。
   * @returns {Promise<object|undefined>} 资产记录。
   */
  async find(query = {}) {
    if (query === null || typeof query !== 'object' || !safeFilename(query.filename)) return undefined
    const subfolder = normalizeSubfolder(query.subfolder)
    const type = normalizeType(query.type)
    const instance = typeof query.instance === 'string' && query.instance !== '' ? query.instance : undefined
    const data = await this.#read()
    const asset = data.assets.find((item) => (
      item.filename === query.filename &&
      item.subfolder === subfolder &&
      item.type === type &&
      (instance === undefined || normalizeInstance(item.instance) === instance)
    ))
    return asset === undefined ? undefined : clone(asset)
  }

  /**
   * 按 id 删除索引（不删除文件）。
   * @param {string} id - 资产 id。
   * @returns {Promise<boolean>}
   */
  async remove(id) {
    return this.#exclusive(() => this.#remove(id))
  }

  async #remove(id) {
    if (typeof id !== 'string' || id.trim() === '') return false
    const data = await this.#read()
    const index = data.assets.findIndex((asset) => asset.id === id)
    if (index < 0) return false
    data.assets.splice(index, 1)
    await this.#write(data.assets)
    return true
  }

  /** 把写操作串成一条链；前一个失败不阻塞后一个。 */
  #exclusive(task) {
    const run = this.#mutation.then(task, task)
    this.#mutation = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  async #read() {
    let raw
    try {
      raw = await fs.readFile(this.#filePath, 'utf8')
    } catch (error) {
      if (error.code === 'ENOENT') return { version: 1, assets: [] }
      throw new Error(`读取资产索引失败（${this.#filePath}）：${error.message}`)
    }
    try {
      const parsed = JSON.parse(raw)
      if (parsed === null || typeof parsed !== 'object' || !Array.isArray(parsed.assets)) {
        throw new Error('缺少 assets 数组')
      }
      return { version: parsed.version ?? 1, assets: parsed.assets }
    } catch (error) {
      throw new Error(`资产索引文件损坏（${this.#filePath}）：${error.message}`)
    }
  }

  async #write(assets) {
    await fs.mkdir(this.#dataDir, { recursive: true })
    const tmpPath = path.join(
      this.#dataDir,
      `.assets.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`,
    )
    try {
      const content = JSON.stringify({ version: 1, assets }, null, 2) + '\n'
      await fs.writeFile(tmpPath, content, 'utf8')
      // Windows 上并发/杀毒软件占用时 rename 可能短暂 EPERM/EBUSY，重试几次。
      for (let attempt = 0; ; attempt += 1) {
        try {
          await fs.rename(tmpPath, this.#filePath)
          break
        } catch (error) {
          if ((error.code !== 'EPERM' && error.code !== 'EBUSY') || attempt >= 4) throw error
          await new Promise((resolve) => setTimeout(resolve, 20 * (attempt + 1)))
        }
      }
    } catch (error) {
      await fs.rm(tmpPath, { force: true }).catch(() => {})
      throw new Error(`保存资产索引失败（${this.#filePath}）：${error.message}`)
    }
  }
}

export default AssetStore
