import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import {
  Config,
  DEFAULT_INSTANCE_ID,
  InstanceConfig,
  isLoopbackUrl,
  listInstances,
  normalizeConfig,
  resolveConfig,
  resolveInstance,
} from '../lib/config.js'

/** 模拟 loader：校验 schema 后再解引用 volatile 字段，最后规范化。 */
const load = (value) => normalizeConfig(resolveConfig(Config(value)))

test('Config 默认值完整且符合预期', () => {
  const config = load({})
  assert.equal(config.baseUrl, 'http://127.0.0.1:8188')
  assert.equal(config.apiKey, '')
  assert.equal(config.apiKeyHeader, true)
  assert.equal(config.allowRemote, false)
  assert.deepEqual(config.instances, [])
  assert.equal(config.defaultInstance.id, DEFAULT_INSTANCE_ID)
  assert.deepEqual(config.comfyuiDirs, [])
  assert.equal(config.comfyuiDir, '')
  assert.equal(config.dataDir, undefined)
  assert.equal(config.outputDir, undefined)
  assert.equal(config.workflowsDir, undefined)
  assert.equal(config.inputDir, undefined)
  assert.equal(config.tempDir, undefined)
  assert.equal(config.requestTimeoutMs, 120000)
  assert.equal(config.runTimeoutMs, 900000)
  assert.equal(config.pollIntervalMs, 1000)
  assert.equal(config.toolTimeoutMs, 2400000)
  assert.equal(config.maxInlineImages, 4)
  assert.equal(config.maxInlineImageBytes, 15 * 1024 * 1024)
  assert.equal(config.maxUploadBytes, 50 * 1024 * 1024)
  assert.equal(config.allowUpload, true)
  assert.deepEqual(config.uploadRoots, [])
})

test('Config schema 包含新字段与旧字段别名', () => {
  for (const key of [
    'baseUrl',
    'apiKey',
    'apiKeyHeader',
    'allowRemote',
    'instances',
    'comfyuiDirs',
    'comfyuiDir',
    'dataDir',
    'outputDir',
    'workflowsDir',
    'inputDir',
    'tempDir',
    'requestTimeoutMs',
    'timeoutMs',
    'runTimeoutMs',
    'pollIntervalMs',
    'toolTimeoutMs',
    'maxInlineImages',
    'maxInlineImageBytes',
    'maxUploadBytes',
    'allowUpload',
    'uploadRoots',
  ]) {
    assert.ok(Object.hasOwn(Config.dict, key), `Config 缺少字段 ${key}`)
  }
})

test('旧字段 comfyuiDir 映射为 comfyuiDirs[0]', () => {
  const config = load({ comfyuiDir: 'D:\\ComfyUI\\ComfyUI' })
  assert.deepEqual(config.comfyuiDirs, ['D:\\ComfyUI\\ComfyUI'])
  assert.equal(config.comfyuiDir, 'D:\\ComfyUI\\ComfyUI')
})

test('comfyuiDirs 非空时优先于旧字段 comfyuiDir', () => {
  const config = load({ comfyuiDirs: ['D:\\A', 'D:\\B'], comfyuiDir: 'D:\\Legacy' })
  assert.deepEqual(config.comfyuiDirs, ['D:\\A', 'D:\\B'])
  assert.equal(config.comfyuiDir, 'D:\\A')
})

test('旧字段 timeoutMs 回退为 requestTimeoutMs', () => {
  const config = load({ timeoutMs: 5000 })
  assert.equal(config.requestTimeoutMs, 5000)
})

test('显式 requestTimeoutMs 优先于旧字段 timeoutMs', () => {
  const config = load({ timeoutMs: 5000, requestTimeoutMs: 7000 })
  assert.equal(config.requestTimeoutMs, 7000)
})

test('baseUrl 去尾斜杠，空串回退默认值', () => {
  assert.equal(load({ baseUrl: 'https://host/comfy///' }).baseUrl, 'https://host/comfy')
  assert.equal(load({ baseUrl: '   ' }).baseUrl, 'http://127.0.0.1:8188')
  assert.equal(load({ baseUrl: '/' }).baseUrl, 'http://127.0.0.1:8188')
})

test('目录字段保留显式配置值', () => {
  const config = load({
    workflowsDir: ' W:\\flows ',
    outputDir: 'W:\\out',
    inputDir: 'W:\\in',
    tempDir: 'W:\\tmp',
    dataDir: 'W:\\data',
  })
  assert.equal(config.workflowsDir, 'W:\\flows')
  assert.equal(config.outputDir, 'W:\\out')
  assert.equal(config.inputDir, 'W:\\in')
  assert.equal(config.tempDir, 'W:\\tmp')
  assert.equal(config.dataDir, 'W:\\data')
})

test('数值越界/非法时回退默认值', () => {
  const config = load({
    requestTimeoutMs: 10,
    runTimeoutMs: -1,
    pollIntervalMs: 0,
    toolTimeoutMs: Number.NaN,
    maxInlineImages: -3,
    maxInlineImageBytes: 1,
  })
  assert.equal(config.requestTimeoutMs, 120000)
  assert.equal(config.runTimeoutMs, 900000)
  assert.equal(config.pollIntervalMs, 1000)
  assert.equal(config.toolTimeoutMs, 2400000)
  assert.equal(config.maxInlineImages, 4)
  assert.equal(config.maxInlineImageBytes, 15 * 1024 * 1024)
})

test('数值边界值被接受（maxInlineImages=0、maxInlineImageBytes=1024）', () => {
  const config = load({ maxInlineImages: 0, maxInlineImageBytes: 1024 })
  assert.equal(config.maxInlineImages, 0)
  assert.equal(config.maxInlineImageBytes, 1024)
})

test('uploadRoots 去空白、去空串', () => {
  const config = load({ uploadRoots: [' D:\\A ', '', '   ', 'W:\\B'] })
  assert.deepEqual(config.uploadRoots, ['D:\\A', 'W:\\B'])
})

test('allowUpload=false 与 apiKeyHeader=false 被保留', () => {
  const config = load({ allowUpload: false, apiKeyHeader: false })
  assert.equal(config.allowUpload, false)
  assert.equal(config.apiKeyHeader, false)
})

test('resolveConfig 解开 volatile getter，非对象原样返回', () => {
  assert.deepEqual(resolveConfig({ baseUrl: { get: () => 'http://x' }, n: 3 }), { baseUrl: 'http://x', n: 3 })
  assert.deepEqual(resolveConfig(null), {})
  assert.deepEqual(resolveConfig('x'), {})
})

test('lib/index.js 不再定义自己的 Config（单一来源）', async () => {
  const source = await readFile(new URL('../lib/index.js', import.meta.url), 'utf8')
  assert.doesNotMatch(source, /z\.object\s*\(/, 'lib/index.js 不应再自己定义 Config')
  assert.doesNotMatch(source, /@deepseek-ai\/schemastery/, 'lib/index.js 不应再直接依赖 schemastery')
  assert.match(source, /from '\.\/config\.js'/)
  assert.match(source, /export \{ Config \}/)
  assert.match(source, /normalizeConfig\(resolveConfig\(config\)\)/)
})

test('instances 规范化：去重、继承默认值、apiKeyEnv 与默认实例', () => {
  process.env.COMFY_TEST_API_KEY = 'env-key'
  try {
    const config = load({
      baseUrl: 'http://127.0.0.1:8188/',
      apiKey: '',
      apiKeyHeader: false,
      allowRemote: false,
      instances: [
        { id: 'a', name: 'A 实例', baseUrl: 'http://127.0.0.1:9000/' },
        { id: 'b', baseUrl: 'https://remote.example', apiKeyEnv: 'COMFY_TEST_API_KEY' },
        { id: 'a', name: '重复实例' },
        { id: '', name: '空 id' },
      ],
    })
    assert.equal(config.baseUrl, 'http://127.0.0.1:8188')
    assert.equal(config.defaultInstance.id, 'default')
    assert.equal(config.defaultInstance.baseUrl, 'http://127.0.0.1:8188')
    assert.equal(config.instances.length, 2)
    assert.deepEqual(config.instances[0], {
      id: 'a',
      name: 'A 实例',
      baseUrl: 'http://127.0.0.1:9000',
      apiKey: '',
      apiKeyEnv: '',
      apiKeyHeader: false,
      allowRemote: false,
    })
    assert.equal(config.instances[1].id, 'b')
    assert.equal(config.instances[1].name, 'b')
    assert.equal(config.instances[1].baseUrl, 'https://remote.example')
    assert.equal(config.instances[1].apiKey, 'env-key')

    const all = listInstances(config)
    assert.deepEqual(all.map((item) => item.id), ['default', 'a', 'b'])
    assert.equal(resolveInstance(config).id, 'default')
    assert.equal(resolveInstance(config, 'b').apiKey, 'env-key')
    assert.throws(() => resolveInstance(config, 'missing'), /未知 ComfyUI 实例/)
  } finally {
    delete process.env.COMFY_TEST_API_KEY
  }
})

test('实例 apiKey 直接值优先于 apiKeyEnv，且不继承全局 apiKey', () => {
  const config = load({
    apiKey: 'global',
    instances: [
      { id: 'direct', baseUrl: 'http://127.0.0.1:9001', apiKey: 'direct-value', apiKeyEnv: 'COMFY_TEST_MISSING' },
      { id: 'fallback', baseUrl: 'http://127.0.0.1:9002', apiKeyEnv: 'COMFY_TEST_MISSING' },
    ],
  })
  assert.equal(resolveInstance(config, 'direct').apiKey, 'direct-value')
  assert.equal(resolveInstance(config, 'fallback').apiKey, '')
})

test('isLoopbackUrl 识别本机地址，其他主机按远程处理', () => {
  for (const url of [
    'http://127.0.0.1:8188',
    'http://127.1.2.3:8188',
    'http://localhost:8188',
    'http://[::1]:8188',
    'http://[0:0:0:0:0:0:0:1]:8188',
    'http://[::ffff:127.0.0.1]:8188',
  ]) {
    assert.equal(isLoopbackUrl(url), true, url)
  }
  for (const url of ['https://comfy.example.com', 'http://192.168.1.10:8188', 'not-a-url', '']) {
    assert.equal(isLoopbackUrl(url), false, url)
  }
})

test('InstanceConfig schema 包含 id/name/baseUrl/apiKeyEnv/allowRemote', () => {
  for (const key of ['id', 'name', 'baseUrl', 'apiKey', 'apiKeyEnv', 'apiKeyHeader', 'allowRemote']) {
    assert.ok(Object.hasOwn(InstanceConfig.dict, key), `InstanceConfig 缺少字段 ${key}`)
  }
})
