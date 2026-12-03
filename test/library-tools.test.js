/**
 * v0.3 工具层整合测试：工作流库、命名参数、技能包门禁。
 *
 * 不依赖真实 ComfyUI；@deepseek-ai/dsh-tools 用内存 stub，工作流库存到临时目录。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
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

/** 注册工具并返回 name→definition 的 Map。 */
function collectTools(client, config) {
  const tools = new Map()
  const sctx = {
    tools: {
      register(definition) {
        tools.set(definition.name, definition)
        return () => {}
      },
    },
  }
  const disposers = registerComfyUITools(sctx, {
    client,
    config: () => config,
    toolTimeoutMs: 2_400_000,
  })
  assert.equal(disposers.length, 8)
  return tools
}

/** 返回一个足够跑通库工作流的假 client。 */
function makeClient() {
  const state = { lastPrompt: undefined }
  return {
    state,
    async listWorkflowFiles() {
      return []
    },
    async objectInfo() {
      return {}
    },
    async readWorkflow() {
      throw new Error('本测试不读取画布工作流')
    },
    async queuePrompt(prompt) {
      state.lastPrompt = prompt
      return { promptId: 'prompt-1' }
    },
    async waitForCompletion() {
      return {}
    },
    collectMedia() {
      return []
    },
    localPathOf(item) {
      return item.filename
    },
    inputImageExists() {
      return true
    },
  }
}

const API_WORKFLOW = {
  1: { class_type: 'CLIPTextEncode', inputs: { text: 'old prompt' }, _meta: { title: 'Positive' } },
  2: { class_type: 'EmptyLatentImage', inputs: { width: 512, height: 512, batch_size: 1 } },
  3: { class_type: 'KSampler', inputs: { seed: 1, steps: 20, cfg: 7 } },
  4: { class_type: 'SaveImage', inputs: { filename_prefix: 'test' } },
}

test('工作流库 save → list → params → skill gate → run 全链路', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-comfyui-library-'))
  try {
    const client = makeClient()
    const tools = collectTools(client, {
      dataDir: dir,
      baseUrl: 'http://127.0.0.1:8188',
      comfyuiDir: dir,
      workflowsDir: dir,
      outputDir: dir,
    })
    const workflows = tools.get('comfyui_workflows')
    const run = tools.get('comfyui_run')
    const skill = tools.get('comfyui_skill')

    assert.ok(workflows && run && skill, '应注册 comfyui_workflows / comfyui_run / comfyui_skill')

    const saved = await workflows.execute({
      action: 'save',
      name: 'Demo',
      description: '演示工作流',
      tags: 'demo, test',
      workflow: API_WORKFLOW,
    })
    assert.equal(saved.id, 'demo')
    assert.equal(saved.format, 'api')
    assert.ok(saved.parameters.some((item) => item.name === 'prompt' && item.type === 'string'))
    assert.ok(saved.parameters.some((item) => item.name === 'seed' && item.random === true))

    const listed = await workflows.execute({ action: 'list' })
    const library = listed.workflows.find((item) => item.id === 'demo')
    assert.ok(library, 'list 应包含库条目')
    assert.equal(library.source, 'library')
    assert.equal(library.parameterCount, saved.parameters.length)
    assert.equal(library.requireSkill, true)

    const params = await workflows.execute({ action: 'params', id: 'demo' })
    assert.ok(params.parameters.some((item) => item.name === 'prompt'))
    assert.ok(params.params.length > 0)

    await assert.rejects(
      () => run.execute({ workflowId: 'demo', parameters: { prompt: 'new prompt' } }),
      /技能包/,
      '未读技能包时运行应被拒绝',
    )

    const read = await skill.execute({ action: 'read', workflowId: 'demo' })
    assert.match(read.content, /Demo/)
    assert.equal(read.path, 'SKILL.md')

    const result = await run.execute({ workflowId: 'demo', parameters: { prompt: 'new prompt', seed: 42 } })
    assert.equal(result.status, 'done')
    assert.equal(result.source, '工作流库「Demo」')
    assert.deepEqual(result.seeds, [42])
    assert.equal(client.state.lastPrompt['1'].inputs.text, 'new prompt')
    assert.equal(client.state.lastPrompt['3'].inputs.seed, 42)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('comfyui_skill list 合并 requireSkill，write/append/mkdir/delete 可操作技能包', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-comfyui-skills-'))
  try {
    const client = makeClient()
    const tools = collectTools(client, { dataDir: dir, baseUrl: 'http://127.0.0.1:8188', comfyuiDir: dir })
    const workflows = tools.get('comfyui_workflows')
    const skill = tools.get('comfyui_skill')
    await workflows.execute({ action: 'save', name: 'SkillDemo', workflow: API_WORKFLOW })

    const listed = await skill.execute({ action: 'list' })
    assert.equal(listed.skills.length, 1)
    assert.equal(listed.skills[0].workflowId, 'skilldemo')
    assert.equal(listed.skills[0].requireSkill, true)

    const written = await skill.execute({ action: 'write', workflowId: 'skilldemo', path: 'references/notes.md', content: 'hello' })
    assert.equal(written.path, 'references/notes.md')
    assert.equal(written.bytes, 5)
    const appended = await skill.execute({ action: 'append', workflowId: 'skilldemo', path: 'references/notes.md', content: '\nworld' })
    assert.equal(appended.path, 'references/notes.md')
    assert.equal(appended.bytes, 6)
    const read = await skill.execute({ action: 'read', workflowId: 'skilldemo', path: 'references/notes.md' })
    assert.equal(read.content, 'hello\nworld')

    await skill.execute({ action: 'mkdir', workflowId: 'skilldemo', path: 'assets' })
    await skill.execute({ action: 'delete', workflowId: 'skilldemo', path: 'references/notes.md' })
    await assert.rejects(
      () => skill.execute({ action: 'read', workflowId: 'skilldemo', path: 'references/notes.md' }),
      /不存在|无法读取|ENOENT|no such file/i,
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('comfyui_run 的 parameters 不接受非工作流库运行', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-comfyui-params-'))
  try {
    const client = makeClient()
    const tools = collectTools(client, { dataDir: dir, baseUrl: 'http://127.0.0.1:8188', comfyuiDir: dir })
    await assert.rejects(
      () => tools.get('comfyui_run').execute({ workflow: API_WORKFLOW, parameters: { prompt: 'x' } }),
      /parameters 只用于运行工作流库/,
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('comfyui_workflows save 非法 id 不落库，更新时保留未传元数据', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-comfyui-save-meta-'))
  try {
    const client = makeClient()
    const tools = collectTools(client, { dataDir: dir, baseUrl: 'http://127.0.0.1:8188', comfyuiDir: dir })
    const workflows = tools.get('comfyui_workflows')
    await assert.rejects(
      () => workflows.execute({ action: 'save', id: 'bad:id', name: 'Bad', workflow: API_WORKFLOW }),
      /非法字符/,
    )
    assert.equal((await workflows.execute({ action: 'list' })).workflows.length, 0)

    await workflows.execute({ action: 'save', name: 'Meta', workflow: API_WORKFLOW, description: 'keep', tags: 'a,b', requireSkill: false })
    await workflows.execute({ action: 'save', name: 'Meta', workflow: API_WORKFLOW })
    const exported = await workflows.execute({ action: 'export', id: 'meta' })
    assert.equal(exported.exported.description, 'keep')
    assert.deepEqual(exported.exported.tags, ['a', 'b'])
    assert.equal(exported.exported.requireSkill, false)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
