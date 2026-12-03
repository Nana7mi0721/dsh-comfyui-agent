/**
 * v0.5 独立验收测试。
 *
 * 只验证公开行为：多实例/远程门禁、批处理、@last、缺失节点、审计、
 * HTTP API 与 client bundle。测试不连接真实 ComfyUI，也不访问网络。
 */

import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import vm from 'node:vm'
import { Writable } from 'node:stream'

const STUB_SOURCE = 'export function defineTool(options){ return options }'
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@deepseek-ai/dsh-tools') {
      return { url: `data:text/javascript,${encodeURIComponent(STUB_SOURCE)}`, shortCircuit: true }
    }
    return nextResolve(specifier, context)
  },
})

const { registerComfyUITools } = await import('../lib/tools.js')
const { WorkflowStore } = await import('../lib/store.js')
const { AssetStore } = await import('../lib/assets.js')
const { AuditLog } = await import('../lib/audit.js')
const { createApiHandler, registerComfyRoutes } = await import('../lib/api.js')
const { BackendManager } = await import('../lib/backend.js')
const { listInstances, normalizeConfig, resolveInstance } = await import('../lib/config.js')

const API_WORKFLOW = {
  1: { class_type: 'CLIPTextEncode', inputs: { text: 'old prompt' } },
  2: { class_type: 'KSampler', inputs: { seed: 1, steps: 20 } },
  3: { class_type: 'SaveImage', inputs: { filename_prefix: 'qa' } },
}

/** 清理临时目录。 @param {string} dir 目录。 @returns {Promise<void>} */
async function cleanup(dir) {
  await rm(dir, { recursive: true, force: true })
}

/** 临时目录包装。 @param {(dir: string) => Promise<any>} fn 回调。 @returns {Promise<any>} */
async function withTempDir(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'comfy-qa-v05-'))
  try {
    return await fn(dir)
  } finally {
    await cleanup(dir)
  }
}

/** 记录写入的假 attachment 服务。 */
function makeAttachments() {
  return {
    async saveImages({ images }) {
      return images.map((image) => ({
        attachmentId: `att-${image.name}`,
        mediaType: image.mediaType,
        bytes: image.data.length,
        width: 8,
        height: 8,
        name: image.name,
      }))
    },
  }
}

/** 构造带状态记录的假 ComfyUI client。 */
function makeClient(overrides = {}) {
  const state = {
    prompts: [],
    waits: [],
    requestCalls: [],
    media: [{ filename: 'out.png', subfolder: '', type: 'output', kind: 'image' }],
  }
  const client = {
    base: 'http://127.0.0.1:8188',
    workflowsDir: 'C:/ComfyUI/user/default/workflows',
    outputDir: 'C:/ComfyUI/output',
    tempDir: 'C:/ComfyUI/temp',
    state,
    async ping() { return { ok: true, version: '0.5-test' } },
    async systemStats() {
      return {
        system: { comfyui_version: '0.5-test' },
        devices: [{ name: 'QA GPU', type: 'cuda', vram_total: 8 * 1024 * 1024, vram_free: 4 * 1024 * 1024 }],
      }
    },
    async queue() { return { queue_running: [], queue_pending: [] } },
    async listWorkflowFiles() { return [] },
    async models() { return [] },
    async objectInfo() { return { KSampler: { input: { required: {} }, output: ['LATENT'], category: 'sampling' } } },
    async queuePrompt(prompt) {
      state.prompts.push(structuredClone(prompt))
      return { promptId: `p-${state.prompts.length}` }
    },
    async waitForCompletion(promptId) {
      state.waits.push(promptId)
      return {}
    },
    collectMedia() { return state.media },
    localPathOf(item) { return `C:/ComfyUI/output/${item.filename}` },
    async fetchMedia() { return new Uint8Array([1, 2, 3]) },
    async readWorkflow() { throw new Error('not used') },
    async request(route) {
      state.requestCalls.push(route)
      return { queue_running: [], queue_pending: [] }
    },
    ...overrides,
  }
  return client
}

/** 注册 8 个工具；返回 name→definition。 */
function collectTools(client, config, extra = {}) {
  const tools = new Map()
  const sctx = {
    tools: {
      register(definition) {
        tools.set(definition.name, definition)
        return () => {}
      },
    },
    get(name) {
      if (name === 'attachments') return extra.attachments
      return undefined
    },
  }
  const runtime = {
    client,
    config: typeof config === 'function' ? config : () => config,
    toolTimeoutMs: 2_400_000,
    listInstances: extra.listInstances,
  }
  const disposers = registerComfyUITools(sctx, runtime)
  assert.equal(disposers.length, 8)
  return tools
}

/** 递归断言 schema 根节点没有 required。 */
function assertRootRequiredAbsent(schema, path) {
  if (schema === null || typeof schema !== 'object') return
  assert.equal(Object.hasOwn(schema, 'required') && path === 'root' ? schema.required : undefined, undefined, `${path} 根节点不能有 required`)
  for (const [key, value] of Object.entries(schema.properties ?? {})) {
    assertRootRequiredAbsent(value, `${path}.${key}`)
  }
  if (schema.items !== undefined) assertRootRequiredAbsent(schema.items, `${path}.items`)
  for (let i = 0; i < (schema.oneOf ?? []).length; i += 1) assertRootRequiredAbsent(schema.oneOf[i], `${path}.oneOf[${i}]`)
}

/** 递归断言返回值里没有 undefined。 */
function assertNoUndefined(value, path = 'value') {
  if (value === undefined) throw new Error(`${path} 是 undefined`)
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertNoUndefined(item, `${path}[${index}]`))
    return
  }
  if (value !== null && typeof value === 'object') {
    for (const [key, entry] of Object.entries(value)) assertNoUndefined(entry, `${path}.${key}`)
  }
}

/** 启动一个只读 temp WorkflowStore。 */
async function saveDemo(store, name = 'Demo') {
  return store.save({
    name,
    format: 'api',
    api: structuredClone(API_WORKFLOW),
    parameters: [
      { name: 'prompt', label: 'prompt', type: 'string', nodeId: '1', inputKey: 'text' },
      { name: 'seed', label: 'seed', type: 'number', nodeId: '2', inputKey: 'seed', numberKind: 'int' },
      { name: 'steps', label: 'steps', type: 'number', nodeId: '2', inputKey: 'steps', numberKind: 'int' },
    ],
  })
}

test('配置：instances/apiKeyEnv/allowRemote 归一化并可解析', () => {
  const keyName = 'QA_V05_REMOTE_KEY'
  const previous = process.env[keyName]
  process.env[keyName] = 'env-secret-05'
  try {
    const config = normalizeConfig({
      baseUrl: 'http://127.0.0.1:8188/',
      apiKey: 'global-key',
      allowRemote: false,
      instances: [
        { id: 'local2', name: '本地二号', baseUrl: 'http://localhost:8189' },
        { id: 'remote', name: '远程', baseUrl: 'https://comfy.example.com', apiKeyEnv: keyName, allowRemote: true },
      ],
    })
    assert.equal(config.baseUrl, 'http://127.0.0.1:8188')
    assert.equal(config.defaultInstance.id, 'default')
    assert.equal(config.defaultInstance.apiKey, 'global-key')
    const remote = resolveInstance(config, 'remote')
    assert.equal(remote.apiKey, 'env-secret-05')
    assert.equal(remote.allowRemote, true)
    assert.deepEqual(listInstances(config).map((item) => item.id), ['default', 'local2', 'remote'])
    assert.throws(() => resolveInstance(config, 'nope'), /未知 ComfyUI 实例/)
  } finally {
    if (previous === undefined) delete process.env[keyName]
    else process.env[keyName] = previous
  }
})

test('多实例：远程默认拒绝且不发 fetch；allowRemote=true 时带实例 key 请求', async () => {
  const keyName = 'QA_V05_BACKEND_KEY'
  const previous = process.env[keyName]
  process.env[keyName] = 'remote-key-05'
  const previousFetch = globalThis.fetch
  const calls = []
  let fetchCalls = 0
  globalThis.fetch = async (url, init = {}) => {
    fetchCalls += 1
    calls.push({ url: String(url), init })
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } })
  }
  try {
    let current = {
      baseUrl: 'http://127.0.0.1:8188',
      instances: [{ id: 'remote', name: '远程', baseUrl: 'https://comfy.example.com', apiKeyEnv: keyName, allowRemote: false }],
    }
    const manager = new BackendManager(() => current)
    const remote = manager.get('remote')
    await assert.rejects(() => remote.request('/object_info'), /远程实例需 allowRemote:true/)
    assert.equal(fetchCalls, 0)

    current = { ...current, instances: [{ ...current.instances[0], allowRemote: true }] }
    const allowed = manager.get('remote')
    await allowed.request('/object_info')
    assert.equal(fetchCalls, 1)
    assert.equal(calls[0].url, 'https://comfy.example.com/object_info')
    assert.equal(calls[0].init.headers.Authorization, 'Bearer remote-key-05')
  } finally {
    globalThis.fetch = previousFetch
    if (previous === undefined) delete process.env[keyName]
    else process.env[keyName] = previous
  }
})

test('审计：runs.jsonl 同时记录成功与失败', async () => {
  await withTempDir(async (dir) => {
    const audit = new AuditLog(dir)
    assert.equal(await audit.append({ promptId: 'ok-1', status: 'done', source: 'run', seeds: [1] }), true)
    assert.equal(await audit.append({ promptId: 'bad-1', status: 'error', source: 'run', error: 'QA error' }), true)
    const records = await audit.list(10)
    assert.equal(records.length, 2)
    assert.equal(records[0].promptId, 'bad-1')
    assert.equal(records[1].promptId, 'ok-1')
    const text = await readFile(join(dir, 'runs.jsonl'), 'utf8')
    assert.equal(text.trim().split('\n').length, 2)
    await writeFile(join(dir, 'runs.jsonl'), '{"good":1}\nnot-json\n', 'utf8')
    const tolerant = await audit.list(10)
    assert.equal(tolerant.length, 2)
    assert.equal(tolerant[0].corrupt, true)
  })
})

test('工具面：8 个工具且所有输出 schema 根 required 为空', () => {
  const tools = collectTools(makeClient(), { dataDir: undefined, comfyuiDir: 'C:/ComfyUI' })
  assert.deepEqual([...tools.keys()].sort(), [
    'comfyui_batch', 'comfyui_nodes', 'comfyui_queue', 'comfyui_run',
    'comfyui_show', 'comfyui_skill', 'comfyui_status', 'comfyui_workflows',
  ])
  for (const [name, definition] of tools) {
    assert.equal(Object.hasOwn(definition.parameters, 'required'), false, `${name}.parameters 不能有根 required`)
    assertRootRequiredAbsent(definition.output.schema, 'root')
  }
})

test('comfyui_status 返回 GPU/VRAM 与 instances', async () => {
  const client = makeClient()
  const tools = collectTools(client, {
    dataDir: undefined,
    comfyuiDir: 'C:/ComfyUI',
    instances: [{ id: 'local', name: '本机', baseUrl: 'http://127.0.0.1:8188' }],
  })
  const result = await tools.get('comfyui_status').execute({})
  assert.equal(result.connected, true)
  assert.equal(result.version, '0.5-test')
  assert.equal(result.devices[0].name, 'QA GPU')
  assert.equal(result.instances[0].id, 'local')
  assert.equal(result.queueRunning, 0)
  assertNoUndefined(result)
})

test('comfyui_workflows get 默认 brief、detail:full 返回完整输入', async () => {
  await withTempDir(async (dir) => {
    const store = new WorkflowStore(dir)
    await saveDemo(store, '演示')
    const tools = collectTools(makeClient(), { dataDir: dir, comfyuiDir: 'C:/ComfyUI' })
    const brief = await tools.get('comfyui_workflows').execute({ action: 'get', id: '演示' })
    assert.deepEqual(brief.workflow['2'].inputs, ['seed', 'steps'])
    const full = await tools.get('comfyui_workflows').execute({ action: 'get', id: '演示', detail: 'full' })
    assert.deepEqual(full.workflow['2'].inputs, { seed: 1, steps: 20 })
    assert.equal(full.nodeCount, 3)
  })
})

test('comfyui_batch：3×3 sweep 产出 9 个 promptId 且参数可追溯', async () => {
  await withTempDir(async (dir) => {
    const store = new WorkflowStore(dir)
    await store.save({
      name: '批量流',
      format: 'api',
      api: {
        1: { class_type: 'KSampler', inputs: { seed: 0, steps: 10 } },
        2: { class_type: 'SaveImage', inputs: { filename_prefix: 'batch' } },
      },
      parameters: [
        { name: 'seed', label: 'seed', type: 'number', nodeId: '1', inputKey: 'seed', numberKind: 'int' },
        { name: 'steps', label: 'steps', type: 'number', nodeId: '1', inputKey: 'steps', numberKind: 'int' },
      ],
    })
    const client = makeClient()
    const tools = collectTools(client, { dataDir: dir, comfyuiDir: 'C:/ComfyUI' })
    const result = await tools.get('comfyui_batch').execute({
      workflowId: '批量流',
      sweep: { seed: [11, 12, 13], steps: [20, 30, 40] },
    })
    assert.equal(result.total, 9)
    assert.equal(result.completed, 9)
    assert.equal(result.runs.length, 9)
    assert.equal(new Set(result.runs.map((run) => run.promptId)).size, 9)
    assert.deepEqual(result.runs.map((run) => run.parameters.seed), [11, 11, 11, 12, 12, 12, 13, 13, 13])
    assert.deepEqual(result.runs.map((run) => run.parameters.steps), [20, 30, 40, 20, 30, 40, 20, 30, 40])
    assert.deepEqual(client.state.prompts.map((prompt) => prompt['1'].inputs.seed), [11, 11, 11, 12, 12, 12, 13, 13, 13])
    const audit = await new AuditLog(dir).list(100)
    assert.equal(audit.length, 9)
    assert.ok(audit.every((item) => item.status === 'done' && item.source === 'batch'))
  })
})

test('comfyui_batch：25 个组合触发硬上限 24', async () => {
  await withTempDir(async (dir) => {
    const store = new WorkflowStore(dir)
    await store.save({
      name: '批量流',
      format: 'api',
      api: { 1: { class_type: 'KSampler', inputs: { seed: 0 } } },
      parameters: [{ name: 'seed', label: 'seed', type: 'number', nodeId: '1', inputKey: 'seed', numberKind: 'int' }],
    })
    const tools = collectTools(makeClient(), { dataDir: dir, comfyuiDir: 'C:/ComfyUI' })
    await assert.rejects(
      () => tools.get('comfyui_batch').execute({ workflowId: '批量流', sweep: { seed: Array.from({ length: 25 }, (_, i) => i) } }),
      /硬上限 24/,
    )
  })
})

test('comfyui_run：连续两次 img2img 第二次用 @last 成功', async () => {
  await withTempDir(async (dir) => {
    const store = new WorkflowStore(dir)
    await store.save({
      name: '图生图',
      format: 'api',
      api: {
        1: { class_type: 'LoadImage', inputs: { image: 'start.png' } },
        2: { class_type: 'KSampler', inputs: { seed: 1 } },
        3: { class_type: 'SaveImage', inputs: { filename_prefix: 'last' } },
      },
      parameters: [
        { name: 'image', label: 'image', type: 'string', nodeId: '1', inputKey: 'image' },
        { name: 'seed', label: 'seed', type: 'number', nodeId: '2', inputKey: 'seed', numberKind: 'int' },
      ],
    })
    const client = makeClient({ async inputImageExists() { return true } })
    const tools = collectTools(client, { dataDir: dir, comfyuiDir: 'C:/ComfyUI' }, { attachments: makeAttachments() })
    const run = tools.get('comfyui_run')
    const first = await run.execute({ workflowId: '图生图', parameters: { image: 'start.png', seed: 1 } })
    assert.equal(first.status, 'done')
    assert.equal(client.state.prompts[0]['1'].inputs.image, 'start.png')
    const second = await run.execute({ workflowId: '图生图', parameters: { image: '@last', seed: 2 } })
    assert.equal(second.status, 'done')
    assert.equal(client.state.prompts[1]['1'].inputs.image, 'out.png')
  })
})

test('comfyui_nodes missing：返回缺失节点与安装提示', async () => {
  await withTempDir(async (dir) => {
    const store = new WorkflowStore(dir)
    await store.save({
      name: '缺节点流',
      format: 'api',
      api: { 1: { class_type: 'NotARealNode', inputs: {} }, 2: { class_type: 'KSampler', inputs: { seed: 1 } } },
    })
    const tools = collectTools(makeClient(), { dataDir: dir, comfyuiDir: 'C:/ComfyUI' })
    const result = await tools.get('comfyui_nodes').execute({ action: 'missing', workflowId: '缺节点流' })
    assert.deepEqual(result.missing.map((item) => item.class_type), ['NotARealNode'])
    assert.match(result.missing[0].hint, /安装/)
    assert.deepEqual(result.required, ['NotARealNode'])
  })
})

class MockResponse extends Writable {
  constructor() {
    super()
    this.statusCode = 0
    this.headers = {}
    this.chunks = []
  }

  setHeader(name, value) {
    this.headers[name] = value
  }

  writeHead(status, headers = {}) {
    this.statusCode = status
    Object.assign(this.headers, headers)
    return this
  }

  _write(chunk, _encoding, callback) {
    this.chunks.push(Buffer.from(chunk))
    callback()
  }

  get body() {
    return Buffer.concat(this.chunks)
  }
}

function makeRequest(method, url, body) {
  const chunks = body === undefined ? [] : [Buffer.from(JSON.stringify(body))]
  return {
    method,
    url,
    headers: { 'content-type': 'application/json' },
    async *[Symbol.asyncIterator]() {
      for (const chunk of chunks) yield chunk
    },
  }
}

async function callApi(handler, method, url, body) {
  const res = new MockResponse()
  await handler(makeRequest(method, url, body), res)
  return {
    status: res.statusCode,
    json: res.body.length === 0 ? undefined : JSON.parse(res.body.toString()),
  }
}

test('HTTP API：GET workflows/queue/assets 与 POST queue cancel/clear、assets/delete', async () => {
  await withTempDir(async (dir) => {
    const store = new WorkflowStore(dir)
    await saveDemo(store)
    const assets = new AssetStore(dir)
    const [asset] = await assets.record({
      promptId: 'asset-prompt',
      files: [{ filename: 'qa.png', subfolder: '', type: 'output', bytes: 12 }],
    })
    const queueData = { queue_running: [], queue_pending: [[7, 'pend-1', 'prompt', {}, {}]] }
    const calls = []
    const client = {
      base: 'http://127.0.0.1:8188',
      async listWorkflowFiles() { return ['canvas.json'] },
      async objectInfo() { return {} },
      async ping() { return { ok: true, version: '0.5.0' } },
      async queuePrompt() { return { promptId: 'api-run-1' } },
      async request(route, options = {}) {
        calls.push({ route, method: options.method ?? 'GET', body: options.body })
        return queueData
      },
    }
    const handler = createApiHandler({ client, config: { dataDir: dir } })
    const workflows = await callApi(handler, 'GET', '/comfyui/api/workflows')
    assert.equal(workflows.status, 200)
    assert.equal(workflows.json.workflows[0].id, 'demo')
    assert.deepEqual(workflows.json.canvas, ['canvas.json'])
    const queue = await callApi(handler, 'GET', '/comfyui/api/queue')
    assert.equal(queue.status, 200)
    assert.equal(queue.json.pending.length, 1)
    const cleared = await callApi(handler, 'POST', '/comfyui/api/queue', { action: 'clear' })
    assert.equal(cleared.status, 200)
    assert.equal(cleared.json.cleared, true)
    const cancelled = await callApi(handler, 'POST', '/comfyui/api/queue', { action: 'cancel', promptId: 'pend-1' })
    assert.equal(cancelled.status, 200)
    assert.equal(cancelled.json.cancelled, true)
    const deleteQueue = calls.find((entry) => entry.route === '/queue' && entry.body?.delete)
    assert.deepEqual(deleteQueue.body, { delete: ['pend-1'] })
    const listedAssets = await callApi(handler, 'GET', '/comfyui/api/assets?kind=image')
    assert.equal(listedAssets.status, 200)
    assert.equal(listedAssets.json[0].filename, 'qa.png')
    const deleted = await callApi(handler, 'POST', '/comfyui/api/assets/delete', { id: asset.id })
    assert.equal(deleted.status, 200)
    assert.equal(deleted.json.deleted, true)
    const missing = await callApi(handler, 'POST', '/comfyui/api/assets/delete', { id: 'asset-missing' })
    assert.equal(missing.status, 404)
    assert.equal(missing.json.error.code, 'asset_not_found')
  })
})

test('HTTP API：POST run 错误分支与参数覆盖', async () => {
  await withTempDir(async (dir) => {
    const store = new WorkflowStore(dir)
    await saveDemo(store)
    const state = { result: { promptId: 'api-run-1' }, prompts: [] }
    const client = {
      base: 'http://127.0.0.1:8188',
      async listWorkflowFiles() { return [] },
      async objectInfo() { return {} },
      async ping() { return { ok: true, version: '0.5.0' } },
      async queuePrompt(prompt) {
        state.prompts.push(prompt)
        return state.result
      },
      async request() { return { queue_running: [], queue_pending: [] } },
    }
    const handler = createApiHandler({ client, config: { dataDir: dir } })
    const success = await callApi(handler, 'POST', '/comfyui/api/run', { workflowId: 'demo', parameters: { prompt: 'new prompt', seed: 42 } })
    assert.equal(success.status, 200)
    assert.equal(success.json.promptId, 'api-run-1')
    assert.equal(state.prompts[0]['1'].inputs.text, 'new prompt')
    assert.equal(state.prompts[0]['2'].inputs.seed, 42)

    const noId = await callApi(handler, 'POST', '/comfyui/api/run', {})
    assert.equal(noId.status, 400)
    assert.equal(noId.json.error.code, 'invalid_argument')
    const unknownWorkflow = await callApi(handler, 'POST', '/comfyui/api/run', { workflowId: 'missing' })
    assert.equal(unknownWorkflow.status, 404)
    assert.equal(unknownWorkflow.json.error.code, 'workflow_not_found')
    const badParameters = await callApi(handler, 'POST', '/comfyui/api/run', { workflowId: 'demo', parameters: [] })
    assert.equal(badParameters.status, 400)
    const unknownParameter = await callApi(handler, 'POST', '/comfyui/api/run', { workflowId: 'demo', parameters: { nope: 1 } })
    assert.equal(unknownParameter.status, 400)
    assert.equal(unknownParameter.json.error.code, 'invalid_parameters')

    state.result = { nodeErrors: { 2: { errors: [{ message: 'seed invalid' }] } } }
    const validation = await callApi(handler, 'POST', '/comfyui/api/run', { workflowId: 'demo', parameters: { seed: 1 } })
    assert.equal(validation.status, 400)
    assert.equal(validation.json.error.code, 'COMFY_NODE_VALIDATION')

    state.result = {}
    const protocol = await callApi(handler, 'POST', '/comfyui/api/run', { workflowId: 'demo' })
    assert.equal(protocol.status, 500)
    assert.equal(protocol.json.error.code, 'comfyui_protocol_error')
  })
})

test('HTTP API：registerComfyRoutes 注册 12 API exact + 媒体 = 13 disposers', async () => {
  await withTempDir(async (dir) => {
    const registered = []
    const webServer = {
      register(config) {
        registered.push(config)
        return () => {}
      },
    }
    const disposers = registerComfyRoutes(webServer, {
      client: makeClient(),
      config: { dataDir: dir },
    })
    assert.equal(disposers.length, 13)
    assert.equal(registered.length, 13)
    assert.ok(registered.every((entry) => entry.kind === 'exact'))
    assert.deepEqual(registered.map((entry) => entry.path).sort(), [
      '/comfyui/api/assets',
      '/comfyui/api/assets/delete',
      '/comfyui/api/queue',
      '/comfyui/api/run',
      '/comfyui/api/skills',
      '/comfyui/api/skills/read',
      '/comfyui/api/skills/write',
      '/comfyui/api/status',
      '/comfyui/api/workflows',
      '/comfyui/api/workflows/delete',
      '/comfyui/api/workflows/export',
      '/comfyui/api/workflows/save',
      '/comfyui/media',
    ].sort())
  })
})

test('client bundle：CJS 可加载、注册 settings.section/shell.overlay、技能/lightbox/导入导出存在', async () => {
  const clientPath = fileURLToPath(new URL('../lib/client.js', import.meta.url))
  const source = await readFile(clientPath, 'utf8')
  const loads = []
  const errors = []
  const states = []
  let cursor = 0
  const React = {
    createElement(type, props, ...children) {
      return { type, props: props ?? {}, children }
    },
    useState(initial) {
      const index = cursor++
      if (!(index in states)) states[index] = typeof initial === 'function' ? initial() : initial
      return [states[index], (next) => { states[index] = typeof next === 'function' ? next(states[index]) : next }]
    },
    useEffect() {},
  }
  vm.runInNewContext(source, {
    window: { __ModuleLoader__: { load(entry) { loads.push(entry) } } },
    console: { error: (...args) => errors.push(args), log: () => {}, warn: () => {} },
    setInterval,
    clearInterval,
    setTimeout,
    clearTimeout,
    fetch: async () => new Response('{}', { status: 200 }),
  }, { filename: 'lib/client.js' })
  assert.equal(loads.length, 1)
  const entry = loads[0]
  assert.equal(entry.id, 'dsh-comfyui-agent')
  const module = entry.factory((id) => {
    assert.equal(id, 'react')
    return React
  })
  const injected = []
  const registrations = []
  module.apply({
    slots: {
      inject(name, callback) {
        injected.push(name)
        return callback()
      },
      register(config, component) {
        registrations.push({ config, component })
        return () => {}
      },
    },
    remote: { settings: {} },
  })
  assert.deepEqual(injected, ['settings.section', 'shell.overlay'])
  assert.equal(registrations.find((item) => item.config.name === 'settings.section').config.id, 'comfyui')
  assert.equal(registrations.find((item) => item.config.name === 'shell.overlay').config.id, 'comfyui-panel')
  for (const needle of ['技能', '导入 JSON', '导出', 'lightbox', '资产预览']) {
    assert.ok(source.includes(needle), `client bundle 应包含 ${needle}`)
  }
  assert.equal(errors.length, 0)
})
