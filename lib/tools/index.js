/**
 * ComfyUI 工具注册入口。
 *
 * 八个工具按职责拆在独立文件；这里只维护共享运行时状态与注册顺序。
 */

import { homedir } from 'node:os'
import { join, resolve as resolvePath } from 'node:path'
import { AssetStore } from '../assets.js'
import { AuditLog } from '../audit.js'
import { createQueueService } from '../runtime.js'
import { WorkflowStore } from '../store.js'
import { registerBatchTool } from './batch.js'
import { registerNodesTool } from './nodes.js'
import { registerQueueTool } from './queue.js'
import { registerRunTool } from './run.js'
import { registerShowTool } from './show.js'
import { registerSkillTool } from './skill.js'
import { registerStatusTool } from './status.js'
import { registerWorkflowsTool } from './workflows.js'

/**
 * 注册全部 ComfyUI 工具。
 * @param {any} sctx - 已经 inject 到 tools 服务的 cordis 上下文。
 * @param {any} runtime - `{ client, config }`。
 * @returns {Array<() => void>} disposer 列表。
 */
export function registerComfyUITools(sctx, runtime) {
  const { client } = runtime
  const disposers = []
  const jobs = new Map()
  const pruneJobs = () => {
    const cutoff = Date.now() - 24 * 60 * 60 * 1000
    for (const [promptId, job] of jobs) {
      const submitted = Date.parse(job?.submittedAt ?? '')
      if (Number.isFinite(submitted) && submitted < cutoff) jobs.delete(promptId)
    }
    while (jobs.size > 1000) {
      const oldest = jobs.keys().next().value
      if (oldest === undefined) break
      jobs.delete(oldest)
    }
  }
  /** 最近一次成功产出的图片信息，用于 `@last` 指针。 */
  const lastState = { value: undefined }
  /** 最近一次工具错误（status 里展示，方便模型自我诊断）。 */
  const lastStateError = { value: undefined }
  let queueService
  const getQueue = (target = client) => {
    if (target === client && queueService !== undefined) return queueService
    const service = createQueueService(target)
    if (target === client) queueService = service
    return service
  }

  const clientFor = (args = {}) => {
    const id = typeof args.instance === 'string' ? args.instance.trim() : ''
    if (id === '' || id === 'default') return client
    if (typeof runtime.getClient !== 'function') {
      throw new Error(`当前宿主不支持多实例，无法选择实例「${id}」。`)
    }
    try {
      return runtime.getClient(id)
    } catch (error) {
      throw new Error(`找不到 ComfyUI 实例「${id}」：${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /** 已读过技能包的工作流 id（进程内门禁，跨会话/重启不保留）。 */
  const skillRead = new Set()
  let storeState
  const dataDirOf = () => {
    const config = runtime.config()
    if (typeof config?.dataDir === 'string' && config.dataDir.trim() !== '') return resolvePath(config.dataDir.trim())
    const home = typeof process.env.DSH_HOME === 'string' && process.env.DSH_HOME !== '' ? process.env.DSH_HOME : join(homedir(), '.dsh')
    return join(home, 'data', 'dsh-comfyui-agent')
  }
  const getStore = () => {
    if (typeof runtime.getStore === 'function') return runtime.getStore()
    const dir = dataDirOf()
    if (storeState === undefined || storeState.dir !== dir) storeState = { dir, store: new WorkflowStore(dir) }
    return storeState.store
  }

  let assetsState
  const getAssets = () => {
    if (typeof runtime.getAssets === 'function') return runtime.getAssets()
    const dir = dataDirOf()
    if (assetsState === undefined || assetsState.dir !== dir) assetsState = { dir, store: new AssetStore(dir) }
    return assetsState.store
  }

  let auditState
  const getAudit = () => {
    if (typeof runtime.getAudit === 'function') return runtime.getAudit()
    const dir = dataDirOf()
    if (auditState === undefined || auditState.dir !== dir) auditState = { dir, audit: new AuditLog(dir) }
    return auditState.audit
  }

  const register = (definition) => {
    disposers.push(sctx.tools.register(definition))
  }

  const context = {
    sctx,
    runtime,
    client,
    jobs,
    pruneJobs,
    lastState,
    lastStateError,
    getQueue,
    clientFor,
    skillRead,
    getStore,
    getAssets,
    getAudit,
    register,
  }

  registerStatusTool(context)
  registerNodesTool(context)
  registerWorkflowsTool(context)
  registerRunTool(context)
  registerBatchTool(context)
  registerShowTool(context)
  registerQueueTool(context)
  registerSkillTool(context)

  return disposers
}
