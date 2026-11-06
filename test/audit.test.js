/**
 * audit.js 纯逻辑测试。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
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
    const { appendFile } = await import('node:fs/promises')
    await appendFile(join(dir, 'runs.jsonl'), '{bad json\n', 'utf8')
    const rows = await log.list()
    assert.equal(rows[0].corrupt, true)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
