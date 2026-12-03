/**
 * 资产索引测试：原子写入、去重、过滤与索引删除。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AssetStore, kindForFilename, mediaTypeForFilename } from '../lib/assets.js'

async function withTempDir(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-comfyui-assets-'))
  try {
    return await fn(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

test('AssetStore.record 写入 version:1 原子文件，并按 filename+subfolder+type+bytes 去重', async () => {
  await withTempDir(async (dir) => {
    const store = new AssetStore(dir)
    const files = [
      { filename: 'a.png', subfolder: '', type: 'output', bytes: 10, kind: 'image' },
      { filename: 'a.png', subfolder: '', type: 'output', bytes: 10, kind: 'image' },
      { filename: 'b.mp4', subfolder: 'clips', type: 'temp', bytes: 20, kind: 'video' },
    ]
    const added = await store.record({
      promptId: 'prompt-1',
      workflowId: 'demo',
      source: 'test',
      files,
      media: [{ name: 'a.png', width: 640, height: 480, bytes: 10 }],
    })

    assert.equal(added.length, 2)
    const image = added.find((asset) => asset.filename === 'a.png')
    assert.equal(image.width, 640)
    assert.equal(image.height, 480)
    assert.equal(image.mediaType, 'image/png')
    assert.equal(image.url, '/comfyui/media?file=a.png&subfolder=&type=output&instance=default')

    const persisted = JSON.parse(await readFile(join(dir, 'assets.json'), 'utf8'))
    assert.equal(persisted.version, 1)
    assert.equal(persisted.assets.length, 2)
    assert.deepEqual((await readdir(dir)).filter((name) => name.endsWith('.tmp')), [])

    const again = await store.record({ promptId: 'prompt-1', files })
    assert.equal(again.length, 0, '相同文件不应重复记录')
    assert.equal((await store.list()).length, 2)
  })
})

test('AssetStore.list 支持 kind/workflowId/limit 过滤，remove 只删索引', async () => {
  await withTempDir(async (dir) => {
    const store = new AssetStore(dir)
    const added = await store.record({
      promptId: 'p',
      workflowId: 'w1',
      files: [
        { filename: 'one.png', subfolder: '', type: 'output', bytes: 1, kind: 'image' },
        { filename: 'two.wav', subfolder: '', type: 'output', bytes: 2, kind: 'audio' },
      ],
    })
    assert.equal((await store.list({ kind: 'image' })).length, 1)
    assert.equal((await store.list({ workflowId: 'w1' })).length, 2)
    assert.equal((await store.list({ workflowId: 'other' })).length, 0)
    assert.equal((await store.list({ limit: 1 })).length, 1)
    assert.equal(await store.has('one.png', '', 'output'), true)
    assert.equal(await store.has('one.png', 'nested', 'output'), false)

    assert.equal(await store.remove(added[0].id), true)
    assert.equal(await store.remove('missing'), false)
    assert.equal((await store.list()).length, 1)
  })
})

test('AssetStore.record 并发调用不会丢记录', async () => {
  await withTempDir(async (dir) => {
    const store = new AssetStore(dir)
    const batches = Array.from({ length: 12 }, (_, index) => ({
      promptId: `prompt-${index}`,
      files: [{ filename: `file-${index}.png`, subfolder: '', type: 'output', bytes: index + 1, kind: 'image' }],
    }))
    const added = await Promise.all(batches.map((batch) => store.record(batch)))
    assert.equal(added.flat().length, 12)
    const persisted = JSON.parse(await readFile(join(dir, 'assets.json'), 'utf8'))
    assert.equal(persisted.assets.length, 12)
  })
})

test('AssetStore 按实例隔离同名资产并支持查找', async () => {
  await withTempDir(async (dir) => {
    const store = new AssetStore(dir)
    const base = { filename: 'same.png', subfolder: '', type: 'output', bytes: 10, kind: 'image' }
    const added = await Promise.all([
      store.record({ instance: 'default', files: [base] }),
      store.record({ instance: 'remote-1', files: [base] }),
    ])
    assert.equal(added.flat().length, 2)
    assert.equal((await store.list()).length, 2)
    assert.equal((await store.list({ instance: 'remote-1' })).length, 1)
    const remote = await store.find({ filename: 'same.png', type: 'output', instance: 'remote-1' })
    assert.equal(remote.instance, 'remote-1')
    assert.equal(remote.filename, 'same.png')
    assert.match(remote.url, /instance=remote-1/)
  })
})

test('媒体类型与 kind 辅助函数', () => {
  assert.equal(mediaTypeForFilename('a.PNG'), 'image/png')
  assert.equal(mediaTypeForFilename('a.mp4'), 'video/mp4')
  assert.equal(mediaTypeForFilename('a.unknown'), 'application/octet-stream')
  assert.equal(kindForFilename('a.jpg'), 'image')
  assert.equal(kindForFilename('a.webm'), 'video')
  assert.equal(kindForFilename('a.flac'), 'audio')
  assert.equal(kindForFilename('a.txt'), 'file')
})
