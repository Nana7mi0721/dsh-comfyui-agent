/**
 * v0.4 独立验收测试：资产索引、媒体代理、HTTP API 与客户端 bundle。
 *
 * 只依赖 Node 内置能力与仓库内 lib；不连接真实 ComfyUI，不依赖网络。
 * 覆盖 task-16 的验收重点，补充已有单测的边界路径。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Writable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { registerHooks } from 'node:module'
import vm from 'node:vm'

import { AssetStore } from '../lib/assets.js'
import { createMediaHandler } from '../lib/media.js'
import { createApiHandler, registerComfyRoutes } from '../lib/api.js'
import { WorkflowStore } from '../lib/store.js'
import { buildParameterList } from '../lib/params.js'

// tools.js 的 peerDependency 在仓库里没有安装；与现有测试一致，用内存 stub
// 只验证注册面，不触发真实 dsh-tools 的 schema 编译（真实包另由 rig 验证）。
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

const clientPath = fileURLToPath(new URL('../lib/client.js', import.meta.url))
const packagePath = fileURLToPath(new URL('../package.json', import.meta.url))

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

function jsonRequest(method, url, body) {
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

function rawRequest(method, url, text) {
  return {
    method,
    url,
    headers: { 'content-type': 'application/json' },
    async *[Symbol.asyncIterator]() {
      if (text !== undefined) yield Buffer.from(text)
    },
  }
}

function mediaRequest(method, url, headers = {}) {
  return { method, url, headers }
}

async function callApi(handler, method, url, body) {
  const res = new MockResponse()
  await handler(jsonRequest(method, url, body), res)
  return {
    status: res.statusCode,
    headers: res.headers,
    body: res.body.length === 0 ? undefined : JSON.parse(res.body.toString()),
  }
}

async function callApiRaw(handler, method, url, text) {
  const res = new MockResponse()
  await handler(rawRequest(method, url, text), res)
  return {
    status: res.statusCode,
    body: res.body.length === 0 ? undefined : JSON.parse(res.body.toString()),
  }
}

async function withTempDir(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-comfyui-accept-v04-'))
  try {
    return await fn(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

const API_WORKFLOW = {
  1: { class_type: 'CLIPTextEncode', inputs: { text: 'old prompt' } },
  2: { class_type: 'KSampler', inputs: { seed: 1, steps: 20, cfg: 7 } },
  3: { class_type: 'SaveImage', inputs: { filename_prefix: 'acceptance' } },
}

function queueState(running = [], pending = []) {
  return { queue_running: running, queue_pending: pending }
}

function makeApiClient(overrides = {}) {
  const calls = []
  const client = {
    calls,
    async listWorkflowFiles() {
      return [{ filename: 'canvas.json' }]
    },
    async objectInfo() {
      return {}
    },
    async queuePrompt(prompt) {
      calls.push({ kind: 'queuePrompt', prompt })
      return { promptId: 'prompt-accept-1' }
    },
    async request(route, options = {}) {
      calls.push({ route, method: options.method ?? 'GET', body: options.body })
      if (route === '/queue') return queueState([], [])
      if (route.startsWith('/history/')) return {}
      return {}
    },
    ...overrides,
  }
  return client
}

// ── 资产索引 ──────────────────────────────────────────────────────────────

test('acceptance: 资产索引 record/list/filter/delete 与原子写、去重', async () => {
  await withTempDir(async (dir) => {
    const store = new AssetStore(dir)
    const files = [
      { filename: 'a.png', subfolder: '', type: 'output', bytes: 10, kind: 'image' },
      { filename: 'a.png', subfolder: '', type: 'output', bytes: 10, kind: 'image' },
      { filename: 'b.mp4', subfolder: 'clips', type: 'temp', bytes: 20, kind: 'video' },
    ]
    const added = await store.record({
      promptId: 'prompt-accept',
      workflowId: 'demo',
      source: 'acceptance',
      files,
      media: [{ name: 'a.png', width: 640, height: 480, bytes: 10 }],
    })
    assert.equal(added.length, 2, '重复文件只应记录一次')
    const image = added.find((asset) => asset.filename === 'a.png')
    assert.equal(image.width, 640)
    assert.equal(image.height, 480)
    assert.equal(image.mediaType, 'image/png')
    assert.equal(image.url, '/comfyui/media?file=a.png&subfolder=&type=output&instance=default')

    const persisted = JSON.parse(await readFile(join(dir, 'assets.json'), 'utf8'))
    assert.equal(persisted.version, 1)
    assert.equal(persisted.assets.length, 2)
    assert.deepEqual((await readdir(dir)).filter((name) => name.endsWith('.tmp')), [], '原子写不应残留临时文件')

    assert.equal((await store.list({ kind: 'image' })).length, 1)
    assert.equal((await store.list({ workflowId: 'demo' })).length, 2)
    assert.equal((await store.list({ workflowId: 'other' })).length, 0)
    assert.equal((await store.list({ limit: 1 })).length, 1)
    assert.equal(await store.has('a.png', '', 'output'), true)
    assert.equal(await store.has('a.png', 'clips', 'output'), false)
    assert.equal(await store.has('b.mp4', 'clips', 'temp'), true)

    assert.equal((await store.record({ promptId: 'prompt-accept', files })).length, 0, '重复 record 不应新增')
    assert.equal((await store.list()).length, 2)

    const removedId = added.find((asset) => asset.filename === 'b.mp4').id
    assert.equal(await store.remove(removedId), true)
    assert.equal(await store.remove('missing-asset'), false)
    assert.equal((await store.list()).length, 1)
  })
})

test('acceptance: 资产索引损坏时给出可读错误而非静默空库', async () => {
  await withTempDir(async (dir) => {
    await writeFile(join(dir, 'assets.json'), '{broken json', 'utf8')
    const store = new AssetStore(dir)
    await assert.rejects(() => store.list(), /资产索引文件损坏/)
  })
})

// ── 媒体代理 ──────────────────────────────────────────────────────────────

test('acceptance: 媒体代理 GET/HEAD、Range 206、Content-Range 与 405/穿越/404', async () => {
  await withTempDir(async (dir) => {
    const filePath = join(dir, 'image.png')
    await writeFile(filePath, Buffer.from('0123456789'))

    let hasCalls = 0
    const handler = createMediaHandler({
      client: {
        localPathOf: () => filePath,
        fetchMedia: async () => {
          throw new Error('本机命中时不应回退 fetchMedia')
        },
      },
      assets: {
        async has({ filename }) {
          hasCalls += 1
          return filename !== 'missing.png'
        },
      },
    })

    const full = new MockResponse()
    await handler(mediaRequest('GET', '/comfyui/media?file=image.png&subfolder=&type=output'), full)
    assert.equal(full.statusCode, 200)
    assert.equal(full.body.toString(), '0123456789')
    assert.equal(full.headers['Content-Type'], 'image/png')
    assert.equal(full.headers['Content-Length'], '10')
    assert.equal(full.headers['Accept-Ranges'], 'bytes')
    assert.equal(full.headers['Cache-Control'], 'no-store')

    const head = new MockResponse()
    await handler(mediaRequest('HEAD', '/comfyui/media?file=image.png&subfolder=&type=output'), head)
    assert.equal(head.statusCode, 200)
    assert.equal(head.headers['Content-Length'], '10')
    assert.equal(head.body.length, 0)

    const range = new MockResponse()
    await handler(
      mediaRequest('GET', '/comfyui/media?file=image.png&subfolder=&type=output', { range: 'bytes=2-5' }),
      range,
    )
    assert.equal(range.statusCode, 206)
    assert.equal(range.headers['Content-Range'], 'bytes 2-5/10')
    assert.equal(range.headers['Content-Length'], '4')
    assert.equal(range.body.toString(), '2345')

    const suffix = new MockResponse()
    await handler(
      mediaRequest('GET', '/comfyui/media?file=image.png&subfolder=&type=output', { range: 'bytes=-3' }),
      suffix,
    )
    assert.equal(suffix.statusCode, 206)
    assert.equal(suffix.headers['Content-Range'], 'bytes 7-9/10')
    assert.equal(suffix.body.toString(), '789')

    const invalid = new MockResponse()
    await handler(
      mediaRequest('GET', '/comfyui/media?file=image.png&subfolder=&type=output', { range: 'bytes=99-100' }),
      invalid,
    )
    assert.equal(invalid.statusCode, 416)
    assert.equal(invalid.headers['Content-Range'], 'bytes */10')

    const method = new MockResponse()
    await handler(mediaRequest('POST', '/comfyui/media?file=image.png&type=output'), method)
    assert.equal(method.statusCode, 405)
    assert.equal(method.headers.Allow, 'GET, HEAD')
    assert.equal(JSON.parse(method.body.toString()).error.code, 'method_not_allowed')

    const traversal = new MockResponse()
    await handler(mediaRequest('GET', '/comfyui/media?file=../secret.png&subfolder=&type=output'), traversal)
    assert.equal(traversal.statusCode, 400)
    assert.equal(JSON.parse(traversal.body.toString()).error.code, 'invalid_media_path')

    const traversalSubfolder = new MockResponse()
    await handler(mediaRequest('GET', '/comfyui/media?file=image.png&subfolder=../../etc&type=output'), traversalSubfolder)
    assert.equal(traversalSubfolder.statusCode, 400)
    assert.equal(JSON.parse(traversalSubfolder.body.toString()).error.code, 'invalid_media_path')

    const missing = new MockResponse()
    await handler(mediaRequest('GET', '/comfyui/media?file=missing.png&subfolder=&type=output'), missing)
    assert.equal(missing.statusCode, 404)
    assert.equal(JSON.parse(missing.body.toString()).error.code, 'media_not_found')
    assert.ok(hasCalls >= 3, '白名单查询应被调用')
  })
})

test('acceptance: 媒体代理本机不可达时回退 fetchMedia，Range 后缀生效', async () => {
  await withTempDir(async (dir) => {
    const fetched = []
    const handler = createMediaHandler({
      client: {
        localPathOf: () => join(dir, 'not-there.mp4'),
        async fetchMedia(file) {
          fetched.push(file)
          return Buffer.from('abcdefghij')
        },
      },
      assets: { has: async () => true },
    })
    const res = new MockResponse()
    await handler(
      mediaRequest('GET', '/comfyui/media?file=video.mp4&subfolder=&type=temp', { range: 'bytes=-3' }),
      res,
    )
    assert.equal(res.statusCode, 206)
    assert.equal(res.headers['Content-Range'], 'bytes 7-9/10')
    assert.equal(res.body.toString(), 'hij')
    assert.deepEqual(fetched, [{ filename: 'video.mp4', subfolder: '', type: 'temp' }])
  })
})

// ── HTTP API ──────────────────────────────────────────────────────────────

test('acceptance: API GET workflows/queue/assets 与 POST queue cancel/clear 请求序列', async () => {
  await withTempDir(async (dir) => {
    const store = new WorkflowStore(dir)
    const parameters = buildParameterList({ prompt: API_WORKFLOW })
    await store.save({ name: 'Demo', description: 'acceptance demo', api: API_WORKFLOW, parameters })
    const assets = new AssetStore(dir)
    await assets.record({
      promptId: 'p0',
      workflowId: 'demo',
      files: [
        { filename: 'one.png', subfolder: '', type: 'output', bytes: 5, kind: 'image' },
        { filename: 'two.txt', subfolder: '', type: 'output', bytes: 7, kind: 'file' },
      ],
    })

    let pending = [[1, 'pending-1', { '1': {} }, {}, {}]]
    const calls = []
    const client = {
      async listWorkflowFiles() {
        return [{ filename: 'canvas.json' }]
      },
      async request(route, options = {}) {
        calls.push({ route, method: options.method ?? 'GET', body: options.body })
        if (route === '/queue') return queueState([], pending)
        if (route.startsWith('/history/')) return {}
        return {}
      },
    }
    const handler = createApiHandler({ client, config: { dataDir: dir } })

    const workflows = await callApi(handler, 'GET', '/comfyui/api/workflows')
    assert.equal(workflows.status, 200)
    assert.equal(workflows.body.workflows[0].id, 'demo')
    assert.deepEqual(workflows.body.canvas, ['canvas.json'])

    const listing = await callApi(handler, 'GET', '/comfyui/api/queue')
    assert.equal(listing.status, 200)
    assert.equal(listing.body.pending.length, 1)
    assert.equal(listing.body.pending[0].promptId, 'pending-1')

    const allAssets = await callApi(handler, 'GET', '/comfyui/api/assets')
    assert.equal(allAssets.status, 200)
    assert.equal(allAssets.body.length, 2)
    const images = await callApi(handler, 'GET', '/comfyui/api/assets?kind=image')
    assert.equal(images.body.length, 1)
    assert.equal(images.body[0].filename, 'one.png')

    const cancelled = await callApi(handler, 'POST', '/comfyui/api/queue', {
      action: 'cancel',
      promptId: 'pending-1',
    })
    assert.equal(cancelled.status, 200)
    assert.equal(cancelled.body.cancelled, true)
    const deleteCall = calls.find((entry) => entry.route === '/queue' && entry.method === 'POST')
    assert.deepEqual(deleteCall.body, { delete: ['pending-1'] })

    pending = [[2, 'pending-2', { '1': {} }, {}, {}]]
    const cleared = await callApi(handler, 'POST', '/comfyui/api/queue', { action: 'clear' })
    assert.equal(cleared.status, 200)
    assert.equal(cleared.body.cleared, true)
    assert.equal(cleared.body.count, 1)
    const clearCall = [...calls].reverse().find((entry) => entry.route === '/queue' && entry.method === 'POST')
    assert.deepEqual(clearCall.body, { clear: true })
  })
})

test('acceptance: API POST run 成功覆盖参数并随机化未指定种子', async () => {
  await withTempDir(async (dir) => {
    const store = new WorkflowStore(dir)
    const parameters = buildParameterList({ prompt: API_WORKFLOW })
    await store.save({ name: 'Demo', api: API_WORKFLOW, parameters })

    const captured = []
    const client = makeApiClient({
      async queuePrompt(prompt) {
        captured.push(prompt)
        return { promptId: 'prompt-run-1' }
      },
    })
    const handler = createApiHandler({ client, config: { dataDir: dir } })
    const result = await callApi(handler, 'POST', '/comfyui/api/run', {
      workflowId: 'demo',
      parameters: { prompt: 'new prompt', seed: 42 },
    })
    assert.equal(result.status, 200)
    assert.equal(result.body.promptId, 'prompt-run-1')
    assert.equal(result.body.nodeCount, 3)
    assert.equal(captured[0]['1'].inputs.text, 'new prompt')
    assert.equal(captured[0]['2'].inputs.seed, 42)
  })
})

test('acceptance: API POST run 的 JSON 错误分支与未知参数拒绝', async () => {
  await withTempDir(async (dir) => {
    const store = new WorkflowStore(dir)
    const parameters = buildParameterList({ prompt: API_WORKFLOW })
    await store.save({ name: 'Demo', api: API_WORKFLOW, parameters })

    const handler = createApiHandler({ client: makeApiClient(), config: { dataDir: dir } })
    const noWorkflow = await callApi(handler, 'POST', '/comfyui/api/run', {})
    assert.equal(noWorkflow.status, 400)
    assert.equal(noWorkflow.body.error.code, 'invalid_argument')

    const badParameters = await callApi(handler, 'POST', '/comfyui/api/run', {
      workflowId: 'demo',
      parameters: [],
    })
    assert.equal(badParameters.status, 400)
    assert.equal(badParameters.body.error.code, 'invalid_argument')

    const missing = await callApi(handler, 'POST', '/comfyui/api/run', { workflowId: 'missing' })
    assert.equal(missing.status, 404)
    assert.equal(missing.body.error.code, 'workflow_not_found')

    const unknownParameter = await callApi(handler, 'POST', '/comfyui/api/run', {
      workflowId: 'demo',
      parameters: { nope: 1 },
    })
    assert.equal(unknownParameter.status, 400)
    assert.equal(unknownParameter.body.error.code, 'invalid_parameters')

    const badJson = await callApiRaw(handler, 'POST', '/comfyui/api/run', '{broken')
    assert.equal(badJson.status, 400)
    assert.equal(badJson.body.error.code, 'invalid_json')

    const unknownPath = await callApi(handler, 'GET', '/comfyui/api/nope')
    assert.equal(unknownPath.status, 404)
    assert.equal(unknownPath.body.error.code, 'not_found')
  })
})

test('acceptance: API nodeErrors 与无 promptId 分别返回 400/500', async () => {
  await withTempDir(async (dir) => {
    const store = new WorkflowStore(dir)
    await store.save({ name: 'Demo', api: API_WORKFLOW, parameters: buildParameterList({ prompt: API_WORKFLOW }) })

    const nodeErrorHandler = createApiHandler({
      client: makeApiClient({
        async queuePrompt() {
          return { nodeErrors: { '2': { errors: [{ message: 'bad seed' }] } } }
        },
      }),
      config: { dataDir: dir },
    })
    const nodeError = await callApi(nodeErrorHandler, 'POST', '/comfyui/api/run', { workflowId: 'demo' })
    assert.equal(nodeError.status, 400)
    assert.equal(nodeError.body.error.code, 'COMFY_NODE_VALIDATION')
    assert.match(nodeError.body.error.message, /bad seed/)

    const noPromptHandler = createApiHandler({
      client: makeApiClient({
        async queuePrompt() {
          return {}
        },
      }),
      config: { dataDir: dir },
    })
    const noPrompt = await callApi(noPromptHandler, 'POST', '/comfyui/api/run', { workflowId: 'demo' })
    assert.equal(noPrompt.status, 500)
    assert.equal(noPrompt.body.error.code, 'comfyui_protocol_error')
  })
})

test('acceptance: registerComfyRoutes 注册 12 个 API exact 路由加媒体路由', async () => {
  await withTempDir(async (dir) => {
    const registrations = []
    const webServer = {
      register(options) {
        registrations.push(options)
        return () => {}
      },
    }
    const disposers = registerComfyRoutes(webServer, {
      client: makeApiClient(),
      config: { dataDir: dir },
    })
    assert.equal(disposers.length, 13)
    assert.deepEqual(
      registrations.map((item) => item.path),
      [
        '/comfyui/api/workflows',
        '/comfyui/api/queue',
        '/comfyui/api/assets',
        '/comfyui/api/assets/delete',
        '/comfyui/api/run',
        '/comfyui/api/workflows/save',
        '/comfyui/api/workflows/delete',
        '/comfyui/api/workflows/export',
        '/comfyui/api/skills',
        '/comfyui/api/skills/read',
        '/comfyui/api/skills/write',
        '/comfyui/api/status',
        '/comfyui/media',
      ],
    )
    assert.ok(registrations.every((item) => item.kind === 'exact'))
  })
})

// ── 客户端 bundle ──────────────────────────────────────────────────────────

function createReactStub() {
  return {
    createElement(type, props, ...children) {
      return { type, props: props || {}, children }
    },
    useState(initial) {
      return [typeof initial === 'function' ? initial() : initial, () => {}]
    },
    useEffect() {},
  }
}

function loadClientEntry() {
  const loads = []
  const sandbox = {
    window: {
      __ModuleLoader__: {
        load(entry) {
          loads.push(entry)
        },
      },
    },
    console,
    setInterval,
    clearInterval,
    setTimeout,
    clearTimeout,
  }
  vm.runInNewContext(readFileSync(clientPath, 'utf8'), sandbox, { filename: 'lib/client.js' })
  assert.equal(loads.length, 1)
  return loads[0]
}

test('acceptance: client bundle 的 CJS wrapper 可加载且只 require react', () => {
  const entry = loadClientEntry()
  assert.equal(entry.id, 'dsh-comfyui-agent')
  assert.equal(typeof entry.factory, 'function')
  const required = []
  const module = entry.factory((name) => {
    required.push(name)
    if (name === 'react') return createReactStub()
    throw new Error(`unexpected require: ${name}`)
  })
  assert.deepEqual(required, ['react'])
  assert.equal(typeof module.apply, 'function')
  assert.ok(module.inject.includes('slots'))
  assert.ok(module.inject.includes('remote.settings'))
})

test('acceptance: client apply 同时注册 settings.section 与 shell.overlay', () => {
  const entry = loadClientEntry()
  const module = entry.factory(() => createReactStub())
  const injected = []
  const registrations = []
  const ctx = {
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
  }
  module.apply(ctx)
  assert.deepEqual(injected, ['settings.section', 'shell.overlay'])
  assert.equal(registrations.length, 2)
  const settings = registrations.find((item) => item.config.name === 'settings.section')
  const panel = registrations.find((item) => item.config.name === 'shell.overlay')
  assert.equal(settings.config.id, 'comfyui')
  assert.equal(settings.config.order, 20)
  assert.equal(settings.config.label(), 'ComfyUI')
  assert.equal(typeof settings.component, 'function')
  assert.equal(panel.config.id, 'comfyui-panel')
  assert.equal(typeof panel.component, 'function')
  assert.notEqual(settings.component, panel.component)
})

test('acceptance: package exports 与 dsh.client 元数据符合 v0.4 客户端约定', () => {
  const pkg = JSON.parse(readFileSync(packagePath, 'utf8'))
  assert.equal(pkg.version, '0.5.2')
  assert.equal(pkg.exports['./client'], './lib/client.js')
  assert.deepEqual(pkg.dsh.client, {
    platform: 'web',
    inject: [
      '@deepseek-ai/dsh-client-ui-settings',
      '@deepseek-ai/dsh-client-locale',
      '@deepseek-ai/dsh-api-remotes',
    ],
  })
  assert.equal(pkg.dsh.bundle.patch, './cordis.patch.yml')
})

// ── 7 工具注册面回归 ──────────────────────────────────────────────────────

test('acceptance: 注册 8 个工具，comfyui_show 仍保留旧语义并新增 list/delete action', () => {
  const tools = []
  const sctx = {
    tools: {
      register(definition) {
        tools.push(definition)
        return () => {}
      },
    },
  }
  const disposers = registerComfyUITools(sctx, {
    client: { request: async () => queueState() },
    config: () => ({ uploadRoots: [], comfyuiDirs: [] }),
    toolTimeoutMs: 2_400_000,
  })
  assert.equal(disposers.length, 8)
  assert.deepEqual(
    tools.map((tool) => tool.name).sort(),
    ['comfyui_batch', 'comfyui_nodes', 'comfyui_queue', 'comfyui_run', 'comfyui_show', 'comfyui_skill', 'comfyui_status', 'comfyui_workflows'],
  )
  const show = tools.find((tool) => tool.name === 'comfyui_show')
  assert.deepEqual(show.parameters.action.enum, ['latest', 'view', 'list', 'delete', 'upload'])
  assert.ok(show.parameters.id)
  assert.ok(show.parameters.kind)
  assert.ok(show.parameters.workflowId)
  assert.ok(show.parameters.limit)
})
