import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  BackendManager,
  assertRemoteAllowed,
  createClientForInstance,
  isRemoteInstance,
} from '../lib/backend.js'
import { normalizeConfig, resolveInstance } from '../lib/config.js'

test('isRemoteInstance 区分回环与远程地址', () => {
  assert.equal(isRemoteInstance('http://127.0.0.1:8188'), false)
  assert.equal(isRemoteInstance('http://localhost:8188'), false)
  assert.equal(isRemoteInstance('https://comfy.example.com'), true)
})

test('assertRemoteAllowed 默认拒绝远程，allowRemote=true 才放行', () => {
  assert.doesNotThrow(() =>
    assertRemoteAllowed({ id: 'local', baseUrl: 'http://127.0.0.1:8188', allowRemote: false }),
  )
  assert.throws(
    () => assertRemoteAllowed({ id: 'remote', baseUrl: 'https://comfy.example.com', allowRemote: false }),
    /远程实例需 allowRemote:true/,
  )
  assert.doesNotThrow(() =>
    assertRemoteAllowed({ id: 'remote', baseUrl: 'https://comfy.example.com', allowRemote: true }),
  )
})

test('远程实例在发请求前被拒绝，不会调用 fetch', async () => {
  const previousFetch = globalThis.fetch
  let fetchCalls = 0
  globalThis.fetch = async () => {
    fetchCalls += 1
    return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
  }
  try {
    const config = normalizeConfig({ baseUrl: 'https://comfy.example.com', apiKey: 'secret', allowRemote: false })
    const client = createClientForInstance(config, resolveInstance(config))
    await assert.rejects(() => client.request('/object_info'), /远程实例需 allowRemote:true/)
    assert.equal(fetchCalls, 0)
  } finally {
    globalThis.fetch = previousFetch
  }
})

test('远程实例 allowRemote=true 时请求可发出并带实例配置', async () => {
  const previousFetch = globalThis.fetch
  const calls = []
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), init })
    return new Response('{"ok":true}', { status: 200, headers: { 'content-type': 'application/json' } })
  }
  try {
    const config = normalizeConfig({
      baseUrl: 'http://127.0.0.1:8188',
      instances: [{ id: 'remote', name: '远程', baseUrl: 'https://comfy.example.com', apiKey: 'remote-key', allowRemote: true }],
    })
    const instance = resolveInstance(config, 'remote')
    const client = createClientForInstance(config, instance)
    const result = await client.request('/object_info')
    assert.deepEqual(result, { ok: true })
    assert.equal(calls.length, 1)
    assert.equal(calls[0].url, 'https://comfy.example.com/object_info')
    assert.equal(calls[0].init.headers.Authorization, 'Bearer remote-key')
    assert.equal(client.instanceId, 'remote')
    assert.deepEqual(client.comfyuiDirs, [])
    assert.equal(client.outputDir, '')
    assert.equal(client.inputDir, '')
    assert.equal(client.tempDir, '')
    assert.equal(client.workflowsDir, '')
    assert.equal(client.localPathOf({ filename: 'x.png', type: 'output' }), '')
  } finally {
    globalThis.fetch = previousFetch
  }
})

test('BackendManager 缓存同一实例，地址变化时重建', () => {
  let current = { baseUrl: 'http://127.0.0.1:8188', comfyuiDirs: ['D:\\ComfyUI'] }
  const manager = new BackendManager(() => current)
  const first = manager.get()
  const again = manager.get()
  assert.equal(first, again, '配置未变时应复用同一个客户端')
  assert.equal(manager.defaultId, 'default')

  current = { ...current, baseUrl: 'http://127.0.0.1:9000' }
  const rebuilt = manager.get()
  assert.notEqual(rebuilt, first, 'baseUrl 变化应重建客户端')
  assert.equal(rebuilt.base, 'http://127.0.0.1:9000')
  assert.equal(first.base, 'http://127.0.0.1:8188', '旧客户端保持旧地址')
})

test('BackendManager.list 返回默认实例与命名实例元数据', () => {
  const manager = new BackendManager(() => ({
    baseUrl: 'http://127.0.0.1:8188',
    apiKey: 'default-key',
    instances: [
      { id: 'remote', name: '远程工作站', baseUrl: 'https://comfy.example.com', apiKeyEnv: 'BACKEND_TEST_KEY', allowRemote: true },
    ],
  }))
  const list = manager.list()
  assert.equal(list.length, 2)
  assert.deepEqual(list[0], {
    id: 'default',
    name: '默认实例',
    baseUrl: 'http://127.0.0.1:8188',
    allowRemote: false,
    remote: false,
    default: true,
    hasApiKey: true,
  })
  assert.equal(list[1].id, 'remote')
  assert.equal(list[1].remote, true)
  assert.equal(list[1].allowRemote, true)
  // 命名实例不继承默认实例的密钥；未配置实例 key 时必须为空。
  assert.equal(list[1].hasApiKey, false)
})

test('BackendManager.client 是动态默认客户端代理', () => {
  let current = { baseUrl: 'http://127.0.0.1:8188' }
  const manager = new BackendManager(() => current)
  assert.equal(manager.client.base, 'http://127.0.0.1:8188')
  current = { ...current, baseUrl: 'http://127.0.0.1:9010/' }
  assert.equal(manager.client.base, 'http://127.0.0.1:9010')
})
