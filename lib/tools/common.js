/**
 * 工具层共享 schema 与 helper。
 *
 * 这里只放不依赖具体工具状态的纯函数/常量，避免拆分后各工具重复定义或形成循环依赖。
 */

import { defineTool } from '@deepseek-ai/dsh-tools'
import { mediaTypeOf } from '../comfy.js'
import { mapComfyError } from '../errors.js'

/**
 * 工具返回值里的图片对象属性表（与 host 的 ImageAttachmentRef 同形状）。
 * 注意 DSH 的 value schema DSL：`required` 只能出现在「属性」上，
 * 根节点 / items / oneOf 分支都不允许 → 这里只存属性表，不写根级 required。
 */
export const IMAGE_PROPERTIES = {
  attachmentId: { type: 'string', required: true },
  mediaType: { type: 'string', required: true },
  bytes: { type: 'integer', required: true },
  width: { type: 'integer', required: true },
  height: { type: 'integer', required: true },
  name: { type: 'string' },
}

/** 图片对象 schema（当数组的 items 用，因此根级不能带 required）。 */
export const IMAGE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: IMAGE_PROPERTIES,
}

/** 队列项 schema。 */
export const QUEUE_ITEM_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    promptId: { type: 'string' },
    status: { type: 'string', required: true },
    number: { type: 'integer' },
    nodeCount: { type: 'integer' },
    position: { type: 'integer' },
  },
}

/** 历史产出文件 schema。 */
export const QUEUE_FILE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    filename: { type: 'string', required: true },
    subfolder: { type: 'string', required: true },
    type: { type: 'string', required: true },
    kind: { type: 'string', required: true },
  },
}

/** 历史任务 schema。 */
export const QUEUE_HISTORY_ITEM_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    promptId: { type: 'string', required: true },
    status: { type: 'string', required: true },
    completed: { type: 'boolean' },
    number: { type: 'integer' },
    error: { type: 'string' },
    outputs: { type: 'array', items: QUEUE_FILE_SCHEMA },
    source: { type: 'string' },
  },
}

/** 命名参数 schema。 */
export const PARAMETER_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    name: { type: 'string', required: true },
    label: { type: 'string', required: true },
    type: { type: 'string', required: true },
    nodeId: { type: 'string', required: true },
    inputKey: { type: 'string', required: true },
    default: { type: 'json' },
    numberKind: { type: 'string' },
    min: { type: 'number' },
    max: { type: 'number' },
    step: { type: 'number' },
    options: { type: 'array', items: { type: 'string' } },
    random: { type: 'boolean' },
    description: { type: 'string' },
  },
}

/** 工作流库条目的列表项 schema。 */
export const WORKFLOW_ITEM_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    name: { type: 'string', required: true },
    nodes: { type: 'integer', required: true },
    outputs: { type: 'array', items: { type: 'string' }, required: true },
    modified: { type: 'string', required: true },
    bytes: { type: 'integer', required: true },
    id: { type: 'string' },
    source: { type: 'string' },
    description: { type: 'string' },
    tags: { type: 'array', items: { type: 'string' } },
    parameterCount: { type: 'integer' },
    format: { type: 'string' },
    requireSkill: { type: 'boolean' },
    skillSummary: { type: 'string' },
  },
}

/** 技能包列表项 schema。 */
export const SKILL_ITEM_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    workflowId: { type: 'string', required: true },
    name: { type: 'string' },
    summary: { type: 'string' },
    files: { type: 'integer', required: true },
    bytes: { type: 'integer', required: true },
    modified: { type: 'number', required: true },
    requireSkill: { type: 'boolean' },
    skillDir: { type: 'string' },
  },
}

/** 资产索引项 schema。 */
export const ASSET_ITEM_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    id: { type: 'string', required: true },
    promptId: { type: 'string', required: true },
    instance: { type: 'string' },
    nodeId: { type: 'string' },
    filename: { type: 'string', required: true },
    subfolder: { type: 'string', required: true },
    type: { type: 'string', required: true },
    mediaType: { type: 'string', required: true },
    kind: { type: 'string', required: true },
    bytes: { type: 'integer', required: true },
    width: { type: 'integer' },
    height: { type: 'integer' },
    workflowId: { type: 'string' },
    source: { type: 'string' },
    createdAt: { type: 'string', required: true },
    url: { type: 'string', required: true },
  },
}

/** 批处理单次运行 schema。 */
export const BATCH_RUN_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    index: { type: 'integer', required: true },
    promptId: { type: 'string' },
    status: { type: 'string', required: true },
    parameters: { type: 'json' },
    seeds: { type: 'array', items: { type: 'integer' } },
    files: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          filename: { type: 'string', required: true },
          subfolder: { type: 'string', required: true },
          kind: { type: 'string', required: true },
          path: { type: 'string', required: true },
        },
      },
    },
    images: { type: 'array', items: IMAGE_SCHEMA },
    notes: { type: 'array', items: { type: 'string' } },
    error: { type: 'string' },
  },
}

/** render 用的文本块。 */
export function text(value) {
  return { type: 'text', text: value }
}

/**
 * 去掉值为 undefined 的键（递归）。
 * @param {any} value - 工具返回值。
 * @returns {any} 只含 JSON 值的等价对象。
 */
export function prune(value) {
  if (Array.isArray(value)) return value.map((entry) => prune(entry))
  if (value !== null && typeof value === 'object') {
    const result = {}
    for (const [key, entry] of Object.entries(value)) if (entry !== undefined) result[key] = prune(entry)
    return result
  }
  return value
}

/** defineTool 的包装：注册前把 execute 的返回值过一遍 prune。 */
export function defineJsonTool(options) {
  const run = options.execute
  return defineTool({
    ...options,
    async execute(args, exec) {
      return prune(await run(args, exec))
    },
  })
}

/**
 * 把时间值格式化成列表里常见的 `YYYY-MM-DD HH:mm`。
 * @param {unknown} value - ISO 字符串或时间戳。
 * @returns {string} 可读时间；无效值返回 `-`。
 */
export function formatTime(value) {
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? '-' : date.toISOString().slice(0, 16).replace('T', ' ')
}

/**
 * 从 API prompt 里列出输出节点类名。
 * @param {Record<string, any>} prompt - API 工作流。
 * @param {any} [objectInfo] - object_info。
 * @returns {string[]} 去重后的输出节点类名。
 */
export function outputClassTypes(prompt, objectInfo) {
  const names = Object.values(prompt ?? {})
    .filter((node) => {
      if (objectInfo?.[node.class_type]?.output_node === true) return true
      return /Save|Preview|Caption|Txt|Export/.test(node.class_type)
    })
    .map((node) => node.class_type)
  return [...new Set(names)]
}

/**
 * 把逗号分隔的标签串切成数组。
 * @param {unknown} value - 用户输入。
 * @returns {string[]} 标签数组。
 */
export function parseTags(value) {
  if (typeof value !== 'string') return []
  return value.split(/[,，]/).map((item) => item.trim()).filter((item) => item.length > 0)
}

/**
 * 把 canonical value 里的图片对象还原成 host 的 attachment ref。
 * @param {any} image - 图片值。
 * @returns {any} ImageAttachmentRef。
 */
export function imageRef(image) {
  return {
    attachmentId: image.attachmentId,
    mediaType: image.mediaType,
    bytes: image.bytes,
    width: image.width,
    height: image.height,
    ...(image.name === undefined ? {} : { name: image.name }),
  }
}

/**
 * 图片值 → 图片块。
 * @param {any[]} images - 图片值数组。
 * @returns {any[]} ContentBlock 数组。
 */
export function imageBlocks(images) {
  return (images ?? []).map((image) => ({ type: 'image', attachment: imageRef(image) }))
}

/**
 * 把字节存进 attachment 服务，失败时返回 undefined（降级成只报路径）。
 * @param {any} ctx - 带 attachments 服务的工具上下文。
 * @param {Uint8Array} data - 图片字节。
 * @param {string} name - 文件名。
 * @returns {Promise<Record<string, any>|undefined>} ImageAttachmentRef；失败时 undefined。
 */
export async function saveImageAttachment(ctx, data, name) {
  const attachments = ctx.get('attachments')
  if (!attachments) return undefined
  const mediaType = mediaTypeOf(name)
  const image = { data: new Uint8Array(data), mediaType, name }
  let ref
  if (typeof attachments.saveImages === 'function') {
    try {
      const batch = await attachments.saveImages({ images: [image] })
      ref = Array.isArray(batch) ? batch[0] : Array.isArray(batch?.images) ? batch.images[0] : batch
    } catch {
      try {
        const batch = await attachments.saveImages([image])
        ref = Array.isArray(batch) ? batch[0] : Array.isArray(batch?.images) ? batch.images[0] : batch
      } catch {}
    }
  }
  if ((ref === undefined || ref === null || typeof ref !== 'object' || ref.attachmentId === undefined) && typeof attachments.saveImage === 'function') {
    try {
      ref = await attachments.saveImage(image)
    } catch {
      return undefined
    }
  }
  if (ref === null || typeof ref !== 'object' || ref.attachmentId === undefined) return undefined
  const bytes = Number.isFinite(ref.bytes) ? ref.bytes : image.data.byteLength
  const width = Number.isFinite(ref.width) ? ref.width : 0
  const height = Number.isFinite(ref.height) ? ref.height : 0
  return { attachmentId: String(ref.attachmentId), mediaType: typeof ref.mediaType === 'string' ? ref.mediaType : mediaType, bytes, width, height, name: typeof ref.name === 'string' ? ref.name : name }
}

/**
 * 不依赖平台沙箱的本机上传路径校验。
 * @param {Record<string, any>} config - `runtime.config()` 的规范化配置。
 * @param {string} filePath - 用户提供的本机路径。
 * @returns {Promise<string>} 校验通过的真实绝对路径。
 */
export async function resolveUploadPath(config, filePath) {
  const { resolve, sep } = await import('node:path')
  const { realpath, stat } = await import('node:fs/promises')
  if (config?.allowUpload === false) throw new Error('插件配置 allowUpload=false，禁止上传本机文件。')
  if (typeof filePath !== 'string' || filePath.trim() === '') throw new Error('上传文件路径不能为空。')
  const requested = filePath.trim()
  let realFile
  try {
    realFile = await realpath(resolve(requested))
  } catch {
    throw new Error(`上传文件不存在或不可访问：${requested}`)
  }
  const info = await stat(realFile).catch(() => undefined)
  if (info?.isFile() !== true) throw new Error(`上传路径不是文件：${requested}`)
  const configuredRoots = Array.isArray(config?.uploadRoots) ? config.uploadRoots.filter((root) => typeof root === 'string' && root.trim() !== '') : []
  const comfyDirs = Array.isArray(config?.comfyuiDirs) ? config.comfyuiDirs.filter((root) => typeof root === 'string' && root.trim() !== '') : []
  const legacyDir = typeof config?.comfyuiDir === 'string' && config.comfyuiDir.trim() !== '' ? [config.comfyuiDir] : []
  const roots = configuredRoots.length > 0 ? configuredRoots : [...comfyDirs, ...legacyDir, process.cwd()]
  const allowed = []
  for (const root of roots) {
    const absolute = resolve(root)
    allowed.push(await realpath(absolute).catch(() => absolute))
  }
  const normalize = (value) => (process.platform === 'win32' ? resolve(value).toLowerCase() : resolve(value))
  const inside = (root, target) => {
    const rootPath = normalize(root)
    const targetPath = normalize(target)
    return targetPath === rootPath || targetPath.startsWith(rootPath.endsWith(sep) ? rootPath : `${rootPath}${sep}`)
  }
  if (!allowed.some((root) => inside(root, realFile))) {
    throw new Error(`拒绝上传：${requested} 不在允许的 uploadRoots 内（${allowed.join('、')}）。`)
  }
  return realFile
}

/**
 * 把任意异常包装成带 errorCode / suggestion / nodeId 的工具错误。
 * @param {unknown} error - 原始异常。
 * @returns {Error} 可直接抛给 host 的错误。
 */
export function toComfyToolError(error) {
  const mapped = mapComfyError(error)
  const wrapped = new Error(`${mapped.message}\n建议：${mapped.suggestion}`)
  wrapped.name = 'ComfyUIError'
  wrapped.errorCode = mapped.errorCode
  wrapped.suggestion = mapped.suggestion
  if (mapped.details !== undefined) wrapped.details = mapped.details
  if (mapped.details?.nodeId !== undefined) wrapped.nodeId = mapped.details.nodeId
  if (mapped.details?.classType !== undefined) wrapped.classType = mapped.details.classType
  if (mapped.details?.classType !== undefined) wrapped.class = mapped.details.classType
  if (mapped.details?.input !== undefined) wrapped.input = mapped.details.input
  return wrapped
}
