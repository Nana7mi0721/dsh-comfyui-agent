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
import { appendSkillFile, listSkills, readSkillFile, writeSkillFile } from './skillpack.js'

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

function tagsOf(value) {
  if (Array.isArray(value)) return value.map((tag) => String(tag)).filter((tag) => tag !== '')
  if (typeof value === 'string') return value.split(/[,，]/).map((tag) => tag.trim()).filter(Boolean)
  return []
}

function outputClassTypes(prompt) {
  return [...new Set(
    Object.values(prompt ?? {})
      .map((node) => node?.class_type)
      .filter((type) => typeof type === 'string' && /Save|Preview|Caption|Txt|Export/.test(type)),
  )]
}

function skillError(error) {
  const message = error instanceof Error ? error.message : String(error)
  if (message.startsWith('技能文件不存在')) return new ApiError(404, 'skill_file_not_found', message)
  return new ApiError(400, 'skill_file_invalid', message)
}

function requireWorkflowId(value) {
  const workflowId = typeof value === 'string' ? value.trim() : ''
  if (workflowId === '') throw new ApiError(400, 'invalid_argument', '缺少 workflowId。')
  return workflowId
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

async function handleAssetDelete(req, res, services) {
  assertMethod(req, 'POST')
  const body = await readJsonBody(req)
  const id = typeof body.id === 'string' ? body.id.trim() : ''
  if (id === '') throw new ApiError(400, 'invalid_argument', '缺少资产 id。')
  const deleted = await services.getAssets().remove(id).catch(() => false)
  if (!deleted) throw new ApiError(404, 'asset_not_found', `资产索引里没有「${id}」。`)
  sendJson(res, 200, { deleted: true, id })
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

async function handleWorkflowSave(req, res, services) {
  assertMethod(req, 'POST')
  const body = await readJsonBody(req)
  const name = typeof body.name === 'string' ? body.name.trim() : ''
  if (name === '') throw new ApiError(400, 'invalid_argument', '缺少 name。')
  const workflow = body.workflow
  if (workflow === null || typeof workflow !== 'object' || Array.isArray(workflow)) {
    throw new ApiError(400, 'invalid_argument', 'workflow 必须是 JSON 对象。')
  }

  // 画布 graph 与 API prompt 自动判定；画布在 objectInfo 可用时顺带生成可执行 api。
  let graph
  let api
  let format
  if (Array.isArray(workflow.nodes)) {
    graph = clone(workflow)
    format = 'canvas'
    let objectInfo = {}
    if (typeof services.client.objectInfo === 'function') {
      objectInfo = await services.client.objectInfo().catch(() => ({}))
    }
    try {
      const converted = convertGraphToApi(graph, { objectInfo })
      if (converted?.prompt && typeof converted.prompt === 'object' && Object.keys(converted.prompt).length > 0) {
        api = converted.prompt
      }
    } catch {
      // 画布仍可作为记录保存；真正运行时再根据最新 objectInfo 转换。
    }
  } else {
    const candidate = workflow.prompt !== undefined && typeof workflow.prompt === 'object' && !Array.isArray(workflow.prompt)
      ? workflow.prompt
      : workflow
    if (candidate === null || typeof candidate !== 'object' || Array.isArray(candidate) || Object.keys(candidate).length === 0) {
      throw new ApiError(400, 'invalid_argument', 'workflow 必须是非空 API prompt 或带 nodes 的画布。')
    }
    api = clone(candidate)
    format = 'api'
  }

  let parameters = []
  if (api !== undefined) {
    try {
      parameters = buildParameterList({ prompt: api }, {})
    } catch {
      parameters = []
    }
  }
  let record
  try {
    record = await services.getStore().save({
      name,
      ...(typeof body.description === 'string' ? { description: body.description } : {}),
      tags: tagsOf(body.tags),
      format,
      ...(graph !== undefined ? { graph } : {}),
      ...(api !== undefined ? { api } : {}),
      parameters,
      nodeCount: api !== undefined ? Object.keys(api).length : Array.isArray(graph?.nodes) ? graph.nodes.length : 0,
      outputs: api !== undefined ? outputClassTypes(api) : [],
      ...(body.requireSkill !== undefined ? { requireSkill: body.requireSkill === true } : {}),
    })
  } catch (error) {
    throw new ApiError(400, 'workflow_invalid', error instanceof Error ? error.message : String(error))
  }
  sendJson(res, 200, record)
}

async function handleWorkflowDelete(req, res, services) {
  assertMethod(req, 'POST')
  const body = await readJsonBody(req)
  const id = requireWorkflowId(body.id)
  const deleted = await services.getStore().remove(id)
  sendJson(res, 200, { deleted })
}

async function handleWorkflowExport(req, res, services) {
  assertMethod(req, 'GET')
  const url = new URL(req.url || '/', 'http://localhost')
  const id = requireWorkflowId(url.searchParams.get('id'))
  const record = await services.getStore().export(id)
  if (record === undefined) throw new ApiError(404, 'workflow_not_found', `工作流库里没有「${id}」。`)
  const skills = await listSkills(services.getStore().dataDir).catch(() => [])
  const skill = skills.find((item) => item.workflowId === record.id) ?? null
  sendJson(res, 200, { ...record, skill })
}

async function handleSkillsList(req, res, services) {
  assertMethod(req, 'GET')
  sendJson(res, 200, await listSkills(services.getStore().dataDir))
}

async function handleSkillRead(req, res, services) {
  assertMethod(req, 'GET')
  const url = new URL(req.url || '/', 'http://localhost')
  const workflowId = requireWorkflowId(url.searchParams.get('workflowId'))
  const record = await services.getStore().get(workflowId)
  if (record === undefined) throw new ApiError(404, 'workflow_not_found', `工作流库里没有「${workflowId}」。`)
  const relativePath = typeof url.searchParams.get('path') === 'string' && url.searchParams.get('path').trim() !== ''
    ? url.searchParams.get('path').trim()
    : 'SKILL.md'
  try {
    const content = await readSkillFile(services.getStore().dataDir, record.id, relativePath)
    sendJson(res, 200, { path: relativePath, content })
  } catch (error) {
    throw skillError(error)
  }
}

async function handleSkillWrite(req, res, services) {
  assertMethod(req, 'POST')
  const body = await readJsonBody(req)
  const workflowId = requireWorkflowId(body.workflowId)
  const record = await services.getStore().get(workflowId)
  if (record === undefined) throw new ApiError(404, 'workflow_not_found', `工作流库里没有「${workflowId}」。`)
  const relativePath = typeof body.path === 'string' && body.path.trim() !== '' ? body.path.trim() : 'SKILL.md'
  if (typeof body.content !== 'string') throw new ApiError(400, 'invalid_argument', '缺少 content。')
  try {
    const result = body.append === true
      ? await appendSkillFile(services.getStore().dataDir, record.id, relativePath, body.content)
      : await writeSkillFile(services.getStore().dataDir, record.id, relativePath, body.content)
    sendJson(res, 200, { path: relativePath, bytes: result.bytes })
  } catch (error) {
    throw skillError(error)
  }
}

async function handleStatus(req, res, services) {
  assertMethod(req, 'GET')
  const config = services.readConfig() ?? {}
  const ping = typeof services.client.ping === 'function'
    ? await services.client.ping().catch((error) => ({ ok: false, version: 'unknown', error: error instanceof Error ? error.message : String(error) }))
    : { ok: true, version: 'unknown' }
  let queue = { queue_running: [], queue_pending: [] }
  try {
    queue = await services.client.request('/queue')
  } catch {
    // 队列不可用时仍返回本地统计，connected 已由 ping 体现。
  }
  const [workflows, assets] = await Promise.all([
    services.getStore().list().catch(() => []),
    services.getAssets().list().catch(() => []),
  ])
  sendJson(res, 200, {
    connected: ping?.ok === true,
    version: typeof ping?.version === 'string' && ping.version !== '' ? ping.version : 'unknown',
    baseUrl: typeof config.baseUrl === 'string' ? config.baseUrl : (typeof services.client.base === 'string' ? services.client.base : ''),
    queueRunning: Array.isArray(queue?.queue_running) ? queue.queue_running.length : 0,
    queuePending: Array.isArray(queue?.queue_pending) ? queue.queue_pending.length : 0,
    assets: assets.length,
    workflows: workflows.length,
  })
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
      if (url.pathname === '/comfyui/api/workflows/save') return await handleWorkflowSave(req, res, services)
      if (url.pathname === '/comfyui/api/workflows/delete') return await handleWorkflowDelete(req, res, services)
      if (url.pathname === '/comfyui/api/workflows/export') return await handleWorkflowExport(req, res, services)
      if (url.pathname === '/comfyui/api/queue') return await handleQueue(req, res, services)
      if (url.pathname === '/comfyui/api/assets') return await handleAssets(req, res, services)
      if (url.pathname === '/comfyui/api/assets/delete') return await handleAssetDelete(req, res, services)
      if (url.pathname === '/comfyui/api/run') return await handleRun(req, res, services)
      if (url.pathname === '/comfyui/api/skills') return await handleSkillsList(req, res, services)
      if (url.pathname === '/comfyui/api/skills/read') return await handleSkillRead(req, res, services)
      if (url.pathname === '/comfyui/api/skills/write') return await handleSkillWrite(req, res, services)
      if (url.pathname === '/comfyui/api/status') return await handleStatus(req, res, services)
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
 * 注册面板路由：真实 runtime（config 为 resolver 函数）注册 12 个 API exact 路由 + 媒体代理；
 * 路由集合统一为工作流/队列/资产/运行/技能/状态 + 媒体代理。
 *
 * @param {any} webServer - DSH webServer 服务。
 * @param {{ client: any, config: any }} runtime - `{client, config: resolve}`。
 * @returns {Array<() => void>} disposer 列表。
 */
export function registerComfyRoutes(webServer, runtime) {
  const handler = createApiHandler(runtime)
  const legacyPaths = [
    '/comfyui/api/workflows',
    '/comfyui/api/queue',
    '/comfyui/api/assets',
    '/comfyui/api/assets/delete',
    '/comfyui/api/run',
  ]
  const extendedPaths = [
    '/comfyui/api/workflows/save',
    '/comfyui/api/workflows/delete',
    '/comfyui/api/workflows/export',
    '/comfyui/api/skills',
    '/comfyui/api/skills/read',
    '/comfyui/api/skills/write',
    '/comfyui/api/status',
  ]
  const paths = [...legacyPaths, ...extendedPaths]
  const disposers = paths.map((routePath) => {
    const dispose = webServer.register({ kind: 'exact', path: routePath, handler })
    return typeof dispose === 'function' ? dispose : () => {}
  })
  const services = createApiServices(runtime)
  disposers.push(registerMediaRoute(webServer, { client: runtime.client, assets: services.getAssets }))
  return disposers
}

export default registerComfyRoutes
