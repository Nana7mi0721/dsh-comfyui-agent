/** comfyui_batch 工具。 */

import { mapComfyError } from '../errors.js'
import { TEMPLATE_NAMES } from '../templates.js'
import {
  BATCH_RUN_SCHEMA,
  defineJsonTool,
  imageBlocks,
  saveImageAttachment,
  text,
} from './common.js'
import { buildPrompt } from './prompt.js'

/**
 * @param {any} context - 工具注册上下文。
 * @returns {void}
 */
export function registerBatchTool(context) {
  const {
    register,
    runtime,
    clientFor,
    getStore,
    getAssets,
    getAudit,
    lastState,
    lastStateError,
    skillRead,
    sctx,
  } = context
  register(
    defineJsonTool({
      name: 'comfyui_batch',
      timeoutMs: runtime.toolTimeoutMs ?? 2_400_000,
      description:
        '参数扫描/批处理。给 workflowId（工作流库）或 template（txt2img/img2img/inpaint），sweep 的每个键是一个候选值数组，工具会做笛卡尔积后逐个串行运行。例：sweep:{seed:[1,2,3], steps:[20,30]}。默认最多 12 个组合，硬上限 24。每个组合返回独立 promptId、参数、种子和产出；失败不会中断整批。',
      parameters: {
        instance: { type: 'string', description: '可选：命名实例 id（默认 default）' },
        workflowId: { type: 'string', description: '工作流库 id（与 template 二选一）' },
        template: { type: 'string', enum: TEMPLATE_NAMES, description: '内置模板（' + TEMPLATE_NAMES.join(' / ') + '）' },
        parameters: { type: 'json', description: '库工作流的基础命名参数（sweep 会覆盖同名键）' },
        params: { type: 'json', description: '模板的基础参数（sweep 会覆盖同名键）' },
        sweep: { type: 'json', required: true, description: '参数扫描表：每个键为候选值数组，例如 {"seed":[1,2],"steps":[20,30]}' },
        maxCombinations: { type: 'integer', description: '最多组合数（默认 12，最大 24）' },
        maxImages: { type: 'integer', description: '每个组合最多回显几张图（默认 1，最大 4）' },
        wait: { type: 'boolean', description: '是否等待每个组合完成（默认 true）' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            total: { type: 'integer', required: true },
            completed: { type: 'integer', required: true },
            runs: { type: 'array', items: BATCH_RUN_SCHEMA, required: true },
            notes: { type: 'array', items: { type: 'string' }, required: true },
          },
        },
        render(args, value) {
          const lines = [`批处理完成：${value.completed}/${value.total} 个组合`]
          const blocks = []
          for (const run of value.runs) {
            lines.push(`- #${run.index + 1} ${run.status}${run.promptId ? `｜${run.promptId}` : ''}${run.error ? `｜${run.error}` : ''}`)
            if (run.parameters && Object.keys(run.parameters).length > 0) lines.push(`  参数：${Object.entries(run.parameters).map(([key, item]) => `${key}=${JSON.stringify(item)}`).join('，')}`)
            if (Array.isArray(run.images) && run.images.length > 0) blocks.push(...imageBlocks(run.images))
          }
          for (const note of value.notes) lines.push(`- ${note}`)
          return [text(lines.join('\n')), ...blocks]
        },
      },
      async execute(args, exec) {
        const client = clientFor(args)
        const sweep = args.sweep
        if (sweep === null || typeof sweep !== 'object' || Array.isArray(sweep) || Object.keys(sweep).length === 0) {
          throw new Error('sweep 必须是非空对象，例如 {"seed":[1,2,3]}')
        }
        const keys = Object.keys(sweep)
        const valueLists = []
        for (const key of keys) {
          const list = sweep[key]
          if (!Array.isArray(list) || list.length === 0) throw new Error(`sweep.${key} 必须是非空数组`)
          valueLists.push(list)
        }
        const combinations = []
        const walk = (index, current) => {
          if (index === keys.length) { combinations.push({ ...current }); return }
          for (const value of valueLists[index]) walk(index + 1, { ...current, [keys[index]]: value })
        }
        walk(0, {})
        const cap = typeof args.maxCombinations === 'number' ? Math.max(1, Math.min(Math.trunc(args.maxCombinations), 24)) : 12
        if (combinations.length > 24) throw new Error(`组合数 ${combinations.length} 超过硬上限 24，请拆成多批。`)
        if (combinations.length > cap) throw new Error(`组合数 ${combinations.length} 超过上限 ${cap}；可显式提高 maxCombinations（最大 24）或拆批。`)
        const config = runtime.config()
        const baseParameters = args.parameters && typeof args.parameters === 'object' && !Array.isArray(args.parameters) ? args.parameters : undefined
        const baseParams = args.params && typeof args.params === 'object' && !Array.isArray(args.params) ? args.params : undefined
        const maxImages = typeof args.maxImages === 'number' ? Math.max(0, Math.min(Math.trunc(args.maxImages), 4)) : 1
        const maxInlineBytes = Number.isFinite(Number(config?.maxInlineImageBytes)) ? Number(config.maxInlineImageBytes) : 15 * 1024 * 1024
        const notes = []
        const runs = []
        const instance = typeof client.instanceId === 'string' && client.instanceId !== '' ? client.instanceId : 'default'
        for (let index = 0; index < combinations.length; index++) {
          const combination = combinations[index]
          const parameters = baseParameters === undefined ? { ...combination } : { ...baseParameters, ...combination }
          const params = baseParams === undefined ? { ...combination } : { ...baseParams, ...combination }
          const runNotes = []
          try {
            const built = await buildPrompt(
              { workflowId: args.workflowId, template: args.template, parameters: args.workflowId ? parameters : undefined, params: args.template ? params : undefined },
              { client, config, randomize: true, notes: runNotes, store: getStore(), skillRead, lastState },
            )
            const submitted = await client.queuePrompt(built.prompt)
            if (submitted.nodeErrors !== undefined) throw new Error(`工作流校验失败：${JSON.stringify(submitted.nodeErrors)}`)
            if (typeof submitted.promptId !== 'string' || submitted.promptId.length === 0) throw new Error('ComfyUI 没有返回 prompt_id')
            if (args.wait === false) {
              runs.push({ index, promptId: submitted.promptId, status: 'submitted', parameters: combination, seeds: built.seeds, files: [], images: [], notes: runNotes })
              continue
            }
            const entry = await client.waitForCompletion(submitted.promptId, { assumeExists: true })
            const media = client.collectMedia(entry)
            const assetFiles = media.map((item) => ({ ...item, instance, path: client.localPathOf(item) }))
            const files = media.map((item) => ({ filename: item.filename, subfolder: item.subfolder ?? '', kind: item.kind, path: client.localPathOf(item) }))
            const images = []
            for (const item of media.filter((entryItem) => entryItem.kind === 'image').slice(0, maxImages)) {
              try {
                const data = await client.fetchMedia(item)
                if (data.length > maxInlineBytes) {
                  runNotes.push(`图片 ${item.filename} 超过回显上限（${data.length} > ${maxInlineBytes} 字节），只给文件路径：${client.localPathOf(item)}`)
                  continue
                }
                const saved = await saveImageAttachment(sctx, data, item.filename)
                if (saved) images.push(saved)
              } catch (error) {
                runNotes.push(`取回 ${item.filename} 失败：${error instanceof Error ? error.message : String(error)}`)
              }
            }
            const firstImage = assetFiles.find((item) => item.kind === 'image')
            if (firstImage) {
              lastState.value = firstImage.filename
              lastState.media = firstImage
              lastState.instance = instance
              lastState.client = client
            }
            const run = { index, promptId: submitted.promptId, status: 'done', parameters: combination, seeds: built.seeds, files, images, notes: runNotes }
            runs.push(run)
            try {
              await getAssets().record({
                instance,
                promptId: submitted.promptId,
                workflowId: built.workflowId,
                source: 'batch',
                files: assetFiles,
                media: images,
              })
            } catch (error) {
              runNotes.push(`资产索引记录失败：${error instanceof Error ? error.message : String(error)}`)
            }
            await getAudit().append({ promptId: submitted.promptId, workflowId: built.workflowId, source: 'batch', status: 'done', seeds: built.seeds, parameters: combination })
          } catch (error) {
            const mapped = mapComfyError(error)
            lastStateError.value = mapped.message
            runs.push({ index, status: 'error', parameters: combination, seeds: [], files: [], images: [], notes: runNotes, error: mapped.message })
            await getAudit().append({ promptId: undefined, workflowId: args.workflowId, source: 'batch', status: 'error', seeds: [], parameters: combination, error: mapped.message })
          }
        }
        const completed = runs.filter((run) => run.status === 'done' || run.status === 'submitted').length
        if (runs.some((run) => run.status === 'error')) notes.push('部分组合失败，详见每个 run 的 error。')
        return { total: combinations.length, completed, runs, notes }
      },
    }),
  )
}
