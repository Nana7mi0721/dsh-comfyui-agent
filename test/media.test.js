/**
 * 媒体代理测试：本机流式读取、Range、HEAD、405 与路径穿越拒绝。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable, Writable } from 'node:stream'
import {
  createMediaHandler,
  isSafeMediaQuery,
  parseRangeHeader,
  registerMediaRoute,
} from '../lib/media.js'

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

function request(method, url, headers = {}) {
  return { method, url, headers }
}

function assetsWith(has) {
  return { has }
}

async function withTempFile(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-comfyui-media-'))
  try {
    const filePath = join(dir, 'image.png')
    await writeFile(filePath, Buffer.from('0123456789'))
    return await fn(filePath)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

test('GET 本机文件支持 Range 206，HEAD 无 body', async () => {
  await withTempFile(async (filePath) => {
    const handler = createMediaHandler({
      client: { localPathOf: () => filePath, fetchMedia: async () => Buffer.alloc(0) },
      assets: assetsWith(async () => true),
    })

    const rangeRes = new MockResponse()
    await handler(request('GET', '/comfyui/media?file=image.png&subfolder=&type=output', { range: 'bytes=2-5' }), rangeRes)
    assert.equal(rangeRes.statusCode, 206)
    assert.equal(rangeRes.headers['Content-Range'], 'bytes 2-5/10')
    assert.equal(rangeRes.headers['Content-Length'], '4')
    assert.equal(rangeRes.body.toString(), '2345')

    const headRes = new MockResponse()
    await handler(request('HEAD', '/comfyui/media?file=image.png&subfolder=&type=output'), headRes)
    assert.equal(headRes.statusCode, 200)
    assert.equal(headRes.headers['Content-Length'], '10')
    assert.equal(headRes.body.length, 0)
  })
})

test('SVG 媒体响应带 nosniff、CSP sandbox 与 attachment', async () => {
  await withTempFile(async (filePath) => {
    const handler = createMediaHandler({
      client: { localPathOf: () => filePath, fetchMedia: async () => Buffer.alloc(0) },
      assets: assetsWith(async () => true),
    })
    const res = new MockResponse()
    await handler(request('GET', '/comfyui/media?file=evil.svg&subfolder=&type=output'), res)
    assert.equal(res.statusCode, 200)
    assert.equal(res.headers['X-Content-Type-Options'], 'nosniff')
    assert.match(res.headers['Content-Security-Policy'], /sandbox/)
    assert.equal(res.headers['Content-Disposition'], 'attachment')
  })
})

test('本机不可用时回退 fetchMedia，并支持后缀 Range', async () => {
  const fetched = []
  const handler = createMediaHandler({
    client: {
      localPathOf: () => undefined,
      fetchMedia: async (file) => {
        fetched.push(file)
        return Buffer.from('abcdefghij')
      },
    },
    assets: assetsWith(async () => true),
  })
  const res = new MockResponse()
  await handler(request('GET', '/comfyui/media?file=video.mp4&subfolder=&type=temp', { range: 'bytes=-3' }), res)
  assert.equal(res.statusCode, 206)
  assert.equal(res.headers['Content-Range'], 'bytes 7-9/10')
  assert.equal(res.body.toString(), 'hij')
  assert.deepEqual(fetched[0], { filename: 'video.mp4', subfolder: '', type: 'temp' })
})

test('远端媒体优先流式转发 Range 与 206 响应', async () => {
  const calls = []
  const handler = createMediaHandler({
    client: {
      localPathOf: () => undefined,
      async streamMedia(file, options) {
        calls.push({ file, options })
        return new Response(Readable.toWeb(Readable.from(Buffer.from('2345'))), {
          status: 206,
          headers: {
            'content-range': 'bytes 2-5/10',
            'content-length': '4',
          },
        })
      },
    },
    assets: assetsWith(async () => true),
  })
  const res = new MockResponse()
  await handler(request('GET', '/comfyui/media?file=video.mp4&type=output', { range: 'bytes=2-5' }), res)
  assert.equal(res.statusCode, 206)
  assert.equal(res.headers['Content-Range'], 'bytes 2-5/10')
  assert.equal(res.headers['Content-Length'], '4')
  assert.equal(res.body.toString(), '2345')
  assert.deepEqual(calls, [{
    file: { filename: 'video.mp4', subfolder: '', type: 'output' },
    options: { range: 'bytes=2-5', method: 'GET' },
  }])
})

test('远端 HEAD 使用流式探测但不转发 body', async () => {
  const calls = []
  const handler = createMediaHandler({
    client: {
      localPathOf: () => undefined,
      async streamMedia(file, options) {
        calls.push({ file, options })
        return new Response(Readable.toWeb(Readable.from(Buffer.from('ignored'))), {
          status: 200,
          headers: { 'content-length': '7' },
        })
      },
    },
    assets: assetsWith(async () => true),
  })
  const res = new MockResponse()
  await handler(request('HEAD', '/comfyui/media?file=clip.mp4&type=output'), res)
  assert.equal(res.statusCode, 200)
  assert.equal(res.headers['Content-Length'], '7')
  assert.equal(res.body.length, 0)
  assert.equal(calls[0].options.method, 'GET')
})

test('媒体代理按资产实例选择对应客户端', async () => {
  const selected = []
  const handler = createMediaHandler({
    client(instance) {
      selected.push(instance)
      if (instance !== 'remote-1') throw new Error(`未知实例：${instance}`)
      return {
        localPathOf: () => undefined,
        async streamMedia() {
          return new Response('remote', { status: 200, headers: { 'content-length': '6' } })
        },
      }
    },
    assets: {
      async find(query) {
        if (query.instance !== 'remote-1') return undefined
        return { filename: 'clip.mp4', subfolder: '', type: 'output', instance: 'remote-1' }
      },
    },
  })
  const res = new MockResponse()
  await handler(request('GET', '/comfyui/media?file=clip.mp4&type=output&instance=remote-1'), res)
  assert.equal(res.statusCode, 200)
  assert.equal(res.body.toString(), 'remote')
  assert.deepEqual(selected, ['remote-1'])
})

test('媒体代理无 instance 参数时固定查默认实例，避免同名远程资产串流', async () => {
  const selected = []
  const queries = []
  const handler = createMediaHandler({
    client(instance) {
      selected.push(instance)
      return {
        localPathOf: () => undefined,
        async streamMedia() {
          return new Response(instance, {
            status: 200,
            headers: { 'content-length': String(instance.length) },
          })
        },
      }
    },
    assets: {
      async find(query) {
        queries.push(query)
        if (query.instance === 'default') {
          return { filename: 'same.png', subfolder: '', type: 'output', instance: 'default' }
        }
        return { filename: 'same.png', subfolder: '', type: 'output', instance: 'remote-1' }
      },
    },
  })
  const res = new MockResponse()
  await handler(request('GET', '/comfyui/media?file=same.png&type=output'), res)
  assert.equal(res.statusCode, 200)
  assert.equal(res.body.toString(), 'default')
  assert.deepEqual(queries, [{ filename: 'same.png', subfolder: '', type: 'output', instance: 'default' }])
  assert.deepEqual(selected, ['default'])
})

test('405、路径穿越和白名单外文件均拒绝', async () => {
  let hasCalls = 0
  const handler = createMediaHandler({
    client: { localPathOf: () => undefined, fetchMedia: async () => Buffer.alloc(0) },
    assets: assetsWith(async () => {
      hasCalls++
      return false
    }),
  })

  const methodRes = new MockResponse()
  await handler(request('POST', '/comfyui/media?file=a.png&type=output'), methodRes)
  assert.equal(methodRes.statusCode, 405)
  assert.equal(methodRes.headers.Allow, 'GET, HEAD')
  assert.equal(JSON.parse(methodRes.body.toString()).error.code, 'method_not_allowed')

  const traversalRes = new MockResponse()
  await handler(request('GET', '/comfyui/media?file=../secret.png&type=output'), traversalRes)
  assert.equal(traversalRes.statusCode, 400)
  assert.equal(JSON.parse(traversalRes.body.toString()).error.code, 'invalid_media_path')
  assert.equal(hasCalls, 0, '非法路径不应查资产索引')

  const missingRes = new MockResponse()
  await handler(request('GET', '/comfyui/media?file=missing.png&type=output'), missingRes)
  assert.equal(missingRes.statusCode, 404)
  assert.equal(JSON.parse(missingRes.body.toString()).error.code, 'media_not_found')
})

test('Range 解析与安全查询校验', () => {
  assert.deepEqual(parseRangeHeader('bytes=0-3', 10), { start: 0, end: 3 })
  assert.deepEqual(parseRangeHeader('bytes=-2', 10), { start: 8, end: 9 })
  assert.deepEqual(parseRangeHeader('bytes=5-', 10), { start: 5, end: 9 })
  assert.equal(parseRangeHeader('bytes=10-', 10), 'invalid')
  assert.equal(parseRangeHeader('bytes=0-1,4-5', 10), 'invalid')
  assert.equal(parseRangeHeader(undefined, 10), null)

  assert.equal(isSafeMediaQuery('a.png', ''), true)
  assert.equal(isSafeMediaQuery('a.png', 'sub/dir'), true)
  assert.equal(isSafeMediaQuery('a.png', '/etc'), false)
  assert.equal(isSafeMediaQuery('a.png', 'C:/Windows'), false)
  assert.equal(isSafeMediaQuery('../a.png', ''), false)
  assert.equal(isSafeMediaQuery('a/b.png', ''), false)
  assert.equal(isSafeMediaQuery('a.png', '../../etc'), false)
})

test('registerMediaRoute 注册 exact 路由并返回 disposer', () => {
  const calls = []
  const webServer = {
    register(options) {
      calls.push(options)
      return () => calls.push('disposed')
    },
  }
  const dispose = registerMediaRoute(webServer, {
    client: { localPathOf: () => undefined, fetchMedia: async () => Buffer.alloc(0) },
    assets: assetsWith(async () => true),
  })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].kind, 'exact')
  assert.equal(calls[0].path, '/comfyui/media')
  assert.equal(typeof calls[0].handler, 'function')
  dispose()
  assert.equal(calls[1], 'disposed')
})
