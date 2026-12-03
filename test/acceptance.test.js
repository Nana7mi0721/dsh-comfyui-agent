/**
 * P0 验收测试（task-8，独立 QA）。
 *
 * 这份测试刻意与仓库里已有的单元测试分开：
 *  - 图形转换用「另一套 mini fixture」验证 R-02~R-05/R-08/R-09 的 6 个修复点；
 *  - HTTP 层用本地 `http.createServer` 而不是 mock fetch，验证真实请求头/请求序列；
 *  - queue 的 POST mock 严格返回真实 ComfyUI 的空 body 200（server.py 的 /queue、/interrupt
 *    成功响应就是空 body），防止只测 `{}` 而漏掉「空响应无法 JSON.parse」这类 P0；
 *  - 工具 schema 按 dsh-tools 的 DSL 约束递归检查（根/items/oneOf 分支不能有 required，
 *    属性级 required 必须是 boolean，object 必须显式 additionalProperties）。
 *
 * 运行：node --test test/acceptance.test.js
 * 不依赖真实 ComfyUI、外部网络或第三方服务。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { registerHooks } from 'node:module'

// tools.js 依赖 @deepseek-ai/dsh-tools；验收测试用内存 stub，避免测试环境依赖宿主。
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@deepseek-ai/dsh-tools') {
      return {
        url: 'data:text/javascript,export function defineTool(options){ return options }',
        shortCircuit: true,
      }
    }
    return nextResolve(specifier, context)
  },
})

const { ComfyClient } = await import('../lib/comfy.js')
const { convertGraphToApi } = await import('../lib/graph.js')
const { registerComfyUITools } = await import('../lib/tools.js')
const { mapComfyError } = await import('../lib/errors.js')
const { Config, normalizeConfig } = await import('../lib/config.js')

// ── 图形 fixture 小工具 ────────────────────────────────────────────────────

/** 构造一个最简单的 object_info 节点定义。 */
const def = (required = {}, optional = {}, outputNode = false) => ({
  input: { required, optional },
  output_node: outputNode,
})

/** 构造一个节点。 */
const node = (id, type, inputs = [], widgetsValues = []) => ({ id, type, inputs, widgets_values: widgetsValues })

/** 构造一个输入槽。 */
const input = (name, type, extra = {}) => ({ name, type, link: null, ...extra })

/** 构造一个 widget 输入槽。 */
const widgetInput = (name, type = 'STRING', extra = {}) => input(name, type, { widget: { name }, ...extra })

/** 构造一张画布。 */
const graph = (nodes, links = [], definitions) => ({ nodes, links, ...(definitions ? { definitions } : {}) })

/** SaveImage 的 object_info（输出节点）。 */
const saveImageInfo = def({ images: ['IMAGE'], filename_prefix: ['STRING', {}] }, {}, true)

// ── HTTP mock 小工具 ───────────────────────────────────────────────────────

/**
 * 起一个记录请求的本地 HTTP mock。handler 决定响应内容。
 * @param {(req: http.IncomingMessage, res: http.ServerResponse, entry: any) => any} handler
 */
async function startHttpMock(handler) {
  const requests = []
  const server = http.createServer((req, res) => {
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', async () => {
      const entry = {
        method: req.method,
        url: req.url,
        headers: req.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      }
      requests.push(entry)
      try {
        await handler(req, res, entry)
      } catch (error) {
        if (!res.headersSent) res.writeHead(500, { 'content-type': 'text/plain' })
        res.end(String(error))
      }
    })
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  return {
    requests,
    port: address.port,
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  }
}

/** 注册 8 个工具并返回 name→definition 的 Map。 */
function collectTools(client, config) {
  const tools = new Map()
  const sctx = {
    tools: {
      register(definition) {
        tools.set(definition.name, definition)
        return () => {}
      },
    },
  }
  const disposers = registerComfyUITools(sctx, {
    client,
    config: typeof config === 'function' ? config : () => config,
    toolTimeoutMs: 2_400_000,
  })
  assert.equal(disposers.length, 8)
  return tools
}

/** 递归断言对象/数组里没有 undefined（dsh-tools 要求 lossless JSON）。 */
function assertNoUndefined(value, path = 'value') {
  if (value === undefined) assert.fail(`${path} 是 undefined`)
  if (Array.isArray(value)) {
    value.forEach((entry, index) => assertNoUndefined(entry, `${path}[${index}]`))
    return
  }
  if (value !== null && typeof value === 'object') {
    for (const [key, entry] of Object.entries(value)) assertNoUndefined(entry, `${path}.${key}`)
  }
}

/**
 * 按 dsh-tools 的 schema DSL 递归检查。
 * - 根节点、items、oneOf 分支不能有 required；
 * - 属性级的 required 必须是 boolean；
 * - object 类型必须显式声明 additionalProperties。
 */
function assertDshSchema(schema, path = 'schema', isProperty = false) {
  assert.equal(typeof schema, 'object', `${path} 必须是对象`)
  assert.notEqual(schema, null, `${path} 不能是 null`)
  assert.equal(Array.isArray(schema), false, `${path} 不能是数组`)
  if (!isProperty) assert.equal(Object.hasOwn(schema, 'required'), false, `${path} 根级不能声明 required`)

  if (Object.hasOwn(schema, 'properties')) {
    assert.equal(typeof schema.properties, 'object', `${path}.properties 必须是对象`)
    for (const [name, property] of Object.entries(schema.properties)) {
      assert.equal(typeof property, 'object', `${path}.properties.${name} 必须是对象`)
      // 可选属性不必写 required；一旦写了必须是 boolean（dsh-tools 用它生父级 required 数组）。
      if (Object.hasOwn(property, 'required')) assert.equal(typeof property.required, 'boolean', `${path}.properties.${name}.required 必须是 boolean`)
      assertDshSchema(property, `${path}.properties.${name}`, true)
    }
  }
  if (schema.type === 'object') {
    assert.equal(typeof schema.additionalProperties, 'boolean', `${path}（object）必须显式声明 additionalProperties`)
  }
  if (Object.hasOwn(schema, 'items')) {
    assert.equal(typeof schema.items, 'object', `${path}.items 必须是对象`)
    assertDshSchema(schema.items, `${path}.items`, false)
  }
  if (Object.hasOwn(schema, 'oneOf')) {
    assert.equal(Array.isArray(schema.oneOf), true, `${path}.oneOf 必须是数组`)
    assert.ok(schema.oneOf.length >= 2, `${path}.oneOf 至少要有两个分支`)
    schema.oneOf.forEach((branch, index) => assertDshSchema(branch, `${path}.oneOf[${index}]`, false))
  }
}

/** 参数表（dsh-tools defineTool 的 parameters）检查。 */
function assertParameterTable(parameters, path = 'parameters') {
  assert.equal(typeof parameters, 'object', `${path} 必须是对象`)
  assert.notEqual(parameters, null, `${path} 不能是 null`)
  assert.equal(Array.isArray(parameters), false, `${path} 不能是数组`)
  assert.equal(Object.hasOwn(parameters, 'required'), false, `${path} 根级不能声明 required`)
  for (const [name, spec] of Object.entries(parameters)) {
    assert.equal(typeof spec, 'object', `${path}.${name} 必须是对象`)
    assert.notEqual(spec, null, `${path}.${name} 不能是 null`)
    if (Object.hasOwn(spec, 'required')) assert.equal(typeof spec.required, 'boolean', `${path}.${name}.required 必须是 boolean`)
    if (spec.type === 'object') assert.equal(typeof spec.additionalProperties, 'boolean', `${path}.${name}（object）必须显式声明 additionalProperties`)
  }
}

/** 用一组最小可用的返回值构造假 ComfyClient，供 schema/无 undefined 检查使用。 */
function makeFakeClient() {
  return {
    workflowsDir: 'C:/fake/workflows',
    outputDir: 'C:/fake/output',
    async ping() {
      return { ok: true, version: '0.3.0' }
    },
    async systemStats() {
      return { system: { comfyui_version: '0.3.0' } }
    },
    async queue() {
      return { queue_running: [], queue_pending: [] }
    },
    async objectInfo() {
      return { SaveImage: saveImageInfo }
    },
    async models() {
      return []
    },
    async listWorkflowFiles() {
      return []
    },
    async readWorkflow() {
      return { graph: graph([node(1, 'SaveImage', [])]), file: 'fake.json' }
    },
    async listOutputs() {
      return []
    },
    async queuePrompt() {
      return { promptId: 'fake-prompt-1', number: 1 }
    },
    async waitForCompletion() {
      return {}
    },
    async collectMedia() {
      return []
    },
    async fetchMedia() {
      return Buffer.from('')
    },
    async uploadImage() {
      return { name: 'fake.png' }
    },
    async assertUploadPath(filePath) {
      return filePath
    },
    async request() {
      return { queue_running: [], queue_pending: [] }
    },
    localPathOf(file) {
      return file.filename
    },
    inputImageExists() {
      return true
    },
  }
}

// ── 1. 动态 combo ──────────────────────────────────────────────────────────

test('验收：COMFY_DYNAMICCOMBO_V3 嵌套 key 扁平化 + 未知 key warning 保留原值', () => {
  const saveVideo = def({
    video: ['VIDEO'],
    filename_prefix: ['STRING', { default: 'video/ComfyUI' }],
    format: ['COMFY_DYNAMICCOMBO_V3', {
      options: [
        { key: 'auto', inputs: { required: {} } },
        {
          key: 'mp4',
          inputs: {
            required: {
              codec: ['COMFY_DYNAMICCOMBO_V3', {
                options: [
                  { key: 'auto', inputs: { required: {} } },
                  {
                    key: 'h264',
                    inputs: {
                      required: {},
                      optional: {
                        encoding: ['COMFY_DYNAMICCOMBO_V3', {
                          options: [
                            { key: 'auto', inputs: { required: {} } },
                            { key: 're-encode', inputs: { required: { crf: ['FLOAT', { default: 18, min: 0, max: 51 }] } } },
                          ],
                        }],
                      },
                    },
                  },
                ],
              }],
            },
          },
        },
      ],
    }],
  }, {
    codec: ['COMFY_DYNAMICCOMBO_V3', { hidden: true, options: [{ key: 'auto', inputs: { required: {} } }] }],
  }, true)

  const result = convertGraphToApi(graph([
    node(1, 'SaveVideo', [input('video', 'VIDEO')], ['video/out', 'mp4', 'h264', 're-encode', 18, 'auto']),
  ]), { objectInfo: { SaveVideo: saveVideo } })

  assert.deepEqual(result.prompt['1'].inputs, {
    filename_prefix: 'video/out',
    format: 'mp4',
    'format.codec': 'h264',
    'format.codec.encoding': 're-encode',
    'format.codec.encoding.crf': 18,
    codec: 'auto',
  })
  assert.deepEqual(result.warnings, [])

  // 未知 key 不能被静默丢；必须 warning 且把原值保留下来，让用户看得见。
  const unknown = convertGraphToApi(graph([
    node(1, 'SaveVideo', [], ['out', 'not-a-real-format']),
  ]), { objectInfo: { SaveVideo: def({ filename_prefix: ['STRING', {}], format: ['COMFY_DYNAMICCOMBO_V3', { options: [{ key: 'mp4', inputs: { required: {} } }] }] }, {}, true) } })

  assert.equal(unknown.prompt['1'].inputs.format, 'not-a-real-format')
  assert.ok(unknown.warnings.some((warning) => /未知/.test(warning)))
})

// ── 2. 子图输入错位 / 嵌套子图 ──────────────────────────────────────────────

test('验收：子图输入按 input.name 找 widget，非 widget 槽在前也不把 widgets_values 下标当槽位下标', () => {
  const sub = {
    id: 'sub-offset',
    name: 'sub-offset',
    inputNode: { id: -10 },
    outputNode: { id: -20 },
    inputs: [
      { id: 'i0', name: 'image', type: 'IMAGE' },
      { id: 'i1', name: 'value', type: 'STRING' },
    ],
    nodes: [
      node(5, 'SaveImage', [
        input('images', 'IMAGE', { link: 600 }),
        input('filename_prefix', 'STRING', { link: 601, widget: { name: 'filename_prefix' } }),
      ]),
    ],
    links: [
      [600, -10, 0, 5, 0, 'IMAGE'],
      [601, -10, 1, 5, 1, 'STRING'],
      [602, 5, 0, -20, 0, 'IMAGE'],
    ],
  }

  const result = convertGraphToApi(graph([
    node(10, 'LoadImage', [widgetInput('image', 'COMBO')], ['a.png']),
    node(1, 'sub-offset', [
      input('image', 'IMAGE', { link: 1 }),
      input('value', 'STRING', { widget: { name: 'value' } }),
    ], [7]),
  ], [[1, 10, 0, 1, 0, 'IMAGE']], { subgraphs: [sub] }), {
    objectInfo: { LoadImage: def({ image: [['a.png'], {}] }), SaveImage: saveImageInfo },
  })

  assert.deepEqual(result.prompt['1:5'].inputs, { images: ['10', 0], filename_prefix: 7 })
  assert.deepEqual(result.warnings, [])
})

test('验收：嵌套子图逐层保留最外层输入映射', () => {
  const inner = {
    id: 'inner',
    name: 'inner',
    inputNode: { id: -10 },
    outputNode: { id: -20 },
    inputs: [{ id: 'i0', name: 'image', type: 'IMAGE' }],
    nodes: [
      node(5, 'SaveImage', [
        input('images', 'IMAGE', { link: 700 }),
        input('filename_prefix', 'STRING', { widget: { name: 'filename_prefix' } }),
      ], ['nested-accept']),
    ],
    links: [
      [700, -10, 0, 5, 0, 'IMAGE'],
      [701, 5, 0, -20, 0, 'IMAGE'],
    ],
  }
  const outer = {
    id: 'outer',
    name: 'outer',
    inputNode: { id: -10 },
    outputNode: { id: -20 },
    inputs: [{ id: 'i0', name: 'image', type: 'IMAGE' }],
    nodes: [node(2, 'inner', [input('image', 'IMAGE', { link: 500 })])],
    links: [
      [500, -10, 0, 2, 0, 'IMAGE'],
      [501, 2, 0, -20, 0, 'IMAGE'],
    ],
  }

  const result = convertGraphToApi(graph([
    node(10, 'LoadImage', [widgetInput('image', 'COMBO')], ['outer.png']),
    node(1, 'outer', [input('image', 'IMAGE', { link: 1 })]),
  ], [[1, 10, 0, 1, 0, 'IMAGE']], { subgraphs: [outer, inner] }), {
    objectInfo: { LoadImage: def({ image: [['a.png'], {}] }), SaveImage: saveImageInfo },
  })

  assert.deepEqual(result.prompt['1:2:5'].inputs, { images: ['10', 0], filename_prefix: 'nested-accept' })
  assert.deepEqual(result.warnings, [])
})

// ── 3. Set/Get 环 ──────────────────────────────────────────────────────────

test('验收：Set/Get 引用成环抛清晰中文 Error，而不是栈溢出 RangeError', () => {
  const objectInfo = {
    SetNode: def({ name: ['STRING', {}], value: ['*', {}] }),
    GetNode: def({ name: ['STRING', {}] }),
    SaveImage: saveImageInfo,
  }
  const canvas = graph([
    node(1, 'SetNode', [widgetInput('name'), input('value', '*', { link: 2 })], ['x']),
    node(2, 'GetNode', [widgetInput('name')], ['x']),
    node(3, 'SaveImage', [input('images', 'IMAGE', { link: 1 })], ['out']),
  ], [
    [1, 2, 0, 3, 0, 'IMAGE'],
    [2, 2, 0, 1, 1, '*'],
  ])

  assert.throws(
    () => convertGraphToApi(canvas, { objectInfo }),
    (error) => {
      assert.notEqual(error.name, 'RangeError')
      assert.match(error.message, /Set\/Get 引用成环/)
      return true
    },
  )
})

// ── 4. control_after_generate 字符串 ───────────────────────────────────────

test('验收：control_after_generate 为 "fixed"/"randomize" 时也生成 synthetic，后续 widget 不错位', () => {
  const fakeSeed = def({ seed: ['INT', { control_after_generate: 'fixed' }], text: ['STRING', {}] }, {}, true)
  const result = convertGraphToApi(graph([
    node(1, 'FakeSeed', [widgetInput('seed', 'INT'), widgetInput('text')], [123, 'fixed', 'hello']),
  ]), { objectInfo: { FakeSeed: fakeSeed } })

  assert.deepEqual(result.prompt['1'].inputs, { seed: 123, text: 'hello' })
  assert.deepEqual(result.warnings, [])
})

// ── 5. LoraManager / rgthree ───────────────────────────────────────────────

test('验收：LoraManager 识别 {__value__:[...]}，text/loras 都不丢', () => {
  const loraManager = def({
    model: ['MODEL'],
    text: ['AUTOCOMPLETE_TEXT_LORAS', {}],
    loras: ['LORAS', {}],
  })
  const result = convertGraphToApi(graph([
    node(1, 'Lora Loader (LoraManager)', [input('model', 'MODEL')], [
      { version: 1, textWidgetName: 'text' },
      'masterpiece, best quality',
      { __value__: [{ lora: 'detail.safetensors', strength: 0.7 }] },
    ]),
    node(2, 'SaveImage', [input('images', 'IMAGE', { link: 1 })], ['out']),
  ], [[1, 1, 0, 2, 0, 'MODEL']]), {
    objectInfo: { 'Lora Loader (LoraManager)': loraManager, SaveImage: saveImageInfo },
  })

  assert.deepEqual(result.prompt['1'].inputs, {
    text: 'masterpiece, best quality',
    loras: [{ lora: 'detail.safetensors', strength: 0.7 }],
  })
  assert.deepEqual(result.warnings, [])
})

test('验收：rgthree Power Lora Loader 的 {lora,strength} 转成 lora_1/2，HeaderWidget 被吃掉', () => {
  const powerLora = def({}, {
    model: ['MODEL'],
    clip: ['CLIP'],
  })
  const result = convertGraphToApi(graph([
    node(1, 'Power Lora Loader (rgthree)', [], [
      { type: 'PowerLoraLoaderHeaderWidget' },
      { on: true, lora: 'a.safetensors', strength: 0.8, strengthTwo: null },
      { on: false, lora: 'b.safetensors', strength: 1, strengthTwo: null },
      {},
    ]),
    node(2, 'SaveImage', [input('images', 'IMAGE', { link: 1 })], ['out']),
  ], [[1, 1, 0, 2, 0, 'MODEL']]), {
    objectInfo: { 'Power Lora Loader (rgthree)': powerLora, SaveImage: saveImageInfo },
  })

  assert.deepEqual(result.prompt['1'].inputs, {
    lora_1: { on: true, lora: 'a.safetensors', strength: 0.8, strengthTwo: null },
    lora_2: { on: false, lora: 'b.safetensors', strength: 1, strengthTwo: null },
  })
  assert.deepEqual(result.warnings, [])
})

// ── 6. 配置单一来源 ────────────────────────────────────────────────────────

test('验收：Config 从 lib/config.js 单一导出，normalizeConfig 保留旧字段兼容', () => {
  assert.equal(typeof Config, 'function')
  const normalized = normalizeConfig({
    comfyuiDir: 'E:\\ComfyUI\\ComfyUI',
    timeoutMs: 5000,
    apiKey: '  secret-key  ',
    uploadRoots: ['E:\\Study\\github program'],
  })
  assert.deepEqual(normalized.comfyuiDirs, ['E:\\ComfyUI\\ComfyUI'])
  assert.equal(normalized.comfyuiDir, 'E:\\ComfyUI\\ComfyUI')
  assert.equal(normalized.requestTimeoutMs, 5000)
  assert.equal(normalized.apiKey, 'secret-key')
  assert.equal(normalized.baseUrl, 'http://127.0.0.1:8188')
  assert.deepEqual(normalized.uploadRoots, ['E:\\Study\\github program'])
})

// ── 7. Authorization 头 ────────────────────────────────────────────────────

test('验收：配置 apiKey 时请求带 Authorization: Bearer，apiKeyHeader:false 时不带，显式头优先', async () => {
  const mock = await startHttpMock((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end('{}')
  })
  try {
    const withKey = new ComfyClient(() => normalizeConfig({ baseUrl: mock.baseUrl, apiKey: 'secret-qa', apiKeyHeader: true, requestTimeoutMs: 5000 }))
    await withKey.request('/system_stats')
    assert.equal(mock.requests[0].headers.authorization, 'Bearer secret-qa')

    mock.requests.length = 0
    const noHeader = new ComfyClient(() => normalizeConfig({ baseUrl: mock.baseUrl, apiKey: 'secret-qa', apiKeyHeader: false, requestTimeoutMs: 5000 }))
    await noHeader.request('/system_stats')
    assert.equal(mock.requests[0].headers.authorization, undefined)

    mock.requests.length = 0
    await withKey.request('/system_stats', { headers: { Authorization: 'Bearer caller-wins' } })
    assert.equal(mock.requests[0].headers.authorization, 'Bearer caller-wins')

    // 错误信息里不能泄露 apiKey。
    const failMock = await startHttpMock((req, res) => {
      res.writeHead(401, { 'content-type': 'text/plain' })
      res.end('bad api key secret-qa')
    })
    try {
      const failing = new ComfyClient(() => normalizeConfig({ baseUrl: failMock.baseUrl, apiKey: 'secret-qa', requestTimeoutMs: 5000 }))
      await assert.rejects(
        () => failing.request('/system_stats'),
        (error) => {
          assert.match(error.message, /REDACTED/)
          assert.doesNotMatch(error.message, /secret-qa/)
          return true
        },
      )
    } finally {
      await failMock.close()
    }
  } finally {
    await mock.close()
  }
})

// ── 8. uploadRoots 拒绝 ────────────────────────────────────────────────────

test('验收：uploadRoots 外文件被拒绝，子目录/根内文件允许；allowUpload=false 一律拒绝', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-qa-upload-'))
  const allowedDir = join(root, 'allowed')
  const outsideDir = join(root, 'outside')
  await mkdir(allowedDir)
  await mkdir(outsideDir)
  const allowedFile = join(allowedDir, 'ok.png')
  const outsideFile = join(outsideDir, 'bad.png')
  await writeFile(allowedFile, Buffer.from('allowed'))
  await writeFile(outsideFile, Buffer.from('outside'))

  try {
    const client = new ComfyClient(() => normalizeConfig({ baseUrl: 'http://127.0.0.1:1', uploadRoots: [allowedDir], allowUpload: true, requestTimeoutMs: 1000 }))
    const resolved = await client.assertUploadPath(allowedFile)
    assert.equal(typeof resolved, 'string')
    await assert.rejects(() => client.assertUploadPath(outsideFile), (error) => /拒绝上传/.test(error.message))
    await assert.rejects(() => client.assertUploadPath(join(allowedDir, '..', 'outside', 'bad.png')), (error) => /拒绝上传/.test(error.message))

    const disabled = new ComfyClient(() => normalizeConfig({ baseUrl: 'http://127.0.0.1:1', uploadRoots: [allowedDir], allowUpload: false, requestTimeoutMs: 1000 }))
    await assert.rejects(() => disabled.assertUploadPath(allowedFile), (error) => /allowUpload|上传/.test(error.message))

    // 工具层也必须走同一套 uploadRoots 校验（不是只有独立 client 方法有效）。
    const tools = collectTools(client, () => normalizeConfig({ baseUrl: 'http://127.0.0.1:1', uploadRoots: [allowedDir], allowUpload: true, requestTimeoutMs: 1000 }))
    await assert.rejects(
      () => tools.get('comfyui_show').execute({ action: 'upload', path: outsideFile }, {}),
      (error) => /拒绝上传/.test(error.message),
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

// ── 9. comfyui_queue 请求序列（真实空 body 200） ───────────────────────────

test('验收：comfyui_queue list/cancel/clear 对真实空 body 200 的请求序列正确', async () => {
  const state = {
    queue_running: [[7, 'run-1', {}, {}, {}]],
    queue_pending: [[8, 'pend-1', {}, {}, {}], [9, 'pend-2', {}, {}, {}]],
  }
  const mock = await startHttpMock((req, res, entry) => {
    if (req.method === 'GET' && req.url === '/queue') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(state))
      return
    }
    if (req.method === 'POST' && req.url === '/queue') {
      const parsed = entry.body === '' ? {} : JSON.parse(entry.body)
      if (Array.isArray(parsed.delete)) state.queue_pending = state.queue_pending.filter((item) => !parsed.delete.includes(item[1]))
      if (parsed.clear === true) state.queue_pending = []
      // 真实 ComfyUI 的 POST /queue 成功时是空 body 200（server.py:1248-1260）。
      res.writeHead(200)
      res.end()
      return
    }
    if (req.method === 'POST' && req.url === '/interrupt') {
      state.queue_running = []
      // 真实 ComfyUI 的 POST /interrupt 成功时也是空 body 200（server.py:1262-1292）。
      res.writeHead(200)
      res.end()
      return
    }
    res.writeHead(404, { 'content-type': 'text/plain' })
    res.end('not found')
  })
  const requests = mock.requests
  try {
    const config = () => normalizeConfig({ baseUrl: mock.baseUrl, requestTimeoutMs: 5000, pollIntervalMs: 20, runTimeoutMs: 5000 })
    const client = new ComfyClient(config)
    const tools = collectTools(client, config)
    const queue = tools.get('comfyui_queue')

    // list：只发 GET /queue，不因为空 body 或 /api 回退而多发请求。
    requests.length = 0
    const listed = await queue.execute({ action: 'list' }, {})
    assert.equal(listed.action, 'list')
    assert.equal(listed.running.length, 1)
    assert.equal(listed.pending.length, 2)
    assert.equal(listed.count, 3)
    assert.deepEqual(requests.map((entry) => `${entry.method} ${entry.url}`), ['GET /queue'])

    // status 等待中：GET /queue，返回 position。
    requests.length = 0
    const status = await queue.execute({ action: 'status', promptId: 'pend-1' }, {})
    assert.equal(status.status, 'pending')
    assert.equal(status.position, 1)
    assert.deepEqual(requests.map((entry) => `${entry.method} ${entry.url}`), ['GET /queue'])

    // cancel 等待中：GET /queue 定位 → POST /queue {delete:[id]}（空 200 不能报错）。
    requests.length = 0
    const cancelledPending = await queue.execute({ action: 'cancel', promptId: 'pend-1' }, {})
    assert.equal(cancelledPending.status, 'pending')
    assert.equal(cancelledPending.cancelled, true)
    assert.deepEqual(requests.map((entry) => `${entry.method} ${entry.url}`), ['GET /queue', 'POST /queue'])
    assert.deepEqual(JSON.parse(requests[1].body), { delete: ['pend-1'] })

    // cancel 运行中：GET /queue 定位 → POST /interrupt {prompt_id}（空 200 不能报错）。
    requests.length = 0
    const cancelledRunning = await queue.execute({ action: 'cancel', promptId: 'run-1' }, {})
    assert.equal(cancelledRunning.status, 'running')
    assert.equal(cancelledRunning.cancelled, true)
    assert.deepEqual(requests.map((entry) => `${entry.method} ${entry.url}`), ['GET /queue', 'POST /interrupt'])
    assert.deepEqual(JSON.parse(requests[1].body), { prompt_id: 'run-1' })

    // clear：先 GET /queue 数等待项，再 POST /queue {clear:true}。
    requests.length = 0
    const cleared = await queue.execute({ action: 'clear' }, {})
    assert.equal(cleared.cleared, true)
    assert.equal(cleared.count, 1) // pend-2 还在
    assert.deepEqual(requests.map((entry) => `${entry.method} ${entry.url}`), ['GET /queue', 'POST /queue'])
    assert.deepEqual(JSON.parse(requests[1].body), { clear: true })
  } finally {
    await mock.close()
  }
})

// ── 10. 工具 schema + 返回值无 undefined ───────────────────────────────────

test('验收：7 个工具 schema 符合 dsh-tools DSL，执行结果不含 undefined', async () => {
  const fake = makeFakeClient()
  const tools = collectTools(fake, () => normalizeConfig({ baseUrl: 'http://127.0.0.1:8188' }))
  assert.deepEqual([...tools.keys()].sort(), ['comfyui_batch', 'comfyui_nodes', 'comfyui_queue', 'comfyui_run', 'comfyui_show', 'comfyui_skill', 'comfyui_status', 'comfyui_workflows'])

  for (const [name, definition] of tools) {
    assert.equal(typeof definition.name, 'string', `${name}.name`)
    assertParameterTable(definition.parameters, `${name}.parameters`)
    assertDshSchema(definition.output.schema, `${name}.output.schema`, false)

    // 参数根不能是 required；每个工具的参数只能来自允许的键（此处只做形状检查）。
    assert.equal(Object.hasOwn(definition.parameters, 'required'), false, `${name}.parameters 根级不能 required`)
  }

  const results = [
    await tools.get('comfyui_status').execute({}, {}),
    await tools.get('comfyui_nodes').execute({ filter: 'Save' }, {}),
    await tools.get('comfyui_workflows').execute({ action: 'list' }, {}),
    await tools.get('comfyui_run').execute({ workflow: { '1': { class_type: 'SaveImage', inputs: {} } }, wait: false }, {}),
    await tools.get('comfyui_show').execute({ action: 'latest' }, {}),
    await tools.get('comfyui_queue').execute({ action: 'list' }, {}),
  ]
  results.forEach((result, index) => assertNoUndefined(result, `result[${index}]`))
})

// ── 11. 错误映射 ───────────────────────────────────────────────────────────

test('验收：错误映射覆盖节点校验/鉴权/超时/离线，且 comfyui_run 错误带 nodeId', async () => {
  const nodeValidation = mapComfyError({
    message: 'ComfyUI POST /prompt 返回 400：{"node_errors":{"6":{"class_type":"CLIPTextEncode","errors":[{"message":"Required input is missing","extra_info":{"input_name":"text"},"type":"required_input_missing"}]}}}',
  })
  assert.equal(nodeValidation.errorCode, 'COMFY_NODE_VALIDATION')
  assert.equal(nodeValidation.details.nodeId, '6')
  assert.equal(nodeValidation.details.input, 'text')

  const auth = mapComfyError(new Error('ComfyUI GET /system_stats 返回 401：unauthorized'))
  assert.equal(auth.errorCode, 'COMFY_AUTH')

  const timeout = new Error('请求超时')
  timeout.name = 'AbortError'
  assert.equal(mapComfyError(timeout).errorCode, 'COMFY_TIMEOUT')

  const offline = Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } })
  assert.equal(mapComfyError(offline).errorCode, 'COMFY_OFFLINE')

  // 工具执行路径也要把 node_errors 映射成带 errorCode/nodeId 的错误。
  const failingClient = {
    ...makeFakeClient(),
    async queuePrompt() {
      throw new Error('ComfyUI POST /prompt 返回 400：{"node_errors":{"6":{"class_type":"CLIPTextEncode","errors":[{"message":"Required input is missing","extra_info":{"input_name":"text"},"type":"required_input_missing"}]}}}')
    },
  }
  const tools = collectTools(failingClient, () => normalizeConfig({ baseUrl: 'http://127.0.0.1:8188' }))
  await assert.rejects(
    () => tools.get('comfyui_run').execute({ workflow: { '6': { class_type: 'CLIPTextEncode', inputs: {} } } }, {}),
    (error) => {
      assert.equal(error.name, 'ComfyUIError')
      assert.equal(error.errorCode, 'COMFY_NODE_VALIDATION')
      assert.equal(error.nodeId, '6')
      assert.equal(error.classType, 'CLIPTextEncode')
      return true
    },
  )
})
