import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ComfyClient, mediaTypeOf } from '../lib/comfy.js'
import { normalizeConfig } from '../lib/config.js'

const originalFetch = globalThis.fetch
before(() => {
  globalThis.fetch = originalFetch
})
after(() => {
  globalThis.fetch = originalFetch
})

/** 构造一个规范化后的客户端配置。 */
const makeConfig = (overrides = {}) => normalizeConfig({ baseUrl: 'http://127.0.0.1:8188', ...overrides })

/** JSON 响应。 */
const jsonResponse = (value, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } })

/**
 * 替换全局 fetch 并记录每次调用。
 * @param {(url: string, init: any, calls: Array<any>) => any} impl - 响应实现。
 * @returns {Array<{ url: string, init: any }>} 调用记录。
 */
function stubFetch(impl) {
  const calls = []
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init })
    return await impl(String(url), init, calls)
  }
  return calls
}

/** 建一个临时目录，测试结束自动删。 */
async function makeTempDir(t) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-comfy-test-'))
  t.after(async () => {
    await rm(dir, { recursive: true, force: true })
  })
  return dir
}

// ── 鉴权 ────────────────────────────────────────────────────────────────────

test('apiKey 非空且 apiKeyHeader=true 时带 Authorization: Bearer', async () => {
  const calls = stubFetch(() => jsonResponse({ ok: true }))
  const client = new ComfyClient(() => makeConfig({ apiKey: 'sk-test-secret', apiKeyHeader: true }))
  await client.request('/system_stats')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, 'http://127.0.0.1:8188/system_stats')
  assert.equal(calls[0].init.headers.Authorization, 'Bearer sk-test-secret')
})

test('apiKey 为空时不带 Authorization', async () => {
  const calls = stubFetch(() => jsonResponse({ ok: true }))
  const client = new ComfyClient(() => makeConfig({ apiKey: '' }))
  await client.request('/system_stats')
  assert.equal(calls[0].init.headers?.Authorization, undefined)
})

test('apiKeyHeader=false 时不带 Authorization', async () => {
  const calls = stubFetch(() => jsonResponse({ ok: true }))
  const client = new ComfyClient(() => makeConfig({ apiKey: 'sk-test-secret', apiKeyHeader: false }))
  await client.request('/system_stats')
  assert.equal(calls[0].init.headers?.Authorization, undefined)
})

test('调用方显式给的 Authorization 不被覆盖', async () => {
  const calls = stubFetch(() => jsonResponse({ ok: true }))
  const client = new ComfyClient(() => makeConfig({ apiKey: 'sk-test-secret' }))
  await client.request('/system_stats', { headers: { authorization: 'Custom xyz' } })
  assert.equal(calls[0].init.headers.authorization, 'Custom xyz')
  assert.equal(calls[0].init.headers.Authorization, undefined)
})

test('uploadImage 走 FormData 时同样带 Authorization，且不手写 content-type', async () => {
  const calls = stubFetch(() => jsonResponse({ name: 'x.png', subfolder: '', type: 'input' }))
  const client = new ComfyClient(() => makeConfig({ apiKey: 'sk-test-secret' }))
  await client.uploadImage({ data: new Uint8Array([1, 2, 3]), filename: 'x.png' })
  assert.equal(calls[0].init.headers.Authorization, 'Bearer sk-test-secret')
  assert.equal(calls[0].init.headers['content-type'], undefined)
  assert.ok(calls[0].init.body instanceof FormData)
  const uploaded = calls[0].init.body.get('image')
  assert.equal(uploaded.name, 'x.png')
  assert.equal(uploaded.type, 'image/png')
})

test('uploadImage 在任何调用路径都执行上传开关与大小上限', async () => {
  const calls = stubFetch(() => jsonResponse({ name: 'x.png', subfolder: '', type: 'input' }))
  const limited = new ComfyClient(() => makeConfig({ maxUploadBytes: 1024 }))
  await assert.rejects(
    () => limited.uploadImage({ data: new Uint8Array(1025), filename: 'large.png' }),
    /超过上限 1024 字节/,
  )
  const disabled = new ComfyClient(() => makeConfig({ allowUpload: false }))
  await assert.rejects(
    () => disabled.uploadImage({ data: new Uint8Array([1]), filename: 'x.png' }),
    /allowUpload=false/,
  )
  assert.equal(calls.length, 0)
})

test('streamMedia 转发 Range、鉴权并返回原始流响应', async () => {
  const calls = stubFetch(() => new Response('2345', {
    status: 206,
    headers: {
      'content-range': 'bytes 2-5/10',
      'content-length': '4',
    },
  }))
  const client = new ComfyClient(() => makeConfig({ apiKey: 'sk-stream-secret' }))
  const response = await client.streamMedia(
    { filename: 'video.mp4', subfolder: 'clips', type: 'output' },
    { range: 'bytes=2-5' },
  )
  assert.equal(response.status, 206)
  assert.equal(await response.text(), '2345')
  assert.equal(calls[0].url, 'http://127.0.0.1:8188/view?filename=video.mp4&subfolder=clips&type=output')
  assert.equal(calls[0].init.headers.Range, 'bytes=2-5')
  assert.equal(calls[0].init.headers.Authorization, 'Bearer sk-stream-secret')
})

// ── 密钥不泄露 ──────────────────────────────────────────────────────────────

test('HTTP 错误正文里出现 apiKey 时错误信息会脱敏', async () => {
  stubFetch(() => new Response('server rejects token sk-secret-123', { status: 500 }))
  const client = new ComfyClient(() => makeConfig({ apiKey: 'sk-secret-123' }))
  await assert.rejects(client.request('/system_stats'), (error) => {
    assert.ok(!String(error.message).includes('sk-secret-123'), '错误信息泄露了 apiKey')
    assert.match(error.message, /\[REDACTED\]/)
    return true
  })
})

test('fetch 抛出的错误里出现 apiKey 时也会脱敏', async () => {
  stubFetch(() => {
    throw new Error('invalid header Bearer sk-secret-456')
  })
  const client = new ComfyClient(() => makeConfig({ apiKey: 'sk-secret-456' }))
  await assert.rejects(client.request('/system_stats'), (error) => {
    assert.ok(!String(error.message).includes('sk-secret-456'), '错误信息泄露了 apiKey')
    return true
  })
})

test('未配置 apiKey 时也会剥离 URL userinfo，并清理普通对象 cause', async () => {
  stubFetch(() => {
    throw {
      message: 'connect failed http://bob:p%40ss@127.0.0.1:8188/system_stats',
      url: 'http://bob:p%40ss@127.0.0.1:8188/system_stats',
    }
  })
  const client = new ComfyClient(() => makeConfig({ baseUrl: 'http://alice:s3cr3t@127.0.0.1:8188' }))
  await assert.rejects(client.request('/system_stats'), (error) => {
    assert.ok(!String(error.message).includes('alice'))
    assert.ok(!String(error.message).includes('s3cr3t'))
    assert.doesNotMatch(String(error.message), /alice|s3cr3t|bob|p%40ss/)
    assert.doesNotMatch(JSON.stringify(error.cause), /alice|s3cr3t|bob|p%40ss/)
    return true
  })
})

test('ping 失败信息同样不泄露 apiKey', async () => {
  stubFetch(() => new Response('bad key sk-secret-789', { status: 401 }))
  const client = new ComfyClient(() => makeConfig({ apiKey: 'sk-secret-789' }))
  const result = await client.ping()
  assert.equal(result.ok, false)
  assert.ok(!String(result.error).includes('sk-secret-789'))
})

// ── 目录解析 ────────────────────────────────────────────────────────────────

test('workflowsDir：显式配置优先（即使路径不存在）', () => {
  const configured = join('D:\\Configured', 'flows')
  const client = new ComfyClient(() => makeConfig({ comfyuiDirs: ['D:\\ComfyUI\\ComfyUI'], workflowsDir: configured }))
  assert.equal(client.workflowsDir, configured)
})

test('workflowsDir：回退到 user/default/workflows，其次 workflows', async (t) => {
  const root = await makeTempDir(t)
  const comfyDir = join(root, 'ComfyUI')
  const userWorkflows = join(comfyDir, 'user', 'default', 'workflows')
  await mkdir(userWorkflows, { recursive: true })
  const client = new ComfyClient(() => makeConfig({ comfyuiDirs: [comfyDir] }))
  assert.equal(client.workflowsDir, userWorkflows)

  const root2 = await makeTempDir(t)
  const comfyDir2 = join(root2, 'ComfyUI')
  const workflows = join(comfyDir2, 'workflows')
  await mkdir(workflows, { recursive: true })
  const client2 = new ComfyClient(() => makeConfig({ comfyuiDirs: [comfyDir2] }))
  assert.equal(client2.workflowsDir, workflows)
})

test('readWorkflow 拒绝 workflowsDir/uploadRoots 之外的绝对路径', async (t) => {
  const root = await makeTempDir(t)
  const workflowsDir = join(root, 'workflows')
  const outsideDir = join(root, 'outside')
  await mkdir(workflowsDir, { recursive: true })
  await mkdir(outsideDir, { recursive: true })
  await writeFile(join(workflowsDir, 'inside.json'), JSON.stringify({ nodes: [] }))
  const outside = join(outsideDir, 'secret.json')
  await writeFile(outside, JSON.stringify({ nodes: [] }))

  const client = new ComfyClient(() => makeConfig({ workflowsDir }))
  const read = await client.readWorkflow('inside')
  assert.equal(read.name, 'inside')
  assert.deepEqual(read.graph, { nodes: [] })
  await assert.rejects(() => client.readWorkflow(outside), /不在 workflowsDir 或 uploadRoots 内/)
})

test('outputDir/inputDir/tempDir：默认取 comfyuiDirs[0]，显式配置优先', () => {
  const comfyDir = 'D:\\ComfyUI\\ComfyUI'
  const client = new ComfyClient(() => makeConfig({ comfyuiDirs: [comfyDir, 'E:\\Other'] }))
  assert.equal(client.outputDir, join(comfyDir, 'output'))
  assert.equal(client.inputDir, join(comfyDir, 'input'))
  assert.equal(client.tempDir, join(comfyDir, 'temp'))

  const overridden = new ComfyClient(() =>
    makeConfig({ comfyuiDirs: [comfyDir], outputDir: 'X:\\out', inputDir: 'X:\\in', tempDir: 'X:\\tmp' }),
  )
  assert.equal(overridden.outputDir, 'X:\\out')
  assert.equal(overridden.inputDir, 'X:\\in')
  assert.equal(overridden.tempDir, 'X:\\tmp')
})

test('旧字段 comfyuiDir 单独使用时目录解析仍可用', () => {
  const legacy = 'D:\\Legacy\\ComfyUI'
  const client = new ComfyClient(() => ({ comfyuiDir: legacy }))
  assert.deepEqual(client.comfyuiDirs, [legacy])
  assert.equal(client.comfyuiDir, legacy)
  assert.equal(client.outputDir, join(legacy, 'output'))
})

test('直接使用旧配置对象时 timeoutMs 仍作为 requestTimeoutMs 回退', () => {
  const client = new ComfyClient(() => ({ baseUrl: 'http://127.0.0.1:8188', timeoutMs: 7000 }))
  assert.equal(client.requestTimeoutMs, 7000)
})

// ── 上传边界 ────────────────────────────────────────────────────────────────

test('assertUploadPath：uploadRoots 内允许、外拒绝', async (t) => {
  const root = await makeTempDir(t)
  const comfyDir = join(root, 'ComfyUI')
  const inputDir = join(comfyDir, 'input')
  const outsideDir = join(root, 'outside')
  await mkdir(inputDir, { recursive: true })
  await mkdir(outsideDir, { recursive: true })
  const okFile = join(inputDir, 'ok.png')
  const outsideFile = join(outsideDir, 'secret.png')
  await writeFile(okFile, 'ok')
  await writeFile(outsideFile, 'secret')

  const client = new ComfyClient(() => makeConfig({ comfyuiDirs: [comfyDir] }))
  assert.equal(await client.assertUploadPath(okFile), await realpath(okFile))
  await assert.rejects(client.assertUploadPath(outsideFile), /不在允许的 uploadRoots/)
})

test('assertUploadPath：拒绝 .. 越界', async (t) => {
  const root = await makeTempDir(t)
  const comfyDir = join(root, 'ComfyUI')
  const inputDir = join(comfyDir, 'input')
  const outsideDir = join(root, 'outside')
  await mkdir(inputDir, { recursive: true })
  await mkdir(outsideDir, { recursive: true })
  const outsideFile = join(outsideDir, 'secret.png')
  await writeFile(outsideFile, 'secret')
  const traversal = join(inputDir, '..', '..', 'outside', 'secret.png')

  const client = new ComfyClient(() => makeConfig({ comfyuiDirs: [comfyDir] }))
  await assert.rejects(client.assertUploadPath(traversal), /不在允许的 uploadRoots/)
})

test('assertUploadPath：自定义 uploadRoots 覆盖默认目录', async (t) => {
  const root = await makeTempDir(t)
  const comfyDir = join(root, 'ComfyUI')
  const inputDir = join(comfyDir, 'input')
  const allowedDir = join(root, 'allowed')
  await mkdir(inputDir, { recursive: true })
  await mkdir(allowedDir, { recursive: true })
  const comfyFile = join(inputDir, 'comfy.png')
  const allowedFile = join(allowedDir, 'allowed.png')
  await writeFile(comfyFile, 'x')
  await writeFile(allowedFile, 'x')

  const client = new ComfyClient(() => makeConfig({ comfyuiDirs: [comfyDir], uploadRoots: [allowedDir] }))
  assert.equal(await client.assertUploadPath(allowedFile), await realpath(allowedFile))
  await assert.rejects(client.assertUploadPath(comfyFile), /不在允许的 uploadRoots/)
})

test('assertUploadPath：uploadRoots 为空时默认允许 cwd', async (t) => {
  const dir = await mkdtemp(join(process.cwd(), '.tmp-upload-'))
  t.after(async () => {
    await rm(dir, { recursive: true, force: true })
  })
  const file = join(dir, 'cwd.png')
  await writeFile(file, 'x')
  const client = new ComfyClient(() => makeConfig({ comfyuiDirs: [] }))
  assert.equal(await client.assertUploadPath(file), await realpath(file))
})

test('assertUploadPath：allowUpload=false 一律拒绝', async (t) => {
  const root = await makeTempDir(t)
  const comfyDir = join(root, 'ComfyUI')
  const inputDir = join(comfyDir, 'input')
  await mkdir(inputDir, { recursive: true })
  const file = join(inputDir, 'ok.png')
  await writeFile(file, 'x')

  const client = new ComfyClient(() => makeConfig({ comfyuiDirs: [comfyDir], allowUpload: false }))
  await assert.rejects(client.assertUploadPath(file), /allowUpload=false/)
})

test('assertUploadPath：不存在的文件、目录、空路径都拒绝', async (t) => {
  const root = await makeTempDir(t)
  const client = new ComfyClient(() => makeConfig({ comfyuiDirs: [root] }))
  await assert.rejects(client.assertUploadPath(join(root, 'missing.png')), /不存在或不可访问/)
  await assert.rejects(client.assertUploadPath(root), /不是文件/)
  await assert.rejects(client.assertUploadPath(''), /不能为空/)
})

// ── 空 body 200 ───────────────────────────────────────────────────────────

test('POST 成功但 body 为空时返回 undefined，不误触发 /api 回退', async () => {
  const calls = stubFetch(() => new Response(null, { status: 200 }))
  const client = new ComfyClient(() => makeConfig())
  const result = await client.request('/queue', { method: 'POST', body: { delete: ['p1'] } })
  assert.equal(result, undefined)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, 'http://127.0.0.1:8188/queue')
})

test('POST /interrupt 空 body 200 也不报错', async () => {
  const calls = stubFetch(() => new Response('', { status: 200 }))
  const client = new ComfyClient(() => makeConfig())
  await assert.doesNotReject(() => client.request('/interrupt', { method: 'POST', body: { prompt_id: 'p1' } }))
  assert.equal(calls.length, 1)
})

test('非空但非法 JSON 给出清晰错误，不误报网络问题', async () => {
  stubFetch(() => new Response('not-json', { status: 200 }))
  const client = new ComfyClient(() => makeConfig())
  await assert.rejects(() => client.request('/system_stats'), /无法解析的 JSON/)
})

// ── R-12 routePrefix / 请求错误 ────────────────────────────────────────────

test('routePrefix 按 baseUrl 归属，baseUrl 变更后重置', async () => {
  let baseUrl = 'http://server-a:8188'
  const calls = stubFetch((url) => {
    if (url.startsWith('http://server-a:8188') && !url.includes('/api/')) return new Response('not found', { status: 404 })
    return jsonResponse({ ok: true })
  })
  const client = new ComfyClient(() => makeConfig({ baseUrl }))
  await client.request('/system_stats')
  assert.equal(calls[0].url, 'http://server-a:8188/system_stats')
  assert.equal(calls[1].url, 'http://server-a:8188/api/system_stats')
  assert.equal(client.routePrefix, '/api')

  baseUrl = 'http://server-b:8188'
  const before = calls.length
  await client.request('/system_stats')
  assert.equal(calls[before].url, 'http://server-b:8188/system_stats')
  assert.equal(calls.length, before + 1)
  assert.equal(client.routePrefix, '')
})

test('网络错误不重复请求 /api，错误信息带完整 URL', async () => {
  const calls = stubFetch(() => {
    throw new Error('ECONNREFUSED')
  })
  const client = new ComfyClient(() => makeConfig())
  await assert.rejects(client.request('/queue'), (error) => {
    assert.match(error.message, /http:\/\/127\.0\.0\.1:8188\/queue/)
    assert.doesNotMatch(error.message, /\/api\/queue/)
    return true
  })
  assert.equal(calls.length, 1)
})

test('HTTP 500 只请求一次，错误信息带完整 URL 和状态码', async () => {
  const calls = stubFetch(() => new Response('boom', { status: 500 }))
  const client = new ComfyClient(() => makeConfig())
  await assert.rejects(client.request('/system_stats'), (error) => {
    assert.match(error.message, /http:\/\/127\.0\.0\.1:8188\/system_stats/)
    assert.match(error.message, /500/)
    assert.equal(error.status, 500)
    return true
  })
  assert.equal(calls.length, 1)
})

// ── R-13 models ───────────────────────────────────────────────────────────

test('models：空目录返回 []，接口不可用抛 ModelDirectoryError', async () => {
  stubFetch(() => jsonResponse([]))
  const emptyClient = new ComfyClient(() => makeConfig())
  assert.deepEqual(await emptyClient.models('checkpoints'), [])

  stubFetch(() => new Response('not found', { status: 404 }))
  const brokenClient = new ComfyClient(() => makeConfig())
  await assert.rejects(brokenClient.models('checkpoints'), (error) => {
    assert.equal(error.code, 'COMFY_MODELS_UNAVAILABLE')
    assert.equal(error.folder, 'checkpoints')
    assert.match(error.message, /读取模型目录「checkpoints」失败/)
    return true
  })
})

// ── R-18 waitForCompletion ────────────────────────────────────────────────

test('waitForCompletion：连续断连尽快报“连不上”，不等到 runTimeout', async () => {
  stubFetch(() => {
    throw new Error('ECONNREFUSED')
  })
  const client = new ComfyClient(() => makeConfig({ pollIntervalMs: 100, runTimeoutMs: 60_000, requestTimeoutMs: 60_000 }))
  const started = Date.now()
  await assert.rejects(client.waitForCompletion('missing', { assumeExists: true }), /连不上 ComfyUI/)
  assert.ok(Date.now() - started < 3000, '断连判定不应该拖到 runTimeout')
})

// ── R-34 localPathOf ──────────────────────────────────────────────────────

test('localPathOf：统一 subfolder 的 / 与 \\，未知 type 抛错', () => {
  const client = new ComfyClient(() => makeConfig({ comfyuiDirs: ['C:\\ComfyUI\\ComfyUI'] }))
  const fromSlash = client.localPathOf({ filename: 'x.png', subfolder: 'a/b\\c', type: 'temp' })
  assert.equal(fromSlash, join(client.tempDir, 'a', 'b', 'c', 'x.png'))
  assert.throws(() => client.localPathOf({ filename: 'x.png', type: 'weird' }), /未知的 ComfyUI 文件类型/)
  assert.throws(() => client.localPathOf({ filename: 'passwd', subfolder: '../../etc', type: 'output' }), /越界/)
  assert.throws(() => client.localPathOf({ filename: '../passwd', type: 'output' }), /非法/)
})

// ── R-21/R-35 mediaTypeOf ────────────────────────────────────────────────

test('mediaTypeOf 覆盖图片/视频/音频/文本', () => {
  assert.equal(mediaTypeOf('a.gif'), 'image/gif')
  assert.equal(mediaTypeOf('a.bmp'), 'image/bmp')
  assert.equal(mediaTypeOf('a.webp'), 'image/webp')
  assert.equal(mediaTypeOf('a.mp4'), 'video/mp4')
  assert.equal(mediaTypeOf('a.mp3'), 'audio/mpeg')
  assert.equal(mediaTypeOf('a.txt'), 'text/plain')
})

// ── R-17 listOutputs / listWorkflowFiles ─────────────────────────────────

test('listOutputs：递归、type/filter 过滤与 limit/offset 分页', async (t) => {
  const root = await makeTempDir(t)
  const outputDir = join(root, 'output')
  await mkdir(join(outputDir, 'sub'), { recursive: true })
  await writeFile(join(outputDir, 'a.png'), 'a')
  await writeFile(join(outputDir, 'sub', 'b.mp4'), 'b')
  await writeFile(join(outputDir, 'c.wav'), 'c')
  const client = new ComfyClient(() => makeConfig({ comfyuiDirs: [root] }))

  const page = await client.listOutputs({ limit: 1, offset: 1 })
  assert.equal(page.length, 1)
  const videos = await client.listOutputs({ type: 'video' })
  assert.deepEqual(videos.map((item) => item.filename), ['b.mp4'])
  const filtered = await client.listOutputs({ filter: 'sub' })
  assert.deepEqual(filtered.map((item) => item.filename), ['b.mp4'])
  assert.equal((await client.listOutputs({ maxFiles: 2 })).length, 2)
})

test('listHistoryOutputs：远程无本机目录时按 history 队列顺序列出产出', async () => {
  stubFetch(() => jsonResponse({
    older: {
      prompt: [1],
      outputs: {
        1: { images: [{ filename: 'old.png', subfolder: '', type: 'output' }] },
      },
    },
    newer: {
      prompt: [2],
      outputs: {
        2: {
          images: [{ filename: 'new.png', subfolder: '', type: 'output' }],
          videos: [{ filename: 'clip.mp4', subfolder: 'clips', type: 'temp' }],
        },
      },
    },
  }))
  const client = new ComfyClient(() => makeConfig({ comfyuiDirs: [] }))
  const all = await client.listHistoryOutputs()
  assert.deepEqual(all.map((file) => file.filename), ['new.png', 'clip.mp4', 'old.png'])
  assert.equal(all[0].path, '')
  assert.equal(all[1].type, 'temp')
  assert.equal(all[1].kind, 'video')

  const filtered = await client.listHistoryOutputs({ filter: 'OLD', type: 'image' })
  assert.deepEqual(filtered.map((file) => file.filename), ['old.png'])
})

test('listWorkflowFiles：maxDepth 限制递归深度且 filter 匹配子目录', async (t) => {
  const root = await makeTempDir(t)
  const workflowsDir = join(root, 'workflows')
  await mkdir(join(workflowsDir, 'sub'), { recursive: true })
  await writeFile(join(workflowsDir, 'root.json'), '{}')
  await writeFile(join(workflowsDir, 'sub', 'nested.json'), '{}')
  const client = new ComfyClient(() => makeConfig({ workflowsDir }))

  const shallow = await client.listWorkflowFiles({ maxDepth: 0 })
  assert.deepEqual(shallow.map((item) => item.name), ['root'])
  const all = await client.listWorkflowFiles({ maxDepth: 1 })
  assert.deepEqual(all.map((item) => item.name).sort(), ['root', 'sub/nested'])
  const filtered = await client.listWorkflowFiles({ filter: 'sub/' })
  assert.deepEqual(filtered.map((item) => item.name), ['sub/nested'])
})
