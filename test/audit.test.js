/**
 * audit.js 纯逻辑测试。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { appendFile, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AuditLog } from '../lib/audit.js'

test('AuditLog 追加成功/失败记录并可按倒序读取', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'comfy-audit-'))
  try {
    const log = new AuditLog(dir)
    assert.equal(await log.append({ promptId: 'p1', status: 'done', seconds: 1.2, seeds: [1] }), true)
    assert.equal(await log.append({ promptId: 'p2', status: 'error', error: 'boom' }), true)
    const raw = await readFile(join(dir, 'runs.jsonl'), 'utf8')
    assert.equal(raw.trim().split('\n').length, 2)
    const rows = await log.list(10)
    assert.equal(rows.length, 2)
    assert.equal(rows[0].promptId, 'p2')
    assert.equal(rows[1].promptId, 'p1')
    assert.ok(rows[0].ts)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('AuditLog 对损坏行容错，文件不存在返回空数组', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'comfy-audit-'))
  try {
    const log = new AuditLog(dir)
    assert.deepEqual(await log.list(), [])
    await log.append({ promptId: 'ok', status: 'done' })
    await readFile(join(dir, 'runs.jsonl'), 'utf8')
    // 手工追加坏行
    await appendFile(join(dir, 'runs.jsonl'), '{bad json\n', 'utf8')
    const rows = await log.list()
    assert.equal(rows[0].corrupt, true)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('AuditLog 尾部增量读取并接着读取轮转文件', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'comfy-audit-'))
  try {
    const lines = Array.from({ length: 80 }, (_, index) => JSON.stringify({ promptId: `p${index}`, status: 'done' }))
    await writeFile(join(dir, 'runs.jsonl.1'), `${lines.slice(0, 40).join('\n')}\n`, 'utf8')
    await writeFile(join(dir, 'runs.jsonl'), `${lines.slice(40).join('\n')}\n`, 'utf8')
    const rows = await new AuditLog(dir).list(100)
    assert.equal(rows.length, 80)
    assert.equal(rows[0].promptId, 'p79')
    assert.equal(rows[39].promptId, 'p40')
    assert.equal(rows[40].promptId, 'p39')
    assert.equal(rows[79].promptId, 'p0')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('AuditLog 并发追加不丢记录，超过 10MB 后轮转', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'comfy-audit-'))
  try {
    const log = new AuditLog(dir)
    await Promise.all(Array.from({ length: 100 }, (_, index) => log.append({ promptId: `c${index}`, status: 'done' })))
    assert.equal((await log.list(100)).length, 100)

    await writeFile(join(dir, 'runs.jsonl'), 'x'.repeat(10 * 1024 * 1024), 'utf8')
    assert.equal(await log.append({ promptId: 'after-rotate', status: 'done' }), true)
    assert.ok((await stat(join(dir, 'runs.jsonl.1'))).size >= 10 * 1024 * 1024)
    assert.ok((await stat(join(dir, 'runs.jsonl'))).size < 1024)
    const rows = await log.list(2)
    assert.equal(rows[0].promptId, 'after-rotate')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('AuditLog 并发 list 与轮转 append 串行，不重复返回旧记录', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'comfy-audit-'))
  try {
    const log = new AuditLog(dir)
    const records = Array.from({ length: 200 }, (_, index) => JSON.stringify({
      promptId: `before-${index}`,
      status: 'done',
      payload: 'x'.repeat(60000),
    }))
    await writeFile(join(dir, 'runs.jsonl'), `${records.join('\n')}\n`, 'utf8')
    assert.ok((await stat(join(dir, 'runs.jsonl'))).size > 10 * 1024 * 1024)

    const listing = log.list(500)
    const appended = log.append({ promptId: 'after-rotate', status: 'done' })
    const [rows, written] = await Promise.all([listing, appended])

    assert.equal(written, true)
    assert.equal(rows.length, 200)
    const ids = rows.map((row) => row.promptId)
    assert.equal(new Set(ids).size, 200, '同一条记录不应从当前文件与轮转文件重复读取')
    assert.equal(ids.includes('after-rotate'), false)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
