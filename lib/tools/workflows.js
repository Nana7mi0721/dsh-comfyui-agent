/** comfyui_workflows 工具。 */

import { readFile } from 'node:fs/promises'
import { resolve as resolvePath } from 'node:path'
import { convertGraphToApi } from '../graph.js'
import { buildParameterList, describeParams } from '../params.js'
import { ensureSkill, listSkills } from '../skillpack.js'
import {
  defineJsonTool,
  formatTime,
  outputClassTypes,
  PARAMETER_SCHEMA,
  parseTags,
  text,
  WORKFLOW_ITEM_SCHEMA,
} from './common.js'

/**
 * @param {{register: Function, clientFor: Function, getStore: Function}} context
 * @returns {void}
 */
export function registerWorkflowsTool(context) {
  const { register, clientFor, getStore } = context
  register(
    defineJsonTool({
      name: 'comfyui_workflows',
      description:
        '工作流入口。action=list：列出画布工作流与工作流库；action=params：查看某个工作流的可调参数（画布用 name，库条目用 id）；action=get：导出可提交的 API prompt；action=save：把画布工作流或 API 工作流存进库（自动生成命名参数与技能包）；action=export：导出库记录；action=delete：删除库记录。运行库工作流请用 comfyui_run 的 workflowId + parameters。',
      parameters: {
        action: { type: 'string', required: true, enum: ['list', 'params', 'get', 'save', 'export', 'delete'] },
        instance: { type: 'string', description: '可选：命名实例 id（默认 default）' },
        name: { type: 'string', description: '画布工作流文件名/相对路径（list/params/get），或 save 时的库名称' },
        id: { type: 'string', description: '工作流库 id（params/get/export/delete 优先于 name）' },
        path: { type: 'string', description: 'save 时从本机画布 JSON 或 API JSON 文件导入' },
        workflow: { type: 'json', description: 'save 时直接传入画布 graph 或 API prompt 对象' },
        description: { type: 'string', description: 'save 时的描述' },
        tags: { type: 'string', description: 'save 时的标签，逗号分隔' },
        requireSkill: { type: 'boolean', description: 'save 时是否要求先读技能包再运行（默认 true）' },
        detail: { type: 'string', enum: ['brief', 'full'], description: 'get 的详细度：brief（默认）只回节点摘要，full 回完整 API prompt' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            action: { type: 'string', required: true },
            workflows: { type: 'array', items: WORKFLOW_ITEM_SCHEMA, required: true },
            file: { type: 'string' },
            id: { type: 'string' },
            name: { type: 'string' },
            description: { type: 'string' },
            tags: { type: 'array', items: { type: 'string' } },
            parameters: { type: 'array', items: PARAMETER_SCHEMA },
            params: { type: 'array', items: { type: 'json' } },
            workflow: { type: 'json' },
            exported: { type: 'json' },
            nodes: { type: 'integer' },
            nodeCount: { type: 'integer' },
            format: { type: 'string' },
            warnings: { type: 'array', items: { type: 'string' } },
            skipped: { type: 'array', items: { type: 'string' } },
            message: { type: 'string' },
          },
        },
        render(args, value) {
          const blocks = []
          if (value.action === 'list') {
            if (value.workflows.length === 0) {
              blocks.push(text('没有找到工作流。先确认 ComfyUI 的画布工作流目录，或用 comfyui_workflows save 导入一个。'))
            } else {
              const library = value.workflows.filter((item) => item.source === 'library')
              const canvas = value.workflows.filter((item) => item.source !== 'library')
              if (library.length > 0) {
                blocks.push(text(
                  `工作流库（${library.length}）：\n${library.map((item) => {
                    const bits = [`[${item.id}] ${item.name}`, `${item.format}`, `${item.nodes} 节点`, `${item.parameterCount ?? 0} 参数`]
                    if (item.requireSkill) bits.push('需先读技能包')
                    if (item.skillSummary) bits.push(`技能摘要：${item.skillSummary}`)
                    return `- ${bits.join('｜')}`
                  }).join('\n')}`,
                ))
              }
              if (canvas.length > 0) {
                blocks.push(text(
                  `画布工作流（${canvas.length}）：\n${canvas.map((item) => `- ${item.name}（${item.nodes} 节点；输出：${item.outputs.join(' / ') || '无'}）`).join('\n')}`,
                ))
              }
              blocks.push(text('运行库工作流：comfyui_run { workflowId: "<id>", parameters: {...} }'))
            }
            if (value.warnings?.length) blocks.push(text(`提示：\n${value.warnings.map((item) => `- ${item}`).join('\n')}`))
            if (value.skipped?.length) blocks.push(text(`跳过：\n${value.skipped.map((item) => `- ${item}`).join('\n')}`))
            return blocks
          }
          if (value.action === 'get') {
            blocks.push(text(`工作流：${value.name ?? value.id ?? ''}`))
            blocks.push(text(JSON.stringify(value.workflow, null, 2)))
            blocks.push(text(`共 ${value.nodeCount ?? value.nodes ?? 0} 个 API 节点。`))
            return blocks
          }
          if (value.action === 'params') {
            const lines = [`工作流：${value.name ?? value.id ?? ''}`]
            if (value.parameters?.length) {
              lines.push('命名参数：')
              for (const item of value.parameters) {
                lines.push(`- ${item.name}（${item.type}${item.random ? '，随机' : ''}）${item.label && item.label !== item.name ? `：${item.label}` : ''}${item.default !== undefined ? `；默认 ${JSON.stringify(item.default)}` : ''}`)
              }
              lines.push('运行示例：comfyui_run { workflowId: "' + (value.id ?? '') + '", parameters: { ' + value.parameters.slice(0, 2).map((item) => `${item.name}: ...`).join(', ') + ' } }')
            } else {
              lines.push('没有识别到可调参数。')
            }
            if (value.params?.length) {
              lines.push('', '按节点分组的字段：')
              for (const group of value.params) {
                lines.push(`- ${group.id ?? group.nodeId ?? group.title ?? ''} ${group.class_type ?? group.classType ?? group.class ?? ''}`)
                for (const field of group.fields ?? []) lines.push(`  · ${field.name} = ${JSON.stringify(field.value)}${field.options ? `（可选：${field.options.join(' / ')}）` : ''}`)
              }
            }
            return [text(lines.join('\n'))]
          }
          const lines = [value.message ?? `已${value.action}`]
          if (value.id) lines.push(`id：${value.id}`)
          if (value.name) lines.push(`名称：${value.name}`)
          if (value.format) lines.push(`格式：${value.format}`)
          if (value.parameters?.length) lines.push(`命名参数（${value.parameters.length}）：${value.parameters.map((item) => item.name).join('、')}`)
          if (value.message) lines.push('')
          return [text(lines.join('\n'))]
        },
      },
      async execute(args) {
        const client = clientFor(args)
        const action = String(args.action)
        const store = getStore()
        const dataDir = store.dataDir
        if (action === 'list') {
          const files = await client.listWorkflowFiles()
          const objectInfo = await client.objectInfo().catch(() => undefined)
          const warnings = []
          let library = []
          try {
            library = await store.list()
          } catch (error) {
            warnings.push(`工作流库读取失败：${error.message}`)
          }
          const skills = await listSkills(dataDir).catch(() => [])
          const skillMap = new Map(skills.map((item) => [item.workflowId, item]))
          const workflows = []
          for (const record of library) {
            const skill = skillMap.get(record.id)
            workflows.push({
              name: record.name,
              nodes: record.nodeCount ?? 0,
              outputs: record.outputs ?? [],
              modified: formatTime(record.updatedAt),
              bytes: 0,
              id: record.id,
              source: 'library',
              description: record.description,
              tags: record.tags,
              parameterCount: Array.isArray(record.parameters) ? record.parameters.length : 0,
              format: record.format,
              requireSkill: record.requireSkill === true,
              skillSummary: skill?.summary,
            })
          }
          const skipped = []
          for (const file of files) {
            let converted
            try {
              const graph = await client.readWorkflow(file.name)
              converted = convertGraphToApi(graph.graph ?? graph, { objectInfo })
            } catch (error) {
              skipped.push(`${file.name}：读取失败（${error.message}）`)
              continue
            }
            if (converted.warnings?.length) warnings.push(...converted.warnings.map((item) => `${file.name}：${item}`))
            workflows.push({
              name: file.name,
              nodes: Object.keys(converted.prompt).length,
              outputs: outputClassTypes(converted.prompt, objectInfo),
              modified: formatTime(file.modified),
              bytes: Number(file.bytes) || 0,
              source: 'canvas',
              format: 'canvas',
            })
          }
          workflows.sort((a, b) => String(a.name).localeCompare(String(b.name), 'zh-CN'))
          return { action, workflows, file: client.workflowsDir, warnings, skipped }
        }

        if (action === 'save') {
          const name = typeof args.name === 'string' ? args.name.trim() : ''
          if (name === '') throw new Error('save 需要 name（工作流库名称）')
          let graph
          let api
          let format
          if (args.workflow !== undefined) {
            if (args.workflow === null || typeof args.workflow !== 'object') throw new Error('workflow 必须是 JSON 对象')
            if (Array.isArray(args.workflow?.nodes)) {
              graph = structuredClone(args.workflow)
              format = 'canvas'
            } else if (args.workflow?.prompt && typeof args.workflow.prompt === 'object' && !Array.isArray(args.workflow.prompt)) {
              api = structuredClone(args.workflow.prompt)
              format = 'api'
            } else {
              api = structuredClone(args.workflow)
              format = 'api'
            }
          } else if (typeof args.path === 'string' && args.path.trim() !== '') {
            const safePath = typeof client.assertWorkflowPath === 'function'
              ? await client.assertWorkflowPath(args.path.trim())
              : resolvePath(args.path.trim())
            const raw = JSON.parse(await readFile(safePath, 'utf8'))
            if (Array.isArray(raw?.nodes)) {
              graph = raw
              format = 'canvas'
            } else if (raw?.workflow && Array.isArray(raw.workflow.nodes)) {
              graph = raw.workflow
              format = 'canvas'
            } else if (raw?.prompt && typeof raw.prompt === 'object') {
              api = raw.prompt
              format = 'api'
            } else {
              api = raw
              format = 'api'
            }
          } else {
            const read = await client.readWorkflow(name)
            graph = read.graph
            format = 'canvas'
          }
          const objectInfo = await client.objectInfo().catch(() => undefined)
          let warnings = []
          let skipped = []
          if (graph) {
            const converted = convertGraphToApi(graph, { objectInfo })
            api = converted.prompt
            warnings = converted.warnings ?? []
            skipped = converted.skipped ?? []
          }
          if (api === null || typeof api !== 'object' || Object.keys(api).length === 0) {
            throw new Error('没有可保存的执行节点：请确认画布里有输出节点，或传入非空 API prompt')
          }
          const parameters = buildParameterList({ prompt: api }, objectInfo ?? {})
          const previous = await store.get(
            typeof args.id === 'string' && args.id.trim() !== '' ? args.id.trim() : name,
          ).catch(() => undefined)
          const record = await store.save({
            id: typeof args.id === 'string' ? args.id : undefined,
            name,
            ...(typeof args.description === 'string' ? { description: args.description } : {}),
            ...(args.tags !== undefined ? { tags: parseTags(args.tags) } : {}),
            format,
            graph,
            api,
            parameters,
            nodeCount: Object.keys(api).length,
            outputs: outputClassTypes(api),
            ...(args.requireSkill !== undefined ? { requireSkill: args.requireSkill !== false } : previous ? {} : { requireSkill: true }),
          })
          let skill
          try {
            skill = await ensureSkill(dataDir, record.id, { name: record.name, description: record.description, parameters })
          } catch (error) {
            try {
              if (previous) await store.save(previous)
              else await store.remove(record.id)
            } catch {}
            throw error
          }
          await store.save({ ...record, skillDir: `skills/${record.id}` })
          return {
            action: 'save', workflows: [], id: record.id, name: record.name, format,
            description: record.description, tags: record.tags, parameters,
            nodes: Object.keys(api).length, nodeCount: Object.keys(api).length,
            warnings, skipped,
            message: `已保存到工作流库${skill.created ? '，并生成技能包模板' : ''}。运行：comfyui_run { workflowId: "${record.id}", parameters: {...} }`,
          }
        }

        if (action === 'delete') {
          if (typeof args.id !== 'string' || args.id.trim() === '') throw new Error('delete 需要 id')
          const removed = await store.remove(args.id.trim())
          if (!removed) throw new Error(`工作流库没有这个 id：${args.id}`)
          return { action: 'delete', workflows: [], id: args.id.trim(), message: `已从工作流库删除 ${args.id}（技能包目录保留，如需清理请手动删除）。` }
        }

        if (typeof args.id === 'string' && args.id.trim() !== '') {
          const record = await store.get(args.id.trim())
          if (!record) throw new Error(`工作流库没有这个 id/name：${args.id}`)
          if (action === 'export') {
            return { action: 'export', workflows: [], id: record.id, name: record.name, exported: record, message: `已导出工作流「${record.name}」。` }
          }
          let prompt = record.api
          let warnings = []
          let skipped = []
          if (!prompt) {
            if (!record.graph) throw new Error(`工作流「${record.name}」没有 graph/api 数据`)
            const objectInfo = await client.objectInfo().catch(() => undefined)
            const converted = convertGraphToApi(record.graph, { objectInfo })
            prompt = converted.prompt
            warnings = converted.warnings ?? []
            skipped = converted.skipped ?? []
          }
          const objectInfo = await client.objectInfo().catch(() => undefined)
          const parameters = Array.isArray(record.parameters) && record.parameters.length > 0
            ? record.parameters
            : buildParameterList({ prompt }, objectInfo ?? {})
          if (action === 'get') {
            const detailed = args.detail === 'full'
            const workflow = detailed ? prompt : Object.fromEntries(Object.entries(prompt).map(([nodeId, node]) => [nodeId, { class_type: node.class_type, title: node?._meta?.title, inputs: Object.keys(node.inputs ?? {}) }]))
            return { action: 'get', workflows: [], id: record.id, name: record.name, workflow, nodeCount: Object.keys(prompt).length, warnings, skipped }
          }
          return {
            action: 'params', workflows: [], id: record.id, name: record.name,
            parameters,
            params: describeParams({ prompt }, objectInfo ?? {}),
            nodeCount: Object.keys(prompt).length,
            warnings, skipped,
          }
        }

        if (typeof args.name !== 'string' || args.name.trim() === '') {
          throw new Error('请提供 id（工作流库）或 name（画布工作流）')
        }
        const read = await client.readWorkflow(args.name.trim())
        const objectInfo = await client.objectInfo()
        const converted = convertGraphToApi(read.graph, { objectInfo })
        if (action === 'get') {
          const detailed = args.detail === 'full'
          const workflow = detailed ? converted.prompt : Object.fromEntries(Object.entries(converted.prompt).map(([nodeId, node]) => [nodeId, { class_type: node.class_type, title: node?._meta?.title, inputs: Object.keys(node.inputs ?? {}) }]))
          return { action: 'get', workflows: [], name: read.name, workflow, nodeCount: Object.keys(converted.prompt).length, warnings: converted.warnings, skipped: converted.skipped }
        }
        return {
          action: 'params', workflows: [], name: read.name,
          parameters: buildParameterList(converted, objectInfo),
          params: describeParams(converted, objectInfo),
          nodeCount: Object.keys(converted.prompt).length,
          warnings: converted.warnings, skipped: converted.skipped,
        }
      },
    }),
  )
}
