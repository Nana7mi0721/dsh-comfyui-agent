/**
 * 面板 HTTP API：工作流、队列、资产与直接运行。
 *
 * 所有路由都是 host 侧同源接口，不经过工具调用，因此 run 不需要技能包门禁
 * （面板是用户直接操作）。响应统一 JSON；错误统一 `{ error: { code, message } }`。
 */

import path from 'node:path'
import { homedir } from 'node:os'
import { AssetStore } from './assets.js'
import { WorkflowStore } from './store.js'
import { createQueueService } from './runtime.js'
import { convertGraphToApi } from './graph.js'
import { applyNamedParameters, buildParameterList } from './params.js'
import { mapComfyError } from './errors.js'
import { registerMediaRoute } from './media.js'

const MAX_BODY_BYTES = 1024 * 1024

class ApiError extends Error {
  constructor(status, code, message) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.code = code
  }
}

function clone(value) {
  if (typeof structuredClone === 'function') return structuredClone(value)
  return JSON.parse(JSON.stringify(value))
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  })
  res.end(body)
}

function sendError(res, status, code, message) {
  sendJson(res, status, { error: { code, message } })
}

function methodOf(req) {
  return typeof req?.method === 'string' ? req.method.toUpperCase() : 'GET'
}

function assertMethod(req, expected) {
  if (methodOf(req) !== expected) throw new ApiError(405, 'method_not_allowed', `该接口只接受 ${expected} 请求。`)
}

async function readJsonBody(req) {
  const chunks = []
  let total = 0
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += buffer.length
    if (total > MAX_BODY_BYTES) throw new ApiError(413, 'body_too_large', `请求体超过 ${Math.floor(MAX_BODY_BYTES / 1024)} KB。`)
    chunks.push(buffer)
  }
  if (chunks.length === 0) return {}
  const text = Buffer.concat(chunks).toString('utf8').trim()
  if (text === '') return {}
  try {
    const parsed = JSON.parse(text)
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('必须是 JSON 对象')
    }
    return parsed
  } catch (error) {
    throw new ApiError(400, 'invalid_json', `请求体不是合法 JSON 对象：${error.message}`)
  }
}

function dataDirOf(config) {
  if (typeof config?.dataDir === 'string' && config.dataDir.trim() !== '') return path.resolve(config.dataDir.trim())
  const home = typeof process.env.DSH_HOME === 'string' && process.env.DSH_HOME !== '' ? process.env.DSH_HOME : path.join(homedir(), '.dsh')
  return path.join(home, 'data', 'dsh-comfyui-agent')
}

/**
 * 创建 API 依赖（懒加载 store/assets/queue）。
 * @param {{ client: any, config: any }} runtime - `config` 可以是函数或对象。
 */
export function createApiServices(runtime) {
  const { client } = runtime
  const readConfig = typeof runtime.config === 'function' ? runtime.config : () => runtime.config
  let store
  let assets
  let queue
  const getStore = () => {
    if (store === undefined) store = new WorkflowStore(dataDirOf(readConfig()))
    return store
  }
  const getAssets = () => {
    if (assets === undefined) assets = new AssetStore(dataDirOf(readConfig()))
    return assets
  }
  const getQueue = () => {
    if (queue === undefined) queue = createQueueService(client)
    return queue
  }
  return { client, readConfig, getStore, getAssets, getQueue }
}

function canvasNames(files) {
  return (Array.isArray(files) ? files : []).map((file) => {
    if (typeof file === 'string') return file
    if (typeof file?.filename === 'string') return file.filename
    if (typeof file?.name === 'string') return file.name
    return String(file)
  })
}

function randomizeSeedInputs(prompt, applied) {
  const pinned = new Set(
    (Array.isArray(applied) ? applied : [])
      .filter((item) => item.inputKey === 'seed' || item.inputKey === 'noise_seed')
      .map((item) => `${item.nodeId}:${item.inputKey}`),
  )
  for (const [nodeId, node] of Object.entries(prompt ?? {})) {
    if (node === null || typeof node !== 'object' || node.inputs === null || typeof node.inputs !== 'object') continue
    for (const field of ['seed', 'noise_seed']) {
      if (!(field in node.inputs)) continue
      if (typeof node.inputs[field] !== 'number' || pinned.has(`${nodeId}:${field}`)) continue
      node.inputs[field] = Math.floor(Math.random() * 0xffffffff)
    }
  }
}

async function handleWorkflows(req, res, services) {
  assertMethod(req, 'GET')
  const [workflows, files] = await Promise.all([
    services.getStore().list(),
    services.client.listWorkflowFiles ? services.client.listWorkflowFiles() : [],
  ])
  sendJson(res, 200, { workflows, canvas: canvasNames(files) })
}

async function handleQueue(req, res, services) {
  if (methodOf(req) === 'GET') {
    const listing = await services.getQueue().list()
    sendJson(res, 200, { running: listing.running, pending: listing.pending })
    return
  }
  if (methodOf(req) === 'POST') {
    const body = await readJsonBody(req)
    const action = typeof body.action === 'string' ? body.action : ''
    if (action === 'cancel') {
      if (typeof body.promptId !== 'string' || body.promptId.trim() === '') {
        throw new ApiError(400, 'invalid_argument', 'action:"cancel" 需要 promptId。')
      }
      const result = await services.getQueue().cancel(body.promptId.trim())
      sendJson(res, 200, result)
      return
    }
    if (action === 'clear') {
      const result = await services.getQueue().clear()
      sendJson(res, 200, result)
      return
    }
    throw new ApiError(400, 'invalid_argument', 'action 必须是 "cancel" 或 "clear"。')
  }
  throw new ApiError(405, 'method_not_allowed', '该接口只接受 GET/POST 请求。')
}

async function handleAssets(req, res, services) {
  assertMethod(req, 'GET')
  const url = new URL(req.url || '/', 'http://localhost')
  const filters = {
    kind: url.searchParams.get('kind') ?? undefined,
    workflowId: url.searchParams.get('workflowId') ?? undefined,
    limit: url.searchParams.get('limit') ?? undefined,
  }
  const assets = await services.getAssets().list(filters)
  sendJson(res, 200, assets)
}

async function handleRun(req, res, services) {
  assertMethod(req, 'POST')
  const body = await readJsonBody(req)
  const workflowId = typeof body.workflowId === 'string' ? body.workflowId.trim() : ''
  if (workflowId === '') throw new ApiError(400, 'invalid_argument', '缺少 workflowId。')
  const parameters = body.parameters === undefined ? {} : body.parameters
  if (parameters === null || typeof parameters !== 'object' || Array.isArray(parameters)) {
    throw new ApiError(400, 'invalid_argument', 'parameters 必须是对象。')
  }

  const record = await services.getStore().get(workflowId)
  if (record === undefined) throw new ApiError(404, 'workflow_not_found', `工作流库里没有「${workflowId}」。`)

  let objectInfo = {}
  if (record.graph !== undefined) {
    objectInfo = services.client.objectInfo ? await services.client.objectInfo().catch(() => ({})) : {}
  }
  let prompt
  if (record.api !== undefined && record.api !== null && typeof record.api === 'object' && !Array.isArray(record.api)) {
    prompt = clone(record.api)
  } else if (record.graph !== undefined) {
    const converted = convertGraphToApi(record.graph, { objectInfo })
    prompt = converted?.prompt ?? converted
  } else {
    throw new ApiError(400, 'workflow_not_runnable', `工作流「${workflowId}」没有 api 或 graph，无法运行。`)
  }
  if (prompt === null || typeof prompt !== 'object' || Array.isArray(prompt)) {
    throw new ApiError(500, 'workflow_invalid', `工作流「${workflowId}」转换结果不是 API prompt。`)
  }

  const descriptors = Array.isArray(record.parameters) && record.parameters.length > 0
    ? record.parameters
    : buildParameterList({ prompt }, objectInfo)
  let applied
  try {
    const result = applyNamedParameters(prompt, descriptors, parameters)
    prompt = result.prompt
    applied = result.applied
  } catch (error) {
    throw new ApiError(400, 'invalid_parameters', error instanceof Error ? error.message : String(error))
  }
  randomizeSeedInputs(prompt, applied)

  const submitted = await services.client.queuePrompt(prompt)
  if (submitted?.nodeErrors !== undefined) {
    const detail = Object.entries(submitted.nodeErrors)
      .map(([id, node]) => `${id}: ${(Array.isArray(node?.errors) ? node.errors : []).map((item) => item?.message ?? item?.details ?? '').filter(Boolean).join('；') || '校验失败'}`)
      .join('\n')
    throw new ApiError(400, 'COMFY_NODE_VALIDATION', `工作流校验失败：\n${detail}`)
  }
  if (typeof submitted?.promptId !== 'string' || submitted.promptId === '') {
    throw new ApiError(500, 'comfyui_protocol_error', 'ComfyUI 没有返回 prompt_id。')
  }
  sendJson(res, 200, { promptId: submitted.promptId, nodeCount: Object.keys(prompt).length })
}

/**
 * 生成通用 API handler（按 pathname 分发；便于单测直接使用）。
 *
 * @param {{ client: any, config: any }} runtime
 * @returns {(req: any, res: any) => Promise<void>}
 */
export function createApiHandler(runtime) {
  const services = createApiServices(runtime)
  return async function handleApi(req, res) {
    try {
      const url = new URL(req.url || '/', 'http://localhost')
      if (url.pathname === '/comfyui/api/workflows') return await handleWorkflows(req, res, services)
      if (url.pathname === '/comfyui/api/queue') return await handleQueue(req, res, services)
      if (url.pathname === '/comfyui/api/assets') return await handleAssets(req, res, services)
      if (url.pathname === '/comfyui/api/run') return await handleRun(req, res, services)
      sendError(res, 404, 'not_found', `未知 API 路径：${url.pathname}`)
    } catch (error) {
      if (error instanceof ApiError) {
        sendError(res, error.status, error.code, error.message)
        return
      }
      const mapped = mapComfyError(error)
      const status = mapped.errorCode === 'COMFY_NODE_VALIDATION' ? 400 : 500
      sendError(res, status, mapped.errorCode, mapped.message)
    }
  }
}

/**
 * 注册全部面板路由：4 个 API exact 路由 + 媒体代理。
 *
 * @param {any} webServer - DSH webServer 服务。
 * @param {{ client: any, config: any }} runtime - `{client, config: resolve}`。
 * @returns {Array<() => void>} disposer 列表。
 */
export function registerComfyRoutes(webServer, runtime) {
  const handler = createApiHandler(runtime)
  const paths = ['/comfyui/api/workflows', '/comfyui/api/queue', '/comfyui/api/assets', '/comfyui/api/run']
  const disposers = paths.map((routePath) => {
    const dispose = webServer.register({ kind: 'exact', path: routePath, handler })
    return typeof dispose === 'function' ? dispose : () => {}
  })
  const services = createApiServices(runtime)
  disposers.push(registerMediaRoute(webServer, { client: runtime.client, assets: services.getAssets }))
  return disposers
}

export default registerComfyRoutes
