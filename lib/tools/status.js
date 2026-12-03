/** comfyui_status 工具。 */

import { detectModels } from '../templates.js'
import { defineJsonTool, text } from './common.js'

/**
 * @param {{register: Function, runtime: any, clientFor: Function, getStore: Function, lastStateError: {value?: string}}} context
 * @returns {void}
 */
export function registerStatusTool(context) {
  const { register, runtime, clientFor, getStore, lastStateError } = context
  register(
    defineJsonTool({
      name: 'comfyui_status',
      description:
        '检查本地 ComfyUI 是否在线，并报告本机路径（ComfyUI 目录、用户保存的画布工作流目录、输出目录）、队列长度与可用模型清单。开始任何 ComfyUI 工作前先调它一次。',
      parameters: {
        instance: { type: 'string', description: '可选：命名实例 id（默认 default）；用 comfyui_status 查看可用实例' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            connected: { type: 'boolean', required: true },
            version: { type: 'string' },
            error: { type: 'string' },
            baseUrl: { type: 'string', required: true },
            comfyuiDir: { type: 'string', required: true },
            workflowsDir: { type: 'string', required: true },
            outputDir: { type: 'string', required: true },
            dataDir: { type: 'string', required: true },
            workflowCount: { type: 'integer', required: true },
            libraryCount: { type: 'integer', required: true },
            queueRunning: { type: 'integer', required: true },
            queuePending: { type: 'integer', required: true },
            models: {
              type: 'object',
              additionalProperties: false,
              required: true,
              properties: {
                checkpoints: { type: 'array', items: { type: 'string' }, required: true },
                diffusionModels: { type: 'array', items: { type: 'string' }, required: true },
                textEncoders: { type: 'array', items: { type: 'string' }, required: true },
                vaes: { type: 'array', items: { type: 'string' }, required: true },
              },
            },
            devices: { type: 'json' },
            instances: { type: 'json' },
            lastError: { type: 'string' },
          },
        },
        render(args, value) {
          const lines = []
          if (value.connected) lines.push(`ComfyUI 在线：${value.baseUrl}（版本 ${value.version ?? '未知'}）`)
          else lines.push(`ComfyUI 离线：${value.baseUrl}${value.error ? `（${value.error}）` : ''}`, '请确认绘世启动器已启动 ComfyUI，或改插件配置里的 baseUrl。')
          lines.push(`队列：运行 ${value.queueRunning} / 等待 ${value.queuePending}`)
          lines.push(`ComfyUI 目录：${value.comfyuiDir}`)
          lines.push(`画布工作流目录：${value.workflowsDir}（${value.workflowCount} 个）`)
          lines.push(`工作流库：${value.dataDir}（${value.libraryCount} 个）`)
          lines.push(`输出目录：${value.outputDir}`)
          if (Array.isArray(value.devices) && value.devices.length > 0) {
            for (const device of value.devices) {
              const total = Number(device.vramTotal) > 0 ? `${Math.round(Number(device.vramTotal) / 1024 / 1024)} MB` : '未知'
              const free = Number(device.vramFree) > 0 ? `${Math.round(Number(device.vramFree) / 1024 / 1024)} MB` : '未知'
              lines.push(`GPU：${device.name ?? '未知'}（显存 ${free} / ${total} 可用）`)
            }
          }
          if (Array.isArray(value.instances) && value.instances.length > 1) lines.push(`实例：${value.instances.map((item) => `${item.id}${item.name ? `(${item.name})` : ''}`).join('、')}`)
          if (value.lastError) lines.push(`最近错误：${value.lastError}`)
          if (value.connected) {
            const models = value.models
            const line = (label, list) => (list.length === 0 ? `${label}：无` : `${label}（${list.length}）：${list.slice(0, 8).join('、')}${list.length > 8 ? ' …' : ''}`)
            lines.push(line('checkpoints', models.checkpoints), line('diffusion_models', models.diffusionModels), line('text_encoders', models.textEncoders), line('vae', models.vaes))
          }
          return [text(lines.join('\n'))]
        },
      },
      async execute(args) {
        const client = clientFor(args)
        const config = runtime.config()
        const ping = await client.ping()
        const stats = ping.ok ? await client.systemStats().catch(() => undefined) : undefined
        const queue = ping.ok ? await client.queue().catch(() => undefined) : undefined
        const files = await client.listWorkflowFiles()
        const store = getStore()
        const library = await store.list().catch(() => [])
        const models = ping.ok ? await detectModels(client) : { checkpoints: [], diffusionModels: [], textEncoders: [], vaes: [] }
        const rawDevices = Array.isArray(stats?.devices) ? stats.devices : []
        const devices = rawDevices.map((device, index) => ({
          index,
          name: typeof device?.name === 'string' ? device.name : undefined,
          type: typeof device?.type === 'string' ? device.type : undefined,
          vramTotal: Number(device?.vram_total) || undefined,
          vramFree: Number(device?.vram_free) || undefined,
        }))
        let instances
        try {
          instances = typeof runtime.listInstances === 'function' ? await runtime.listInstances() : undefined
        } catch {}
        if (instances === undefined && Array.isArray(config?.instances)) {
          instances = config.instances.map((item) => ({ id: item.id, name: item.name, baseUrl: item.baseUrl }))
        }
        return {
          connected: ping.ok,
          version: ping.ok ? String(stats?.system?.comfyui_version ?? ping.version ?? 'unknown') : undefined,
          error: ping.ok ? undefined : ping.error,
          baseUrl: typeof client.base === 'string' && client.base !== '' ? client.base : config.baseUrl,
          comfyuiDir: typeof client.comfyuiDir === 'string' ? client.comfyuiDir : config.comfyuiDir,
          workflowsDir: client.workflowsDir,
          outputDir: client.outputDir,
          dataDir: store.dataDir,
          workflowCount: files.length,
          libraryCount: library.length,
          queueRunning: queue?.queue_running?.length ?? 0,
          queuePending: queue?.queue_pending?.length ?? 0,
          models,
          devices,
          instances,
          lastError: lastStateError.value,
        }
      },
    }),
  )
}
