/**
 * 面板 HTTP API 测试：workflows/queue/assets/run 路由与错误响应。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Writable } from 'node:stream'
import { AssetStore } from '../lib/assets.js'
import { buildParameterList } from '../lib/params.js'
import { WorkflowStore } from '../lib/store.js'
import { createApiHandler, registerComfyRoutes } from '../lib/api.js'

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

function request(method, url, body, headers = {}) {
  const chunks = body === undefined ? [] : [Buffer.from(JSON.stringify(body))]
  return {
    method,
    url,
    headers: { 'content-type': 'application/json', ...headers },
    async *[Symbol.asyncIterator]() {
      for (const chunk of chunks) yield chunk
    },
  }
}

async function call(handler, method, url, body, headers) {
  const res = new MockResponse()
  await handler(request(method, url, body, headers), res)
  return {
    status: res.statusCode,
    json: res.body.length === 0 ? undefined : JSON.parse(res.body.toString()),
  }
}

const API_WORKFLOW = {
  1: { class_type: 'CLIPTextEncode', inputs: { text: 'old prompt' } },
  2: { class_type: 'KSampler', inputs: { seed: 1, steps: 20, cfg: 7 } },
  3: { class_type: 'SaveImage', inputs: { filename_prefix: 'test' } },
}

async function withRuntime(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-comfyui-api-'))
  const state = { lastPrompt: undefined }
  const queueCalls = []
  const client = {
    base: 'http://127.0.0.1:8188',
    async ping() {
      return { ok: true, version: '0.4.0' }
    },
    async listWorkflowFiles() {
      return [{ filename: 'canvas.json' }]
    },
    async objectInfo() {
      return {}
    },
    async queuePrompt(prompt) {
      state.lastPrompt = prompt
      return { promptId: 'prompt-api-1' }
    },
    async request(route, options = {}) {
      queueCalls.push({ route, method: options.method ?? 'GET', body: options.body })
      return { queue_running: [], queue_pending: [] }
    },
  }
  try {
    const store = new WorkflowStore(dir)
    const parameters = buildParameterList({ prompt: API_WORKFLOW })
    await store.save({ name: 'Demo', api: API_WORKFLOW, parameters })
    return await fn({ dir, client, state, queueCalls, store })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

test('GET workflows 返回库条目与画布文件名', async () => {
  await withRuntime(async ({ dir, client }) => {
    const handler = createApiHandler({ client, config: { dataDir: dir } })
    const result = await call(handler, 'GET', '/comfyui/api/workflows')
    assert.equal(result.status, 200)
    assert.equal(result.json.workflows[0].id, 'demo')
    assert.deepEqual(result.json.canvas, ['canvas.json'])
  })
})

test('API 的 Store 随 dataDir 热切换', async () => {
  const first = await mkdtemp(join(tmpdir(), 'dsh-comfyui-api-a-'))
  const second = await mkdtemp(join(tmpdir(), 'dsh-comfyui-api-b-'))
  let dir = first
  try {
    const client = { base: 'http://127.0.0.1:8188', async listWorkflowFiles() { return [] } }
    const handler = createApiHandler({ client, config: () => ({ dataDir: dir }) })

    const savedFirst = await call(handler, 'POST', '/comfyui/api/workflows/save', { name: 'First', workflow: API_WORKFLOW })
    assert.equal(savedFirst.status, 200)
    assert.equal((await call(handler, 'GET', '/comfyui/api/workflows')).json.workflows[0].name, 'First')

    dir = second
    assert.deepEqual((await call(handler, 'GET', '/comfyui/api/workflows')).json.workflows, [])
    await call(handler, 'POST', '/comfyui/api/workflows/save', { name: 'Second', workflow: API_WORKFLOW })
    assert.equal((await call(handler, 'GET', '/comfyui/api/workflows')).json.workflows[0].name, 'Second')

    dir = first
    assert.equal((await call(handler, 'GET', '/comfyui/api/workflows')).json.workflows[0].name, 'First')
  } finally {
    await rm(first, { recursive: true, force: true })
    await rm(second, { recursive: true, force: true })
  }
})

test('GET queue 与 POST queue clear 请求序列正确', async () => {
  await withRuntime(async ({ dir, client, queueCalls }) => {
    const handler = createApiHandler({ client, config: { dataDir: dir } })
    const listing = await call(handler, 'GET', '/comfyui/api/queue')
    assert.equal(listing.status, 200)
    assert.deepEqual(listing.json, { running: [], pending: [] })

    const cleared = await call(handler, 'POST', '/comfyui/api/queue', { action: 'clear' })
    assert.equal(cleared.status, 200)
    assert.equal(cleared.json.cleared, true)
    assert.equal(cleared.json.count, 0)
    const post = queueCalls.find((entry) => entry.route === '/queue' && entry.method === 'POST')
    assert.deepEqual(post.body, { clear: true })
  })
})

test('API 按 instance 选择客户端，并返回实例列表、队列进度与状态地址', async () => {
  await withRuntime(async ({ dir, client, state }) => {
    const remoteState = { prompt: undefined }
    let remoteInterrupt
    let objectInfoCalls = 0
    const progress = {
      ensured: false,
      ensureConnected() { this.ensured = true },
      snapshot(promptId) {
        if (promptId !== 'remote-run') return undefined
        return { connected: true, promptId, status: 'running', percent: 37, value: 37, max: 100, node: '5' }
      },
    }
    const remote = {
      base: 'https://remote.example',
      async ping() { return { ok: true, version: 'remote-1' } },
      async listWorkflowFiles() { return [{ filename: 'remote-canvas.json' }] },
      async objectInfo() {
        objectInfoCalls += 1
        return {}
      },
      async queuePrompt(prompt) {
        remoteState.prompt = prompt
        return { promptId: 'remote-prompt-1' }
      },
      async request(route, options = {}) {
        if (route === '/queue' && options.method !== 'POST') {
          return { queue_running: [[1, 'remote-run', { '1': {}, '2': {} }, {}, {}]], queue_pending: [] }
        }
        if (route === '/queue' && options.method === 'POST') return undefined
        if (route === '/interrupt') {
          remoteInterrupt = options.body
          return undefined
        }
        throw new Error(`未知路由 ${route}`)
      },
    }
    const handler = createApiHandler({
      client,
      config: { dataDir: dir, baseUrl: client.base },
      getClient(id) {
        if (id === 'default') return client
        if (id === 'remote') return remote
        throw new Error(`未知实例 ${id}`)
      },
      listInstances() {
        return [
          { id: 'default', name: '默认实例', baseUrl: client.base, default: true },
          { id: 'remote', name: '远程', baseUrl: remote.base, remote: true, allowRemote: true, hasApiKey: true },
        ]
      },
      getProgress(id) {
        return id === 'remote' ? progress : undefined
      },
    })

    const workflows = await call(handler, 'GET', '/comfyui/api/workflows?instance=remote')
    assert.equal(workflows.status, 200)
    assert.equal(workflows.json.instance, 'remote')
    assert.deepEqual(workflows.json.canvas, ['remote-canvas.json'])

    const queue = await call(handler, 'GET', '/comfyui/api/queue?instance=remote')
    assert.equal(queue.status, 200)
    assert.equal(queue.json.running[0].progress.percent, 37)
    assert.equal(progress.ensured, true)

    const cancelled = await call(handler, 'POST', '/comfyui/api/queue', {
      instance: 'remote',
      action: 'cancel',
      promptId: 'remote-run',
    })
    assert.equal(cancelled.status, 200)
    assert.deepEqual(remoteInterrupt, { prompt_id: 'remote-run' })

    const run = await call(handler, 'POST', '/comfyui/api/run', {
      instance: 'remote',
      workflowId: 'demo',
      parameters: { prompt: 'remote prompt', seed: 7 },
    })
    assert.equal(run.status, 200)
    assert.equal(run.json.instance, 'remote')
    assert.equal(run.json.promptId, 'remote-prompt-1')
    assert.equal(remoteState.prompt['1'].inputs.text, 'remote prompt')
    assert.equal(state.lastPrompt, undefined)

    const saved = await call(handler, 'POST', '/comfyui/api/workflows/save', {
      instance: 'remote',
      name: 'Remote Saved',
      workflow: API_WORKFLOW,
    })
    assert.equal(saved.status, 200)
    assert.equal(saved.json.instance, 'remote')
    assert.equal(objectInfoCalls, 1)

    const status = await call(handler, 'GET', '/comfyui/api/status?instance=remote')
    assert.equal(status.status, 200)
    assert.equal(status.json.instance, 'remote')
    assert.equal(status.json.baseUrl, 'https://remote.example')
    assert.equal(status.json.version, 'remote-1')
    assert.equal(status.json.instances.length, 2)
    assert.equal(status.json.instances[1].id, 'remote')
    assert.equal(status.json.instances[1].hasApiKey, true)

    const unknown = await call(handler, 'GET', '/comfyui/api/workflows?instance=nope')
    assert.equal(unknown.status, 400)
    assert.equal(unknown.json.error.code, 'unknown_instance')
  })
})

test('状态修改接口拒绝 text/plain 与跨站 Origin', async () => {
  await withRuntime(async ({ dir, client }) => {
    const handler = createApiHandler({ client, config: { dataDir: dir } })

    const textPlain = await call(handler, 'POST', '/comfyui/api/queue', { action: 'clear' }, { 'content-type': 'text/plain' })
    assert.equal(textPlain.status, 415)
    assert.equal(textPlain.json.error.code, 'unsupported_media_type')

    const crossSite = await call(
      handler,
      'POST',
      '/comfyui/api/queue',
      { action: 'clear' },
      { host: 'localhost:3000', origin: 'https://evil.example' },
    )
    assert.equal(crossSite.status, 403)
    assert.equal(crossSite.json.error.code, 'cross_origin_rejected')

    const sameSite = await call(
      handler,
      'POST',
      '/comfyui/api/queue',
      { action: 'clear' },
      { host: 'localhost:3000', origin: 'http://localhost:3000' },
    )
    assert.equal(sameSite.status, 200)
  })
})

test('GET assets 读取资产索引并支持过滤', async () => {
  await withRuntime(async ({ dir, client }) => {
    const store = new AssetStore(dir)
    await store.record({
      promptId: 'p',
      files: [
        { filename: 'a.png', subfolder: '', type: 'output', bytes: 3, kind: 'image' },
        { filename: 'b.txt', subfolder: '', type: 'output', bytes: 5, kind: 'file' },
      ],
    })
    await store.record({
      instance: 'remote-1',
      promptId: 'p2',
      files: [{ filename: 'remote.png', subfolder: '', type: 'output', bytes: 3, kind: 'image' }],
    })
    const handler = createApiHandler({ client, config: { dataDir: dir } })
    const all = await call(handler, 'GET', '/comfyui/api/assets')
    assert.equal(all.status, 200)
    assert.equal(all.json.length, 2)
    assert.ok(all.json.every((asset) => asset.instance === 'default'))
    const image = await call(handler, 'GET', '/comfyui/api/assets?kind=image')
    assert.equal(image.json.length, 1)
    assert.equal(image.json[0].filename, 'a.png')
    const remote = await call(handler, 'GET', '/comfyui/api/assets?instance=remote-1')
    assert.equal(remote.json.length, 1)
    assert.equal(remote.json[0].filename, 'remote.png')
  })
})

test('POST assets/delete 从索引移除资产', async () => {
  await withRuntime(async ({ dir, client }) => {
    const store = new AssetStore(dir)
    const record = await store.record({
      promptId: 'p',
      files: [{ filename: 'gone.png', subfolder: '', type: 'output', bytes: 3, kind: 'image' }],
    })
    const id = record[0].id
    const handler = createApiHandler({ client, config: { dataDir: dir } })
    const deleted = await call(handler, 'POST', '/comfyui/api/assets/delete', { id })
    assert.equal(deleted.status, 200)
    assert.equal(deleted.json.deleted, true)
    assert.equal((await store.list()).length, 0)
    const missing = await call(handler, 'POST', '/comfyui/api/assets/delete', { id })
    assert.equal(missing.status, 404)
    assert.equal(missing.json.error.code, 'asset_not_found')
  })
})

test('POST run 按 workflowId+parameters 提交并随机化未指定种子', async () => {
  await withRuntime(async ({ dir, client, state }) => {
    const handler = createApiHandler({ client, config: { dataDir: dir } })
    const result = await call(handler, 'POST', '/comfyui/api/run', {
      workflowId: 'demo',
      parameters: { prompt: 'new prompt', seed: 42 },
    })
    assert.equal(result.status, 200)
    assert.equal(result.json.promptId, 'prompt-api-1')
    assert.equal(result.json.nodeCount, 3)
    assert.equal(state.lastPrompt['1'].inputs.text, 'new prompt')
    assert.equal(state.lastPrompt['2'].inputs.seed, 42)
  })
})

test('API 错误统一返回 JSON error，并支持未知工作流 404', async () => {
  await withRuntime(async ({ dir, client }) => {
    const handler = createApiHandler({ client, config: { dataDir: dir } })
    const missing = await call(handler, 'POST', '/comfyui/api/run', { workflowId: 'missing' })
    assert.equal(missing.status, 404)
    assert.equal(missing.json.error.code, 'workflow_not_found')

    const unknown = await call(handler, 'GET', '/comfyui/api/nope')
    assert.equal(unknown.status, 404)
    assert.equal(unknown.json.error.code, 'not_found')

    const badJson = await call(handler, 'POST', '/comfyui/api/queue', undefined)
    assert.equal(badJson.status, 400)
    assert.equal(badJson.json.error.code, 'invalid_argument')
  })
})

test('POST workflows/save 保存 API prompt 并自动判定格式', async () => {
  await withRuntime(async ({ dir, client }) => {
    const handler = createApiHandler({ client, config: { dataDir: dir } })
    const saved = await call(handler, 'POST', '/comfyui/api/workflows/save', {
      name: 'Panel Save',
      description: 'from panel',
      tags: ['ui', 'demo'],
      workflow: API_WORKFLOW,
    })
    assert.equal(saved.status, 200)
    assert.equal(saved.json.name, 'Panel Save')
    assert.equal(saved.json.format, 'api')
    assert.deepEqual(saved.json.api, API_WORKFLOW)
    assert.deepEqual(saved.json.tags, ['ui', 'demo'])

    const listed = await call(handler, 'GET', '/comfyui/api/workflows')
    assert.ok(listed.json.workflows.some((item) => item.id === saved.json.id))
  })
})

test('POST workflows/save 保存画布 graph 自动判定 canvas', async () => {
  await withRuntime(async ({ dir, client }) => {
    const handler = createApiHandler({ client, config: { dataDir: dir } })
    const saved = await call(handler, 'POST', '/comfyui/api/workflows/save', {
      name: 'Panel Canvas',
      workflow: { nodes: [], links: [] },
    })
    assert.equal(saved.status, 200)
    assert.equal(saved.json.format, 'canvas')
    assert.deepEqual(saved.json.graph, { nodes: [], links: [] })
  })
})

test('POST workflows/delete 与 GET workflows/export 往返', async () => {
  await withRuntime(async ({ dir, client }) => {
    const handler = createApiHandler({ client, config: { dataDir: dir } })
    const exported = await call(handler, 'GET', '/comfyui/api/workflows/export?id=demo')
    assert.equal(exported.status, 200)
    assert.equal(exported.json.id, 'demo')
    assert.deepEqual(exported.json.api, API_WORKFLOW)
    assert.equal(exported.json.skill, null)

    const deleted = await call(handler, 'POST', '/comfyui/api/workflows/delete', { id: 'demo' })
    assert.equal(deleted.status, 200)
    assert.equal(deleted.json.deleted, true)
    const missing = await call(handler, 'GET', '/comfyui/api/workflows/export?id=demo')
    assert.equal(missing.status, 404)
    assert.equal(missing.json.error.code, 'workflow_not_found')
  })
})

test('GET skills 列出技能包，POST skills/write 与 GET skills/read 往返', async () => {
  await withRuntime(async ({ dir, client }) => {
    const handler = createApiHandler({ client, config: { dataDir: dir } })
    const created = await call(handler, 'POST', '/comfyui/api/skills/write', {
      workflowId: 'demo',
      path: 'SKILL.md',
      content: '# Demo\n\n参数说明\n',
    })
    assert.equal(created.status, 200)
    assert.equal(created.json.path, 'SKILL.md')
    assert.ok(created.json.bytes > 0)

    const list = await call(handler, 'GET', '/comfyui/api/skills')
    assert.equal(list.status, 200)
    assert.ok(Array.isArray(list.json))
    assert.ok(list.json.some((item) => item.workflowId === 'demo'))

    const read = await call(handler, 'GET', '/comfyui/api/skills/read?workflowId=demo&path=SKILL.md')
    assert.equal(read.status, 200)
    assert.equal(read.json.path, 'SKILL.md')
    assert.match(read.json.content, /参数说明/)

    const appended = await call(handler, 'POST', '/comfyui/api/skills/write', {
      workflowId: 'demo',
      path: 'SKILL.md',
      content: '追加内容\n',
      append: true,
    })
    assert.equal(appended.status, 200)
    const read2 = await call(handler, 'GET', '/comfyui/api/skills/read?workflowId=demo&path=SKILL.md')
    assert.match(read2.json.content, /追加内容/)
  })
})

test('GET status 汇总连接、队列、资产与工作流计数', async () => {
  await withRuntime(async ({ dir, client }) => {
    await new AssetStore(dir).record({
      promptId: 'status-p',
      files: [{ filename: 'one.png', subfolder: '', type: 'output', bytes: 3, kind: 'image' }],
    })
    const handler = createApiHandler({ client, config: { dataDir: dir, baseUrl: 'http://127.0.0.1:8188' } })
    const status = await call(handler, 'GET', '/comfyui/api/status')
    assert.equal(status.status, 200)
    assert.equal(status.json.connected, true)
    assert.equal(status.json.version, '0.4.0')
    assert.equal(status.json.baseUrl, 'http://127.0.0.1:8188')
    assert.equal(status.json.instances[0].id, 'default')
    assert.equal(status.json.instances[0].default, true)
    assert.equal(status.json.queueRunning, 0)
    assert.equal(status.json.queuePending, 0)
    assert.equal(status.json.assets, 1)
    assert.equal(status.json.workflows, 1)
  })
})

test('技能接口拒绝路径穿越并保持 JSON 错误', async () => {
  await withRuntime(async ({ dir, client }) => {
    const handler = createApiHandler({ client, config: { dataDir: dir } })
    const traversal = await call(handler, 'GET', '/comfyui/api/skills/read?workflowId=demo&path=../secret.txt')
    assert.equal(traversal.status, 400)
    assert.equal(traversal.json.error.code, 'skill_file_invalid')
  })
})

test('registerComfyRoutes 注册全部 API exact 路由与媒体路由', () => {
  const registrations = []
  const webServer = {
    register(options) {
      registrations.push(options)
      return () => {}
    },
  }
  const disposers = registerComfyRoutes(webServer, {
    client: { request: async () => ({ queue_running: [], queue_pending: [] }) },
    config: () => ({ dataDir: 'C:/tmp/dsh-comfyui-api-test' }),
  })
  assert.equal(disposers.length, 13)
  assert.deepEqual(
    registrations.slice(0, 12).map((item) => item.path),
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
    ],
  )
  assert.equal(registrations[12].path, '/comfyui/media')
  assert.ok(registrations.every((item) => item.kind === 'exact'))
})

test('registerComfyRoutes 的媒体代理按 instance 选择客户端', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-comfyui-api-media-'))
  try {
    await new AssetStore(dir).record({
      instance: 'remote-1',
      promptId: 'p',
      files: [{ filename: 'clip.mp4', subfolder: '', type: 'output', bytes: 5, kind: 'video' }],
    })
    const selected = []
    const registrations = []
    const remote = {
      localPathOf() { return '' },
      async streamMedia() {
        return new Response('video', { status: 200, headers: { 'content-length': '5' } })
      },
    }
    const disposers = registerComfyRoutes({
      register(options) {
        registrations.push(options)
        return () => {}
      },
    }, {
      client: { localPathOf() { return '' }, streamMedia: async () => { throw new Error('不应使用默认实例') } },
      config: () => ({ dataDir: dir }),
      getClient(instance) {
        selected.push(instance)
        if (instance !== 'remote-1') throw new Error(`未知实例：${instance}`)
        return remote
      },
    })
    const media = registrations.find((item) => item.path === '/comfyui/media')
    const res = new MockResponse()
    await media.handler(
      request('GET', '/comfyui/media?file=clip.mp4&type=output&instance=remote-1'),
      res,
    )
    assert.equal(res.statusCode, 200)
    assert.equal(res.body.toString(), 'video')
    assert.deepEqual(selected, ['remote-1'])
    for (const dispose of disposers) dispose()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
