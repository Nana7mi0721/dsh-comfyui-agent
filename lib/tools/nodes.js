/** comfyui_nodes 工具。 */

import { convertGraphToApi } from '../graph.js'
import { defineJsonTool, text } from './common.js'

/**
 * @param {{register: Function, clientFor: Function, getStore: Function}} context
 * @returns {void}
 */
export function registerNodesTool(context) {
  const { register, clientFor, getStore } = context
  register(
    defineJsonTool({
      name: 'comfyui_nodes',
      description:
        '查询 ComfyUI 服务器支持的节点。action:"search"（默认）按关键字/分类搜索节点类名；action:"class" 返回指定类的输入定义；action:"missing" 检查某个工作流需要但服务器缺失的节点，并给出安装建议。为了省上下文，detail:"brief"（默认）只返回输入键名、类型与默认值。',
      parameters: {
        action: { type: 'string', enum: ['search', 'class', 'missing'], description: '默认 search' },
        instance: { type: 'string', description: '可选：命名实例 id（默认 default）' },
        filter: { type: 'string', description: '按类名/分类子串搜索（不区分大小写）' },
        category: { type: 'string', description: '按节点分类过滤（子串，不区分大小写）' },
        class: { type: 'string', description: '单个节点类名，取它的输入定义' },
        detail: { type: 'string', enum: ['brief', 'full'], description: '定义详细度，默认 brief' },
        workflowId: { type: 'string', description: 'missing 时查工作流库 id' },
        name: { type: 'string', description: 'missing 时查画布工作流名' },
        limit: { type: 'integer', description: '列表最多返回多少条（默认 60）' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            action: { type: 'string' },
            total: { type: 'integer', required: true },
            matches: { type: 'array', items: { type: 'string' }, required: true },
            truncated: { type: 'boolean', required: true },
            definition: { type: 'json' },
            missing: {
              type: 'array',
              items: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  class_type: { type: 'string', required: true },
                  count: { type: 'integer', required: true },
                  hint: { type: 'string', required: true },
                },
              },
            },
            required: { type: 'array', items: { type: 'string' } },
            available: { type: 'integer' },
            workflow: { type: 'string' },
          },
        },
        render(args, value) {
          if (value.action === 'missing') {
            if (!value.missing || value.missing.length === 0) return [text(`工作流「${value.workflow ?? ''}」需要的节点在服务器上都存在。`)]
            return [text(`工作流「${value.workflow ?? ''}」缺失 ${value.missing.length} 类节点：\n${value.missing.map((item) => `- ${item.class_type} ×${item.count}：${item.hint}`).join('\n')}`)]
          }
          if (value.definition !== undefined) return [text(`节点 ${args.class} 的定义：\n${JSON.stringify(value.definition, null, 1)}`)]
          if (value.matches.length === 0) return [text(`没有匹配的节点类。服务器共有 ${value.total} 个节点类。`)]
          return [text(`匹配 ${value.matches.length} 个节点类${value.truncated ? '（已截断，可用更具体的关键字）' : ''}：\n${value.matches.join('\n')}`)]
        },
      },
      async execute(args) {
        const client = clientFor(args)
        const action = typeof args.action === 'string' ? args.action : 'search'
        const objectInfo = await client.objectInfo()
        const names = Object.keys(objectInfo).sort()
        const brief = args.detail !== 'full'
        if (action === 'missing') {
          let prompt
          let workflowLabel
          if (typeof args.workflowId === 'string' && args.workflowId.trim() !== '') {
            const record = await getStore().get(args.workflowId.trim())
            if (!record) throw new Error(`工作流库里没有「${args.workflowId}」。`)
            workflowLabel = record.name
            if (record.api !== undefined) prompt = record.api
            else if (record.graph !== undefined) prompt = convertGraphToApi(record.graph, { objectInfo }).prompt
            else throw new Error(`工作流「${record.name}」没有 graph/api 数据。`)
          } else if (typeof args.name === 'string' && args.name.trim() !== '') {
            const read = await client.readWorkflow(args.name.trim())
            workflowLabel = read.name
            prompt = convertGraphToApi(read.graph, { objectInfo }).prompt
          } else {
            throw new Error('action:"missing" 需要 workflowId（工作流库）或 name（画布工作流）')
          }
          const grouped = new Map()
          for (const node of Object.values(prompt ?? {})) {
            const classType = typeof node?.class_type === 'string' ? node.class_type : undefined
            if (classType === undefined || objectInfo[classType] !== undefined) continue
            grouped.set(classType, (grouped.get(classType) ?? 0) + 1)
          }
          const missing = [...grouped.entries()].map(([classType, count]) => ({
            class_type: classType,
            count,
            hint: '缺少该节点类：安装提供此节点的自定义节点包（可在 ComfyUI Registry 搜索类名或所属节点包）。',
          }))
          return { action, total: names.length, matches: [], truncated: false, missing, required: [...grouped.keys()].sort(), available: names.length, workflow: workflowLabel }
        }
        if (action === 'class') {
          const className = typeof args.class === 'string' ? args.class : ''
          const definition = objectInfo[className]
          if (definition === undefined) return { action, total: names.length, matches: [], truncated: false, definition: { error: `服务器上没有节点类 ${className}` } }
          let input = definition.input
          if (brief && input && typeof input === 'object') {
            const briefSpec = (spec) => {
              if (!Array.isArray(spec)) {
                return {
                  type: spec?.type,
                  default: spec?.default,
                  options: Array.isArray(spec?.options) ? spec.options : undefined,
                }
              }
              const type = spec[0]
              const options = spec[1] && typeof spec[1] === 'object' ? spec[1] : {}
              return {
                type: Array.isArray(type) ? 'COMBO' : type,
                default: options.default,
                options: Array.isArray(type) ? type : (Array.isArray(options.options) ? options.options : undefined),
                ...(typeof options.min === 'number' ? { min: options.min } : {}),
                ...(typeof options.max === 'number' ? { max: options.max } : {}),
                ...(typeof options.step === 'number' ? { step: options.step } : {}),
              }
            }
            input = Object.fromEntries(Object.entries(input).map(([group, value]) => {
              if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
                return [group, Object.fromEntries(Object.entries(value).map(([name, spec]) => [name, briefSpec(spec)]))]
              }
              return [group, briefSpec(value)]
            }))
          }
          return { action, total: names.length, matches: [], truncated: false, definition: { name: className, input, output: definition.output, output_name: definition.output_name, output_node: definition.output_node, category: definition.category } }
        }
        const filter = typeof args.filter === 'string' ? args.filter.toLowerCase() : undefined
        const category = typeof args.category === 'string' ? args.category.toLowerCase() : undefined
        const limit = typeof args.limit === 'number' && args.limit > 0 ? Math.min(args.limit, 400) : 60
        const matched = names.filter((name) => {
          if (filter !== undefined && !name.toLowerCase().includes(filter)) return false
          if (category !== undefined && !String(objectInfo[name]?.category ?? '').toLowerCase().includes(category)) return false
          return true
        })
        return { action, total: names.length, matches: matched.slice(0, limit), truncated: matched.length > limit, definition: undefined }
      },
    }),
  )
}
