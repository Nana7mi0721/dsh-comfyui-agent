/**
 * runtime.js / errors.js / tools.js schema 的纯逻辑测试。
 *
 * 不依赖真实 ComfyUI：queue 服务用记录请求序列的假 client；tools.js 的
 * `@deepseek-ai/dsh-tools` 依赖用 node:module.registerHooks 注入一个内存 stub，
 * 这样测试可以在没有安装 peerDependency 的仓库里直接跑。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { mapComfyError, ERROR_CODES } from '../lib/errors.js'
import { createQueueService, normalizeHistoryLimit } from '../lib/runtime.js'

// ── tools.js 的 peerDependency stub ─────────────────────────────────────────
// defineTool 在真实包里会编译 schema 并校验根级 required；这里只返回 options，
// 测试里自己遍历 schema 检查同样的约束。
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

/** 一个按路由返回预设响应、并记录每次请求的假 ComfyClient。 */
function makeClient(handler) {
  const calls = []
  return {
    calls,
    async request(route, options = {}) {
      calls.push({ route, ...options })
      return handler(route, options)
    },
  }
}

/** 普通 HTTP 错误（模拟 ComfyClient.request 的文本形态）。 */
function httpError(status, text) {
  const error = new Error(text)
  error.status = status
  return error
}

// ── normalizeHistoryLimit ───────────────────────────────────────────────────

test('normalizeHistoryLimit 夹取 1..100', () => {
  assert.equal(normalizeHistoryLimit(undefined), 10)
  assert.equal(normalizeHistoryLimit(0), 10)
  assert.equal(normalizeHistoryLimit(-3), 10)
  assert.equal(normalizeHistoryLimit('25'), 25)
  assert.equal(normalizeHistoryLimit(3.9), 3)
  assert.equal(normalizeHistoryLimit(1000), 100)
  assert.equal(normalizeHistoryLimit(Number.NaN), 10)
})

// ── queue list / status ─────────────────────────────────────────────────────

test('list 把 ComfyUI 的队列元组映射成 running/pending 摘要', async () => {
  const client = makeClient((route) => {
    assert.equal(route, '/queue')
    return {
      queue_running: [[1, 'run-1', { '1': {}, '2': {} }, {}, {}]],
      queue_pending: [[2, 'pend-1', { '3': {} }, {}, {}]],
    }
  })
  const service = createQueueService(client)
  const result = await service.list()
  assert.deepEqual(result, {
    running: [{ promptId: 'run-1', status: 'running', number: 1, nodeCount: 2 }],
    pending: [{ promptId: 'pend-1', status: 'pending', number: 2, nodeCount: 1, position: 1 }],
  })
  assert.deepEqual(client.calls, [{ route: '/queue' }])
})

test('status 在 running 队列里命中时不查 history', async () => {
  const client = makeClient((route) => {
    if (route === '/queue') return { queue_running: [[7, 'abc', { '1': {} }, {}, {}]], queue_pending: [] }
    throw new Error(`不该请求 ${route}`)
  })
  const service = createQueueService(client)
  const result = await service.status('abc')
  assert.equal(result.status, 'running')
  assert.equal(result.number, 7)
  assert.equal(client.calls.length, 1)
})

test('status 查 history：completed 带 outputs，failed 带 error', async () => {
  const history = {
    'done-1': {
      prompt: [9, 'done-1', {}, {}, {}],
      status: { status_str: 'success', completed: true, messages: [] },
      outputs: { '10': { images: [{ filename: '0001.png', subfolder: 'sub', type: 'output' }] } },
    },
    'bad-1': {
      prompt: [10, 'bad-1', {}, {}, {}],
      status: {
        status_str: 'error',
        completed: false,
        messages: [['execution_error', { exception_type: 'RuntimeError', exception_message: 'CUDA out of memory' }]],
      },
      outputs: {},
    },
  }
  const client = makeClient((route) => {
    if (route === '/queue') return { queue_running: [], queue_pending: [] }
    if (route === '/history/done-1') return { 'done-1': history['done-1'] }
    if (route === '/history/bad-1') return { 'bad-1': history['bad-1'] }
    throw new Error(`未知路由 ${route}`)
  })
  const service = createQueueService(client)
  const done = await service.status('done-1')
  assert.equal(done.status, 'completed')
  assert.equal(done.completed, true)
  assert.equal(done.number, 9)
  assert.deepEqual(done.outputs, [{ filename: '0001.png', subfolder: 'sub', type: 'output', kind: 'image' }])

  const bad = await service.status('bad-1')
  assert.equal(bad.status, 'failed')
  assert.equal(bad.completed, false)
  assert.match(bad.error, /RuntimeError：CUDA out of memory/)
})

test('status 找不到时返回 not_found', async () => {
  const client = makeClient((route) => {
    if (route === '/queue') return { queue_running: [], queue_pending: [] }
    if (route === '/history/missing') return {}
    throw new Error(`未知路由 ${route}`)
  })
  const service = createQueueService(client)
  assert.deepEqual(await service.status('missing'), { promptId: 'missing', status: 'not_found' })
})

test('status 把 history 的 404 也映射为 not_found', async () => {
  const client = makeClient((route) => {
    if (route === '/queue') return { queue_running: [], queue_pending: [] }
    if (route === '/history/missing') throw httpError(404, 'ComfyUI GET /history/missing 返回 404：not found')
    throw new Error(`未知路由 ${route}`)
  })
  const service = createQueueService(client)
  assert.deepEqual(await service.status('missing'), { promptId: 'missing', status: 'not_found' })
})

// ── queue cancel / clear / history ──────────────────────────────────────────

test('cancel 等待中的任务发 POST /queue {delete:[id]}', async () => {
  const client = makeClient((route) => {
    if (route === '/queue') return { queue_running: [], queue_pending: [[4, 'wait-1', {}, {}, {}]] }
    if (route === '/queue') throw new Error('unreachable')
    if (route === '/history/wait-1') return {}
    throw new Error(`未知路由 ${route}`)
  })
  // handler 对 POST /queue 与 GET /queue 都返回队列；这里只关心请求记录。
  const service = createQueueService(client)
  const result = await service.cancel('wait-1')
  assert.equal(result.cancelled, true)
  assert.equal(result.status, 'pending')
  const post = client.calls.find((call) => call.route === '/queue' && call.method === 'POST')
  assert.deepEqual(post.body, { delete: ['wait-1'] })
})

test('cancel 运行中的任务发 POST /interrupt', async () => {
  const client = makeClient((route, options) => {
    if (route === '/queue' && options.method !== 'POST') return { queue_running: [[5, 'run-2', {}, {}, {}]], queue_pending: [] }
    if (route === '/interrupt') return {}
    throw new Error(`未知路由 ${route}`)
  })
  const service = createQueueService(client)
  const result = await service.cancel('run-2')
  assert.equal(result.cancelled, true)
  assert.equal(result.status, 'running')
  const post = client.calls.find((call) => call.route === '/interrupt')
  assert.equal(post.method, 'POST')
  assert.deepEqual(post.body, { prompt_id: 'run-2' })
})

test('cancel 已完成的任务不发送 POST', async () => {
  const client = makeClient((route) => {
    if (route === '/queue') return { queue_running: [], queue_pending: [] }
    if (route === '/history/done') return { done: { prompt: [1, 'done', {}, {}, {}], status: { status_str: 'success', completed: true } } }
    throw new Error(`未知路由 ${route}`)
  })
  const service = createQueueService(client)
  const result = await service.cancel('done')
  assert.equal(result.cancelled, false)
  assert.equal(result.status, 'completed')
  assert.equal(client.calls.filter((call) => call.method === 'POST').length, 0)
})

test('clear 先数等待队列，再 POST {clear:true}', async () => {
  const client = makeClient((route, options) => {
    if (route === '/queue' && options.method !== 'POST') return { queue_running: [], queue_pending: [[1, 'a', {}, {}, {}], [2, 'b', {}, {}, {}]] }
    if (route === '/queue' && options.method === 'POST') return {}
    throw new Error(`未知路由 ${route}`)
  })
  const service = createQueueService(client)
  assert.deepEqual(await service.clear(), { cleared: true, count: 2 })
  const post = client.calls.find((call) => call.method === 'POST')
  assert.deepEqual(post.body, { clear: true })
})

test('history 带上 max_items 并按序号倒序', async () => {
  const client = makeClient((route) => {
    assert.equal(route, '/history?max_items=5')
    return {
      a: { prompt: [3, 'a', {}, {}, {}], status: { status_str: 'success', completed: true } },
      b: { prompt: [9, 'b', {}, {}, {}], status: { status_str: 'success', completed: true } },
    }
  })
  const service = createQueueService(client)
  const result = await service.history(5)
  assert.equal(result.count, 2)
  assert.deepEqual(result.items.map((item) => item.promptId), ['b', 'a'])
  assert.deepEqual(result.items.map((item) => item.number), [9, 3])
})

test('history 的 limit 也会夹取到 100', async () => {
  const client = makeClient((route) => {
    assert.equal(route, '/history?max_items=100')
    return {}
  })
  await createQueueService(client).history(1000)
})

// ── mapComfyError ───────────────────────────────────────────────────────────

test('mapComfyError 覆盖离线/超时/鉴权/队列满/上传/未知', () => {
  const offline = Object.assign(new Error('fetch failed'), { code: 'ECONNREFUSED' })
  assert.equal(mapComfyError(offline).errorCode, ERROR_CODES.OFFLINE)

  const timeout = Object.assign(new Error('The operation was aborted'), { name: 'AbortError' })
  assert.equal(mapComfyError(timeout).errorCode, ERROR_CODES.TIMEOUT)

  const auth = httpError(401, 'ComfyUI GET /queue 返回 401：unauthorized')
  const authMapped = mapComfyError(auth)
  assert.equal(authMapped.errorCode, ERROR_CODES.AUTH)
  assert.equal(authMapped.details.status, 401)

  const queueFull = httpError(429, 'ComfyUI POST /prompt 返回 429：队列已满')
  assert.equal(mapComfyError(queueFull).errorCode, ERROR_CODES.QUEUE_FULL)

  const upload = new Error('拒绝上传：C:\\secret\\a.png 不在允许的 uploadRoots 内')
  assert.equal(mapComfyError(upload).errorCode, ERROR_CODES.UPLOAD_REJECTED)

  assert.equal(mapComfyError(new Error('某个完全未知的问题')).errorCode, ERROR_CODES.UNKNOWN)
})

test('mapComfyError 从 nodeErrors 提取节点定位信息', () => {
  const error = new Error('工作流校验失败')
  error.nodeErrors = {
    '76': {
      class_type: 'KSampler',
      errors: [{ message: 'Required input is missing', type: 'required_input_missing', extra_info: { input_name: 'seed' } }],
    },
  }
  const mapped = mapComfyError(error)
  assert.equal(mapped.errorCode, ERROR_CODES.NODE_VALIDATION)
  assert.equal(mapped.details.nodeId, '76')
  assert.equal(mapped.details.classType, 'KSampler')
  assert.equal(mapped.details.input, 'seed')
  assert.match(mapped.message, /工作流校验失败/)
})

test('mapComfyError 能解析错误文本里嵌入的 node_errors JSON', () => {
  const text = '提交失败：{"node_errors":{"3":{"class_type":"CLIPTextEncode","errors":[{"message":"bad text","extra_info":{"input_name":"text"}}]}}}'
  const mapped = mapComfyError(new Error(text))
  assert.equal(mapped.errorCode, ERROR_CODES.NODE_VALIDATION)
  assert.equal(mapped.details.nodeId, '3')
  assert.equal(mapped.details.classType, 'CLIPTextEncode')
  assert.equal(mapped.details.input, 'text')
})

test('mapComfyError 能解析 buildPrompt 的节点错误文本', () => {
  const mapped = mapComfyError(new Error('节点 12（KSampler）没有输入 seed。它有的是：model、positive'))
  assert.equal(mapped.errorCode, ERROR_CODES.NODE_VALIDATION)
  assert.equal(mapped.details.nodeId, '12')
  assert.equal(mapped.details.classType, 'KSampler')
  assert.equal(mapped.details.input, 'seed')
})

test('mapComfyError 对已映射错误透传', () => {
  const mapped = { errorCode: ERROR_CODES.AUTH, message: '鉴权失败', suggestion: '检查 key' }
  assert.deepEqual(mapComfyError(mapped), mapped)
})

// ── tools.js schema & queue 工具 ────────────────────────────────────────────

/** 递归检查 schema：根/items/oneOf 分支不能出现 required；属性 required 必须是 boolean。 */
function assertSchemaShape(schema, path = 'schema', isProperty = false) {
  assert.ok(schema !== null && typeof schema === 'object', `${path} 必须是对象`)
  if (!isProperty) assert.equal('required' in schema, false, `${path} 根级不能有 required`)
  if (schema.properties !== undefined) {
    assert.ok(schema.properties !== null && typeof schema.properties === 'object', `${path}.properties 必须是对象`)
    for (const [key, property] of Object.entries(schema.properties)) {
      assert.ok(property !== null && typeof property === 'object', `${path}.${key} 必须是对象`)
      if ('required' in property) assert.equal(typeof property.required, 'boolean', `${path}.${key}.required 必须是 boolean`)
      assertSchemaShape(property, `${path}.${key}`, true)
    }
  }
  if (schema.items !== undefined) {
    assert.ok(schema.items !== null && typeof schema.items === 'object' && !Array.isArray(schema.items), `${path}.items 必须是对象`)
    assertSchemaShape(schema.items, `${path}.items`, false)
  }
  if (schema.oneOf !== undefined) {
    assert.ok(Array.isArray(schema.oneOf), `${path}.oneOf 必须是数组`)
    for (const branch of schema.oneOf) assertSchemaShape(branch, `${path}.oneOf[]`, false)
  }
}

/** 递归检查对象里没有 undefined 值（lossless JSON 约束）。 */
function assertNoUndefined(value, path = 'value') {
  if (value === undefined) throw new Error(`${path} 是 undefined`)
  if (Array.isArray(value)) return value.forEach((entry, index) => assertNoUndefined(entry, `${path}[${index}]`))
  if (value !== null && typeof value === 'object') {
    for (const [key, entry] of Object.entries(value)) {
      assert.notEqual(entry, undefined, `${path}.${key} 是 undefined`)
      assertNoUndefined(entry, `${path}.${key}`)
    }
  }
}

test('registerComfyUITools 注册 8 个工具，schema 合法，queue 工具参数只有三个', async () => {
  const client = makeClient(() => ({ queue_running: [], queue_pending: [] }))
  const registered = []
  const disposers = registerComfyUITools(
    { tools: { register: (definition) => { registered.push(definition); return () => {} } }, get: () => undefined },
    { client, config: () => ({ uploadRoots: [], comfyuiDirs: [] }) },
  )
  assert.equal(disposers.length, 8)
  assert.deepEqual(registered.map((definition) => definition.name), [
    'comfyui_status',
    'comfyui_nodes',
    'comfyui_workflows',
    'comfyui_run',
    'comfyui_batch',
    'comfyui_show',
    'comfyui_queue',
    'comfyui_skill',
  ])
  for (const definition of registered) {
    assert.equal(typeof definition.description, 'string')
    assert.ok(definition.parameters !== null && typeof definition.parameters === 'object')
    assert.ok(definition.output?.schema !== null && typeof definition.output?.schema === 'object')
    assertSchemaShape(definition.output.schema, `${definition.name}.output.schema`)
  }
  const queueDefinition = registered.find((definition) => definition.name === 'comfyui_queue')
  assert.deepEqual(Object.keys(queueDefinition.parameters).sort(), ['action', 'instance', 'limit', 'promptId'])
  assert.deepEqual(queueDefinition.parameters.action.enum, ['list', 'status', 'cancel', 'clear', 'history'])
  assert.equal(typeof queueDefinition.output.render, 'function')
})

test('comfyui_queue action:list 能执行并返回无 undefined 的值', async () => {
  const client = makeClient((route) => {
    assert.equal(route, '/queue')
    return { queue_running: [[1, 'run-1', { '1': {} }, {}, {}]], queue_pending: [] }
  })
  let definition
  registerComfyUITools(
    { tools: { register: (value) => { if (value.name === 'comfyui_queue') definition = value; return () => {} } }, get: () => undefined },
    { client, config: () => ({ uploadRoots: [], comfyuiDirs: [] }) },
  )
  const result = await definition.execute({ action: 'list' }, {})
  assert.equal(result.action, 'list')
  assert.equal(result.running[0].promptId, 'run-1')
  assertNoUndefined(result)
})

test('comfyui_queue action:status 能查 wait:false 提交后登记的 promptId', async () => {
  const client = {
    calls: [],
    async request(route) {
      this.calls.push({ route })
      if (route === '/queue') return { queue_running: [], queue_pending: [] }
      if (route === '/history/wait-task') return {}
      throw new Error(`未知路由 ${route}`)
    },
    async queuePrompt() {
      return { promptId: 'wait-task', number: 3 }
    },
  }
  const definitions = []
  registerComfyUITools(
    { tools: { register: (value) => { definitions.push(value); return () => {} } }, get: () => undefined },
    { client, config: () => ({ uploadRoots: [], comfyuiDirs: [] }) },
  )
  const runDefinition = definitions.find((definition) => definition.name === 'comfyui_run')
  const submitted = await runDefinition.execute({ workflow: { '1': { class_type: 'CheckpointLoaderSimple', inputs: {} } }, wait: false }, {})
  assert.equal(submitted.status, 'submitted')
  assert.equal(submitted.promptId, 'wait-task')

  const queueDefinition = definitions.find((definition) => definition.name === 'comfyui_queue')
  const result = await queueDefinition.execute({ action: 'status', promptId: 'wait-task' }, {})
  assert.equal(result.status, 'not_found')
  assert.equal(result.registered, true)
  assert.equal(result.source, 'inline workflow')
  assert.match(result.message, /进程内有这个任务的提交记录/)
  assertNoUndefined(result)
})

test('comfyui_queue action:status 能查不在进程内的 promptId', async () => {
  const client = makeClient((route) => {
    if (route === '/queue') return { queue_running: [], queue_pending: [] }
    if (route === '/history/offline-task') return { 'offline-task': { prompt: [3, 'offline-task', {}, {}, {}], status: { status_str: 'success', completed: true } } }
    throw new Error(`未知路由 ${route}`)
  })
  const registryDefinitions = []
  const sctx = { tools: { register: (value) => { registryDefinitions.push(value); return () => {} } }, get: () => undefined }
  const runtime = { client, config: () => ({ uploadRoots: [], comfyuiDirs: [] }) }
  registerComfyUITools(sctx, runtime)
  // 无法直接 touch 闭包里的 jobs；这里只验证 queue status 对“不在进程内”的 id 正常工作。
  const queueDefinition = registryDefinitions.find((definition) => definition.name === 'comfyui_queue')
  const result = await queueDefinition.execute({ action: 'status', promptId: 'offline-task' }, {})
  assert.equal(result.status, 'completed')
  assert.equal(result.registered, false)
})

test('comfyui_show upload 使用 uploadRoots 校验并拒绝 .. 越界', async () => {
  const { mkdtemp, writeFile, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join, basename } = await import('node:path')
  const root = await mkdtemp(join(tmpdir(), 'comfyui-root-'))
  const outside = await mkdtemp(join(tmpdir(), 'comfyui-outside-'))
  const insideFile = join(root, 'input.png')
  const outsideFile = join(outside, 'secret.png')
  await writeFile(insideFile, Buffer.from([1, 2, 3]))
  await writeFile(outsideFile, Buffer.from([4, 5, 6]))
  try {
    const client = {
      async request() {
        return {}
      },
      async uploadImage({ data, filename }) {
        assert.equal(filename, 'input.png')
        assert.deepEqual([...data], [1, 2, 3])
        return { name: 'input.png' }
      },
    }
    let definition
    registerComfyUITools(
      { tools: { register: (value) => { if (value.name === 'comfyui_show') definition = value; return () => {} } }, get: () => undefined },
      { client, config: () => ({ uploadRoots: [root], comfyuiDirs: [], allowUpload: true }) },
    )
    const ok = await definition.execute({ action: 'upload', path: insideFile }, {})
    assert.equal(ok.uploaded, 'input.png')

    const traversal = join(root, '..', basename(outside), 'secret.png')
    await assert.rejects(definition.execute({ action: 'upload', path: traversal }, {}), /不在允许的 uploadRoots 内/)
  } finally {
    await rm(root, { recursive: true, force: true })
    await rm(outside, { recursive: true, force: true })
  }
})

// ── comfyui_run 的失败路径使用 mapComfyError ────────────────────────────────

test('comfyui_run 提交失败时抛出带 errorCode 的错误', async () => {
  const offline = Object.assign(new Error('fetch failed'), { code: 'ECONNREFUSED' })
  const client = {
    ...makeClient(() => ({})),
    async queuePrompt() {
      throw offline
    },
  }
  let definition
  registerComfyUITools(
    { tools: { register: (value) => { if (value.name === 'comfyui_run') definition = value; return () => {} } }, get: () => undefined },
    { client, config: () => ({ uploadRoots: [], comfyuiDirs: [], outputDir: '', maxInlineImages: 0 }) },
  )
  await assert.rejects(
    definition.execute({ workflow: { '1': { class_type: 'CheckpointLoaderSimple', inputs: {} } } }, {}),
    (error) => {
      assert.equal(error.errorCode, ERROR_CODES.OFFLINE)
      assert.match(error.message, /建议/)
      return true
    },
  )
})
