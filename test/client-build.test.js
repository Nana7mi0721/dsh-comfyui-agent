import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

const root = fileURLToPath(new URL('..', import.meta.url))
const buildScript = fileURLToPath(new URL('../scripts/build-client.js', import.meta.url))

test('lib/client.js 由 lib/client 源码生成且保持同步', () => {
  const result = spawnSync(process.execPath, [buildScript, '--check'], {
    cwd: root,
    encoding: 'utf8',
  })
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /一致/)
})
