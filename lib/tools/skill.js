/** comfyui_skill 工具。 */

import {
  appendSkillFile,
  deleteSkillFile,
  listSkills,
  mkdirSkill,
  readSkillFile,
  writeSkillFile,
} from '../skillpack.js'
import { defineJsonTool, SKILL_ITEM_SCHEMA, text } from './common.js'

/**
 * @param {{register: Function, getStore: Function, skillRead: Set<string>}} context
 * @returns {void}
 */
export function registerSkillTool(context) {
  const { register, getStore, skillRead } = context
  register(
    defineJsonTool({
      name: 'comfyui_skill',
      description:
        '读写工作流技能包。每个工作流库条目在 skills/<workflowId>/ 下有 SKILL.md（三级披露：先看 summary，再读全文，最后按需读 references/assets）。动作：list 列出技能包；read 读文件并解除该工作流的运行门禁；write/append 写文件；mkdir 建目录；delete 删文件。首次接触某工作流时先 list + read SKILL.md，再决定参数。',
      parameters: {
        action: { type: 'string', required: true, enum: ['list', 'read', 'write', 'append', 'mkdir', 'delete'] },
        workflowId: { type: 'string', description: '工作流库 id' },
        path: { type: 'string', description: '相对技能包根的文件路径，默认 SKILL.md' },
        content: { type: 'string', description: 'write/append 的内容' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            action: { type: 'string', required: true },
            skills: { type: 'array', items: SKILL_ITEM_SCHEMA, required: true },
            workflowId: { type: 'string' },
            path: { type: 'string' },
            content: { type: 'string' },
            bytes: { type: 'integer' },
            message: { type: 'string' },
          },
        },
        render(args, value) {
          if (value.action === 'list') {
            if (value.skills.length === 0) return [text('还没有工作流技能包。用 comfyui_workflows action:"save" 保存工作流时会自动生成 SKILL.md 模板。')]
            return [text(`技能包（${value.skills.length}）：\n${value.skills.map((item) => `- [${item.workflowId}] ${item.name ?? ''}${item.summary ? `：${item.summary}` : ''}（${item.files} 个文件）`).join('\n')}`)]
          }
          if (value.action === 'read') {
            return [text(`技能包 ${value.workflowId} / ${value.path}（${value.bytes} 字节）：\n\n${value.content ?? ''}`)]
          }
          return [text(value.message ?? `已${value.action} ${value.path ?? ''}`)]
        },
      },
      async execute(args) {
        const action = String(args.action)
        const store = getStore()
        const dataDir = store.dataDir
        if (action === 'list') {
          const [skills, records] = await Promise.all([listSkills(dataDir), store.list().catch(() => [])])
          const recordMap = new Map(records.map((record) => [record.id, record]))
          const enriched = skills.map((skill) => {
            const record = recordMap.get(skill.workflowId)
            return { ...skill, requireSkill: record?.requireSkill === true, skillDir: record?.skillDir }
          })
          return { action: 'list', skills: enriched, message: `共 ${enriched.length} 个技能包。` }
        }
        const workflowId = typeof args.workflowId === 'string' ? args.workflowId.trim() : ''
        if (workflowId === '') throw new Error(`${action} 需要 workflowId`)
        const record = await store.get(workflowId)
        if (record === undefined) throw new Error(`工作流库里没有「${workflowId}」。`)
        const relativePath = typeof args.path === 'string' && args.path.trim() !== '' ? args.path.trim() : 'SKILL.md'
        if (action === 'read') {
          const content = await readSkillFile(dataDir, record.id, relativePath)
          skillRead.add(record.id)
          return { action: 'read', skills: [], workflowId: record.id, path: relativePath, content, bytes: Buffer.byteLength(content, 'utf8'), message: `已读 ${record.name} / ${relativePath}，该工作流的运行门禁已解除。` }
        }
        if (action === 'write') {
          if (typeof args.content !== 'string') throw new Error('write 需要 content')
          const result = await writeSkillFile(dataDir, record.id, relativePath, args.content)
          return { action: 'write', skills: [], workflowId: record.id, path: relativePath, bytes: result.bytes, message: `已写入 ${record.name} / ${relativePath}（${result.bytes} 字节）。` }
        }
        if (action === 'append') {
          if (typeof args.content !== 'string') throw new Error('append 需要 content')
          const result = await appendSkillFile(dataDir, record.id, relativePath, args.content)
          return { action: 'append', skills: [], workflowId: record.id, path: relativePath, bytes: result.bytes, message: `已追加到 ${record.name} / ${relativePath}（${result.bytes} 字节）。` }
        }
        if (action === 'mkdir') {
          await mkdirSkill(dataDir, record.id, relativePath)
          return { action: 'mkdir', skills: [], workflowId: record.id, path: relativePath, message: `已创建目录 ${record.name} / ${relativePath}。` }
        }
        if (action === 'delete') {
          await deleteSkillFile(dataDir, record.id, relativePath)
          return { action: 'delete', skills: [], workflowId: record.id, path: relativePath, message: `已删除 ${record.name} / ${relativePath}。` }
        }
        throw new Error(`未知 action：${action}`)
      },
    }),
  )
}
