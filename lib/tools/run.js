/** comfyui_run 工具。 */

import { mapComfyError } from '../errors.js'
import { TEMPLATE_NAMES } from '../templates.js'
import {
  defineJsonTool,
  imageBlocks,
  IMAGE_SCHEMA,
  saveImageAttachment,
  text,
  toComfyToolError,
} from './common.js'
import { buildPrompt } from './prompt.js'

/**
 * @param {any} context - 工具注册上下文。
 * @returns {void}
 */
export function registerRunTool(context) {
  const {
    register,
    runtime,
    clientFor,
    getStore,
    getAssets,
    getAudit,
    jobs,
    pruneJobs,
    lastState,
    lastStateError,
    skillRead,
    sctx,
  } = context
  register(
    defineJsonTool({
      name: 'comfyui_run',
      timeoutMs: runtime.toolTimeoutMs ?? 2_400_000,
      description:
        '运行一次 ComfyUI 出图/处理：四选一给 workflowId（工作流库 id，推荐）、file（用户保存的画布工作流名）、template（txt2img / img2img / inpaint 内置模板）、或 workflow（自己写的 API 工作流对象）。库工作流用 parameters 按名字传参（如 {"prompt":"...","seed":123}）；其余方式用 inputs 按节点 id 覆盖输入（如 {"76":{"seed":123}}）。默认同步等待并把产出的图片直接返回；视频等长任务给 wait:false，拿到 prompt_id 后用 resume 收结果。',
      parameters: {
        instance: { type: 'string', description: '可选：命名实例 id（默认 default）' },
        workflowId: { type: 'string', description: '工作流库 id（见 comfyui_workflows list），优先于 file/template/workflow' },
        file: { type: 'string', description: '画布工作流名（见 comfyui_workflows list）' },
        template: { type: 'string', enum: TEMPLATE_NAMES, description: '内置模板（' + TEMPLATE_NAMES.join(' / ') + '）' },
        workflow: { type: 'json', description: '直接给的 API 工作流（{ "3": { class_type, inputs } }）' },
        parameters: { type: 'json', description: '工作流库的命名参数：按 comfyui_workflows params 返回的 name 传值' },
        params: { type: 'json', description: '模板参数：prompt/negative/width/height/steps/cfg/seed/sampler/scheduler/checkpoint/diffusionModel/textEncoder/vae/batch/denoise/image' },
        inputs: { type: 'json', description: '按节点 id 覆盖输入：{ "节点id": { "字段": 值 } }' },
        savePrefix: { type: 'string', description: '输出文件名前缀（仅模板）' },
        randomizeSeed: { type: 'boolean', description: 'true（默认）时把没被显式覆盖的种子随机化，保证每次出图不一样；false 则严格照工作流里存的种子跑' },
        wait: { type: 'boolean', description: '是否同步等结果（默认 true）' },
        maxImages: { type: 'integer', description: '最多把几张图带回对话（默认 4，最多 12；0 表示只给文件路径、不回显图）' },
        resume: { type: 'string', description: '收某个已提交 prompt_id 的结果（配合 wait:false 或超时后使用）' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            promptId: { type: 'string', required: true },
            status: { type: 'string', required: true },
            seconds: { type: 'number' },
            source: { type: 'string', required: true },
            workflowId: { type: 'string' },
            nodeCount: { type: 'integer', required: true },
            seeds: { type: 'array', items: { type: 'integer' }, required: true },
            files: {
              type: 'array',
              required: true,
              items: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  filename: { type: 'string', required: true },
                  subfolder: { type: 'string', required: true },
                  kind: { type: 'string', required: true },
                  path: { type: 'string', required: true },
                },
              },
            },
            images: { type: 'array', items: IMAGE_SCHEMA, required: true },
            notes: { type: 'array', items: { type: 'string' }, required: true },
            error: { type: 'string' },
          },
        },
        render(args, value) {
          const blocks = []
          const countPart = value.source === 'resume' ? '' : `${value.nodeCount} 个节点`
          const secondsPart = value.seconds === undefined ? '' : `用时 ${value.seconds.toFixed(1)} 秒`
          const detail = [countPart, secondsPart].filter(Boolean).join('，')
          const lines = [`ComfyUI 运行${value.status === 'error' ? '失败' : value.status === 'submitted' ? '已提交' : '完成'}：${value.source}${detail ? `（${detail}）` : ''}`]
          lines.push(`prompt_id：${value.promptId}`)
          if (value.seeds.length > 0) lines.push(`种子：${value.seeds.join('、')}`)
          for (const file of value.files) lines.push(`产出：${file.path}`)
          for (const note of value.notes) lines.push(`- ${note}`)
          if (value.status === 'submitted') lines.push(`用 comfyui_run { resume: ${JSON.stringify(value.promptId)} } 收结果。`)
          if (value.error) lines.push(value.error)
          if (value.images.length === 0 && value.files.length === 0 && value.status === 'done') lines.push('这次运行没有产出文件。')
          blocks.push(text(lines.join('\n')))
          blocks.push(...imageBlocks(value.images))
          return blocks
        },
      },
      async execute(args, exec) {
        const client = clientFor(args)
        try {
          const config = runtime.config()
          const randomize = args.randomizeSeed !== false
          const configuredMax = Number.isFinite(Number(config?.maxInlineImages)) ? Number(config.maxInlineImages) : 4
          const maxImages = typeof args.maxImages === 'number' ? Math.max(0, Math.min(Math.trunc(args.maxImages), 12)) : Math.max(0, Math.min(Math.trunc(configuredMax), 12))
          const maxInlineBytes = Number.isFinite(Number(config?.maxInlineImageBytes)) ? Number(config.maxInlineImageBytes) : 15 * 1024 * 1024
          const notes = []
          const instance = typeof client.instanceId === 'string' && client.instanceId !== '' ? client.instanceId : 'default'

          const auditRun = async (record) => {
            await getAudit().append({ promptId: record.promptId, workflowId: record.workflowId, source: record.source ?? 'run', status: record.status, seconds: record.seconds, seeds: record.seeds ?? [], parameters: args.parameters ?? args.params, error: record.error })
          }

          const recordRunAssets = async (result, workflowId) => {
            try {
              await getAssets().record({
                instance,
                promptId: result.promptId,
                workflowId,
                source: result.source,
                files: result._assetFiles ?? [],
                media: result.images,
              })
            } catch (error) {
              notes.push(`资产索引记录失败：${error instanceof Error ? error.message : String(error)}`)
            }
          }

          const collect = async (promptId, source, nodeCount, seconds) => {
            const entry = await client.waitForCompletion(promptId, { assumeExists: source !== 'resume', onTick: () => {} })
            const media = client.collectMedia(entry)
            const assetFiles = media.map((item) => ({ ...item, instance, path: client.localPathOf(item) }))
            const files = assetFiles.map((item) => ({ filename: item.filename, subfolder: item.subfolder ?? '', kind: item.kind, path: item.path }))
            const images = []
            const seenImages = new Set()
            let duplicateImages = 0
            const wanted = media
              .filter((item) => item.kind === 'image')
              .sort((a, b) => (a.type === 'temp' ? 1 : 0) - (b.type === 'temp' ? 1 : 0))
            let examined = 0
            for (const item of wanted) {
              if (images.length >= maxImages) break
              examined++
              try {
                const data = await client.fetchMedia(item)
                if (data.length > maxInlineBytes) {
                  notes.push(`图片 ${item.filename} 超过回显上限（${data.length} > ${maxInlineBytes} 字节），只给文件路径：${client.localPathOf(item)}`)
                  continue
                }
                const saved = await saveImageAttachment(sctx, data, item.filename)
                if (!saved) {
                  notes.push(`图片存不进附件服务，文件在：${client.localPathOf(item)}`)
                  continue
                }
                if (seenImages.has(saved.attachmentId)) {
                  duplicateImages++
                  continue
                }
                seenImages.add(saved.attachmentId)
                images.push(saved)
              } catch (error) {
                notes.push(`取回 ${item.filename} 失败：${error instanceof Error ? error.message : String(error)}`)
              }
            }
            if (duplicateImages > 0) notes.push(`有 ${duplicateImages} 个产出与上面某张图内容完全相同（同一张图的不同文件名，已省略重复回显）。`)
            if (examined < wanted.length) notes.push(`这次产出 ${wanted.length} 张图，只回显了 ${images.length} 张（maxImages=${maxImages}）；其余文件路径见上面的产出清单。`)
            const otherMedia = media.filter((item) => item.kind !== 'image')
            if (otherMedia.length > 0) notes.push(`另有 ${otherMedia.length} 个非图片产出（视频/音频/文本），文件路径见上面的产出清单。`)
            const firstImage = assetFiles.find((item) => item.kind === 'image')
            if (firstImage) {
              lastState.value = firstImage.filename
              lastState.media = firstImage
              lastState.instance = instance
              lastState.client = client
            }
            return { promptId, status: 'done', seconds, source, nodeCount, seeds: [], files, images, notes, error: undefined, _assetFiles: assetFiles }
          }

          if (typeof args.resume === 'string' && args.resume.length > 0) {
            const started = Date.now()
            const collected = await collect(args.resume, 'resume', 0, undefined)
            await recordRunAssets(collected, jobs.get(args.resume)?.workflowId)
            const { _assetFiles, ...result } = collected
            const seconds = (Date.now() - started) / 1000
            await auditRun({ promptId: args.resume, workflowId: jobs.get(args.resume)?.workflowId, source: 'resume', status: 'done', seconds, seeds: [] })
            jobs.delete(args.resume)
            return { ...result, seconds }
          }

          const { prompt, source, seeds, workflowId } = await buildPrompt(args, { client, config, randomize, notes, store: getStore(), skillRead, lastState })

          const submitted = await client.queuePrompt(prompt)
          if (submitted.nodeErrors !== undefined) {
            const detail = Object.entries(submitted.nodeErrors).map(([id, node]) => {
              const errors = Array.isArray(node?.errors) ? node.errors : []
              const messages = errors.map((item) => item?.message ?? item?.details).filter((message) => message !== undefined)
              return `${id}: ${messages.length > 0 ? messages.join('；') : '校验失败'}`
            }).join('\n')
            const error = new Error(`工作流校验失败：\n${detail}`)
            error.nodeErrors = submitted.nodeErrors
            throw error
          }
          if (typeof submitted.promptId !== 'string' || submitted.promptId.length === 0) throw new Error('ComfyUI 没有返回 prompt_id，提交可能失败了。')
          notes.push(...(submitted.number === undefined ? [] : [`队列序号 ${submitted.number}`]))

          if (args.wait === false) {
            jobs.set(submitted.promptId, { source, submittedAt: new Date().toISOString(), nodeCount: Object.keys(prompt).length, seeds, workflowId })
            pruneJobs()
            await auditRun({ promptId: submitted.promptId, workflowId, source, status: 'submitted', seconds: undefined, seeds })
            return { promptId: submitted.promptId, status: 'submitted', seconds: undefined, source, workflowId, nodeCount: Object.keys(prompt).length, seeds, files: [], images: [], notes: [...notes, `已提交但没等结果（wait:false）。用 comfyui_run { resume: ${JSON.stringify(submitted.promptId)} } 收结果，或用 comfyui_queue { action: "status", promptId: ${JSON.stringify(submitted.promptId)} } 查进度。`], error: undefined }
          }
          const started = Date.now()
          const collected = await collect(submitted.promptId, source, Object.keys(prompt).length, undefined)
          await recordRunAssets(collected, workflowId)
          jobs.delete(submitted.promptId)
          const { _assetFiles, ...result } = collected
          const seconds = (Date.now() - started) / 1000
          await auditRun({ promptId: submitted.promptId, workflowId, source, status: 'done', seconds, seeds })
          const limitedFiles = result.files.slice(0, 8)
          const limitedNotes = result.notes.slice(0, 12)
          if (result.files.length > 8) limitedNotes.push(`另有 ${result.files.length - 8} 个产出文件未列出（见资产索引）。`)
          if (result.notes.length > 12) limitedNotes.push(`另有 ${result.notes.length - 12} 条提示未显示。`)
          return { ...result, files: limitedFiles, notes: limitedNotes, seconds, seeds, workflowId }
        } catch (error) {
          const mapped = mapComfyError(error)
          lastStateError.value = mapped.message
          await getAudit().append({ promptId: typeof args.resume === 'string' ? args.resume : undefined, workflowId: args.workflowId, source: 'run', status: 'error', seeds: [], parameters: args.parameters ?? args.params, error: mapped.message })
          throw toComfyToolError(error)
        }
      },
    }),
  )
}
