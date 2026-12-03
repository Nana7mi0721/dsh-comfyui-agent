/**
 * 工作流技能包存储。
 *
 * 每个技能包对应一个 ComfyUI 工作流，落在 `<dataDir>/skills/<workflowId>/` 下，
 * 通常至少包含一个 `SKILL.md`。这里只处理文件系统，不依赖插件运行时，便于单测。
 *
 * 安全约定：workflowId 与 relativePath 都来自外部输入，任何写入/读取前都必须
 * 拒绝盘符、反斜杠、绝对路径与 `..`，确保文件始终落在技能包目录内。
 */

import { constants as fsConstants } from 'node:fs'
import { lstat, mkdir, open, readdir, readFile, stat, unlink, writeFile } from 'node:fs/promises'
import { join, relative, resolve, sep } from 'node:path'

/** 单个技能文件允许的最大字节数（256KB）。 */
export const MAX_SKILL_FILE_BYTES = 256 * 1024

/** `skillFiles` 最多返回的文件数，防止异常目录拖垮工具响应。 */
export const MAX_SKILL_FILES = 2000
const NO_FOLLOW_SUPPORTED = Number.isInteger(fsConstants.O_NOFOLLOW)

/** 判断一个错误是否是 ENOENT（目录/文件不存在）。 */
function isNotFound(error) {
  return error?.code === 'ENOENT' || error?.code === 'ENOTDIR'
}

/** 把错误信息统一成可读文本。 */
function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

function noFollowFlags(flags) {
  return NO_FOLLOW_SUPPORTED ? flags | fsConstants.O_NOFOLLOW : flags
}

/** 校验 dataDir，返回绝对路径。 */
function normalizeDataDir(dataDir) {
  if (typeof dataDir !== 'string' || dataDir.trim() === '') throw new Error('dataDir 不能为空。')
  return resolve(dataDir)
}

/**
 * 校验 workflowId：只能是单层目录名。
 * 拒绝空值、`.`/`..`、路径分隔符、Windows 盘符与非法字符。
 */
function normalizeWorkflowId(workflowId) {
  if (typeof workflowId !== 'string' || workflowId.trim() === '') throw new Error('workflowId 不能为空。')
  if (workflowId === '.' || workflowId === '..') throw new Error('workflowId 不能是 . 或 ..。')
  if (workflowId !== workflowId.trim()) throw new Error('workflowId 不能以空格开头或结尾。')
  if (/[\\/:*?"<>|\0]/.test(workflowId)) throw new Error(`workflowId 包含非法字符：${workflowId}`)
  return workflowId
}

/**
 * 校验技能包内的相对路径。
 * 拒绝空路径、绝对路径、Windows 盘符、反斜杠、NUL、空段、`.` 与 `..` 段。
 * @param {unknown} relativePath - 调用方给的相对路径。
 * @param {string} [fallback] - 未提供时使用的默认路径。
 * @returns {string} 使用 `/` 分隔的规范相对路径。
 */
function normalizeRelativePath(relativePath, fallback) {
  const value = relativePath === undefined ? fallback : relativePath
  if (typeof value !== 'string' || value.trim() === '') throw new Error('relativePath 不能为空。')
  if (value.includes('\0')) throw new Error('relativePath 不能包含 NUL 字符。')
  if (value.includes('\\')) throw new Error('relativePath 不能包含反斜杠。')
  if (value.startsWith('/')) throw new Error('relativePath 必须是相对路径。')
  if (/^[A-Za-z]:/.test(value)) throw new Error('relativePath 不能包含 Windows 盘符。')
  const segments = value.split('/')
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    throw new Error('relativePath 不能包含空段、. 或 ..。')
  }
  return segments.join('/')
}

/** 拼接技能包目录与文件路径，并做一次解析后的边界校验。 */
function skillPaths(dataDir, workflowId, relativePath, fallback) {
  const root = normalizeDataDir(dataDir)
  const id = normalizeWorkflowId(workflowId)
  const rel = normalizeRelativePath(relativePath, fallback)
  const skillDir = resolve(root, 'skills', id)
  const filePath = resolve(skillDir, ...rel.split('/'))
  const relToSkill = relative(skillDir, filePath)
  if (relToSkill === '' || relToSkill.startsWith('..') || relToSkill.startsWith(`..${sep}`) || resolve(skillDir, relToSkill) !== filePath) {
    throw new Error('relativePath 越过了技能包目录。')
  }
  return { root, skillDir, filePath, relativePath: rel }
}

/**
 * 检查路径上已存在的每一层都不是符号链接，避免通过 symlink 把读写带到技能包外。
 * 不存在的层直接跳过（后续 mkdir/write 会创建普通目录）。
 */
async function assertNoSymlinkParents(skillDir, filePath) {
  const dir = resolve(skillDir)
  const target = resolve(filePath)
  const parts = relative(dir, target).split(sep).filter(Boolean)
  let current = dir
  // skillDir 本身也可能被替换成 symlink；父目录存在时检查它。
  for (const part of ['', ...parts]) {
    if (part !== '') current = join(current, part)
    try {
      const info = await lstat(current)
      if (info.isSymbolicLink()) throw new Error(`拒绝访问符号链接路径：${current}`)
    } catch (error) {
      if (isNotFound(error)) continue
      throw error
    }
  }
}

/** 读取文件的 UTF-8 文本并检查 256KB 上限。 */
async function readTextFile(filePath, label) {
  if (NO_FOLLOW_SUPPORTED) {
    let handle
    try {
      handle = await open(filePath, noFollowFlags(fsConstants.O_RDONLY))
      const info = await handle.stat()
      if (!info.isFile()) throw new Error(`技能路径不是文件：${label}`)
      if (info.size > MAX_SKILL_FILE_BYTES) throw new Error(`技能文件超过 256KB 上限：${label}`)
      return await handle.readFile('utf8')
    } catch (error) {
      if (isNotFound(error)) throw new Error(`技能文件不存在：${label}`)
      if (error?.code === 'ELOOP') throw new Error(`拒绝访问符号链接路径：${label}`)
      throw new Error(`读取技能文件失败：${label}（${messageOf(error)}）`)
    } finally {
      await handle?.close()
    }
  }
  let info
  try {
    info = await stat(filePath)
  } catch (error) {
    if (isNotFound(error)) throw new Error(`技能文件不存在：${label}`)
    throw new Error(`读取技能文件失败：${label}（${messageOf(error)}）`)
  }
  if (!info.isFile()) throw new Error(`技能路径不是文件：${label}`)
  if (info.size > MAX_SKILL_FILE_BYTES) throw new Error(`技能文件超过 256KB 上限：${label}`)
  try {
    return await readFile(filePath, 'utf8')
  } catch (error) {
    throw new Error(`读取技能文件失败：${label}（${messageOf(error)}）`)
  }
}

/** 递归收集技能包文件；跳过符号链接，并按 MAX_SKILL_FILES 截断。 */
async function collectSkillFiles(skillDir) {
  const out = []
  let rootInfo
  try {
    rootInfo = await lstat(skillDir)
  } catch (error) {
    if (isNotFound(error)) return []
    throw new Error(`读取技能包目录失败：${messageOf(error)}`)
  }
  if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) return []
  async function walk(current, prefix) {
    if (out.length >= MAX_SKILL_FILES) return
    let entries
    try {
      entries = await readdir(current, { withFileTypes: true })
    } catch (error) {
      if (isNotFound(error)) return
      throw new Error(`读取技能包目录失败：${messageOf(error)}`)
    }
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      if (out.length >= MAX_SKILL_FILES) return
      // 符号链接一律跳过：不跟随到技能包外，也不把链接本身当成技能文件。
      if (entry.isSymbolicLink()) continue
      const full = join(current, entry.name)
      const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`
      if (entry.isDirectory()) {
        await walk(full, rel)
        continue
      }
      if (!entry.isFile()) continue
      let info
      try {
        info = await stat(full)
      } catch {
        continue
      }
      out.push({ path: rel, bytes: info.size, modified: info.mtimeMs })
    }
  }
  await walk(skillDir, '')
  return out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
}

/** 解析 frontmatter：只支持简单的 key: value 行，足够 SKILL.md 使用。 */
function splitFrontmatter(content) {
  if (typeof content !== 'string') return { meta: {}, body: '' }
  const text = content.replace(/^\uFEFF/, '')
  const lines = text.split(/\r?\n/)
  if (lines[0]?.trim() !== '---') return { meta: {}, body: text }
  const end = lines.findIndex((line, index) => index > 0 && line.trim() === '---')
  if (end < 0) return { meta: {}, body: text }
  const meta = {}
  for (const line of lines.slice(1, end)) {
    const match = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line.trim())
    if (!match) continue
    let value = match[2].trim()
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1)
    }
    meta[match[1]] = value
  }
  return { meta, body: lines.slice(end + 1).join('\n') }
}

/** 找正文里的第一个 Markdown 标题。 */
function firstHeading(body) {
  const lines = String(body ?? '').split(/\r?\n/)
  for (const line of lines) {
    const match = /^\s*#{1,6}\s+(.+?)\s*$/.exec(line)
    if (match) return match[1].replace(/\s+#+\s*$/, '').trim()
  }
  for (const line of lines) {
    const value = line.trim()
    if (value !== '') return value
  }
  return ''
}

/**
 * 列出 dataDir 下的所有工作流技能包。
 * @param {string} dataDir - 插件数据目录。
 * @returns {Promise<Array<{workflowId: string, name?: string, summary?: string, files: number, bytes: number, modified: number}>>}
 */
export async function listSkills(dataDir) {
  const root = normalizeDataDir(dataDir)
  const skillsDir = join(root, 'skills')
  let entries
  try {
    entries = await readdir(skillsDir, { withFileTypes: true })
  } catch (error) {
    if (isNotFound(error)) return []
    throw new Error(`读取技能包根目录失败：${messageOf(error)}`)
  }
  const skills = []
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue
    const workflowId = entry.name
    // 目录名本身也必须是合法 workflowId（防止历史遗留的异常目录被当成技能包）。
    try {
      normalizeWorkflowId(workflowId)
    } catch {
      continue
    }
    const skillDir = join(skillsDir, workflowId)
    const files = await collectSkillFiles(skillDir)
    let name
    let summary
    try {
      const skillFile = join(skillDir, 'SKILL.md')
      const info = await lstat(skillFile)
      if (!info.isSymbolicLink() && info.isFile()) {
        const content = await readFile(skillFile, 'utf8')
        const { meta, body } = splitFrontmatter(content)
        if (meta.name) name = meta.name
        summary = parseSummary(content) || undefined
        // 兜底：没有 frontmatter 时用第一个标题作为 name。
        if (!name) {
          const heading = firstHeading(body)
          if (heading) name = heading
        }
      }
    } catch {
      // SKILL.md 缺失、是符号链接或不可读时仍列出目录，只是没有 name/summary。
    }
    let modified = 0
    for (const file of files) {
      if (file.modified > modified) modified = file.modified
    }
    if (modified === 0) {
      try {
        modified = (await stat(skillDir)).mtimeMs
      } catch {
        modified = 0
      }
    }
    const bytes = files.reduce((sum, file) => sum + file.bytes, 0)
    const item = { workflowId, files: files.length, bytes, modified }
    if (name) item.name = name
    if (summary) item.summary = summary
    skills.push(item)
  }
  skills.sort((a, b) => a.workflowId.localeCompare(b.workflowId))
  return skills
}

/**
 * 读取技能包中的文本文件（默认 SKILL.md）。
 * @param {string} dataDir - 插件数据目录。
 * @param {string} workflowId - 工作流 ID（技能包目录名）。
 * @param {string} [relativePath='SKILL.md'] - 包内相对路径。
 * @returns {Promise<string>} UTF-8 文本。
 */
export async function readSkillFile(dataDir, workflowId, relativePath = 'SKILL.md') {
  const { skillDir, filePath, relativePath: rel } = skillPaths(dataDir, workflowId, relativePath, 'SKILL.md')
  await assertNoSymlinkParents(skillDir, filePath)
  return await readTextFile(filePath, rel)
}

/**
 * 写入技能包文本文件（自动创建父目录）。
 * @param {string} dataDir - 插件数据目录。
 * @param {string} workflowId - 工作流 ID。
 * @param {string} relativePath - 包内相对路径。
 * @param {string} content - UTF-8 内容。
 * @returns {Promise<{path: string, bytes: number}>} 绝对路径与写入字节数。
 */
export async function writeSkillFile(dataDir, workflowId, relativePath, content) {
  const { skillDir, filePath, relativePath: rel } = skillPaths(dataDir, workflowId, relativePath)
  const text = typeof content === 'string' ? content : String(content ?? '')
  const bytes = Buffer.byteLength(text, 'utf8')
  if (bytes > MAX_SKILL_FILE_BYTES) throw new Error(`技能文件超过 256KB 上限：${rel}`)
  await assertNoSymlinkParents(skillDir, filePath)
  try {
    await mkdir(resolve(filePath, '..'), { recursive: true })
    if (NO_FOLLOW_SUPPORTED) {
      const handle = await open(filePath, noFollowFlags(fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_TRUNC), 0o600)
      try {
        await handle.writeFile(text, 'utf8')
      } finally {
        await handle.close()
      }
    } else {
      await writeFile(filePath, text, 'utf8')
    }
  } catch (error) {
    if (error?.code === 'ELOOP') throw new Error(`拒绝访问符号链接路径：${rel}`)
    throw new Error(`写入技能文件失败：${rel}（${messageOf(error)}）`)
  }
  return { path: filePath, bytes }
}

/**
 * 往技能包文件追加内容（文件不存在时创建）。
 * @param {string} dataDir - 插件数据目录。
 * @param {string} workflowId - 工作流 ID。
 * @param {string} [relativePath='SKILL.md'] - 包内相对路径。
 * @param {string} content - 追加内容。
 * @returns {Promise<{path: string, bytes: number}>} 绝对路径与追加字节数。
 */
export async function appendSkillFile(dataDir, workflowId, relativePath = 'SKILL.md', content) {
  const { skillDir, filePath, relativePath: rel } = skillPaths(dataDir, workflowId, relativePath, 'SKILL.md')
  const text = typeof content === 'string' ? content : String(content ?? '')
  const appendBytes = Buffer.byteLength(text, 'utf8')
  await assertNoSymlinkParents(skillDir, filePath)
  let currentBytes = 0
  try {
    const info = await lstat(filePath)
    if (info.isSymbolicLink()) throw new Error(`技能路径不能是符号链接：${rel}`)
    if (!info.isFile()) throw new Error(`技能路径不是文件：${rel}`)
    currentBytes = info.size
  } catch (error) {
    if (!isNotFound(error)) throw error
  }
  if (currentBytes + appendBytes > MAX_SKILL_FILE_BYTES) throw new Error(`技能文件超过 256KB 上限：${rel}`)
  try {
    await mkdir(resolve(filePath, '..'), { recursive: true })
    if (NO_FOLLOW_SUPPORTED) {
      const handle = await open(filePath, noFollowFlags(fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_APPEND), 0o600)
      try {
        const info = await handle.stat()
        if (!info.isFile()) throw new Error(`技能路径不是文件：${rel}`)
        if (info.size + appendBytes > MAX_SKILL_FILE_BYTES) throw new Error(`技能文件超过 256KB 上限：${rel}`)
        await handle.appendFile(text, 'utf8')
      } finally {
        await handle.close()
      }
    } else {
      await writeFile(filePath, text, { encoding: 'utf8', flag: 'a' })
    }
  } catch (error) {
    if (error?.code === 'ELOOP') throw new Error(`拒绝访问符号链接路径：${rel}`)
    throw new Error(`追加技能文件失败：${rel}（${messageOf(error)}）`)
  }
  return { path: filePath, bytes: appendBytes }
}

/** 生成参数表的一行。 */
function parameterRow(name, spec) {
  if (typeof spec === 'string') return `| ${name} | 否 |  | ${spec} |`
  const required = spec?.required === true ? '是' : '否'
  const defaultValue = spec?.default === undefined ? '' : String(spec.default)
  const description = spec?.description === undefined ? '' : String(spec.description)
  return `| ${name} | ${required} | ${defaultValue.replace(/\|/g, '\\|')} | ${description.replace(/\|/g, '\\|')} |`
}

/**
 * 确保技能包存在；不存在时生成 SKILL.md 模板，已存在时原样保留。
 * @param {string} dataDir - 插件数据目录。
 * @param {string} workflowId - 工作流 ID。
 * @param {{name?: string, summary?: string, description?: string, parameters?: Record<string, any>|Array<any>}} [meta] - 模板元数据。
 * @returns {Promise<{path: string, created: boolean}>} SKILL.md 路径与是否新建。
 */
export async function ensureSkill(dataDir, workflowId, meta = {}) {
  const { skillDir, filePath, relativePath: rel } = skillPaths(dataDir, workflowId, 'SKILL.md', 'SKILL.md')
  await assertNoSymlinkParents(skillDir, filePath)
  try {
    const info = await lstat(filePath)
    if (info.isSymbolicLink()) throw new Error(`拒绝访问符号链接路径：${rel}`)
    if (!info.isFile()) throw new Error(`技能路径不是文件：${rel}`)
    return { path: filePath, created: false }
  } catch (error) {
    if (!isNotFound(error)) throw error
  }

  const name = typeof meta?.name === 'string' && meta.name.trim() !== '' ? meta.name.trim() : workflowId
  const summary =
    typeof meta?.summary === 'string' && meta.summary.trim() !== ''
      ? meta.summary.trim()
      : typeof meta?.description === 'string'
        ? meta.description.trim()
        : ''
  const parameters = meta?.parameters
  const rows = []
  if (Array.isArray(parameters)) {
    for (const [index, item] of parameters.entries()) {
      if (typeof item === 'string') rows.push(parameterRow(item, {}))
      else if (item && typeof item === 'object') rows.push(parameterRow(String(item.name ?? `参数${index + 1}`), item))
    }
  } else if (parameters && typeof parameters === 'object') {
    for (const [key, spec] of Object.entries(parameters)) rows.push(parameterRow(key, spec))
  }
  if (rows.length === 0) rows.push('| （暂无） | 否 |  |  |')

  const template = `---
name: ${name}
summary: ${summary}
---

# ${name}

${summary}

## 参数

| 参数 | 必填 | 默认值 | 说明 |
| --- | --- | --- | --- |
${rows.join('\n')}

## 运行

\`\`\`
comfyui_run { workflowId: "${workflowId}", parameters: { ... } }
\`\`\`
`
  const result = await writeSkillFile(dataDir, workflowId, 'SKILL.md', template)
  return { path: result.path, created: true }
}

/**
 * 创建技能包内的目录（自动创建父级）。
 * @param {string} dataDir - 插件数据目录。
 * @param {string} workflowId - 工作流 ID。
 * @param {string} relativePath - 包内相对路径。
 * @returns {Promise<{path: string}>} 目录绝对路径。
 */
export async function mkdirSkill(dataDir, workflowId, relativePath) {
  const { skillDir, filePath, relativePath: rel } = skillPaths(dataDir, workflowId, relativePath)
  await assertNoSymlinkParents(skillDir, filePath)
  try {
    await mkdir(filePath, { recursive: true })
  } catch (error) {
    throw new Error(`创建技能包目录失败：${rel}（${messageOf(error)}）`)
  }
  return { path: filePath }
}

/**
 * 删除技能包中的文件（不允许删除目录）。
 * @param {string} dataDir - 插件数据目录。
 * @param {string} workflowId - 工作流 ID。
 * @param {string} relativePath - 包内相对路径。
 * @returns {Promise<{path: string}>} 被删除文件的绝对路径。
 */
export async function deleteSkillFile(dataDir, workflowId, relativePath) {
  const { skillDir, filePath, relativePath: rel } = skillPaths(dataDir, workflowId, relativePath)
  await assertNoSymlinkParents(skillDir, filePath)
  let info
  try {
    info = await lstat(filePath)
  } catch (error) {
    if (isNotFound(error)) throw new Error(`技能文件不存在：${rel}`)
    throw new Error(`读取技能文件失败：${rel}（${messageOf(error)}）`)
  }
  if (info.isSymbolicLink()) throw new Error(`不允许删除符号链接：${rel}`)
  if (!info.isFile()) throw new Error(`只允许删除文件，不允许删除目录：${rel}`)
  try {
    await unlink(filePath)
  } catch (error) {
    throw new Error(`删除技能文件失败：${rel}（${messageOf(error)}）`)
  }
  return { path: filePath }
}

/**
 * 递归列出技能包中的文件。
 * @param {string} dataDir - 插件数据目录。
 * @param {string} workflowId - 工作流 ID。
 * @returns {Promise<Array<{path: string, bytes: number, modified: number}>>} 包内相对路径、字节数与 mtime。
 */
export async function skillFiles(dataDir, workflowId) {
  const id = normalizeWorkflowId(workflowId)
  const root = normalizeDataDir(dataDir)
  const skillDir = join(root, 'skills', id)
  return await collectSkillFiles(skillDir)
}

/**
 * 解析 SKILL.md 的摘要：优先 frontmatter 的 `summary:`，否则取正文第一个标题。
 * @param {string} content - SKILL.md 文本。
 * @returns {string} 摘要文本（没有时为空串）。
 */
export function parseSummary(content) {
  const { meta, body } = splitFrontmatter(content)
  if (typeof meta.summary === 'string' && meta.summary.trim() !== '') return meta.summary.trim()
  return firstHeading(body)
}
