/** comfyui_queue 工具。 */

import { mapComfyError } from '../errors.js'
import {
  defineJsonTool,
  QUEUE_FILE_SCHEMA,
  QUEUE_HISTORY_ITEM_SCHEMA,
  QUEUE_ITEM_SCHEMA,
  text,
} from './common.js'

/**
 * @param {{register: Function, clientFor: Function, getQueue: Function, jobs: Map<string, any>}} context
 * @returns {void}
 */
export function registerQueueTool(context) {
  const { register, clientFor, getQueue, jobs } = context
  register(
    defineJsonTool({
      name: 'comfyui_queue',
      description:
        '查看和管理 ComfyUI 的运行队列。action:"list"（默认）看正在运行与等待的任务；action:"status" 查某个 prompt_id 的进度（包括 wait:false 提交的任务）；action:"cancel" 取消等待中的任务或中断正在运行的任务；action:"clear" 清空等待队列；action:"history" 看最近完成/失败的任务与产出文件。',
      parameters: {
        instance: { type: 'string', description: '可选：命名实例 id（默认 default）' },
        promptId: { type: 'string', description: '任务 id（action 为 status/cancel 时必填；wait:false 返回的 prompt_id 也可以查）' },
        limit: { type: 'integer', description: 'history 返回条数（默认 10，最多 100）' },
        action: { type: 'string', enum: ['list', 'status', 'cancel', 'clear', 'history'], description: '默认 list' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            action: { type: 'string', required: true },
            running: { type: 'array', items: QUEUE_ITEM_SCHEMA, required: true },
            pending: { type: 'array', items: QUEUE_ITEM_SCHEMA, required: true },
            items: { type: 'array', items: QUEUE_HISTORY_ITEM_SCHEMA, required: true },
            promptId: { type: 'string' },
            status: { type: 'string' },
            completed: { type: 'boolean' },
            error: { type: 'string' },
            outputs: { type: 'array', items: QUEUE_FILE_SCHEMA },
            number: { type: 'integer' },
            nodeCount: { type: 'integer' },
            position: { type: 'integer' },
            cancelled: { type: 'boolean' },
            cleared: { type: 'boolean' },
            count: { type: 'integer' },
            message: { type: 'string' },
            errorCode: { type: 'string' },
            suggestion: { type: 'string' },
            source: { type: 'string' },
            submittedAt: { type: 'string' },
            seeds: { type: 'array', items: { type: 'integer' } },
            registered: { type: 'boolean' },
          },
        },
        render(args, value) {
          const labels = { pending: '等待中', running: '运行中', completed: '已完成', failed: '失败', not_found: '未找到', error: '查询失败' }
          const statusLabel = (status) => labels[status] ?? status
          if (value.errorCode !== undefined) return [text(`${value.message}\n建议：${value.suggestion}`)]
          if (value.action === 'list') {
            const lines = [`ComfyUI 队列：运行 ${value.running.length} 个，等待 ${value.pending.length} 个。`]
            for (const item of value.running) lines.push(`- [运行] ${item.promptId ?? '未知 id'}${item.number === undefined ? '' : `｜序号 ${item.number}`}${item.nodeCount === undefined ? '' : `｜${item.nodeCount} 个节点`}`)
            for (const item of value.pending) lines.push(`- [等待第 ${item.position ?? '?'} 位] ${item.promptId ?? '未知 id'}${item.number === undefined ? '' : `｜序号 ${item.number}`}${item.nodeCount === undefined ? '' : `｜${item.nodeCount} 个节点`}`)
            if (value.running.length === 0 && value.pending.length === 0) lines.push('队列为空。')
            return [text(lines.join('\n'))]
          }
          if (value.action === 'status') {
            const lines = [`任务 ${value.promptId ?? ''}：${statusLabel(value.status)}`]
            if (value.number !== undefined) lines.push(`队列序号：${value.number}`)
            if (value.position !== undefined) lines.push(`等待位置：第 ${value.position} 位`)
            if (value.nodeCount !== undefined) lines.push(`节点数：${value.nodeCount}`)
            if (value.source !== undefined) lines.push(`来源：${value.source}${value.submittedAt === undefined ? '' : `｜提交于 ${value.submittedAt}`}`)
            if (value.seeds !== undefined && value.seeds.length > 0) lines.push(`种子：${value.seeds.join('、')}`)
            if (value.message !== undefined) lines.push(value.message)
            return [text(lines.join('\n'))]
          }
          if (value.action === 'cancel') {
            return [text(`${value.message ?? (value.cancelled ? '已取消任务。' : '任务没有取消。')}\nprompt_id：${value.promptId ?? ''}`)]
          }
          if (value.action === 'clear') {
            return [text(`已清空 ComfyUI 等待队列${value.count === undefined ? '' : `，移除 ${value.count} 个等待任务`}。`)]
          }
          if (value.items.length === 0) return [text('ComfyUI 历史记录为空。')]
          const lines = [`最近 ${value.items.length} 条历史记录：`]
          for (const item of value.items) {
            const outputPart = Array.isArray(item.outputs) && item.outputs.length > 0 ? `｜产出 ${item.outputs.length} 个文件` : ''
            lines.push(`- ${item.promptId}｜${statusLabel(item.status)}${item.number === undefined ? '' : `｜序号 ${item.number}`}${item.error === undefined ? '' : `｜${item.error}`}${outputPart}`)
          }
          return [text(lines.join('\n'))]
        },
      },
      async execute(args) {
        const client = clientFor(args)
        const action = typeof args.action === 'string' ? args.action : 'list'
        const promptId = typeof args.promptId === 'string' ? args.promptId.trim() : undefined
        const local = promptId === undefined || promptId === '' ? undefined : jobs.get(promptId)
        const base = { action, running: [], pending: [], items: [] }
        try {
          if (action === 'list') {
            const listing = await getQueue(client).list()
            return { ...base, running: listing.running, pending: listing.pending, count: listing.running.length + listing.pending.length }
          }
          if (action === 'status') {
            if (promptId === undefined || promptId === '') throw new Error('action:status 需要 promptId')
            const result = await getQueue(client).status(promptId)
            return {
              ...base,
              ...result,
              ...(local === undefined ? {} : { source: local.source, submittedAt: local.submittedAt, seeds: Array.isArray(local.seeds) ? local.seeds : [] }),
              registered: local !== undefined,
              ...(result.status === 'not_found' && local !== undefined ? { message: '进程内有这个任务的提交记录，但 ComfyUI 队列与历史里已经找不到它（可能被清理或重启过）。' } : {}),
            }
          }
          if (action === 'cancel') {
            if (promptId === undefined || promptId === '') throw new Error('action:cancel 需要 promptId')
            const result = await getQueue(client).cancel(promptId)
            if (result.cancelled) jobs.delete(promptId)
            return { ...base, ...result, ...(local === undefined ? {} : { source: local.source, seeds: Array.isArray(local.seeds) ? local.seeds : [] }), registered: local !== undefined, count: result.cancelled ? 1 : 0 }
          }
          if (action === 'clear') {
            const result = await getQueue(client).clear()
            return { ...base, cleared: result.cleared, count: result.count, message: `已清空等待队列，移除 ${result.count} 个任务。` }
          }
          if (action === 'history') {
            const result = await getQueue(client).history(args.limit)
            const items = result.items.map((item) => ({ ...item, ...(jobs.get(item.promptId)?.source === undefined ? {} : { source: jobs.get(item.promptId).source }) }))
            return { ...base, items, count: items.length }
          }
          throw new Error(`不支持的 action「${action}」，可用 list/status/cancel/clear/history`)
        } catch (error) {
          const mapped = mapComfyError(error)
          return { ...base, status: 'error', promptId, errorCode: mapped.errorCode, message: mapped.message, suggestion: mapped.suggestion, cancelled: false, cleared: false, seeds: [], registered: local !== undefined }
        }
      },
    }),
  )
}
