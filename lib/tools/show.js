/** comfyui_show 工具。 */

import { stat } from 'node:fs/promises'
import {
  ASSET_ITEM_SCHEMA,
  defineJsonTool,
  imageBlocks,
  IMAGE_SCHEMA,
  resolveUploadPath,
  saveImageAttachment,
  text,
} from './common.js'

/**
 * @param {{register: Function, runtime: any, clientFor: Function, getAssets: Function, sctx: any}} context
 * @returns {void}
 */
export function registerShowTool(context) {
  const { register, runtime, clientFor, getAssets, sctx } = context
  register(
    defineJsonTool({
      name: 'comfyui_show',
      description:
        '看 ComfyUI 输出目录里的既有成果、管理资产索引，或把本机文件上传进 ComfyUI 作为输入图。action:"latest" 把最近生成的几张图带回对话；action:"view" 按文件名精确取一张；action:"list" 查资产索引（可按 kind/workflowId 过滤）；action:"delete" 按资产 id 只删索引、不删文件；action:"upload" 把本机某个图片文件复制进 ComfyUI 的 input 目录，返回可在 img2img 里用的文件名。',
      parameters: {
        action: { type: 'string', enum: ['latest', 'view', 'list', 'delete', 'upload'], description: '默认 latest' },
        instance: { type: 'string', description: '可选：命名实例 id（默认 default）' },
        count: { type: 'integer', description: 'latest 取几张（默认 1，最多 8）' },
        filter: { type: 'string', description: 'latest 时按文件名子串过滤' },
        includeTemp: { type: 'boolean', description: 'latest 时如果 output 没图，是否回退到 temp 目录（预览图通常在这里）' },
        name: { type: 'string', description: 'view 时的文件名（可含子目录，如 sub/a.png）' },
        id: { type: 'string', description: 'delete 时的资产 id' },
        kind: { type: 'string', description: 'list 时按媒体类型过滤（image/video/audio/file）' },
        workflowId: { type: 'string', description: 'list 时按工作流 id 过滤' },
        limit: { type: 'integer', description: 'list 返回条数（默认 50，最多 500）' },
        path: { type: 'string', description: 'upload 时的本机绝对路径' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            action: { type: 'string', required: true },
            files: {
              type: 'array',
              required: true,
              items: {
                type: 'object',
                additionalProperties: false,
                properties: { filename: { type: 'string', required: true }, path: { type: 'string', required: true }, kind: { type: 'string', required: true }, modified: { type: 'string', required: true } },
              },
            },
            images: { type: 'array', items: IMAGE_SCHEMA, required: true },
            assets: { type: 'array', items: ASSET_ITEM_SCHEMA, required: true },
            deleted: { type: 'boolean' },
            uploaded: { type: 'string' },
            error: { type: 'string' },
          },
        },
        render(args, value) {
          if (value.action === 'list') {
            if (value.assets.length === 0) return [text(value.error ?? '资产索引为空。')]
            const lines = [`资产（${value.assets.length} 个）：`]
            for (const asset of value.assets) {
              lines.push(`- ${asset.id}｜${asset.kind}｜${asset.filename}${asset.width === undefined ? '' : `（${asset.width}×${asset.height}）`}｜${asset.createdAt}`)
            }
            return [text(lines.join('\n'))]
          }
          if (value.action === 'delete') {
            return [text(value.error ?? (value.deleted ? `已从资产索引删除：${args.id ?? ''}` : `没有找到资产：${args.id ?? ''}`))]
          }
          if (value.action === 'upload') {
            const name = value.uploaded ?? ''
            return [
              text(
                value.error ??
                  `已上传到 ComfyUI input：${name}\n在 img2img 里这样用：comfyui_run { template: "img2img", params: { image: ${JSON.stringify(name)}, prompt: "…", denoise: 0.5 } }`,
              ),
            ]
          }
          const blocks = [text(value.error ?? `ComfyUI 输出（${value.files.length} 个）：\n${value.files.map((file) => `- ${file.filename}｜${file.kind}｜${file.modified}`).join('\n')}`)]
          blocks.push(...imageBlocks(value.images))
          return blocks
        },
      },
      async execute(args) {
        const client = clientFor(args)
        const action = typeof args.action === 'string' ? args.action : 'latest'
        if (action === 'list') {
          const instance = typeof client.instanceId === 'string' && client.instanceId !== '' ? client.instanceId : 'default'
          const limit = typeof args.limit === 'number' && args.limit > 0 ? Math.min(Math.trunc(args.limit), 500) : 50
          const assets = await getAssets().list({
            kind: args.kind,
            workflowId: args.workflowId,
            instance,
            limit,
          })
          return { action, files: [], images: [], assets, deleted: false, uploaded: undefined, error: undefined }
        }
        if (action === 'delete') {
          const id = typeof args.id === 'string' && args.id.trim() !== '' ? args.id.trim() : typeof args.name === 'string' ? args.name.trim() : ''
          if (id === '') throw new Error('action:delete 需要 id（资产 id）')
          const deleted = await getAssets().remove(id)
          return { action, files: [], images: [], assets: [], deleted, uploaded: undefined, error: deleted ? undefined : `资产索引里没有「${id}」。` }
        }
        if (action === 'upload') {
          if (typeof args.path !== 'string' || args.path.length === 0) throw new Error('action:upload 需要 path（本机图片绝对路径）')
          const config = runtime.config()
          const filePath = typeof client.assertUploadPath === 'function' ? await client.assertUploadPath(args.path) : await resolveUploadPath(config, args.path)
          const { readFile: read } = await import('node:fs/promises')
          const { basename } = await import('node:path')
          const info = await stat(filePath)
          const maxBytes = Number.isFinite(Number(config?.maxUploadBytes)) ? Number(config.maxUploadBytes) : 50 * 1024 * 1024
          if (info.size > maxBytes) {
            throw new Error(`拒绝上传：文件 ${info.size} 字节，超过上限 ${maxBytes} 字节。`)
          }
          const data = await read(filePath)
          const result = await client.uploadImage({ data, filename: basename(filePath) })
          return { action, files: [], images: [], assets: [], deleted: false, uploaded: result?.name ?? basename(filePath), error: undefined }
        }
        const count = action === 'view' ? 1 : typeof args.count === 'number' && args.count > 0 ? Math.min(args.count, 8) : 1
        let all = await client.listOutputs({ limit: 400, filter: args.filter })
        // 命名/远程实例通常没有本机 output 目录，此时从 ComfyUI 的 /history 取产出清单。
        if ((all.length === 0 || client.outputDir === '') && typeof client.listHistoryOutputs === 'function') {
          const historyFiles = await client.listHistoryOutputs({ limit: 400, filter: args.filter })
          if (historyFiles.length > 0 || all.length === 0) all = historyFiles
        }
        let chosen = action === 'view' ? all.filter((file) => file.filename === args.name || `${file.subfolder}/${file.filename}` === args.name) : all.filter((file) => file.kind === 'image').slice(0, count)
        if (action !== 'view' && chosen.length === 0 && args.includeTemp === true) {
          const { readdir, stat } = await import('node:fs/promises')
          const { join: joinPath } = await import('node:path')
          const tempDir = client.tempDir
          const walk = async (dir, depth, subfolder = '') => {
            if (depth > 2) return []
            const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
            const items = []
            for (const entry of entries) {
              const full = joinPath(dir, entry.name)
              const relative = subfolder === '' ? entry.name : `${subfolder}/${entry.name}`
              if (entry.isDirectory()) { items.push(...await walk(full, depth + 1, relative)); continue }
              if (!entry.isFile() || !/\.(png|jpe?g|webp|gif|bmp)$/i.test(entry.name)) continue
              if (args.filter && !entry.name.toLowerCase().includes(String(args.filter).toLowerCase())) continue
              const info = await stat(full).catch(() => undefined)
              items.push({ filename: entry.name, subfolder, type: 'temp', kind: 'image', path: full, modified: info?.mtimeMs ?? 0 })
            }
            return items
          }
          chosen = (await walk(tempDir, 0)).sort((a, b) => b.modified - a.modified).slice(0, count)
        }
        if (chosen.length === 0) {
          return { action, files: [], images: [], assets: [], deleted: false, uploaded: undefined, error: action === 'view' ? `输出目录里没有「${args.name}」。` : '输出目录里还没有图片。' }
        }
        const images = []
        const files = []
        const attachmentErrors = []
        for (const file of chosen) {
          files.push({ filename: file.filename, path: file.path, kind: file.kind, modified: new Date(file.modified).toISOString().slice(0, 16).replace('T', ' ') })
          if (file.kind !== 'image') continue
          try {
            const data = await client.fetchMedia({ filename: file.filename, subfolder: file.subfolder, type: file.type ?? 'output' })
            const saved = await saveImageAttachment(sctx, data, file.filename)
            if (!saved) attachmentErrors.push(`${file.filename}：附件服务不可用`)
            else images.push(saved)
          } catch (error) {
            attachmentErrors.push(`${file.filename}：${error instanceof Error ? error.message : String(error)}`)
          }
        }
        return { action, files, images, assets: [], deleted: false, uploaded: undefined, error: attachmentErrors.length > 0 ? `部分图片读取失败：${attachmentErrors.join('；')}` : undefined }
      },
    }),
  )
}
