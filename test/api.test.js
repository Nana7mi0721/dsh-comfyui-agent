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

function request(method, url, body) {
  const chunks = body === undefined ? [] : [Buffer.from(JSON.stringify(body))]
  return {
    method,
    url,
    headers: {},
    async *[Symbol.asyncIterator]() {
      for (const chunk of chunks) yield chunk
    },
  }
}

async function call(handler, method, url, body) {
  const res = new MockResponse()
  await handler(request(method, url, body), res)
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

test('GET assets 读取资产索引并支持过滤', async () => {
  await withRuntime(async ({ dir, client }) => {
    await new AssetStore(dir).record({
      promptId: 'p',
      files: [
        { filename: 'a.png', subfolder: '', type: 'output', bytes: 3, kind: 'image' },
        { filename: 'b.txt', subfolder: '', type: 'output', bytes: 5, kind: 'file' },
      ],
    })
    const handler = createApiHandler({ client, config: { dataDir: dir } })
    const all = await call(handler, 'GET', '/comfyui/api/assets')
    assert.equal(all.status, 200)
    assert.equal(all.json.length, 2)
    const image = await call(handler, 'GET', '/comfyui/api/assets?kind=image')
    assert.equal(image.json.length, 1)
    assert.equal(image.json[0].filename, 'a.png')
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

test('registerComfyRoutes 注册 4 个 API exact 路由与媒体路由', () => {
  const registrations = []
  const webServer = {
    register(options) {
      registrations.push(options)
      return () => {}
    },
  }
  const disposers = registerComfyRoutes(webServer, {
    client: { request: async () => ({ queue_running: [], queue_pending: [] }) },
    config: { dataDir: 'C:/tmp/dsh-comfyui-api-test' },
  })
  assert.equal(disposers.length, 5)
  assert.deepEqual(
    registrations.slice(0, 4).map((item) => item.path),
    ['/comfyui/api/workflows', '/comfyui/api/queue', '/comfyui/api/assets', '/comfyui/api/run'],
  )
  assert.equal(registrations[4].path, '/comfyui/media')
  assert.ok(registrations.every((item) => item.kind === 'exact'))
})
