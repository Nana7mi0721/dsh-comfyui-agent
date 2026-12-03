/**
 * v0.5 工具层纯逻辑测试：批处理、@last、缺失节点、workflow 形状校验、status 显存。
 * 不依赖真实 ComfyUI，也不依赖真实 dsh-tools（用内存 stub）。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { registerHooks } from 'node:module'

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

/** 注册工具并返回 name→definition。 */
function collectTools(client, config) {
  const tools = new Map()
  const disposers = registerComfyUITools(
    {
      tools: { register: (definition) => { tools.set(definition.name, definition); return () => {} } },
      get: (name) => name === 'attachments' ? {
        async saveImages({ images }) {
          const image = images[0]
          return [{ attachmentId: `att-${image.name}`, mediaType: image.mediaType, bytes: image.data.length, width: 8, height: 8, name: image.name }]
        },
      } : undefined,
    },
    { client, config: typeof config === 'function' ? config : () => config, toolTimeoutMs: 2_400_000 },
  )
  assert.equal(disposers.length, 8)
  return tools
}

/** 带工作流库假数据的最小 client。 */
function makeClient(overrides = {}) {
  const state = { prompts: [], media: [{ filename: 'out.png', subfolder: '', type: 'output', kind: 'image' }] }
  return {
    state,
    async ping() { return { ok: true, version: 'test' } },
    async systemStats() { return { system: { comfyui_version: '0.1-test' }, devices: [{ name: 'Fake GPU', type: 'cuda', vram_total: 8 * 1024 * 1024, vram_free: 4 * 1024 * 1024 }] } },
    async queue() { return { queue_running: [], queue_pending: [] } },
    async listWorkflowFiles() { return [] },
    async models() { return [] },
    async objectInfo() { return { KSampler: { input: { required: { seed: ['INT', { default: 0 }] } }, output: ['LATENT'], category: 'sampling' } } },
    async queuePrompt(prompt) { state.prompts.push(prompt); return { promptId: `p-${state.prompts.length}` } },
    async waitForCompletion(promptId) { state.lastWait = promptId; return {} },
    collectMedia() { return state.media },
    localPathOf(item) { return `C:/out/${item.filename}` },
    async fetchMedia(item) { return new Uint8Array([1, 2, 3]) },
    async readWorkflow() { throw new Error('unused') },
    async request() { throw new Error('unused') },
    ...overrides,
  }
}

async function withTempStore(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'comfy-tools-'))
  try {
    const store = new WorkflowStore(dir)
    await store.save({
      name: '测试流', format: 'api', api: { 1: { class_type: 'KSampler', inputs: { seed: 1, steps: 20 } } },
      parameters: [{ name: 'seed', label: 'seed', type: 'number', nodeId: '1', inputKey: 'seed', numberKind: 'int' }, { name: 'steps', label: 'steps', type: 'number', nodeId: '1', inputKey: 'steps', numberKind: 'int' }],
    })
    await fn({ dir, store })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

test('comfyui_status 汇总 GPU/VRAM 与实例信息', async () => {
  const client = makeClient({ base: 'http://127.0.0.1:9999' })
  const tools = collectTools(client, { comfyuiDir: 'C:/ComfyUI', dataDir: undefined, instances: [{ id: 'local', name: '本机', baseUrl: 'http://127.0.0.1:8188' }] })
  const result = await tools.get('comfyui_status').execute({})
  assert.equal(result.devices[0].name, 'Fake GPU')
  assert.equal(result.instances[0].id, 'local')
  assert.equal(result.version, '0.1-test')
  assert.equal(result.baseUrl, 'http://127.0.0.1:9999')
})

test('comfyui_batch 对 sweep 做笛卡尔积并逐个提交', async () => {
  await withTempStore(async ({ dir }) => {
    const client = makeClient()
    const tools = collectTools(client, { dataDir: dir, comfyuiDir: 'C:/ComfyUI' })
    const result = await tools.get('comfyui_batch').execute({ workflowId: '测试流', sweep: { seed: [1, 2], steps: [10, 20] } })
    assert.equal(result.total, 4)
    assert.equal(result.completed, 4)
    assert.equal(client.state.prompts.length, 4)
    assert.deepEqual(result.runs.map((run) => run.parameters.seed), [1, 1, 2, 2])
    assert.deepEqual(result.runs.map((run) => run.parameters.steps), [10, 20, 10, 20])
    assert.deepEqual(client.state.prompts.map((prompt) => prompt['1'].inputs.seed), [1, 1, 2, 2])
  })
})

test('comfyui_batch 回显图片、写入资产索引并遵守字节上限', async () => {
  await withTempStore(async ({ dir }) => {
    const client = makeClient()
    const limited = collectTools(client, { dataDir: dir, comfyuiDir: 'C:/ComfyUI', maxInlineImageBytes: 1 })
    const skipped = await limited.get('comfyui_batch').execute({ workflowId: '测试流', sweep: { seed: [1] }, maxImages: 1 })
    assert.equal(skipped.runs[0].images.length, 0)
    assert.match(skipped.runs[0].notes.join('\n'), /超过回显上限/)

    const tools = collectTools(client, { dataDir: dir, comfyuiDir: 'C:/ComfyUI' })
    const result = await tools.get('comfyui_batch').execute({ workflowId: '测试流', sweep: { seed: [2] }, maxImages: 1 })
    assert.equal(result.runs[0].images[0].attachmentId, 'att-out.png')
    const blocks = tools.get('comfyui_batch').output.render({}, result)
    assert.ok(blocks.some((block) => block.type === 'image'))
    const assets = await new AssetStore(dir).list()
    assert.ok(assets.some((asset) => asset.filename === 'out.png' && asset.source === 'batch'))
  })
})

test('comfyui_show list 按实例过滤资产，并在 schema 中声明 instance', async () => {
  await withTempStore(async ({ dir }) => {
    const client = makeClient({ instanceId: 'default' })
    const tools = collectTools(client, { dataDir: dir, comfyuiDir: 'C:/ComfyUI' })
    await tools.get('comfyui_batch').execute({ workflowId: '测试流', sweep: { seed: [1] } })

    const listed = await tools.get('comfyui_show').execute({ action: 'list', instance: 'default' })
    assert.equal(listed.assets[0].instance, 'default')
    assert.equal(
      tools.get('comfyui_show').output.schema.properties.assets.items.properties.instance.type,
      'string',
    )

    await assert.rejects(
      () => tools.get('comfyui_show').execute({ action: 'list', instance: 'remote-1' }),
      /不支持多实例/,
    )
    assert.equal((await new AssetStore(dir).list({ instance: 'remote-1' })).length, 0)

    await new AssetStore(dir).record({
      instance: 'remote-1',
      files: [{ filename: 'remote-only.png', subfolder: '', type: 'output', bytes: 4, kind: 'image' }],
    })
    const defaultOnly = await tools.get('comfyui_show').execute({ action: 'list' })
    assert.equal(defaultOnly.assets.length, 1)
    assert.equal(defaultOnly.assets[0].instance, 'default')
    assert.equal(defaultOnly.assets[0].filename, 'out.png')
  })
})

test('远程实例的批量产出按实例写入资产索引', async () => {
  await withTempStore(async ({ dir }) => {
    const client = makeClient({ instanceId: 'remote-1' })
    const tools = collectTools(client, { dataDir: dir, comfyuiDir: 'C:/ComfyUI' })
    await tools.get('comfyui_batch').execute({ workflowId: '测试流', sweep: { seed: [1] } })
    const assets = await new AssetStore(dir).list({ instance: 'remote-1' })
    assert.equal(assets.length, 1)
    assert.equal(assets[0].instance, 'remote-1')
    assert.match(assets[0].url, /instance=remote-1/)
  })
})

test('comfyui_workflows get 默认 brief，detail:full 返回完整输入', async () => {
  await withTempStore(async ({ dir }) => {
    const tools = collectTools(makeClient(), { dataDir: dir, comfyuiDir: 'C:/ComfyUI' })
    const brief = await tools.get('comfyui_workflows').execute({ action: 'get', id: '测试流' })
    assert.deepEqual(brief.workflow['1'].inputs, ['seed', 'steps'])
    const full = await tools.get('comfyui_workflows').execute({ action: 'get', id: '测试流', detail: 'full' })
    assert.deepEqual(full.workflow['1'].inputs, { seed: 1, steps: 20 })
  })
})

test('comfyui_show latest includeTemp 回退到 temp 目录', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'comfy-temp-'))
  try {
    await writeFile(join(dir, 'preview.png'), new Uint8Array([1, 2, 3]))
    await mkdir(join(dir, 'nested'), { recursive: true })
    await writeFile(join(dir, 'nested', 'deep.png'), new Uint8Array([4, 5, 6]))
    const fetched = []
    const client = makeClient({
      async listOutputs() { return [] },
      tempDir: dir,
      async fetchMedia(file) {
        fetched.push(file)
        return new Uint8Array([1, 2, 3])
      },
    })
    const tools = collectTools(client, { dataDir: undefined, comfyuiDir: 'C:/ComfyUI' })
    const result = await tools.get('comfyui_show').execute({ action: 'latest', includeTemp: true, count: 2 })
    assert.ok(result.files.some((file) => file.filename === 'preview.png'))
    assert.ok(fetched.some((file) => file.filename === 'deep.png' && file.subfolder === 'nested' && file.type === 'temp'))
    assert.equal(result.images.length, 2)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('comfyui_show 在远程实例无本机目录时回退到 /history', async () => {
  const client = makeClient({
    outputDir: '',
    async listOutputs() { return [] },
    async listHistoryOutputs(options) {
      assert.equal(options.filter, undefined)
      return [{ filename: 'remote.png', subfolder: '', type: 'output', kind: 'image', path: '', bytes: 0, modified: Date.now() }]
    },
    async fetchMedia() { return new Uint8Array([1, 2, 3]) },
  })
  const tools = collectTools(client, { dataDir: undefined, comfyuiDir: 'C:/ComfyUI' })
  const result = await tools.get('comfyui_show').execute({ action: 'latest' })
  assert.equal(result.files[0].filename, 'remote.png')
  assert.equal(result.images.length, 1)
})

test('comfyui_batch 超过默认组合上限时报错', async () => {
  await withTempStore(async ({ dir }) => {
    const tools = collectTools(makeClient(), { dataDir: dir, comfyuiDir: 'C:/ComfyUI' })
    await assert.rejects(() => tools.get('comfyui_batch').execute({ workflowId: '测试流', sweep: { seed: Array.from({ length: 13 }, (_, i) => i) } }), /超过上限/)
  })
})

test('comfyui_run 支持 @last 复用上一张产出', async () => {
  await withTempStore(async ({ dir, store }) => {
    await store.save({
      name: '图生图', format: 'api',
      api: { 1: { class_type: 'LoadImage', inputs: { image: 'start.png' } }, 2: { class_type: 'KSampler', inputs: { seed: 1 } } },
      parameters: [{ name: 'image', label: 'image', type: 'string', nodeId: '1', inputKey: 'image' }, { name: 'seed', label: 'seed', type: 'number', nodeId: '2', inputKey: 'seed', numberKind: 'int' }],
    })
    const client = makeClient()
    const tools = collectTools(client, { dataDir: dir, comfyuiDir: 'C:/ComfyUI' })
    const run = tools.get('comfyui_run')
    await run.execute({ workflowId: '图生图', parameters: { image: 'start.png', seed: 1 } })
    await run.execute({ workflowId: '图生图', parameters: { image: '@last', seed: 2 } })
    assert.equal(client.state.prompts[1]['1'].inputs.image, 'out.png')
  })
})

test('comfyui_run 的 @last 会把 output 文件同步到 input 后提交', async () => {
  await withTempStore(async ({ dir, store }) => {
    await store.save({
      name: '图生图-同步', format: 'api',
      api: { 1: { class_type: 'LoadImage', inputs: { image: 'start.png' } }, 2: { class_type: 'KSampler', inputs: { seed: 1 } } },
      parameters: [{ name: 'image', label: 'image', type: 'string', nodeId: '1', inputKey: 'image' }, { name: 'seed', label: 'seed', type: 'number', nodeId: '2', inputKey: 'seed', numberKind: 'int' }],
    })
    const uploads = []
    const client = makeClient({
      inputImageExists: () => false,
      async uploadImage({ data, filename }) {
        uploads.push({ bytes: data.length, filename })
        return { name: filename, subfolder: '', type: 'input' }
      },
    })
    const tools = collectTools(client, { dataDir: dir, comfyuiDir: 'C:/ComfyUI' })
    const run = tools.get('comfyui_run')
    await run.execute({ workflowId: '图生图-同步', parameters: { image: 'start.png', seed: 1 } })
    await run.execute({ workflowId: '图生图-同步', parameters: { image: '@last', seed: 2 } })
    assert.deepEqual(uploads, [{ bytes: 3, filename: 'out.png' }])
    assert.equal(client.state.prompts[1]['1'].inputs.image, 'out.png')
  })
})

test('远程实例的 img2img 模板跳过本地 input 目录检查', async () => {
  let checked = false
  const client = makeClient({
    base: 'https://comfy.example.com',
    inputDir: 'C:/ComfyUI/input',
    models(folder) { return folder === 'checkpoints' ? ['sd.safetensors'] : [] },
    inputImageExists() {
      checked = true
      return false
    },
  })
  const tools = collectTools(client, { dataDir: undefined, comfyuiDir: 'C:/ComfyUI' })
  const result = await tools.get('comfyui_run').execute({ template: 'img2img', params: { image: 'uploaded.png', seed: 1 } })
  assert.equal(result.status, 'done')
  assert.equal(checked, false)
  assert.equal(client.state.prompts[0]['12'].inputs.image, 'uploaded.png')
})

test('comfyui_nodes action:missing 返回缺失类与提示', async () => {
  await withTempStore(async ({ dir, store }) => {
    await store.save({ name: '缺节点流', format: 'api', api: { 1: { class_type: 'NotARealNode', inputs: {} }, 2: { class_type: 'KSampler', inputs: { seed: 1 } } } })
    const tools = collectTools(makeClient(), { dataDir: dir, comfyuiDir: 'C:/ComfyUI' })
    const result = await tools.get('comfyui_nodes').execute({ action: 'missing', workflowId: '缺节点流' })
    assert.deepEqual(result.missing.map((item) => item.class_type), ['NotARealNode'])
    assert.match(result.missing[0].hint, /安装/)
  })
})

test('comfyui_nodes action:class brief 返回分组内的真实输入', async () => {
  const client = makeClient({
    async objectInfo() {
      return {
        KSampler: {
          input: {
            required: { seed: ['INT', { default: 0, min: 0, max: 100 }] },
            optional: { steps: ['INT', { default: 20 }] },
          },
        },
      }
    },
  })
  const tools = collectTools(client, { dataDir: undefined, comfyuiDir: 'C:/ComfyUI' })
  const result = await tools.get('comfyui_nodes').execute({ action: 'class', class: 'KSampler' })
  assert.equal(result.definition.input.required.seed.type, 'INT')
  assert.equal(result.definition.input.required.seed.default, 0)
  assert.equal(result.definition.input.required.seed.min, 0)
  assert.equal(result.definition.input.optional.steps.type, 'INT')
})

test('comfyui_run 拒绝不合法 workflow 形状', async () => {
  const tools = collectTools(makeClient(), { dataDir: undefined, comfyuiDir: 'C:/ComfyUI' })
  await assert.rejects(() => tools.get('comfyui_run').execute({ workflow: { 1: { class_type: 'KSampler' } } }), /inputs 必须是对象/)
  await assert.rejects(() => tools.get('comfyui_run').execute({ workflow: {} }), /workflow 不能为空/)
})
