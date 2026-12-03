/**
 * 插件配置：schemastery schema + 解析工具（全插件唯一配置来源）。
 *
 * 为什么存在：ComfyUI 的地址、本机安装目录、超时与并发上限在不同机器上都不一样，
 * 不能写死在代码里。配置写在 profile 的 `cordis.patch.yml` 里（`id: comfyui-agent`
 * 那条的 `config:` 段），运行期读取的字段标 `.volatile()`，这样用户改完配置不需要
 * 重新加载整个插件树，下一次工具调用就会读到新值。
 *
 * 兼容性说明：旧版本只在 lib/index.js 里定义了 `baseUrl` / `comfyuiDir` / `workflowsDir` /
 * `timeoutMs` / `pollIntervalMs` / `runTimeoutMs` / `toolTimeoutMs` 七个字段。这里把它们
 * 全部收进同一份 schema，其中 `comfyuiDir` 与 `timeoutMs` 仅作为旧配置别名保留。
 * v0.5 起增加 `allowRemote` 与 `instances`，旧 `baseUrl`/`apiKey` 仍作为默认实例使用。
 */
import z from '@deepseek-ai/schemastery'

/**
 * 单个命名 ComfyUI 实例的配置。
 *
 * `apiKey` 可以直接写（secret，设置页会按 secret 处理），也可以只写 `apiKeyEnv`
 * 让运行时从环境变量读取；两者同时存在时直接值优先。
 */
export const InstanceConfig = z.object({
  /** 实例 id，全局唯一；用于 `resolveInstance(config, id)` 与 BackendManager.get(id)。 */
  id: z.string(),
  /** 显示名；缺省等于 id。 */
  name: z.string(),
  /** 该实例的 ComfyUI 地址。 */
  baseUrl: z.string(),
  /** 实例专属 API key；空则尝试 apiKeyEnv，不继承默认实例的密钥。 */
  apiKey: z.string().role('secret'),
  /** 从环境变量读取 API key 的变量名。 */
  apiKeyEnv: z.string(),
  /** 是否发送 Authorization；缺省继承全局 apiKeyHeader。 */
  apiKeyHeader: z.boolean(),
  /** 是否允许远程地址；缺省继承全局 allowRemote。 */
  allowRemote: z.boolean(),
})

/** 默认实例（旧 baseUrl/apiKey）的固定 id。 */
export const DEFAULT_INSTANCE_ID = 'default'

/**
 * 运行期可热改的字段（地址/密钥/目录/超时/上限）。
 *
 * `comfyuiDirs` 是「本机 ComfyUI 安装目录列表」而不是单个目录：整合包、便携版、
 * 多实例的用户经常有不止一份，Agent 需要靠它定位 models / custom_nodes / output。
 */
export const Config = z.object({
  /** ComfyUI 服务器地址，支持反代（形如 `https://host/comfy`）。 */
  baseUrl: z.string().default('http://127.0.0.1:8188').volatile(),
  /** 反代或 ComfyUI 鉴权插件要求的 API key；空串 = 不带认证头。 */
  apiKey: z.string().role('secret').volatile(),
  /** 是否在请求里带上 `Authorization: Bearer <apiKey>`。 */
  apiKeyHeader: z.boolean().default(true).volatile(),
  /**
   * 是否允许访问非回环地址的 ComfyUI。
   * 默认 false：`baseUrl` 或实例地址是远程主机时必须显式打开，避免误把 API key 发到
   * 配置错误/恶意地址。仅支持 127.0.0.0/8、localhost、::1 等本机回环地址。
   */
  allowRemote: z.boolean().default(false).volatile(),
  /** 命名 ComfyUI 实例列表；旧 baseUrl/apiKey 始终作为 id='default' 的默认实例存在。 */
  instances: z.array(InstanceConfig).default([]).volatile(),
  /** 本机 ComfyUI 安装目录（可多个）：为了让 Agent 直接读 models / custom_nodes / output。 */
  comfyuiDirs: z.array(z.string()).default([]).volatile(),
  /** 旧配置别名：单个 ComfyUI 目录，等价于 `comfyuiDirs[0]`（`comfyuiDirs` 非空时以它为准）。 */
  comfyuiDir: z.string().default('').volatile(),
  /** 插件自己的数据目录；留空 = `$DSH_HOME/data/dsh-comfyui-agent`。 */
  dataDir: z.string().volatile(),
  /** ComfyUI 输出目录；留空 = 由 `comfyuiDirs[0]` + `/output` 推断（仅用于按文件清理资产）。 */
  outputDir: z.string().volatile(),
  /** 画布工作流目录；留空 = `<comfyuiDirs[0]>/user/default/workflows`，不存在则 `<comfyuiDirs[0]>/workflows`。 */
  workflowsDir: z.string().default('').volatile(),
  /** ComfyUI 输入目录；留空 = `<comfyuiDirs[0]>/input`。 */
  inputDir: z.string().default('').volatile(),
  /** ComfyUI 临时目录；留空 = `<comfyuiDirs[0]>/temp`。 */
  tempDir: z.string().default('').volatile(),
  /**
   * 单次 HTTP 请求超时（毫秒）。这里不写 schema 默认值：旧配置只给 `timeoutMs` 时，
   * 需要让 `normalizeConfig` 能判断 `requestTimeoutMs` 是否真的被设置过，从而回退到
   * `timeoutMs`；两者都缺省才用 120000。
   */
  requestTimeoutMs: z.number().volatile(),
  /** 旧配置别名：单次 HTTP 请求超时；仅在未设置 `requestTimeoutMs` 时生效。 */
  timeoutMs: z.number().volatile(),
  /** `mode: sync` 等待一次运行完成的上限（毫秒），超时后转为后台任务并返回 prompt_id。 */
  runTimeoutMs: z.number().default(900000).volatile(),
  /** 轮询运行结果的间隔（毫秒）。 */
  pollIntervalMs: z.number().default(1000).volatile(),
  /** 工具调用本身允许跑多久（毫秒），要大于 runTimeoutMs + 取图时间。 */
  toolTimeoutMs: z.number().default(2400000).volatile(),
  /** 一次运行最多回显几张图到对话里（视频/音频只回文件路径，不回显字节）。 */
  maxInlineImages: z.number().default(4).volatile(),
  /** 单张图回显的字节上限；超过就只回路径不动 attachment 存储。 */
  maxInlineImageBytes: z.number().default(15728640).volatile(),
  /** 单次上传到 ComfyUI 的最大字节数；超过就拒绝上传。 */
  maxUploadBytes: z.number().default(52428800).volatile(),
  /** 是否允许向 ComfyUI 输入目录上传文件（手动上传、@last 同步等）。 */
  allowUpload: z.boolean().default(true).volatile(),
  /** 允许上传的根目录列表；空 = 允许 ComfyUI 目录与当前工作目录。 */
  uploadRoots: z.array(z.string()).default([]).volatile(),
})

/**
 * 把 loader 交给 `apply` 的配置解成普通对象。
 *
 * `.volatile()` 字段拿到的可能是「活引用」（带 `get()`），每次读都要现解一次，
 * 否则会把启动那一刻的值永久缓存下来。非对象值一律按原样返回。
 * @param {unknown} config - loader 传入的配置对象。
 * @returns {Record<string, unknown>} 解引用后的配置。
 */
export function resolveConfig(config) {
  if (config === null || typeof config !== 'object') return {}
  const out = {}
  for (const [key, value] of Object.entries(config)) {
    out[key] = value !== null && typeof value === 'object' && typeof value.get === 'function' ? value.get() : value
  }
  return out
}

/**
 * 判断一个地址是否为本机回环地址。
 * 只认 localhost、127.0.0.0/8、::1（含 IPv4-mapped 形式）；其他主机名/IP 都按远程处理。
 * @param {unknown} value - baseUrl 或实例地址。
 * @returns {boolean} 是回环地址为 true。
 */
export function isLoopbackUrl(value) {
  if (typeof value !== 'string' || value.trim() === '') return false
  let host
  try {
    host = new URL(value.trim()).hostname.toLowerCase()
  } catch {
    return false
  }
  if (host === 'localhost' || host === '[::1]' || host === '::1') return true
  const bare = host.replace(/^\[|\]$/g, '')
  if (
    bare === '::1' ||
    bare === '0:0:0:0:0:0:0:1' ||
    /^::ffff:127(?:\.\d{1,3}){3}$/.test(bare) ||
    /^::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}$/i.test(bare)
  ) return true
  return /^127(?:\.\d{1,3}){3}$/.test(host)
}

/**
 * 规范化配置：去掉末尾斜杠、展开默认目录、把空串当作「未设置」、应用旧字段别名。
 *
 * 返回值是「完整」配置对象：所有字段都有确定值（`dataDir` / 各类目录未配置时为 undefined），
 * `comfyuiDir` 同时作为派生字段给出（= `comfyuiDirs[0]`），方便还没迁移到新字段的调用方。
 * `instances` 只包含命名实例；`defaultInstance` 始终存在，代表旧 baseUrl/apiKey 字段。
 *
 * @param {Record<string, unknown>} [raw] - `resolveConfig` 的产物（也接受普通对象）。
 * @returns {{
 *   baseUrl: string, apiKey: string, apiKeyHeader: boolean, allowRemote: boolean,
 *   instances: Array<{id: string, name: string, baseUrl: string, apiKey: string, apiKeyEnv: string, apiKeyHeader: boolean, allowRemote: boolean}>,
 *   defaultInstance: {id: string, name: string, baseUrl: string, apiKey: string, apiKeyHeader: boolean, allowRemote: boolean},
 *   comfyuiDirs: string[], comfyuiDir: string, dataDir: string|undefined, outputDir: string|undefined,
 *   workflowsDir: string|undefined, inputDir: string|undefined, tempDir: string|undefined,
 *   requestTimeoutMs: number, runTimeoutMs: number, pollIntervalMs: number,
 *   toolTimeoutMs: number, maxInlineImages: number, maxInlineImageBytes: number,
 *   allowUpload: boolean, uploadRoots: string[],
 * }} 规范化后的配置。
 */
export function normalizeConfig(raw) {
  const source = raw !== null && typeof raw === 'object' ? raw : {}
  const str = (value) => (typeof value === 'string' ? value.trim() : '')
  const num = (value, fallback, min = 1) => {
    const n = typeof value === 'number' ? value : Number(value)
    return Number.isFinite(n) && n >= min ? n : fallback
  }
  const list = (value) => (Array.isArray(value) ? value.map((v) => str(v)).filter((v) => v.length > 0) : [])
  const dirs = list(source.comfyuiDirs)
  // 旧配置 comfyuiDir（字符串）→ comfyuiDirs[0]；新字段非空时优先。
  if (dirs.length === 0) {
    const legacyDir = str(source.comfyuiDir)
    if (legacyDir) dirs.push(legacyDir)
  }
  const baseUrl = str(source.baseUrl).replace(/\/+$/, '')
  const resolvedBaseUrl = baseUrl === '' ? 'http://127.0.0.1:8188' : baseUrl
  const apiKey = str(source.apiKey)
  const apiKeyHeader = source.apiKeyHeader !== false
  const allowRemote = source.allowRemote === true

  // 命名实例：id 去重，非密钥字段继承全局值；apiKeyEnv 在每次规范化时现读环境变量，
  // 这样切换环境变量后下一次工具调用就能生效，不需要重载插件。
  const instances = []
  const seen = new Set([DEFAULT_INSTANCE_ID])
  for (const entry of Array.isArray(source.instances) ? source.instances : []) {
    if (entry === null || typeof entry !== 'object') continue
    const id = str(entry.id)
    if (id === '' || seen.has(id)) continue
    seen.add(id)
    const apiKeyEnv = str(entry.apiKeyEnv)
    const envKey = apiKeyEnv === '' ? '' : str(process.env[apiKeyEnv])
    const instanceBaseUrl = str(entry.baseUrl).replace(/\/+$/, '') || resolvedBaseUrl
    instances.push({
      id,
      name: str(entry.name) || id,
      baseUrl: instanceBaseUrl,
      // 命名实例不继承默认实例的密钥。跨实例复用凭证会把本机密钥发给远程主机；
      // 需要时请在实例上显式配置 apiKey 或 apiKeyEnv。
      apiKey: str(entry.apiKey) || envKey,
      apiKeyEnv,
      apiKeyHeader: entry.apiKeyHeader === undefined ? apiKeyHeader : entry.apiKeyHeader !== false,
      allowRemote: entry.allowRemote === undefined ? allowRemote : entry.allowRemote === true,
    })
  }

  const defaultInstance = {
    id: DEFAULT_INSTANCE_ID,
    name: '默认实例',
    baseUrl: resolvedBaseUrl,
    apiKey,
    apiKeyHeader,
    allowRemote,
  }

  return {
    baseUrl: resolvedBaseUrl,
    apiKey,
    apiKeyHeader,
    allowRemote,
    instances,
    defaultInstance,
    comfyuiDirs: dirs,
    comfyuiDir: dirs[0] ?? '',
    dataDir: str(source.dataDir) === '' ? undefined : str(source.dataDir),
    outputDir: str(source.outputDir) === '' ? undefined : str(source.outputDir),
    workflowsDir: str(source.workflowsDir) === '' ? undefined : str(source.workflowsDir),
    inputDir: str(source.inputDir) === '' ? undefined : str(source.inputDir),
    tempDir: str(source.tempDir) === '' ? undefined : str(source.tempDir),
    // 旧配置 timeoutMs → requestTimeoutMs 的回退：requestTimeoutMs 优先。
    requestTimeoutMs: num(source.requestTimeoutMs, num(source.timeoutMs, 120000, 1000), 1000),
    runTimeoutMs: num(source.runTimeoutMs, 900000, 1000),
    pollIntervalMs: num(source.pollIntervalMs, 1000, 100),
    toolTimeoutMs: num(source.toolTimeoutMs, 2400000, 1000),
    maxInlineImages: num(source.maxInlineImages, 4, 0),
    maxInlineImageBytes: num(source.maxInlineImageBytes, 15 * 1024 * 1024, 1024),
    maxUploadBytes: num(source.maxUploadBytes, 50 * 1024 * 1024, 1024),
    allowUpload: source.allowUpload !== false,
    uploadRoots: list(source.uploadRoots),
  }
}

/**
 * 列出全部实例：默认实例永远第一个，随后是命名实例（已按 normalizeConfig 去重）。
 * @param {Record<string, any>} [config] - 规范化配置或原始配置。
 * @returns {Array<Record<string, any>>} 实例列表。
 */
export function listInstances(config) {
  const source = config !== null && typeof config === 'object' ? config : {}
  const normalized = source.defaultInstance !== undefined && Array.isArray(source.instances) ? source : normalizeConfig(source)
  const defaultInstance = normalized.defaultInstance
  const named = Array.isArray(normalized.instances) ? normalized.instances.filter((item) => item?.id !== defaultInstance.id) : []
  return [defaultInstance, ...named]
}

/**
 * 按 id 解析一个实例；不传 id 时返回默认实例。
 * @param {Record<string, any>} [config] - 规范化配置或原始配置。
 * @param {string} [id] - 实例 id；省略 = 默认实例。
 * @returns {Record<string, any>} 实例配置。
 */
export function resolveInstance(config, id) {
  const wanted = typeof id === 'string' && id.trim() !== '' ? id.trim() : DEFAULT_INSTANCE_ID
  const found = listInstances(config).find((item) => item.id === wanted)
  if (found === undefined) throw new Error(`未知 ComfyUI 实例：${wanted}`)
  return found
}
