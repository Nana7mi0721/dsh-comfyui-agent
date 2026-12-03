/**
 * 工作流库：把多个 ComfyUI 工作流（canvas 或 API 格式）持久化到 dataDir/workflows.json。
 *
 * 这个模块只负责存储，不依赖 ComfyUI。默认 dataDir 由 tools 层传入。
 */

import { mkdirSync } from 'node:fs'
import { promises as fs } from 'node:fs'
import path from 'node:path'

function clone(value) {
  if (typeof structuredClone === 'function') return structuredClone(value)
  return JSON.parse(JSON.stringify(value))
}

function slugify(name) {
  const normalized = String(name ?? '')
    .normalize('NFKC')
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '')
  return normalized.slice(0, 80) || 'workflow'
}

function uniqueSlug(name, workflows) {
  const base = slugify(name)
  let candidate = base
  let suffix = 2
  while (workflows.some((workflow) => workflow.id === candidate)) {
    candidate = `${base}-${suffix++}`
  }
  return candidate
}

function assertValidId(id) {
  if (typeof id !== 'string' || id.trim() === '') {
    throw new Error('工作流 id 不能为空')
  }
  if (id !== id.trim()) {
    throw new Error(`工作流 id 不能以空格开头或结尾：${id}`)
  }
  if (id === '.' || id === '..' || id.includes('/') || id.includes('\\')) {
    throw new Error(`工作流 id 不能包含路径分隔符：${id}`)
  }
  if (/[\\/:*?"<>|\0]/.test(id)) {
    throw new Error(`工作流 id 包含非法字符：${id}`)
  }
}

function findIndex(workflows, idOrName) {
  if (typeof idOrName !== 'string' || idOrName.trim() === '') return -1
  const key = idOrName.trim()
  const direct = workflows.findIndex((workflow) => workflow.id === key)
  if (direct >= 0) return direct
  const lower = key.toLowerCase()
  return workflows.findIndex((workflow) => String(workflow.name).toLowerCase() === lower)
}

/**
 * 把 save 传入的记录规范化为稳定的存档字段；existing 存在时保留未显式给出的字段。
 */
function normalizeRecord(record, existing, id, now) {
  const name = typeof record.name === 'string' ? record.name.trim() : existing?.name
  if (typeof name !== 'string' || name === '') {
    throw new Error('工作流 name 不能为空')
  }

  const format = record.format ?? existing?.format ?? (record.api !== undefined ? 'api' : 'canvas')
  if (format !== 'canvas' && format !== 'api') {
    throw new Error(`工作流 format 必须是 "canvas" 或 "api"：${String(format)}`)
  }

  const graph = record.graph !== undefined ? record.graph : existing?.graph
  const api = record.api !== undefined ? record.api : existing?.api
  if (graph !== undefined && (graph === null || typeof graph !== 'object' || Array.isArray(graph))) {
    throw new Error(`工作流 ${id} 的 graph 必须是对象`)
  }
  if (api !== undefined && (api === null || typeof api !== 'object' || Array.isArray(api))) {
    throw new Error(`工作流 ${id} 的 api 必须是对象`)
  }

  const tags = record.tags !== undefined ? record.tags : existing?.tags ?? []
  if (!Array.isArray(tags)) throw new Error(`工作流 ${id} 的 tags 必须是数组`)
  const parameters = record.parameters !== undefined ? record.parameters : existing?.parameters ?? []
  if (!Array.isArray(parameters)) throw new Error(`工作流 ${id} 的 parameters 必须是数组`)
  const outputs = record.outputs !== undefined ? record.outputs : existing?.outputs ?? []
  if (!Array.isArray(outputs)) throw new Error(`工作流 ${id} 的 outputs 必须是数组`)

  const nodeCount = record.nodeCount !== undefined
    ? record.nodeCount
    : existing?.nodeCount ?? (api && typeof api === 'object'
      ? Object.keys(api).length
      : Array.isArray(graph?.nodes)
        ? graph.nodes.length
        : 0)
  if (!Number.isFinite(Number(nodeCount)) || Number(nodeCount) < 0) {
    throw new Error(`工作流 ${id} 的 nodeCount 必须是非负数字`)
  }

  const result = {
    id,
    name,
    description: record.description !== undefined ? String(record.description) : existing?.description ?? '',
    tags: tags.map((tag) => String(tag)),
    format,
    parameters,
    nodeCount: Number(nodeCount),
    outputs,
    requireSkill: Boolean(record.requireSkill !== undefined ? record.requireSkill : existing?.requireSkill ?? false),
    createdAt: existing?.createdAt ?? record.createdAt ?? now,
    updatedAt: now,
  }
  if (graph !== undefined) result.graph = graph
  if (api !== undefined) result.api = api
  if (record.skillDir !== undefined || existing?.skillDir !== undefined) {
    const skillDir = record.skillDir !== undefined ? record.skillDir : existing.skillDir
    if (skillDir !== undefined && skillDir !== null) result.skillDir = String(skillDir)
  }
  return result
}

export class WorkflowStore {
  #dataDir
  #skillsDir
  #filePath
  #mutation = Promise.resolve()

  /**
   * @param {string} dataDir - 工作流库目录；会自动创建。
   */
  constructor(dataDir) {
    if (typeof dataDir !== 'string' || dataDir.trim() === '') {
      throw new Error('WorkflowStore 需要 dataDir（工作流库目录）')
    }
    this.#dataDir = path.resolve(dataDir)
    this.#skillsDir = path.join(this.#dataDir, 'skills')
    this.#filePath = path.join(this.#dataDir, 'workflows.json')
    try {
      mkdirSync(this.#dataDir, { recursive: true })
      mkdirSync(this.#skillsDir, { recursive: true })
    } catch (error) {
      throw new Error(`无法创建工作流库目录 ${this.#dataDir}：${error.message}`)
    }
  }

  get dataDir() {
    return this.#dataDir
  }

  get skillsDir() {
    return this.#skillsDir
  }

  /** @returns {Promise<Array<object>>} */
  async list() {
    const data = await this.#read()
    return data.workflows.map((workflow) => clone(workflow))
  }

  /**
   * id 精确匹配，其次 name 大小写不敏感匹配。
   * @param {string} idOrName
   * @returns {Promise<object | undefined>}
   */
  async get(idOrName) {
    const data = await this.#read()
    const index = findIndex(data.workflows, idOrName)
    return index < 0 ? undefined : clone(data.workflows[index])
  }

  /**
   * 保存或更新一条记录。存在同 id（或同 name）的记录时保留 createdAt。
   * @param {object} record
   * @returns {Promise<object>}
   */
  async save(record) {
    return this.#exclusive(() => this.#save(record))
  }

  async #save(record) {
    if (record === null || typeof record !== 'object' || Array.isArray(record)) {
      throw new Error('save 需要工作流记录对象')
    }
    if (record.id !== undefined) assertValidId(record.id)

    const data = await this.#read()
    const name = typeof record.name === 'string' ? record.name.trim() : ''
    let index = -1
    if (typeof record.id === 'string' && record.id.trim() !== '') {
      index = data.workflows.findIndex((workflow) => workflow.id === record.id.trim())
    }
    if (index < 0 && name !== '') {
      index = data.workflows.findIndex((workflow) => String(workflow.name).toLowerCase() === name.toLowerCase())
    }

    const existing = index >= 0 ? data.workflows[index] : undefined
    if (!existing && name === '') {
      throw new Error('工作流 name 不能为空')
    }
    const id = existing?.id ?? (typeof record.id === 'string' && record.id.trim() !== ''
      ? record.id.trim()
      : uniqueSlug(name, data.workflows))
    const normalized = normalizeRecord(record, existing, id, new Date().toISOString())

    if (index >= 0) data.workflows[index] = normalized
    else data.workflows.push(normalized)

    await this.#write(data.workflows)
    return clone(normalized)
  }

  /**
   * 按 id 或 name 删除，返回是否真的删掉了。
   * @param {string} idOrName
   * @returns {Promise<boolean>}
   */
  async remove(idOrName) {
    return this.#exclusive(() => this.#remove(idOrName))
  }

  async #remove(idOrName) {
    const data = await this.#read()
    const index = findIndex(data.workflows, idOrName)
    if (index < 0) return false
    data.workflows.splice(index, 1)
    await this.#write(data.workflows)
    return true
  }

  /**
   * 返回完整记录（包含 graph/api），不存在时返回 undefined。
   * @param {string} idOrName
   * @returns {Promise<object | undefined>}
   */
  async export(idOrName) {
    return this.get(idOrName)
  }

  async #read() {
    let raw
    try {
      raw = await fs.readFile(this.#filePath, 'utf8')
    } catch (error) {
      if (error.code === 'ENOENT') return { version: 1, workflows: [] }
      throw new Error(`读取工作流库失败（${this.#filePath}）：${error.message}`)
    }

    try {
      const parsed = JSON.parse(raw)
      if (parsed === null || typeof parsed !== 'object' || !Array.isArray(parsed.workflows)) {
        throw new Error('缺少 workflows 数组')
      }
      return { version: parsed.version ?? 1, workflows: parsed.workflows }
    } catch (error) {
      throw new Error(`工作流库文件损坏（${this.#filePath}）：${error.message}`)
    }
  }

  async #write(workflows) {
    await fs.mkdir(this.#dataDir, { recursive: true })
    const tmpPath = path.join(
      this.#dataDir,
      `.workflows.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`,
    )
    try {
      const content = JSON.stringify({ version: 1, workflows }, null, 2) + '\n'
      await fs.writeFile(tmpPath, content, 'utf8')
      // Windows 上并发/杀毒软件占用时 rename 可能短暂 EPERM/EBUSY，重试几次。
      for (let attempt = 0; ; attempt += 1) {
        try {
          await fs.rename(tmpPath, this.#filePath)
          break
        } catch (error) {
          if ((error.code !== 'EPERM' && error.code !== 'EBUSY') || attempt >= 4) throw error
          await new Promise((resolve) => setTimeout(resolve, 20 * (attempt + 1)))
        }
      }
    } catch (error) {
      await fs.rm(tmpPath, { force: true }).catch(() => {})
      throw new Error(`保存工作流库失败（${this.#filePath}）：${error.message}`)
    }
  }

  /** 把写操作串成一条链；前一个失败不阻塞后一个。 */
  #exclusive(task) {
    const run = this.#mutation.then(task, task)
    this.#mutation = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }
}

export default WorkflowStore
