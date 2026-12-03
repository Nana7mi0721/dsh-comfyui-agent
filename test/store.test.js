import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { WorkflowStore } from '../lib/store.js'

async function withTempStore(fn) {
  const dir = await mkdtemp(path.join(tmpdir(), 'dsh-workflow-store-'))
  try {
    return await fn(new WorkflowStore(dir), dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

test('WorkflowStore 保存、列出、按 id/name 查询、更新并删除', async () => {
  await withTempStore(async (store, dir) => {
    assert.equal(store.dataDir, dir)
    assert.equal(store.skillsDir, path.join(dir, 'skills'))

    const saved = await store.save({
      name: 'Portrait Studio',
      description: 'base workflow',
      tags: ['portrait', 'photo'],
      format: 'api',
      api: {
        1: { class_type: 'CLIPTextEncode', inputs: { text: 'a portrait' } },
        2: { class_type: 'SaveImage', inputs: { filename_prefix: 'portrait' } },
      },
      parameters: [],
      outputs: ['portrait_0001.png'],
      requireSkill: false,
    })

    assert.equal(saved.id, 'portrait-studio')
    assert.equal(saved.name, 'Portrait Studio')
    assert.equal(saved.description, 'base workflow')
    assert.deepEqual(saved.tags, ['portrait', 'photo'])
    assert.equal(saved.format, 'api')
    assert.equal(saved.nodeCount, 2)
    assert.ok(saved.createdAt)
    assert.ok(saved.updatedAt)

    const list = await store.list()
    assert.equal(list.length, 1)
    assert.equal(list[0].id, saved.id)

    assert.equal((await store.get('portrait-studio')).name, 'Portrait Studio')
    assert.equal((await store.get('PORTRAIT STUDIO')).id, saved.id)
    assert.equal(await store.get('missing'), undefined)

    const updated = await store.save({
      id: saved.id,
      name: 'Portrait Studio v2',
      description: 'updated workflow',
      tags: ['new-tag'],
    })
    assert.equal(updated.id, saved.id)
    assert.equal(updated.name, 'Portrait Studio v2')
    assert.equal(updated.description, 'updated workflow')
    assert.deepEqual(updated.tags, ['new-tag'])
    assert.equal(updated.createdAt, saved.createdAt)
    // 未显式给出的字段在更新时保留
    assert.deepEqual(updated.api, saved.api)
    assert.equal(updated.nodeCount, 2)

    assert.equal((await store.get('portrait studio v2')).id, saved.id)
    assert.equal((await store.list()).length, 1)

    const exported = await store.export(saved.id)
    assert.deepEqual(exported, updated)

    assert.equal(await store.remove('Portrait Studio v2'), true)
    assert.equal(await store.remove('missing'), false)
    assert.deepEqual(await store.list(), [])
  })
})

test('WorkflowStore 写入 workflows.json 使用临时文件且保留 version: 1', async () => {
  await withTempStore(async (store, dir) => {
    await store.save({
      name: 'Atomic Flow',
      format: 'canvas',
      graph: { nodes: [{ id: 1, type: 'KSampler' }] },
      tags: [],
    })

    const files = await readdir(dir)
    assert.ok(files.includes('workflows.json'))
    assert.equal(files.some((file) => file.endsWith('.tmp')), false)

    const raw = JSON.parse(await readFile(path.join(dir, 'workflows.json'), 'utf8'))
    assert.equal(raw.version, 1)
    assert.equal(raw.workflows.length, 1)
    assert.equal(raw.workflows[0].name, 'Atomic Flow')
    assert.equal(raw.workflows[0].nodeCount, 1)
  })
})

test('WorkflowStore 对损坏的 JSON 给出可读错误', async () => {
  await withTempStore(async (store, dir) => {
    await writeFile(path.join(dir, 'workflows.json'), '{ this is not json', 'utf8')
    await assert.rejects(() => store.list(), /工作流库文件损坏/)
  })
})

test('WorkflowStore 并发保存不会丢记录', async () => {
  await withTempStore(async (store) => {
    await Promise.all(Array.from({ length: 20 }, (_, index) => store.save({
      name: `并发工作流 ${index}`,
      format: 'api',
      api: { 1: { class_type: 'KSampler', inputs: { seed: index } } },
    })))
    const list = await store.list()
    assert.equal(list.length, 20)
    assert.equal(new Set(list.map((item) => item.name)).size, 20)
  })
})

test('WorkflowStore 拒绝含路径分隔符的 id', async () => {
  await withTempStore(async (store) => {
    await assert.rejects(
      () => store.save({ id: 'a/b', name: 'Bad Id', format: 'api', api: {} }),
      /路径分隔符/,
    )
    await assert.rejects(
      () => store.save({ id: 'a\\b', name: 'Bad Id 2', format: 'api', api: {} }),
      /路径分隔符/,
    )
  })
})

test('WorkflowStore 同名保存会更新而不是新增', async () => {
  await withTempStore(async (store) => {
    const first = await store.save({ name: 'Same Name', format: 'api', api: {}, tags: [] })
    const second = await store.save({ name: 'Same Name', format: 'api', api: {}, tags: ['updated'] })
    assert.equal(second.id, first.id)
    assert.equal((await store.list()).length, 1)
    assert.deepEqual((await store.list())[0].tags, ['updated'])
  })
})

test('WorkflowStore 拒绝技能包不接受的非法 id 与首尾空格', async () => {
  await withTempStore(async (store) => {
    for (const id of ['bad:id', 'bad*id', 'bad|id', '.. ', ' leading']) {
      await assert.rejects(
        () => store.save({ id, name: 'Bad Id', format: 'api', api: {} }),
        /非法字符|空格/,
      )
    }
    assert.equal((await store.list()).length, 0)
  })
})
