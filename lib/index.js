/**
 * 插件入口。
 *
 * 为什么存在：把「配置 → ComfyUI 客户端 → 工具注册」三段接起来，
 * 并保证所有注册都挂在 cordis 的 fiber 上（插件卸载时干净收回）。
 *
 * 设计取舍：
 *  - 配置 schema 只有一份：全部来自 lib/config.js，入口只负责在每次调用时
 *    重新 `normalizeConfig(resolveConfig(config))`，让 `.volatile()` 字段热改立即生效；
 *  - 客户端只做「设置页 + 轻量工作台」：client bundle 手写在 lib/client.js，
 *    设置页通过 settings.section 注册，面板通过 shell.overlay 注册；
 *  - HTTP 路由（工作流/队列/资产/媒体代理）只在宿主提供 webServer 时注册，
 *    纯 CLI 宿主优雅跳过；
 *  - tools 用 ctx.inject(['tools'], cb) 拿，不放进 `inject`——
 *    在无 tools 服务的宿主上优雅跳过而不是 boot 期炸掉。
 */

import { Config, normalizeConfig, resolveConfig } from './config.js'
import { BackendManager } from './backend.js'
import { registerComfyUITools } from './tools.js'
import { registerComfyRoutes } from './api.js'
import { AuditLog } from './audit.js'
import { AssetStore } from './assets.js'
import { WorkflowStore } from './store.js'
import { ComfyProgress } from './progress.js'
import { homedir } from 'node:os'
import { join, resolve as resolvePath } from 'node:path'

export { Config }

export const name = 'comfyui-agent'

/**
 * 插件主体。
 * @param {any} ctx - cordis 上下文。
 * @param {any} config - loader 传入的原始配置（字段可能带 `.volatile()` 活引用）。
 * @returns {void} 无。
 */
export function apply(ctx, config) {
  /**
   * 现读配置：每次访问都重新解引用 + 规范化，配置被热改时立即生效。
   * 返回值是完整对象（见 normalizeConfig），ComfyClient 与工具层都只消费它。
   * @returns {ReturnType<typeof normalizeConfig>} 规范化后的完整配置。
   */
  const resolve = () => normalizeConfig(resolveConfig(config))

  // 多实例客户端：BackendManager 按实例 id 缓存，配置指纹变化时自动重建。
  // runtime.client 是动态默认实例代理，热改 baseUrl/dirs 后工具与路由无需重新注册。
  const backends = new BackendManager(resolve)
  const progressState = new Map()
  const closeProgress = () => {
    for (const { tracker } of progressState.values()) {
      try {
        tracker.close()
      } catch {}
    }
    progressState.clear()
  }
  const getProgress = (instance) => {
    const client = backends.get(instance)
    const id = typeof client.instanceId === 'string' && client.instanceId !== '' ? client.instanceId : 'default'
    const current = progressState.get(id)
    if (current?.client === client) return current.tracker
    try {
      current?.tracker?.close?.()
    } catch {}
    const tracker = new ComfyProgress(client)
    progressState.set(id, { client, tracker })
    return tracker
  }
  let dataState
  const dataServices = () => {
    const config = resolve()
    const dir = typeof config.dataDir === 'string' && config.dataDir.trim() !== ''
      ? resolvePath(config.dataDir.trim())
      : join(
        typeof process.env.DSH_HOME === 'string' && process.env.DSH_HOME !== '' ? process.env.DSH_HOME : join(homedir(), '.dsh'),
        'data',
        'dsh-comfyui-agent',
      )
    if (dataState === undefined || dataState.dir !== dir) {
      dataState = {
        dir,
        store: new WorkflowStore(dir),
        assets: new AssetStore(dir),
        audit: new AuditLog(dir),
      }
    }
    return dataState
  }
  const runtime = {
    client: backends.client,
    config: resolve,
    getClient: (instance) => backends.get(instance),
    listInstances: () => backends.list(),
    getStore: () => dataServices().store,
    getAssets: () => dataServices().assets,
    getAudit: () => dataServices().audit,
    getProgress,
    get toolTimeoutMs() {
      return resolve().toolTimeoutMs
    },
  }

  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => closeProgress(), 'comfyui-agent progress')
  }

  ctx.inject(['tools'], (sctx) => {
    sctx.effect(() => {
      const disposers = registerComfyUITools(sctx, runtime)
      ctx.logger?.info?.('comfyui-agent: 已注册 %d 个工具', disposers.length)
      return () => {
        for (const dispose of disposers) {
          try {
            dispose()
          } catch {}
        }
      }
    }, 'comfyui-agent tools')
  })

  // 面板 HTTP API 与媒体代理：没有 webServer 服务的宿主（如纯 CLI）优雅跳过。
  ctx.inject(['webServer'], (sctx) => {
    sctx.effect(() => {
      const disposers = registerComfyRoutes(sctx.webServer, runtime)
      ctx.logger?.info?.('comfyui-agent: 已注册 %d 个 HTTP 路由', disposers.length)
      return () => {
        for (const dispose of disposers) {
          try {
            dispose()
          } catch {}
        }
      }
    }, 'comfyui-agent routes')
  })
}
