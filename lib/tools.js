/**
 * Agent 工具定义。
 *
 * 为什么存在：插件对模型暴露的全部能力都在这里。工具数量刻意压到 8 个——
 * 每个工具定义都会常驻进上下文，工具越多每轮越贵；能力靠参数收窄而不是靠新工具。
 * 分工：status（在不在线、路径/显存）→ nodes（节点搜索与缺失诊断）→
 * workflows（画布与工作流库、能调哪些参数）→ run（跑）→ batch（参数扫描）→
 * show（看/上传/资产）→ queue（队列）→ skill（技能包）。
 */

import { defineTool } from '@deepseek-ai/dsh-tools'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve as resolvePath } from 'node:path'
import { AssetStore } from './assets.js'
import { AuditLog } from './audit.js'
import { mediaTypeOf, normalizeInputImageName } from './comfy.js'
import { mapComfyError } from './errors.js'
import { convertGraphToApi } from './graph.js'
import { applyNamedParameters, buildParameterList, describeParams } from './params.js'
import { createQueueService } from './runtime.js'
import {
  appendSkillFile,
  deleteSkillFile,
  ensureSkill,
  listSkills,
  mkdirSkill,
  readSkillFile,
  writeSkillFile,
} from './skillpack.js'
import { WorkflowStore } from './store.js'
import { detectModels, TEMPLATE_NAMES, templateByName } from './templates.js'

/**
 * 工具返回值里的图片对象属性表（与 host 的 ImageAttachmentRef 同形状）。
 * 注意 DSH 的 value schema DSL：`required` 只能出现在「属性」上，
 * 根节点 / items / oneOf 分支都不允许 → 这里只存属性表，不写根级 required。
 */
const IMAGE_PROPERTIES = {
  attachmentId: { type: 'string', required: true },
  mediaType: { type: 'string', required: true },
  bytes: { type: 'integer', required: true },
  width: { type: 'integer', required: true },
  height: { type: 'integer', required: true },
  name: { type: 'string' },
}

/** 图片对象 schema（当数组的 items 用，因此根级不能带 required）。 */
const IMAGE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: IMAGE_PROPERTIES,
}

/** 队列项 schema。 */
const QUEUE_ITEM_SCHEMA = {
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
const QUEUE_FILE_SCHEMA = {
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
const QUEUE_HISTORY_ITEM_SCHEMA = {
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
const PARAMETER_SCHEMA = {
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
const WORKFLOW_ITEM_SCHEMA = {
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
const SKILL_ITEM_SCHEMA = {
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
const ASSET_ITEM_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    id: { type: 'string', required: true },
    promptId: { type: 'string', required: true },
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
const BATCH_RUN_SCHEMA = {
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
function text(value) {
  return { type: 'text', text: value }
}

/**
 * 去掉值为 undefined 的键（递归）。
 * 为什么必须做：DSH 的 tool runtime 会拿 output.schema 校验工具返回值，
 * 而校验器要求返回值是 lossless JSON —— 任何 `{ error: undefined }` 都会被判
 * `"value" must be a lossless JSON object`。声明里可选的字段直接不出现即可。
 * @param {any} value - 工具返回值。
 * @returns {any} 只含 JSON 值的等价对象。
 */
function prune(value) {
  if (Array.isArray(value)) return value.map((entry) => prune(entry))
  if (value !== null && typeof value === 'object') {
    const result = {}
    for (const [key, entry] of Object.entries(value)) if (entry !== undefined) result[key] = prune(entry)
    return result
  }
  return value
}

/** defineTool 的包装：注册前把 execute 的返回值过一遍 prune。 */
function defineJsonTool(options) {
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
function formatTime(value) {
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? '-' : date.toISOString().slice(0, 16).replace('T', ' ')
}

/**
 * 从 API prompt 里列出输出节点类名。
 * @param {Record<string, any>} prompt - API 工作流。
 * @returns {string[]} 去重后的输出节点类名。
 */
function outputClassTypes(prompt, objectInfo) {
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
function parseTags(value) {
  if (typeof value !== 'string') return []
  return value.split(/[,，]/).map((item) => item.trim()).filter((item) => item.length > 0)
}

/**
 * 把 canonical value 里的图片对象还原成 host 的 attachment ref。
 * @param {any} image - 图片值。
 * @returns {any} ImageAttachmentRef。
 */
function imageRef(image) {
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
 * 图片值 + 图片块。
 * @param {any[]} images - 图片值数组。
 * @returns {any[]} ContentBlock 数组。
 */
function imageBlocks(images) {
  return (images ?? []).map((image) => ({ type: 'image', attachment: imageRef(image) }))
}

/**
 * 把字节存进 attachment 服务，失败时返回 undefined（降级成只报路径）。
 *
 * 优先用公开的批量 API `attachments.saveImages({ images: [...] })`；不同 DSH 版本的
 * 签名有对象/数组两种历史形态，这里都兼容。批量 API 不存在或失败时才回退到旧的
 * `saveImage`。返回值统一成 host 的 ImageAttachmentRef 形状，上层 render 无需感知。
 * @param {any} ctx - 带 attachments 服务的工具上下文。
 * @param {Uint8Array} data - 图片字节。
 * @param {string} name - 文件名。
 * @returns {Promise<Record<string, any>|undefined>} ImageAttachmentRef；失败时 undefined。
 */
async function saveImageAttachment(ctx, data, name) {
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
      // 老版本/正式版个别实现只接受数组，再试一次数组签名。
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
 *
 * 规则与 `ComfyClient.assertUploadPath` 保持一致：配置了 uploadRoots 就只允许这些根
 * 目录；没配置时允许 comfyuiDirs 和当前工作目录。`..` 会先被 `path.resolve` 消解，
 * 再用 realpath 后的前缀比较拒绝越界（软链接也不能绕过）。新版本客户端有
 * `assertUploadPath` 时优先用它；这里作为旧客户端/单测桩的本地兜底。
 * @param {Record<string, any>} config - `runtime.config()` 的规范化配置。
 * @param {string} filePath - 用户提供的本机路径。
 * @returns {Promise<string>} 校验通过的真实绝对路径。
 */
async function resolveUploadPath(config, filePath) {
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
function toComfyToolError(error) {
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


/**
 * 注册全部 ComfyUI 工具。
 * @param {any} sctx - 已经 inject 到 tools 服务的 cordis 上下文。
 * @param {any} runtime - `{ client, config }`。
 * @returns {Array<() => void>} disposer 列表。
 */
export function registerComfyUITools(sctx, runtime) {
  const { client } = runtime
  const disposers = []
  const jobs = new Map()
  /** 最近一次成功产出的图片文件名，用于 `@last` 指针。 */
  const lastState = { value: undefined }
  /** 最近一次工具错误（status 里展示，方便模型自我诊断）。 */
  const lastStateError = { value: undefined }
  // 注册阶段不强制要求 client 已经具备 request（部分调用方/测试只注册单个工具）；
  // 真正执行 comfyui_queue 时再创建队列服务。
  let queueService
  const getQueue = (target = client) => {
    if (target === client && queueService !== undefined) return queueService
    const service = createQueueService(target)
    if (target === client) queueService = service
    return service
  }

  /**
   * 选择本次调用使用的 ComfyUI 实例。
   * @param {{instance?: string}} [args] - 工具参数。
   * @returns {any} ComfyUI 客户端。
   */
  const clientFor = (args = {}) => {
    const id = typeof args.instance === 'string' ? args.instance.trim() : ''
    if (id === '') return client
    if (typeof runtime.getClient !== 'function') {
      throw new Error(`当前宿主不支持多实例，无法选择实例「${id}」。`)
    }
    try {
      return runtime.getClient(id)
    } catch (error) {
      throw new Error(`找不到 ComfyUI 实例「${id}」：${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /** 已读过技能包的工作流 id（进程内门禁，跨会话/重启不保留）。 */
  const skillRead = new Set()
  let storeState
  /**
   * 当前的插件数据目录：配置优先，否则 `$DSH_HOME/data/dsh-comfyui-agent`。
   * @returns {string} 绝对路径。
   */
  const dataDirOf = () => {
    const config = runtime.config()
    if (typeof config?.dataDir === 'string' && config.dataDir.trim() !== '') return resolvePath(config.dataDir.trim())
    const home = typeof process.env.DSH_HOME === 'string' && process.env.DSH_HOME !== '' ? process.env.DSH_HOME : join(homedir(), '.dsh')
    return join(home, 'data', 'dsh-comfyui-agent')
  }
  /**
   * 懒加载工作流库。配置目录变了就重新建，避免把旧目录缓存到热改之后。
   * @returns {WorkflowStore} 工作流库实例。
   */
  const getStore = () => {
    const dir = dataDirOf()
    if (storeState === undefined || storeState.dir !== dir) storeState = { dir, store: new WorkflowStore(dir) }
    return storeState.store
  }

  let assetsState
  /**
   * 懒加载资产索引；与工作流库共用 dataDir，目录热改后重建。
   * @returns {AssetStore} 资产索引实例。
   */
  const getAssets = () => {
    const dir = dataDirOf()
    if (assetsState === undefined || assetsState.dir !== dir) assetsState = { dir, store: new AssetStore(dir) }
    return assetsState.store
  }

  let auditState
  /** @returns {AuditLog} 当前数据目录下的运行审计器。 */
  const getAudit = () => {
    const dir = dataDirOf()
    if (auditState === undefined || auditState.dir !== dir) auditState = { dir, audit: new AuditLog(dir) }
    return auditState.audit
  }

  const register = (definition) => {
    disposers.push(sctx.tools.register(definition))
  }

  // ── comfyui_status ────────────────────────────────────────────────────────
  register(
    defineJsonTool({
      name: 'comfyui_status',
      description:
        '检查本地 ComfyUI 是否在线，并报告本机路径（ComfyUI 目录、用户保存的画布工作流目录、输出目录）、队列长度与可用模型清单。开始任何 ComfyUI 工作前先调它一次。',
      parameters: {
        instance: { type: 'string', description: '可选：命名实例 id（默认 default）；用 comfyui_status 查看可用实例' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            connected: { type: 'boolean', required: true },
            version: { type: 'string' },
            error: { type: 'string' },
            baseUrl: { type: 'string', required: true },
            comfyuiDir: { type: 'string', required: true },
            workflowsDir: { type: 'string', required: true },
            outputDir: { type: 'string', required: true },
            dataDir: { type: 'string', required: true },
            workflowCount: { type: 'integer', required: true },
            libraryCount: { type: 'integer', required: true },
            queueRunning: { type: 'integer', required: true },
            queuePending: { type: 'integer', required: true },
            models: {
              type: 'object',
              additionalProperties: false,
              required: true,
              properties: {
                checkpoints: { type: 'array', items: { type: 'string' }, required: true },
                diffusionModels: { type: 'array', items: { type: 'string' }, required: true },
                textEncoders: { type: 'array', items: { type: 'string' }, required: true },
                vaes: { type: 'array', items: { type: 'string' }, required: true },
              },
            },
            devices: { type: 'json' },
            instances: { type: 'json' },
            lastError: { type: 'string' },
          },
        },
        render(args, value) {
          const lines = []
          if (value.connected) lines.push(`ComfyUI 在线：${value.baseUrl}（版本 ${value.version ?? '未知'}）`)
          else lines.push(`ComfyUI 离线：${value.baseUrl}${value.error ? `（${value.error}）` : ''}`, '请确认绘世启动器已启动 ComfyUI，或改插件配置里的 baseUrl。')
          lines.push(`队列：运行 ${value.queueRunning} / 等待 ${value.queuePending}`)
          lines.push(`ComfyUI 目录：${value.comfyuiDir}`)
          lines.push(`画布工作流目录：${value.workflowsDir}（${value.workflowCount} 个）`)
          lines.push(`工作流库：${value.dataDir}（${value.libraryCount} 个）`)
          lines.push(`输出目录：${value.outputDir}`)
          if (Array.isArray(value.devices) && value.devices.length > 0) {
            for (const device of value.devices) {
              const total = Number(device.vramTotal) > 0 ? `${Math.round(Number(device.vramTotal) / 1024 / 1024)} MB` : '未知'
              const free = Number(device.vramFree) > 0 ? `${Math.round(Number(device.vramFree) / 1024 / 1024)} MB` : '未知'
              lines.push(`GPU：${device.name ?? '未知'}（显存 ${free} / ${total} 可用）`)
            }
          }
          if (Array.isArray(value.instances) && value.instances.length > 1) lines.push(`实例：${value.instances.map((item) => `${item.id}${item.name ? `(${item.name})` : ''}`).join('、')}`)
          if (value.lastError) lines.push(`最近错误：${value.lastError}`)
          if (value.connected) {
            const models = value.models
            const line = (label, list) => (list.length === 0 ? `${label}：无` : `${label}（${list.length}）：${list.slice(0, 8).join('、')}${list.length > 8 ? ' …' : ''}`)
            lines.push(line('checkpoints', models.checkpoints), line('diffusion_models', models.diffusionModels), line('text_encoders', models.textEncoders), line('vae', models.vaes))
          }
          return [text(lines.join('\n'))]
        },
      },
      async execute(args) {
        const client = clientFor(args)
        const config = runtime.config()
        const ping = await client.ping()
        const stats = ping.ok ? await client.systemStats().catch(() => undefined) : undefined
        const queue = ping.ok ? await client.queue().catch(() => undefined) : undefined
        const files = await client.listWorkflowFiles()
        const store = getStore()
        const library = await store.list().catch(() => [])
        const models = ping.ok ? await detectModels(client) : { checkpoints: [], diffusionModels: [], textEncoders: [], vaes: [] }
        const rawDevices = Array.isArray(stats?.devices) ? stats.devices : []
        const devices = rawDevices.map((device, index) => ({
          index,
          name: typeof device?.name === 'string' ? device.name : undefined,
          type: typeof device?.type === 'string' ? device.type : undefined,
          vramTotal: Number(device?.vram_total) || undefined,
          vramFree: Number(device?.vram_free) || undefined,
        }))
        let instances
        try {
          instances = typeof runtime.listInstances === 'function' ? await runtime.listInstances() : undefined
        } catch {}
        if (instances === undefined && Array.isArray(config?.instances)) {
          instances = config.instances.map((item) => ({ id: item.id, name: item.name, baseUrl: item.baseUrl }))
        }
        return {
          connected: ping.ok,
          version: ping.ok ? String(stats?.system?.comfyui_version ?? ping.version ?? 'unknown') : undefined,
          error: ping.ok ? undefined : ping.error,
          baseUrl: config.baseUrl,
          comfyuiDir: config.comfyuiDir,
          workflowsDir: client.workflowsDir,
          outputDir: client.outputDir,
          dataDir: store.dataDir,
          workflowCount: files.length,
          libraryCount: library.length,
          queueRunning: queue?.queue_running?.length ?? 0,
          queuePending: queue?.queue_pending?.length ?? 0,
          models,
          devices,
          instances,
          lastError: lastStateError.value,
        }
      },
    }),
  )

  // ── comfyui_nodes ────────────────────────────────────────────────────────
  register(
    defineJsonTool({
      name: 'comfyui_nodes',
      description:
        '查询 ComfyUI 服务器支持的节点。action:"search"（默认）按关键字/分类搜索节点类名；action:"class" 返回指定类的输入定义；action:"missing" 检查某个工作流需要但服务器缺失的节点，并给出安装建议。为了省上下文，detail:"brief"（默认）只返回输入键名、类型与默认值。',
      parameters: {
        action: { type: 'string', enum: ['search', 'class', 'missing'], description: '默认 search' },
        instance: { type: 'string', description: '可选：命名实例 id（默认 default）' },
        filter: { type: 'string', description: '按类名/分类子串搜索（不区分大小写）' },
        category: { type: 'string', description: '按节点分类过滤（子串，不区分大小写）' },
        class: { type: 'string', description: '单个节点类名，取它的输入定义' },
        detail: { type: 'string', enum: ['brief', 'full'], description: '定义详细度，默认 brief' },
        workflowId: { type: 'string', description: 'missing 时查工作流库 id' },
        name: { type: 'string', description: 'missing 时查画布工作流名' },
        limit: { type: 'integer', description: '列表最多返回多少条（默认 60）' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            action: { type: 'string' },
            total: { type: 'integer', required: true },
            matches: { type: 'array', items: { type: 'string' }, required: true },
            truncated: { type: 'boolean', required: true },
            definition: { type: 'json' },
            missing: {
              type: 'array',
              items: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  class_type: { type: 'string', required: true },
                  count: { type: 'integer', required: true },
                  hint: { type: 'string', required: true },
                },
              },
            },
            required: { type: 'array', items: { type: 'string' } },
            available: { type: 'integer' },
            workflow: { type: 'string' },
          },
        },
        render(args, value) {
          if (value.action === 'missing') {
            if (!value.missing || value.missing.length === 0) return [text(`工作流「${value.workflow ?? ''}」需要的节点在服务器上都存在。`)]
            return [text(`工作流「${value.workflow ?? ''}」缺失 ${value.missing.length} 类节点：\n${value.missing.map((item) => `- ${item.class_type} ×${item.count}：${item.hint}`).join('\n')}`)]
          }
          if (value.definition !== undefined) return [text(`节点 ${args.class} 的定义：\n${JSON.stringify(value.definition, null, 1)}`)]
          if (value.matches.length === 0) return [text(`没有匹配的节点类。服务器共有 ${value.total} 个节点类。`)]
          return [text(`匹配 ${value.matches.length} 个节点类${value.truncated ? '（已截断，可用更具体的关键字）' : ''}：\n${value.matches.join('\n')}`)]
        },
      },
      async execute(args) {
        const client = clientFor(args)
        const action = typeof args.action === 'string' ? args.action : 'search'
        const objectInfo = await client.objectInfo()
        const names = Object.keys(objectInfo).sort()
        const brief = args.detail !== 'full'
        if (action === 'missing') {
          let prompt
          let workflowLabel
          if (typeof args.workflowId === 'string' && args.workflowId.trim() !== '') {
            const record = await getStore().get(args.workflowId.trim())
            if (!record) throw new Error(`工作流库里没有「${args.workflowId}」。`)
            workflowLabel = record.name
            if (record.api !== undefined) prompt = record.api
            else if (record.graph !== undefined) prompt = convertGraphToApi(record.graph, { objectInfo }).prompt
            else throw new Error(`工作流「${record.name}」没有 graph/api 数据。`)
          } else if (typeof args.name === 'string' && args.name.trim() !== '') {
            const read = await client.readWorkflow(args.name.trim())
            workflowLabel = read.name
            prompt = convertGraphToApi(read.graph, { objectInfo }).prompt
          } else {
            throw new Error('action:"missing" 需要 workflowId（工作流库）或 name（画布工作流）')
          }
          const grouped = new Map()
          for (const node of Object.values(prompt ?? {})) {
            const classType = typeof node?.class_type === 'string' ? node.class_type : undefined
            if (classType === undefined || objectInfo[classType] !== undefined) continue
            grouped.set(classType, (grouped.get(classType) ?? 0) + 1)
          }
          const missing = [...grouped.entries()].map(([classType, count]) => ({
            class_type: classType,
            count,
            hint: '缺少该节点类：安装提供此节点的自定义节点包（可在 ComfyUI Registry 搜索类名或所属节点包）。',
          }))
          return { action, total: names.length, matches: [], truncated: false, missing, required: [...grouped.keys()].sort(), available: names.length, workflow: workflowLabel }
        }
        if (action === 'class') {
          const className = typeof args.class === 'string' ? args.class : ''
          const definition = objectInfo[className]
          if (definition === undefined) return { action, total: names.length, matches: [], truncated: false, definition: { error: `服务器上没有节点类 ${className}` } }
          let input = definition.input
          if (brief && input && typeof input === 'object') {
            input = Object.fromEntries(Object.entries(input).map(([key, value]) => {
              const spec = Array.isArray(value) ? value[1] : value
              const type = Array.isArray(value) ? value[0] : spec?.type
              return [key, { type, default: spec?.default, options: Array.isArray(value?.[0]) ? value[0] : undefined }]
            }))
          }
          return { action, total: names.length, matches: [], truncated: false, definition: { name: className, input, output: definition.output, output_name: definition.output_name, output_node: definition.output_node, category: definition.category } }
        }
        const filter = typeof args.filter === 'string' ? args.filter.toLowerCase() : undefined
        const category = typeof args.category === 'string' ? args.category.toLowerCase() : undefined
        const limit = typeof args.limit === 'number' && args.limit > 0 ? Math.min(args.limit, 400) : 60
        const matched = names.filter((name) => {
          if (filter !== undefined && !name.toLowerCase().includes(filter)) return false
          if (category !== undefined && !String(objectInfo[name]?.category ?? '').toLowerCase().includes(category)) return false
          return true
        })
        return { action, total: names.length, matches: matched.slice(0, limit), truncated: matched.length > limit, definition: undefined }
      },
    }),
  )

  // ── comfyui_workflows ────────────────────────────────────────────────────
  register(
    defineJsonTool({
      name: 'comfyui_workflows',
      description:
        '工作流入口。action=list：列出画布工作流与工作流库；action=params：查看某个工作流的可调参数（画布用 name，库条目用 id）；action=get：导出可提交的 API prompt；action=save：把画布工作流或 API 工作流存进库（自动生成命名参数与技能包）；action=export：导出库记录；action=delete：删除库记录。运行库工作流请用 comfyui_run 的 workflowId + parameters。',
      parameters: {
        action: { type: 'string', required: true, enum: ['list', 'params', 'get', 'save', 'export', 'delete'] },
        instance: { type: 'string', description: '可选：命名实例 id（默认 default）' },
        name: { type: 'string', description: '画布工作流文件名/相对路径（list/params/get），或 save 时的库名称' },
        id: { type: 'string', description: '工作流库 id（params/get/export/delete 优先于 name）' },
        path: { type: 'string', description: 'save 时从本机画布 JSON 或 API JSON 文件导入' },
        workflow: { type: 'json', description: 'save 时直接传入画布 graph 或 API prompt 对象' },
        description: { type: 'string', description: 'save 时的描述' },
        tags: { type: 'string', description: 'save 时的标签，逗号分隔' },
        requireSkill: { type: 'boolean', description: 'save 时是否要求先读技能包再运行（默认 true）' },
        detail: { type: 'string', enum: ['brief', 'full'], description: 'get 的详细度：brief（默认）只回节点摘要，full 回完整 API prompt' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            action: { type: 'string', required: true },
            workflows: { type: 'array', items: WORKFLOW_ITEM_SCHEMA, required: true },
            file: { type: 'string' },
            id: { type: 'string' },
            name: { type: 'string' },
            description: { type: 'string' },
            tags: { type: 'array', items: { type: 'string' } },
            parameters: { type: 'array', items: PARAMETER_SCHEMA },
            params: { type: 'array', items: { type: 'json' } },
            workflow: { type: 'json' },
            exported: { type: 'json' },
            nodes: { type: 'integer' },
            nodeCount: { type: 'integer' },
            format: { type: 'string' },
            warnings: { type: 'array', items: { type: 'string' } },
            skipped: { type: 'array', items: { type: 'string' } },
            message: { type: 'string' },
          },
        },
        render(args, value) {
          const blocks = []
          if (value.action === 'list') {
            if (value.workflows.length === 0) {
              blocks.push(text('没有找到工作流。先确认 ComfyUI 的画布工作流目录，或用 comfyui_workflows save 导入一个。'))
            } else {
              const library = value.workflows.filter((item) => item.source === 'library')
              const canvas = value.workflows.filter((item) => item.source !== 'library')
              if (library.length > 0) {
                blocks.push(text(
                  `工作流库（${library.length}）：\n${library.map((item) => {
                    const bits = [`[${item.id}] ${item.name}`, `${item.format}`, `${item.nodes} 节点`, `${item.parameterCount ?? 0} 参数`]
                    if (item.requireSkill) bits.push('需先读技能包')
                    if (item.skillSummary) bits.push(`技能摘要：${item.skillSummary}`)
                    return `- ${bits.join('｜')}`
                  }).join('\n')}`,
                ))
              }
              if (canvas.length > 0) {
                blocks.push(text(
                  `画布工作流（${canvas.length}）：\n${canvas.map((item) => `- ${item.name}（${item.nodes} 节点；输出：${item.outputs.join(' / ') || '无'}）`).join('\n')}`,
                ))
              }
              blocks.push(text('运行库工作流：comfyui_run { workflowId: "<id>", parameters: {...} }'))
            }
            if (value.warnings?.length) blocks.push(text(`提示：\n${value.warnings.map((item) => `- ${item}`).join('\n')}`))
            if (value.skipped?.length) blocks.push(text(`跳过：\n${value.skipped.map((item) => `- ${item}`).join('\n')}`))
            return blocks
          }
          if (value.action === 'get') {
            blocks.push(text(`工作流：${value.name ?? value.id ?? ''}`))
            blocks.push(text(JSON.stringify(value.workflow, null, 2)))
            blocks.push(text(`共 ${value.nodeCount ?? value.nodes ?? 0} 个 API 节点。`))
            return blocks
          }
          if (value.action === 'params') {
            const lines = [`工作流：${value.name ?? value.id ?? ''}`]
            if (value.parameters?.length) {
              lines.push('命名参数：')
              for (const item of value.parameters) {
                lines.push(`- ${item.name}（${item.type}${item.random ? '，随机' : ''}）${item.label && item.label !== item.name ? `：${item.label}` : ''}${item.default !== undefined ? `；默认 ${JSON.stringify(item.default)}` : ''}`)
              }
              lines.push('运行示例：comfyui_run { workflowId: "' + (value.id ?? '') + '", parameters: { ' + value.parameters.slice(0, 2).map((item) => `${item.name}: ...`).join(', ') + ' } }')
            } else {
              lines.push('没有识别到可调参数。')
            }
            if (value.params?.length) {
              lines.push('', '按节点分组的字段：')
              for (const group of value.params) {
                lines.push(`- ${group.id ?? group.nodeId ?? group.title ?? ''} ${group.class_type ?? group.classType ?? group.class ?? ''}`)
                for (const field of group.fields ?? []) lines.push(`  · ${field.name} = ${JSON.stringify(field.value)}${field.options ? `（可选：${field.options.join(' / ')}）` : ''}`)
              }
            }
            return [text(lines.join('\n'))]
          }
          const lines = [value.message ?? `已${value.action}`]
          if (value.id) lines.push(`id：${value.id}`)
          if (value.name) lines.push(`名称：${value.name}`)
          if (value.format) lines.push(`格式：${value.format}`)
          if (value.parameters?.length) lines.push(`命名参数（${value.parameters.length}）：${value.parameters.map((item) => item.name).join('、')}`)
          if (value.message) lines.push('')
          return [text(lines.join('\n'))]
        },
      },
      async execute(args) {
        const client = clientFor(args)
        const action = String(args.action)
        const store = getStore()
        const dataDir = store.dataDir
        if (action === 'list') {
          const files = await client.listWorkflowFiles()
          const objectInfo = await client.objectInfo().catch(() => undefined)
          const warnings = []
          let library = []
          try {
            library = await store.list()
          } catch (error) {
            warnings.push(`工作流库读取失败：${error.message}`)
          }
          const skills = await listSkills(dataDir).catch(() => [])
          const skillMap = new Map(skills.map((item) => [item.workflowId, item]))
          const workflows = []
          for (const record of library) {
            const skill = skillMap.get(record.id)
            workflows.push({
              name: record.name,
              nodes: record.nodeCount ?? 0,
              outputs: record.outputs ?? [],
              modified: formatTime(record.updatedAt),
              bytes: 0,
              id: record.id,
              source: 'library',
              description: record.description,
              tags: record.tags,
              parameterCount: Array.isArray(record.parameters) ? record.parameters.length : 0,
              format: record.format,
              requireSkill: record.requireSkill === true,
              skillSummary: skill?.summary,
            })
          }
          const skipped = []
          for (const file of files) {
            let converted
            try {
              const graph = await client.readWorkflow(file.name)
              converted = convertGraphToApi(graph.graph ?? graph, { objectInfo })
            } catch (error) {
              skipped.push(`${file.name}：读取失败（${error.message}）`)
              continue
            }
            if (converted.warnings?.length) warnings.push(...converted.warnings.map((item) => `${file.name}：${item}`))
            workflows.push({
              name: file.name,
              nodes: Object.keys(converted.prompt).length,
              outputs: outputClassTypes(converted.prompt, objectInfo),
              modified: formatTime(file.modified),
              bytes: Number(file.bytes) || 0,
              source: 'canvas',
              format: 'canvas',
            })
          }
          workflows.sort((a, b) => String(a.name).localeCompare(String(b.name), 'zh-CN'))
          return { action, workflows, file: client.workflowsDir, warnings, skipped }
        }

        if (action === 'save') {
          const name = typeof args.name === 'string' ? args.name.trim() : ''
          if (name === '') throw new Error('save 需要 name（工作流库名称）')
          let graph
          let api
          let format
          if (args.workflow !== undefined) {
            if (args.workflow === null || typeof args.workflow !== 'object') throw new Error('workflow 必须是 JSON 对象')
            if (Array.isArray(args.workflow?.nodes)) {
              graph = structuredClone(args.workflow)
              format = 'canvas'
            } else if (args.workflow?.prompt && typeof args.workflow.prompt === 'object' && !Array.isArray(args.workflow.prompt)) {
              api = structuredClone(args.workflow.prompt)
              format = 'api'
            } else {
              api = structuredClone(args.workflow)
              format = 'api'
            }
          } else if (typeof args.path === 'string' && args.path.trim() !== '') {
            const raw = JSON.parse(await readFile(resolvePath(args.path.trim()), 'utf8'))
            if (Array.isArray(raw?.nodes)) {
              graph = raw
              format = 'canvas'
            } else if (raw?.workflow && Array.isArray(raw.workflow.nodes)) {
              graph = raw.workflow
              format = 'canvas'
            } else if (raw?.prompt && typeof raw.prompt === 'object') {
              api = raw.prompt
              format = 'api'
            } else {
              api = raw
              format = 'api'
            }
          } else {
            const read = await client.readWorkflow(name)
            graph = read.graph
            format = 'canvas'
          }
          const objectInfo = await client.objectInfo().catch(() => undefined)
          let warnings = []
          let skipped = []
          if (graph) {
            const converted = convertGraphToApi(graph, { objectInfo })
            api = converted.prompt
            warnings = converted.warnings ?? []
            skipped = converted.skipped ?? []
          }
          if (api === null || typeof api !== 'object' || Object.keys(api).length === 0) {
            throw new Error('没有可保存的执行节点：请确认画布里有输出节点，或传入非空 API prompt')
          }
          const parameters = buildParameterList({ prompt: api }, objectInfo ?? {})
          const previous = await store.get(
            typeof args.id === 'string' && args.id.trim() !== '' ? args.id.trim() : name,
          ).catch(() => undefined)
          const record = await store.save({
            id: typeof args.id === 'string' ? args.id : undefined,
            name,
            ...(typeof args.description === 'string' ? { description: args.description } : {}),
            ...(args.tags !== undefined ? { tags: parseTags(args.tags) } : {}),
            format,
            graph,
            api,
            parameters,
            nodeCount: Object.keys(api).length,
            outputs: outputClassTypes(api),
            ...(args.requireSkill !== undefined ? { requireSkill: args.requireSkill !== false } : previous ? {} : { requireSkill: true }),
          })
          let skill
          try {
            skill = await ensureSkill(dataDir, record.id, { name: record.name, description: record.description, parameters })
          } catch (error) {
            // 技能包建失败时不要让工作流库里留下一条永远读不了技能包的死记录。
            try {
              if (previous) await store.save(previous)
              else await store.remove(record.id)
            } catch {}
            throw error
          }
          await store.save({ ...record, skillDir: `skills/${record.id}` })
          return {
            action: 'save', workflows: [], id: record.id, name: record.name, format,
            description: record.description, tags: record.tags, parameters,
            nodes: Object.keys(api).length, nodeCount: Object.keys(api).length,
            warnings, skipped,
            message: `已保存到工作流库${skill.created ? '，并生成技能包模板' : ''}。运行：comfyui_run { workflowId: "${record.id}", parameters: {...} }`,
          }
        }

        if (action === 'delete') {
          if (typeof args.id !== 'string' || args.id.trim() === '') throw new Error('delete 需要 id')
          const removed = await store.remove(args.id.trim())
          if (!removed) throw new Error(`工作流库没有这个 id：${args.id}`)
          return { action: 'delete', workflows: [], id: args.id.trim(), message: `已从工作流库删除 ${args.id}（技能包目录保留，如需清理请手动删除）。` }
        }

        // params / get / export：优先库 id，其次画布 name
        if (typeof args.id === 'string' && args.id.trim() !== '') {
          const record = await store.get(args.id.trim())
          if (!record) throw new Error(`工作流库没有这个 id/name：${args.id}`)
          if (action === 'export') {
            return { action: 'export', workflows: [], id: record.id, name: record.name, exported: record, message: `已导出工作流「${record.name}」。` }
          }
          let prompt = record.api
          let warnings = []
          let skipped = []
          if (!prompt) {
            if (!record.graph) throw new Error(`工作流「${record.name}」没有 graph/api 数据`)
            const objectInfo = await client.objectInfo().catch(() => undefined)
            const converted = convertGraphToApi(record.graph, { objectInfo })
            prompt = converted.prompt
            warnings = converted.warnings ?? []
            skipped = converted.skipped ?? []
          }
          const objectInfo = await client.objectInfo().catch(() => undefined)
          const parameters = Array.isArray(record.parameters) && record.parameters.length > 0
            ? record.parameters
            : buildParameterList({ prompt }, objectInfo ?? {})
          if (action === 'get') {
            const detailed = args.detail === 'full'
            const workflow = detailed ? prompt : Object.fromEntries(Object.entries(prompt).map(([nodeId, node]) => [nodeId, { class_type: node.class_type, title: node?._meta?.title, inputs: Object.keys(node.inputs ?? {}) }]))
            return { action: 'get', workflows: [], id: record.id, name: record.name, workflow, nodeCount: Object.keys(prompt).length, warnings, skipped }
          }
          return {
            action: 'params', workflows: [], id: record.id, name: record.name,
            parameters,
            params: describeParams({ prompt }, objectInfo ?? {}),
            nodeCount: Object.keys(prompt).length,
            warnings, skipped,
          }
        }

        if (typeof args.name !== 'string' || args.name.trim() === '') {
          throw new Error('请提供 id（工作流库）或 name（画布工作流）')
        }
        const read = await client.readWorkflow(args.name.trim())
        const objectInfo = await client.objectInfo()
        const converted = convertGraphToApi(read.graph, { objectInfo })
        if (action === 'get') {
          const detailed = args.detail === 'full'
          const workflow = detailed ? converted.prompt : Object.fromEntries(Object.entries(converted.prompt).map(([nodeId, node]) => [nodeId, { class_type: node.class_type, title: node?._meta?.title, inputs: Object.keys(node.inputs ?? {}) }]))
          return { action: 'get', workflows: [], name: read.name, workflow, nodeCount: Object.keys(converted.prompt).length, warnings: converted.warnings, skipped: converted.skipped }
        }
        return {
          action: 'params', workflows: [], name: read.name,
          parameters: buildParameterList(converted, objectInfo),
          params: describeParams(converted, objectInfo),
          nodeCount: Object.keys(converted.prompt).length,
          warnings: converted.warnings, skipped: converted.skipped,
        }
      },
    }),
  )

  // ── comfyui_run ──────────────────────────────────────────────────────────
  register(
    defineJsonTool({
      name: 'comfyui_run',
      timeoutMs: runtime.toolTimeoutMs ?? 2_400_000,
      description:
        '运行一次 ComfyUI 出图/处理：四选一给 workflowId（工作流库 id，推荐）、file（用户保存的画布工作流名）、template（txt2img / img2img / inpaint 内置模板）、或 workflow（自己写的 API 工作流对象）。库工作流用 parameters 按名字传参（如 {"prompt":"...","seed":123}）；其余方式用 inputs 按节点 id 覆盖输入（如 {"76":{"seed":123}}）。默认同步等待并把产出的图片直接返回；视频等长任务给 wait:false，拿到 prompt_id 后用 resume 收结果。',
      parameters: {
        instance: { type: 'string', description: '可选：命名实例 id（默认 default）' },
        workflowId: { type: 'string', description: '工作流库 id（见 comfyui_workflows list），优先于 file/template/workflow' },
        file: { type: 'string', description: '画布工作流名（见 comfyui_workflows list）' },
        template: { type: 'string', enum: TEMPLATE_NAMES, description: '内置模板（' + TEMPLATE_NAMES.join(' / ') + '）' },
        workflow: { type: 'json', description: '直接给的 API 工作流（{ "3": { class_type, inputs } }）' },
        parameters: { type: 'json', description: '工作流库的命名参数：按 comfyui_workflows params 返回的 name 传值' },
        params: { type: 'json', description: '模板参数：prompt/negative/width/height/steps/cfg/seed/sampler/scheduler/checkpoint/diffusionModel/textEncoder/vae/batch/denoise/image' },
        inputs: { type: 'json', description: '按节点 id 覆盖输入：{ "节点id": { "字段": 值 } }' },
        savePrefix: { type: 'string', description: '输出文件名前缀（仅模板）' },
        randomizeSeed: { type: 'boolean', description: 'true（默认）时把没被显式覆盖的种子随机化，保证每次出图不一样；false 则严格照工作流里存的种子跑' },
        wait: { type: 'boolean', description: '是否同步等结果（默认 true）' },
        maxImages: { type: 'integer', description: '最多把几张图带回对话（默认 4，最多 12；0 表示只给文件路径、不回显图）' },
        resume: { type: 'string', description: '收某个已提交 prompt_id 的结果（配合 wait:false 或超时后使用）' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            promptId: { type: 'string', required: true },
            status: { type: 'string', required: true },
            seconds: { type: 'number' },
            source: { type: 'string', required: true },
            workflowId: { type: 'string' },
            nodeCount: { type: 'integer', required: true },
            seeds: { type: 'array', items: { type: 'integer' }, required: true },
            files: {
              type: 'array',
              required: true,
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
            images: { type: 'array', items: IMAGE_SCHEMA, required: true },
            notes: { type: 'array', items: { type: 'string' }, required: true },
            error: { type: 'string' },
          },
        },
        render(args, value) {
          const blocks = []
          const countPart = value.source === 'resume' ? '' : `${value.nodeCount} 个节点`
          const secondsPart = value.seconds === undefined ? '' : `用时 ${value.seconds.toFixed(1)} 秒`
          const detail = [countPart, secondsPart].filter(Boolean).join('，')
          const lines = [`ComfyUI 运行${value.status === 'error' ? '失败' : value.status === 'submitted' ? '已提交' : '完成'}：${value.source}${detail ? `（${detail}）` : ''}`]
          lines.push(`prompt_id：${value.promptId}`)
          if (value.seeds.length > 0) lines.push(`种子：${value.seeds.join('、')}`)
          for (const file of value.files) lines.push(`产出：${file.path}`)
          for (const note of value.notes) lines.push(`- ${note}`)
          if (value.status === 'submitted') lines.push(`用 comfyui_run { resume: ${JSON.stringify(value.promptId)} } 收结果。`)
          if (value.error) lines.push(value.error)
          if (value.images.length === 0 && value.files.length === 0 && value.status === 'done') lines.push('这次运行没有产出文件。')
          blocks.push(text(lines.join('\n')))
          blocks.push(...imageBlocks(value.images))
          return blocks
        },
      },
      async execute(args, exec) {
        const client = clientFor(args)
        try {
          const config = runtime.config()
          const randomize = args.randomizeSeed !== false
          const configuredMax = Number.isFinite(Number(config?.maxInlineImages)) ? Number(config.maxInlineImages) : 4
          // 显式的 0 就是「别回显图」（只要文件路径），不能当成"没给"而回落到默认 4。
          const maxImages = typeof args.maxImages === 'number' ? Math.max(0, Math.min(Math.trunc(args.maxImages), 12)) : Math.max(0, Math.min(Math.trunc(configuredMax), 12))
          const maxInlineBytes = Number.isFinite(Number(config?.maxInlineImageBytes)) ? Number(config.maxInlineImageBytes) : 15 * 1024 * 1024
          const notes = []

          /** 写一条审计记录（失败不阻断出图）。 */
          const auditRun = async (record) => {
            await getAudit().append({ promptId: record.promptId, workflowId: record.workflowId, source: record.source ?? 'run', status: record.status, seconds: record.seconds, seeds: record.seeds ?? [], parameters: args.parameters ?? args.params, error: record.error })
          }

          /** 运行完成后把产出写进资产索引；失败只提示，不影响出图结果。 */
          const recordRunAssets = async (result, workflowId) => {
            try {
              await getAssets().record({
                promptId: result.promptId,
                workflowId,
                source: result.source,
                files: result._assetFiles ?? [],
                media: result.images,
              })
            } catch (error) {
              notes.push(`资产索引记录失败：${error instanceof Error ? error.message : String(error)}`)
            }
          }

          /** 收结果：下载图片、存 attachment。 */
          const collect = async (promptId, source, nodeCount, seconds) => {
            // resume 是用户给的 id，拼错就该立刻报错；我们自己刚提交的 id 则要容忍 ComfyUI 那个
            // "已出队但历史还没落盘"的毫秒级竞态（见 comfy.js 里 waitForCompletion 的说明）。
            const entry = await client.waitForCompletion(promptId, { assumeExists: source !== 'resume', onTick: () => {} })
            const media = client.collectMedia(entry)
            const assetFiles = media.map((item) => ({ ...item, path: client.localPathOf(item) }))
            const files = assetFiles.map((item) => ({ filename: item.filename, subfolder: item.subfolder ?? '', kind: item.kind, path: item.path }))
            const images = []
            const seenImages = new Set()
            let duplicateImages = 0
            // SaveImage 与 PreviewImage 常出同一张图（一个进 output、一个进 temp）：按内容去重，
            // 并优先保留 output 目录里的那份（真正的作品文件）。依据是 DSH 附件服务是内容寻址的
            // （同一张图必然拿到同一个 attachmentId），所以拿 attachmentId 当"图像内容"的指纹用。
            const wanted = media
              .filter((item) => item.kind === 'image')
              .sort((a, b) => (a.type === 'temp' ? 1 : 0) - (b.type === 'temp' ? 1 : 0))
            let examined = 0
            for (const item of wanted) {
              if (images.length >= maxImages) break
              examined++
              try {
                const data = await client.fetchMedia(item)
                if (data.length > maxInlineBytes) {
                  notes.push(`图片 ${item.filename} 超过回显上限（${data.length} > ${maxInlineBytes} 字节），只给文件路径：${client.localPathOf(item)}`)
                  continue
                }
                const saved = await saveImageAttachment(sctx, data, item.filename)
                if (!saved) {
                  notes.push(`图片存不进附件服务，文件在：${client.localPathOf(item)}`)
                  continue
                }
                if (seenImages.has(saved.attachmentId)) {
                  duplicateImages++
                  continue
                }
                seenImages.add(saved.attachmentId)
                images.push(saved)
              } catch (error) {
                notes.push(`取回 ${item.filename} 失败：${error instanceof Error ? error.message : String(error)}`)
              }
            }
            if (duplicateImages > 0) notes.push(`有 ${duplicateImages} 个产出与上面某张图内容完全相同（同一张图的不同文件名，已省略重复回显）。`)
            // 别默默截断：告诉用户还有几张没回显、以及去哪儿找文件。
            if (examined < wanted.length) notes.push(`这次产出 ${wanted.length} 张图，只回显了 ${images.length} 张（maxImages=${maxImages}）；其余文件路径见上面的产出清单。`)
            const otherMedia = media.filter((item) => item.kind !== 'image')
            if (otherMedia.length > 0) notes.push(`另有 ${otherMedia.length} 个非图片产出（视频/音频/文本），文件路径见上面的产出清单。`)
            const firstImage = files.find((item) => item.kind === 'image')
            if (firstImage) lastState.value = firstImage.filename
            return { promptId, status: 'done', seconds, source, nodeCount, seeds: [], files, images, notes, error: undefined, _assetFiles: assetFiles }
          }

          if (typeof args.resume === 'string' && args.resume.length > 0) {
            const started = Date.now()
            const collected = await collect(args.resume, 'resume', 0, undefined)
            await recordRunAssets(collected, jobs.get(args.resume)?.workflowId)
            const { _assetFiles, ...result } = collected
            const seconds = (Date.now() - started) / 1000
            await auditRun({ promptId: args.resume, workflowId: jobs.get(args.resume)?.workflowId, source: 'resume', status: 'done', seconds, seeds: [] })
            return { ...result, seconds }
          }

          const { prompt, source, seeds, workflowId } = await buildPrompt(args, { client, config, randomize, notes, store: getStore(), skillRead, lastState })

          const submitted = await client.queuePrompt(prompt)
          if (submitted.nodeErrors !== undefined) {
            const detail = Object.entries(submitted.nodeErrors).map(([id, node]) => {
              const errors = Array.isArray(node?.errors) ? node.errors : []
              const messages = errors.map((item) => item?.message ?? item?.details).filter((message) => message !== undefined)
              return `${id}: ${messages.length > 0 ? messages.join('；') : '校验失败'}`
            }).join('\n')
            const error = new Error(`工作流校验失败：\n${detail}`)
            error.nodeErrors = submitted.nodeErrors
            throw error
          }
          if (typeof submitted.promptId !== 'string' || submitted.promptId.length === 0) throw new Error('ComfyUI 没有返回 prompt_id，提交可能失败了。')
          notes.push(...(submitted.number === undefined ? [] : [`队列序号 ${submitted.number}`]))

          if (args.wait === false) {
            jobs.set(submitted.promptId, { source, submittedAt: new Date().toISOString(), nodeCount: Object.keys(prompt).length, seeds, workflowId })
            await auditRun({ promptId: submitted.promptId, workflowId, source, status: 'submitted', seconds: undefined, seeds })
            return { promptId: submitted.promptId, status: 'submitted', seconds: undefined, source, workflowId, nodeCount: Object.keys(prompt).length, seeds, files: [], images: [], notes: [...notes, `已提交但没等结果（wait:false）。用 comfyui_run { resume: ${JSON.stringify(submitted.promptId)} } 收结果，或用 comfyui_queue { action: "status", promptId: ${JSON.stringify(submitted.promptId)} } 查进度。`], error: undefined }
          }
          const started = Date.now()
          const collected = await collect(submitted.promptId, source, Object.keys(prompt).length, undefined)
          await recordRunAssets(collected, workflowId)
          const { _assetFiles, ...result } = collected
          const seconds = (Date.now() - started) / 1000
          await auditRun({ promptId: submitted.promptId, workflowId, source, status: 'done', seconds, seeds })
          const limitedFiles = result.files.slice(0, 8)
          const limitedNotes = result.notes.slice(0, 12)
          if (result.files.length > 8) limitedNotes.push(`另有 ${result.files.length - 8} 个产出文件未列出（见资产索引）。`)
          if (result.notes.length > 12) limitedNotes.push(`另有 ${result.notes.length - 12} 条提示未显示。`)
          return { ...result, files: limitedFiles, notes: limitedNotes, seconds, seeds, workflowId }
        } catch (error) {
          const mapped = mapComfyError(error)
          lastStateError.value = mapped.message
          await getAudit().append({ promptId: typeof args.resume === 'string' ? args.resume : undefined, workflowId: args.workflowId, source: 'run', status: 'error', seeds: [], parameters: args.parameters ?? args.params, error: mapped.message })
          throw toComfyToolError(error)
        }
      },
    }),
  )

  // ── comfyui_batch ────────────────────────────────────────────────────────
  register(
    defineJsonTool({
      name: 'comfyui_batch',
      timeoutMs: runtime.toolTimeoutMs ?? 2_400_000,
      description:
        '参数扫描/批处理。给 workflowId（工作流库）或 template（txt2img/img2img/inpaint），sweep 的每个键是一个候选值数组，工具会做笛卡尔积后逐个串行运行。例：sweep:{seed:[1,2,3], steps:[20,30]}。默认最多 12 个组合，硬上限 24。每个组合返回独立 promptId、参数、种子和产出；失败不会中断整批。',
      parameters: {
        instance: { type: 'string', description: '可选：命名实例 id（默认 default）' },
        workflowId: { type: 'string', description: '工作流库 id（与 template 二选一）' },
        template: { type: 'string', enum: TEMPLATE_NAMES, description: '内置模板（' + TEMPLATE_NAMES.join(' / ') + '）' },
        parameters: { type: 'json', description: '库工作流的基础命名参数（sweep 会覆盖同名键）' },
        params: { type: 'json', description: '模板的基础参数（sweep 会覆盖同名键）' },
        sweep: { type: 'json', required: true, description: '参数扫描表：每个键为候选值数组，例如 {"seed":[1,2],"steps":[20,30]}' },
        maxCombinations: { type: 'integer', description: '最多组合数（默认 12，最大 24）' },
        maxImages: { type: 'integer', description: '每个组合最多回显几张图（默认 1，最大 4）' },
        wait: { type: 'boolean', description: '是否等待每个组合完成（默认 true）' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            total: { type: 'integer', required: true },
            completed: { type: 'integer', required: true },
            runs: { type: 'array', items: BATCH_RUN_SCHEMA, required: true },
            notes: { type: 'array', items: { type: 'string' }, required: true },
          },
        },
        render(args, value) {
          const lines = [`批处理完成：${value.completed}/${value.total} 个组合`]
          for (const run of value.runs) {
            lines.push(`- #${run.index + 1} ${run.status}${run.promptId ? `｜${run.promptId}` : ''}${run.error ? `｜${run.error}` : ''}`)
            if (run.parameters && Object.keys(run.parameters).length > 0) lines.push(`  参数：${Object.entries(run.parameters).map(([key, item]) => `${key}=${JSON.stringify(item)}`).join('，')}`)
          }
          for (const note of value.notes) lines.push(`- ${note}`)
          return [text(lines.join('\n'))]
        },
      },
      async execute(args, exec) {
        const client = clientFor(args)
        const sweep = args.sweep
        if (sweep === null || typeof sweep !== 'object' || Array.isArray(sweep) || Object.keys(sweep).length === 0) {
          throw new Error('sweep 必须是非空对象，例如 {"seed":[1,2,3]}')
        }
        const keys = Object.keys(sweep)
        const valueLists = []
        for (const key of keys) {
          const list = sweep[key]
          if (!Array.isArray(list) || list.length === 0) throw new Error(`sweep.${key} 必须是非空数组`)
          valueLists.push(list)
        }
        const combinations = []
        const walk = (index, current) => {
          if (index === keys.length) { combinations.push({ ...current }); return }
          for (const value of valueLists[index]) walk(index + 1, { ...current, [keys[index]]: value })
        }
        walk(0, {})
        const cap = typeof args.maxCombinations === 'number' ? Math.max(1, Math.min(Math.trunc(args.maxCombinations), 24)) : 12
        if (combinations.length > 24) throw new Error(`组合数 ${combinations.length} 超过硬上限 24，请拆成多批。`)
        if (combinations.length > cap) throw new Error(`组合数 ${combinations.length} 超过上限 ${cap}；可显式提高 maxCombinations（最大 24）或拆批。`)
        const config = runtime.config()
        const baseParameters = args.parameters && typeof args.parameters === 'object' && !Array.isArray(args.parameters) ? args.parameters : undefined
        const baseParams = args.params && typeof args.params === 'object' && !Array.isArray(args.params) ? args.params : undefined
        const maxImages = typeof args.maxImages === 'number' ? Math.max(0, Math.min(Math.trunc(args.maxImages), 4)) : 1
        const notes = []
        const runs = []
        for (let index = 0; index < combinations.length; index++) {
          const combination = combinations[index]
          const parameters = baseParameters === undefined ? { ...combination } : { ...baseParameters, ...combination }
          const params = baseParams === undefined ? { ...combination } : { ...baseParams, ...combination }
          const runNotes = []
          try {
            const built = await buildPrompt(
              { workflowId: args.workflowId, template: args.template, parameters: args.workflowId ? parameters : undefined, params: args.template ? params : undefined },
              { client, config, randomize: true, notes: runNotes, store: getStore(), skillRead, lastState },
            )
            const submitted = await client.queuePrompt(built.prompt)
            if (submitted.nodeErrors !== undefined) throw new Error(`工作流校验失败：${JSON.stringify(submitted.nodeErrors)}`)
            if (typeof submitted.promptId !== 'string' || submitted.promptId.length === 0) throw new Error('ComfyUI 没有返回 prompt_id')
            if (args.wait === false) {
              runs.push({ index, promptId: submitted.promptId, status: 'submitted', parameters: combination, seeds: built.seeds, files: [], images: [], notes: runNotes })
              continue
            }
            const entry = await client.waitForCompletion(submitted.promptId, { assumeExists: true })
            const media = client.collectMedia(entry)
            const files = media.map((item) => ({ filename: item.filename, subfolder: item.subfolder ?? '', kind: item.kind, path: client.localPathOf(item) }))
            const images = []
            for (const item of media.filter((entryItem) => entryItem.kind === 'image').slice(0, maxImages)) {
              try {
                const data = await client.fetchMedia(item)
                const saved = await saveImageAttachment(sctx, data, item.filename)
                if (saved) images.push(saved)
              } catch (error) {
                runNotes.push(`取回 ${item.filename} 失败：${error instanceof Error ? error.message : String(error)}`)
              }
            }
            const firstImage = files.find((item) => item.kind === 'image')
            if (firstImage) lastState.value = firstImage.filename
            const run = { index, promptId: submitted.promptId, status: 'done', parameters: combination, seeds: built.seeds, files, images, notes: runNotes }
            runs.push(run)
            await getAudit().append({ promptId: submitted.promptId, workflowId: built.workflowId, source: 'batch', status: 'done', seeds: built.seeds, parameters: combination })
          } catch (error) {
            const mapped = mapComfyError(error)
            lastStateError.value = mapped.message
            runs.push({ index, status: 'error', parameters: combination, seeds: [], files: [], images: [], notes: runNotes, error: mapped.message })
            await getAudit().append({ promptId: undefined, workflowId: args.workflowId, source: 'batch', status: 'error', seeds: [], parameters: combination, error: mapped.message })
          }
        }
        const completed = runs.filter((run) => run.status === 'done' || run.status === 'submitted').length
        if (runs.some((run) => run.status === 'error')) notes.push('部分组合失败，详见每个 run 的 error。')
        return { total: combinations.length, completed, runs, notes }
      },
    }),
  )

  // ── comfyui_show ─────────────────────────────────────────────────────────
  register(
    defineJsonTool({
      name: 'comfyui_show',
      description:
        '看 ComfyUI 输出目录里的既有成果、管理资产索引，或把本机文件上传进 ComfyUI 作为输入图。action:"latest" 把最近生成的几张图带回对话；action:"view" 按文件名精确取一张；action:"list" 查资产索引（可按 kind/workflowId 过滤）；action:"delete" 按资产 id 只删索引、不删文件；action:"upload" 把本机某个图片文件复制进 ComfyUI 的 input 目录，返回可在 img2img 里用的文件名。',
      parameters: {
        action: { type: 'string', enum: ['latest', 'view', 'list', 'delete', 'upload'], description: '默认 latest' },
        instance: { type: 'string', description: '可选：命名实例 id（默认 default）' },
        count: { type: 'integer', description: 'latest 取几张（默认 1，最多 8）' },
        filter: { type: 'string', description: 'latest 时按文件名子串过滤' },
        includeTemp: { type: 'boolean', description: 'latest 时如果 output 没图，是否回退到 temp 目录（预览图通常在这里）' },
        name: { type: 'string', description: 'view 时的文件名（可含子目录，如 sub/a.png）' },
        id: { type: 'string', description: 'delete 时的资产 id' },
        kind: { type: 'string', description: 'list 时按媒体类型过滤（image/video/audio/file）' },
        workflowId: { type: 'string', description: 'list 时按工作流 id 过滤' },
        limit: { type: 'integer', description: 'list 返回条数（默认 50，最多 500）' },
        path: { type: 'string', description: 'upload 时的本机绝对路径' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            action: { type: 'string', required: true },
            files: {
              type: 'array',
              required: true,
              items: {
                type: 'object',
                additionalProperties: false,
                properties: { filename: { type: 'string', required: true }, path: { type: 'string', required: true }, kind: { type: 'string', required: true }, modified: { type: 'string', required: true } },
              },
            },
            images: { type: 'array', items: IMAGE_SCHEMA, required: true },
            assets: { type: 'array', items: ASSET_ITEM_SCHEMA, required: true },
            deleted: { type: 'boolean' },
            uploaded: { type: 'string' },
            error: { type: 'string' },
          },
        },
        render(args, value) {
          if (value.action === 'list') {
            if (value.assets.length === 0) return [text(value.error ?? '资产索引为空。')]
            const lines = [`资产（${value.assets.length} 个）：`]
            for (const asset of value.assets) {
              lines.push(`- ${asset.id}｜${asset.kind}｜${asset.filename}${asset.width === undefined ? '' : `（${asset.width}×${asset.height}）`}｜${asset.createdAt}`)
            }
            return [text(lines.join('\n'))]
          }
          if (value.action === 'delete') {
            return [text(value.error ?? (value.deleted ? `已从资产索引删除：${args.id ?? ''}` : `没有找到资产：${args.id ?? ''}`))]
          }
          if (value.action === 'upload') {
            const name = value.uploaded ?? ''
            return [
              text(
                value.error ??
                  `已上传到 ComfyUI input：${name}\n在 img2img 里这样用：comfyui_run { template: "img2img", params: { image: ${JSON.stringify(name)}, prompt: "…", denoise: 0.5 } }`,
              ),
            ]
          }
          const blocks = [text(value.error ?? `ComfyUI 输出（${value.files.length} 个）：\n${value.files.map((file) => `- ${file.filename}｜${file.kind}｜${file.modified}`).join('\n')}`)]
          blocks.push(...imageBlocks(value.images))
          return blocks
        },
      },
      async execute(args) {
        const client = clientFor(args)
        const action = typeof args.action === 'string' ? args.action : 'latest'
        if (action === 'list') {
          const limit = typeof args.limit === 'number' && args.limit > 0 ? Math.min(Math.trunc(args.limit), 500) : 50
          const assets = await getAssets().list({ kind: args.kind, workflowId: args.workflowId, limit })
          return { action, files: [], images: [], assets, deleted: false, uploaded: undefined, error: undefined }
        }
        if (action === 'delete') {
          const id = typeof args.id === 'string' && args.id.trim() !== '' ? args.id.trim() : typeof args.name === 'string' ? args.name.trim() : ''
          if (id === '') throw new Error('action:delete 需要 id（资产 id）')
          const deleted = await getAssets().remove(id)
          return { action, files: [], images: [], assets: [], deleted, uploaded: undefined, error: deleted ? undefined : `资产索引里没有「${id}」。` }
        }
        if (action === 'upload') {
          if (typeof args.path !== 'string' || args.path.length === 0) throw new Error('action:upload 需要 path（本机图片绝对路径）')
          const config = runtime.config()
          const filePath = typeof client.assertUploadPath === 'function' ? await client.assertUploadPath(args.path) : await resolveUploadPath(config, args.path)
          const { readFile: read } = await import('node:fs/promises')
          const { basename } = await import('node:path')
          const data = await read(filePath)
          const result = await client.uploadImage({ data, filename: basename(filePath) })
          return { action, files: [], images: [], assets: [], deleted: false, uploaded: result?.name ?? basename(filePath), error: undefined }
        }
        const count = action === 'view' ? 1 : typeof args.count === 'number' && args.count > 0 ? Math.min(args.count, 8) : 1
        const all = await client.listOutputs({ limit: 400, filter: args.filter })
        let chosen = action === 'view' ? all.filter((file) => file.filename === args.name || `${file.subfolder}/${file.filename}` === args.name) : all.filter((file) => file.kind === 'image').slice(0, count)
        if (action !== 'view' && chosen.length === 0 && args.includeTemp === true) {
          const { readdir, stat } = await import('node:fs/promises')
          const { join: joinPath } = await import('node:path')
          const tempDir = client.tempDir
          const walk = async (dir, depth) => {
            if (depth > 2) return []
            const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
            const items = []
            for (const entry of entries) {
              const full = joinPath(dir, entry.name)
              if (entry.isDirectory()) { items.push(...await walk(full, depth + 1)); continue }
              if (!entry.isFile() || !/\.(png|jpe?g|webp|gif|bmp)$/i.test(entry.name)) continue
              if (args.filter && !entry.name.toLowerCase().includes(String(args.filter).toLowerCase())) continue
              const info = await stat(full).catch(() => undefined)
              items.push({ filename: entry.name, subfolder: '', type: 'temp', kind: 'image', path: full, modified: info?.mtimeMs ?? 0 })
            }
            return items
          }
          chosen = (await walk(tempDir, 0)).sort((a, b) => b.modified - a.modified).slice(0, count)
        }
        if (chosen.length === 0) {
          return { action, files: [], images: [], assets: [], deleted: false, uploaded: undefined, error: action === 'view' ? `输出目录里没有「${args.name}」。` : '输出目录里还没有图片。' }
        }
        const images = []
        const files = []
        const attachmentErrors = []
        for (const file of chosen) {
          files.push({ filename: file.filename, path: file.path, kind: file.kind, modified: new Date(file.modified).toISOString().slice(0, 16).replace('T', ' ') })
          if (file.kind !== 'image') continue
          try {
            const data = await client.fetchMedia({ filename: file.filename, subfolder: file.subfolder, type: file.type ?? 'output' })
            const saved = await saveImageAttachment(sctx, data, file.filename)
            if (!saved) attachmentErrors.push(`${file.filename}：附件服务不可用`)
            else images.push(saved)
          } catch (error) {
            attachmentErrors.push(`${file.filename}：${error instanceof Error ? error.message : String(error)}`)
          }
        }
        return { action, files, images, assets: [], deleted: false, uploaded: undefined, error: attachmentErrors.length > 0 ? `部分图片读取失败：${attachmentErrors.join('；')}` : undefined }
      },
    }),
  )

  // ── comfyui_queue ────────────────────────────────────────────────────────
  register(
    defineJsonTool({
      name: 'comfyui_queue',
      description:
        '查看和管理 ComfyUI 的运行队列。action:"list"（默认）看正在运行与等待的任务；action:"status" 查某个 prompt_id 的进度（包括 wait:false 提交的任务）；action:"cancel" 取消等待中的任务或中断正在运行的任务；action:"clear" 清空等待队列；action:"history" 看最近完成/失败的任务与产出文件。',
      parameters: {
        instance: { type: 'string', description: '可选：命名实例 id（默认 default）' },
        promptId: { type: 'string', description: '任务 id（action 为 status/cancel 时必填；wait:false 返回的 prompt_id 也可以查）' },
        limit: { type: 'integer', description: 'history 返回条数（默认 10，最多 100）' },
        action: { type: 'string', enum: ['list', 'status', 'cancel', 'clear', 'history'], description: '默认 list' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            action: { type: 'string', required: true },
            running: { type: 'array', items: QUEUE_ITEM_SCHEMA, required: true },
            pending: { type: 'array', items: QUEUE_ITEM_SCHEMA, required: true },
            items: { type: 'array', items: QUEUE_HISTORY_ITEM_SCHEMA, required: true },
            promptId: { type: 'string' },
            status: { type: 'string' },
            completed: { type: 'boolean' },
            error: { type: 'string' },
            outputs: { type: 'array', items: QUEUE_FILE_SCHEMA },
            number: { type: 'integer' },
            nodeCount: { type: 'integer' },
            position: { type: 'integer' },
            cancelled: { type: 'boolean' },
            cleared: { type: 'boolean' },
            count: { type: 'integer' },
            message: { type: 'string' },
            errorCode: { type: 'string' },
            suggestion: { type: 'string' },
            source: { type: 'string' },
            submittedAt: { type: 'string' },
            seeds: { type: 'array', items: { type: 'integer' } },
            registered: { type: 'boolean' },
          },
        },
        render(args, value) {
          const labels = { pending: '等待中', running: '运行中', completed: '已完成', failed: '失败', not_found: '未找到', error: '查询失败' }
          const statusLabel = (status) => labels[status] ?? status
          if (value.errorCode !== undefined) return [text(`${value.message}\n建议：${value.suggestion}`)]
          if (value.action === 'list') {
            const lines = [`ComfyUI 队列：运行 ${value.running.length} 个，等待 ${value.pending.length} 个。`]
            for (const item of value.running) lines.push(`- [运行] ${item.promptId ?? '未知 id'}${item.number === undefined ? '' : `｜序号 ${item.number}`}${item.nodeCount === undefined ? '' : `｜${item.nodeCount} 个节点`}`)
            for (const item of value.pending) lines.push(`- [等待第 ${item.position ?? '?'} 位] ${item.promptId ?? '未知 id'}${item.number === undefined ? '' : `｜序号 ${item.number}`}${item.nodeCount === undefined ? '' : `｜${item.nodeCount} 个节点`}`)
            if (value.running.length === 0 && value.pending.length === 0) lines.push('队列为空。')
            return [text(lines.join('\n'))]
          }
          if (value.action === 'status') {
            const lines = [`任务 ${value.promptId ?? ''}：${statusLabel(value.status)}`]
            if (value.number !== undefined) lines.push(`队列序号：${value.number}`)
            if (value.position !== undefined) lines.push(`等待位置：第 ${value.position} 位`)
            if (value.nodeCount !== undefined) lines.push(`节点数：${value.nodeCount}`)
            if (value.source !== undefined) lines.push(`来源：${value.source}${value.submittedAt === undefined ? '' : `｜提交于 ${value.submittedAt}`}`)
            if (value.seeds !== undefined && value.seeds.length > 0) lines.push(`种子：${value.seeds.join('、')}`)
            if (value.message !== undefined) lines.push(value.message)
            return [text(lines.join('\n'))]
          }
          if (value.action === 'cancel') {
            return [text(`${value.message ?? (value.cancelled ? '已取消任务。' : '任务没有取消。')}\nprompt_id：${value.promptId ?? ''}`)]
          }
          if (value.action === 'clear') {
            return [text(`已清空 ComfyUI 等待队列${value.count === undefined ? '' : `，移除 ${value.count} 个等待任务`}。`)]
          }
          if (value.items.length === 0) return [text('ComfyUI 历史记录为空。')]
          const lines = [`最近 ${value.items.length} 条历史记录：`]
          for (const item of value.items) {
            const outputPart = Array.isArray(item.outputs) && item.outputs.length > 0 ? `｜产出 ${item.outputs.length} 个文件` : ''
            lines.push(`- ${item.promptId}｜${statusLabel(item.status)}${item.number === undefined ? '' : `｜序号 ${item.number}`}${item.error === undefined ? '' : `｜${item.error}`}${outputPart}`)
          }
          return [text(lines.join('\n'))]
        },
      },
      async execute(args) {
        const client = clientFor(args)
        const action = typeof args.action === 'string' ? args.action : 'list'
        const promptId = typeof args.promptId === 'string' ? args.promptId.trim() : undefined
        const local = promptId === undefined || promptId === '' ? undefined : jobs.get(promptId)
        const base = { action, running: [], pending: [], items: [] }
        try {
          if (action === 'list') {
            const listing = await getQueue(client).list()
            return { ...base, running: listing.running, pending: listing.pending, count: listing.running.length + listing.pending.length }
          }
          if (action === 'status') {
            if (promptId === undefined || promptId === '') throw new Error('action:status 需要 promptId')
            const result = await getQueue(client).status(promptId)
            return {
              ...base,
              ...result,
              ...(local === undefined ? {} : { source: local.source, submittedAt: local.submittedAt, seeds: Array.isArray(local.seeds) ? local.seeds : [] }),
              registered: local !== undefined,
              ...(result.status === 'not_found' && local !== undefined ? { message: '进程内有这个任务的提交记录，但 ComfyUI 队列与历史里已经找不到它（可能被清理或重启过）。' } : {}),
            }
          }
          if (action === 'cancel') {
            if (promptId === undefined || promptId === '') throw new Error('action:cancel 需要 promptId')
            const result = await getQueue(client).cancel(promptId)
            return { ...base, ...result, ...(local === undefined ? {} : { source: local.source, seeds: Array.isArray(local.seeds) ? local.seeds : [] }), registered: local !== undefined, count: result.cancelled ? 1 : 0 }
          }
          if (action === 'clear') {
            const result = await getQueue(client).clear()
            return { ...base, cleared: result.cleared, count: result.count, message: `已清空等待队列，移除 ${result.count} 个任务。` }
          }
          if (action === 'history') {
            const result = await getQueue(client).history(args.limit)
            const items = result.items.map((item) => ({ ...item, ...(jobs.get(item.promptId)?.source === undefined ? {} : { source: jobs.get(item.promptId).source }) }))
            return { ...base, items, count: items.length }
          }
          throw new Error(`不支持的 action「${action}」，可用 list/status/cancel/clear/history`)
        } catch (error) {
          const mapped = mapComfyError(error)
          return { ...base, status: 'error', promptId, errorCode: mapped.errorCode, message: mapped.message, suggestion: mapped.suggestion, cancelled: false, cleared: false, seeds: [], registered: local !== undefined }
        }
      },
    }),
  )

  // ── comfyui_skill ────────────────────────────────────────────────────────
  register(
    defineJsonTool({
      name: 'comfyui_skill',
      description:
        '读写工作流技能包。每个工作流库条目在 skills/<workflowId>/ 下有 SKILL.md（三级披露：先看 summary，再读全文，最后按需读 references/assets）。动作：list 列出技能包；read 读文件并解除该工作流的运行门禁；write/append 写文件；mkdir 建目录；delete 删文件。首次接触某工作流时先 list + read SKILL.md，再决定参数。',
      parameters: {
        action: { type: 'string', required: true, enum: ['list', 'read', 'write', 'append', 'mkdir', 'delete'] },
        workflowId: { type: 'string', description: '工作流库 id' },
        path: { type: 'string', description: '相对技能包根的文件路径，默认 SKILL.md' },
        content: { type: 'string', description: 'write/append 的内容' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            action: { type: 'string', required: true },
            skills: { type: 'array', items: SKILL_ITEM_SCHEMA, required: true },
            workflowId: { type: 'string' },
            path: { type: 'string' },
            content: { type: 'string' },
            bytes: { type: 'integer' },
            message: { type: 'string' },
          },
        },
        render(args, value) {
          if (value.action === 'list') {
            if (value.skills.length === 0) return [text('还没有工作流技能包。用 comfyui_workflows action:"save" 保存工作流时会自动生成 SKILL.md 模板。')]
            return [text(`技能包（${value.skills.length}）：\n${value.skills.map((item) => `- [${item.workflowId}] ${item.name ?? ''}${item.summary ? `：${item.summary}` : ''}（${item.files} 个文件）`).join('\n')}`)]
          }
          if (value.action === 'read') {
            return [text(`技能包 ${value.workflowId} / ${value.path}（${value.bytes} 字节）：\n\n${value.content ?? ''}`)]
          }
          return [text(value.message ?? `已${value.action} ${value.path ?? ''}`)]
        },
      },
      async execute(args) {
        const action = String(args.action)
        const store = getStore()
        const dataDir = store.dataDir
        if (action === 'list') {
          const [skills, records] = await Promise.all([listSkills(dataDir), store.list().catch(() => [])])
          const recordMap = new Map(records.map((record) => [record.id, record]))
          const enriched = skills.map((skill) => {
            const record = recordMap.get(skill.workflowId)
            return { ...skill, requireSkill: record?.requireSkill === true, skillDir: record?.skillDir }
          })
          return { action: 'list', skills: enriched, message: `共 ${enriched.length} 个技能包。` }
        }
        const workflowId = typeof args.workflowId === 'string' ? args.workflowId.trim() : ''
        if (workflowId === '') throw new Error(`${action} 需要 workflowId`)
        const record = await store.get(workflowId)
        if (record === undefined) throw new Error(`工作流库里没有「${workflowId}」。`)
        const relativePath = typeof args.path === 'string' && args.path.trim() !== '' ? args.path.trim() : 'SKILL.md'
        if (action === 'read') {
          const content = await readSkillFile(dataDir, record.id, relativePath)
          skillRead.add(record.id)
          return { action: 'read', skills: [], workflowId: record.id, path: relativePath, content, bytes: Buffer.byteLength(content, 'utf8'), message: `已读 ${record.name} / ${relativePath}，该工作流的运行门禁已解除。` }
        }
        if (action === 'write') {
          if (typeof args.content !== 'string') throw new Error('write 需要 content')
          const result = await writeSkillFile(dataDir, record.id, relativePath, args.content)
          return { action: 'write', skills: [], workflowId: record.id, path: result.path, bytes: result.bytes, message: `已写入 ${record.name} / ${relativePath}（${result.bytes} 字节）。` }
        }
        if (action === 'append') {
          if (typeof args.content !== 'string') throw new Error('append 需要 content')
          await appendSkillFile(dataDir, record.id, relativePath, args.content)
          return { action: 'append', skills: [], workflowId: record.id, path: relativePath, bytes: 0, message: `已追加到 ${record.name} / ${relativePath}。` }
        }
        if (action === 'mkdir') {
          await mkdirSkill(dataDir, record.id, relativePath)
          return { action: 'mkdir', skills: [], workflowId: record.id, path: relativePath, message: `已创建目录 ${record.name} / ${relativePath}。` }
        }
        if (action === 'delete') {
          await deleteSkillFile(dataDir, record.id, relativePath)
          return { action: 'delete', skills: [], workflowId: record.id, path: relativePath, message: `已删除 ${record.name} / ${relativePath}。` }
        }
        throw new Error(`未知 action：${action}`)
      },
    }),
  )

  return disposers
}

/**
 * 组装要提交的 API 工作流。
 * @param {any} args - 工具参数。
 * @param {{ client: any, config: any, randomize: boolean, notes: string[] }} context - 运行上下文。
 * @returns {Promise<{ prompt: Record<string, any>, source: string, seeds: number[] }>} 结果。
 */
/**
 * 校验用户直接传入的 API 工作流形状，避免把明显错误的对象提交给 ComfyUI。
 * @param {unknown} workflow - 待校验的 API prompt。
 * @returns {Record<string, any>} 通过校验的 prompt（原对象）。
 */
function validateApiWorkflow(workflow) {
  if (workflow === null || typeof workflow !== 'object' || Array.isArray(workflow)) throw new Error('workflow 必须是对象：{ "节点id": { class_type, inputs } }')
  const entries = Object.entries(workflow)
  if (entries.length === 0) throw new Error('workflow 不能为空：至少需要一个节点')
  const seen = new WeakSet()
  const visit = (value, path) => {
    if (value === null || typeof value !== 'object') return
    if (seen.has(value)) throw new Error(`workflow 存在循环引用：${path}`)
    seen.add(value)
    for (const [key, child] of Object.entries(value)) visit(child, `${path}.${key}`)
    seen.delete(value)
  }
  for (const [nodeId, node] of entries) {
    if (node === null || typeof node !== 'object' || Array.isArray(node)) throw new Error(`workflow 节点 ${nodeId} 必须是对象`)
    if (typeof node.class_type !== 'string' || node.class_type === '') throw new Error(`workflow 节点 ${nodeId} 缺少 class_type`)
    if (node.inputs === null || typeof node.inputs !== 'object' || Array.isArray(node.inputs)) throw new Error(`workflow 节点 ${nodeId} 的 inputs 必须是对象`)
    visit(node.inputs, `${nodeId}.inputs`)
  }
  return workflow
}

/**
 * 把 `@last` 指针替换成最近一次产出的图片文件名。
 * 支持 parameters.image、params.image 以及 inputs.<node>.image。
 * @param {Record<string, any>} args - comfyui_run/comfyui_batch 参数。
 * @param {{value?: string}} lastState - 最近产出状态。
 */
function resolveLastPointerArgs(args, lastState) {
  const replaceIn = (object) => {
    if (object === null || typeof object !== 'object' || Array.isArray(object)) return 0
    let count = 0
    for (const [key, value] of Object.entries(object)) {
      if (value === '@last') {
        if (typeof lastState?.value !== 'string' || lastState.value === '') {
          throw new Error('还没有可复用的上一张图：先成功运行一次出图任务，再用 @last。')
        }
        object[key] = lastState.value
        count++
      }
    }
    return count
  }
  let count = 0
  count += replaceIn(args.parameters)
  count += replaceIn(args.params)
  if (args.inputs && typeof args.inputs === 'object' && !Array.isArray(args.inputs)) {
    for (const fields of Object.values(args.inputs)) count += replaceIn(fields)
  }
  return count
}

async function buildPrompt(args, context) {
  const { client, randomize, notes, store, skillRead, lastState } = context
  resolveLastPointerArgs(args, lastState)
  const parametersGiven = args.parameters !== undefined && args.parameters !== null
    && typeof args.parameters === 'object' && !Array.isArray(args.parameters) && Object.keys(args.parameters).length > 0

  if ((args.workflowId === undefined || typeof args.workflowId !== 'string' || args.workflowId.trim() === '') && parametersGiven) {
    throw new Error('parameters 只用于运行工作流库（workflowId）：先用 comfyui_workflows action:"list" 选一个库工作流，再用 comfyui_run { workflowId, parameters } 运行。')
  }

  let prompt
  let source
  let workflowId
  let templateRun = false
  let appliedParameters = []
  if (typeof args.workflowId === 'string' && args.workflowId.trim() !== '') {
    if (store === undefined) throw new Error('工作流库没有初始化（内部错误）')
    const record = await store.get(args.workflowId.trim())
    if (record === undefined) throw new Error(`工作流库里没有「${args.workflowId}」。先用 comfyui_workflows action:"list" 查看可用 id。`)
    workflowId = record.id
    if (record.requireSkill === true && !(skillRead instanceof Set && skillRead.has(record.id))) {
      throw new Error(`工作流「${record.name}」要求先读技能包：请先执行 comfyui_skill { action: "read", workflowId: ${JSON.stringify(record.id)} } 看完 SKILL.md，再运行。`)
    }
    let objectInfo
    if (record.api !== undefined) {
      prompt = structuredClone(record.api)
    } else if (record.graph !== undefined) {
      objectInfo = await client.objectInfo()
      const converted = convertGraphToApi(record.graph, { objectInfo })
      prompt = converted.prompt
      notes.push(...(converted.warnings ?? []).slice(0, 6))
      if ((converted.warnings ?? []).length > 6) notes.push(`另有 ${converted.warnings.length - 6} 条转换告警。`)
      if ((converted.skipped ?? []).length > 0) notes.push(`未参与运行：${converted.skipped.slice(0, 6).join('；')}`)
    } else {
      throw new Error(`工作流「${record.name}」没有 graph/api 数据。`)
    }
    source = `工作流库「${record.name}」`
    if (parametersGiven) {
      const parameters = Array.isArray(record.parameters) && record.parameters.length > 0
        ? record.parameters
        : buildParameterList({ prompt }, objectInfo ?? {})
      const applied = applyNamedParameters(prompt, parameters, args.parameters)
      prompt = applied.prompt
      appliedParameters = applied.applied
      if (appliedParameters.length > 0) {
        notes.push(`已应用命名参数：${appliedParameters.map((item) => `${item.name}=${JSON.stringify(item.value)}`).join('、')}`)
      }
    }
  } else if (args.workflow !== undefined && typeof args.workflow === 'object' && args.workflow !== null) {
    prompt = structuredClone(validateApiWorkflow(args.workflow))
    source = 'inline workflow'
  } else if (typeof args.file === 'string' && args.file.length > 0) {
    const { graph } = await client.readWorkflow(args.file)
    const objectInfo = await client.objectInfo()
    const converted = convertGraphToApi(graph, { objectInfo })
    prompt = converted.prompt
    source = `画布工作流「${args.file}」`
    notes.push(...converted.warnings.slice(0, 6))
    if (converted.warnings.length > 6) notes.push(`另有 ${converted.warnings.length - 6} 条转换告警。`)
    if (converted.skipped.length > 0) notes.push(`未参与运行：${converted.skipped.slice(0, 6).join('；')}`)
  } else if (typeof args.template === 'string' && args.template.length > 0) {
    const factory = templateByName(args.template)
    if (factory === undefined) throw new Error(`没有内置模板「${args.template}」，可选：${TEMPLATE_NAMES.join('、')}`)
    templateRun = true
    const models = await detectModels(client)
    const objectInfo = await client.objectInfo()
    const params = { ...(args.params ?? {}) }
    if (typeof args.savePrefix === 'string' && args.savePrefix.length > 0) params.savePrefix = args.savePrefix
    // 图片参数洗一遍：LoadImage 只认 input 目录里的文件名，而 `input:xxx.png` 这种带注解的写法
    // （界面上、日志里很常见）直接塞进去会被 ComfyUI 判成 "Invalid image file"。
    if (typeof params.image === 'string') {
      const cleaned = normalizeInputImageName(params.image)
      if (cleaned !== params.image) notes.push(`params.image 去掉 input 注解后是「${cleaned}」。`)
      params.image = cleaned
    }
    const built = factory(models, params, objectInfo)
    prompt = built.prompt
    source = `内置模板 ${args.template}`
    notes.push(...built.notes)
    // 模板要用图（img2img 的 LoadImage）时，先确认这张图真的在 input 目录里 —— 否则只能在提交后
    // 从 ComfyUI 那句 "Invalid image file" 里猜，不如这里直接说清楚该怎么办。
    const wantedImage = Object.values(prompt).find((node) => node?.class_type === 'LoadImage')?.inputs?.image
    if (typeof wantedImage === 'string' && wantedImage.length > 0 && !client.inputImageExists(wantedImage)) {
      throw new Error(`ComfyUI 的 input 目录里没有「${wantedImage}」。先用 comfyui_show { action:"upload", path:"<本机图片绝对路径>" } 把它传进去，再把返回的文件名交给 params.image。`)
    }
  } else {
    throw new Error('必须给 workflowId（工作流库 id）、file（画布工作流名）、template（txt2img/img2img/inpaint）或 workflow（API 工作流对象）之一')
  }

  // params 只喂模板。库/file/workflow 运行时它会被静默忽略——尤其 params.seed 会「关掉随机化却不设种子」，
  // 很容易让人以为种子生效了，所以这里明确说清楚，并给出正确的做法。
  if (!templateRun) {
    if (args.params !== undefined && args.params !== null && typeof args.params === 'object' && Object.keys(args.params).length > 0) {
      notes.push('这是库/file/workflow 运行，params 里的模板参数不生效。库工作流请用 parameters 按名字传参；file/workflow 请用 inputs 按节点 id 覆盖。')
    }
    if (typeof args.savePrefix === 'string' && args.savePrefix.length > 0) {
      notes.push('savePrefix 只在 template 运行时生效；库/file/workflow 运行请改 SaveImage 节点的 filename_prefix。')
    }
  }

  // inputs 覆盖：{ "节点id": { "字段": 值 } }
  const inputs = args.inputs
  if (inputs !== undefined && inputs !== null && typeof inputs === 'object') {
    for (const [nodeId, fields] of Object.entries(inputs)) {
      const node = prompt[nodeId]
      if (node === undefined) {
        throw new Error(`inputs 里的节点 ${nodeId} 不在这次运行的工作流里。可用 comfyui_workflows action:"params" 看有哪些节点。`)
      }
      if (fields === null || typeof fields !== 'object') continue
      for (const [field, value] of Object.entries(fields)) {
        if (!(field in (node.inputs ?? {}))) {
          const known = Object.keys(node.inputs ?? {}).join('、')
          throw new Error(`节点 ${nodeId}（${node.class_type}）没有输入 ${field}。它有的是：${known}`)
        }
        node.inputs[field] = value
      }
    }
  }

  // 种子随机化：没被显式覆盖的 seed/noise_seed 换成随机数（否则同一工作流跑两次出同一张图）
  const seeds = []
  const overridden = new Set()
  for (const [nodeId, fields] of Object.entries(inputs ?? {})) {
    for (const field of Object.keys(fields ?? {})) overridden.add(`${nodeId}.${field}`)
  }
  for (const item of appliedParameters) overridden.add(`${item.nodeId}.${item.inputKey}`)
  // 用户显式给了 params.seed（模板参数）时不要再随机化：给了种子就是要复现那张图
  const pinnedSeed = templateRun && typeof args.params?.seed === 'number'
  for (const [nodeId, node] of Object.entries(prompt)) {
    for (const field of ['seed', 'noise_seed']) {
      const current = node?.inputs?.[field]
      if (typeof current !== 'number') continue
      // 调用方显式钉住的种子（inputs 里的 76.seed 之类）：不随机化，但必须照实回报，
      // 否则 seeds 为空会误报「没有种子输入」——出图用的是它，报告里却不认。
      if (overridden.has(`${nodeId}.${field}`)) {
        seeds.push(current)
        continue
      }
      if (randomize && !pinnedSeed) node.inputs[field] = Math.floor(Math.random() * 0xffffffff)
      seeds.push(node.inputs[field])
    }
  }
  if (seeds.length === 0) notes.push('这次运行的节点里没有种子输入（没有采样器？）。')
  return { prompt, source, seeds, workflowId }
}
