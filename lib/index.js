/**
 * 插件入口。
 *
 * 为什么存在：把「配置 → ComfyUI 客户端 → 工具注册」三段接起来，
 * 并保证所有注册都挂在 cordis 的 fiber 上（插件卸载时干净收回）。
 *
 * 设计取舍：
 *  - 配置 schema 只有一份：全部来自 lib/config.js，入口只负责在每次调用时
 *    重新 `normalizeConfig(resolveConfig(config))`，让 `.volatile()` 字段热改立即生效；
 *  - 不做客户端 bundle：图片回显走 host 的 attachment ContentBlock，
 *    不需要自定义 toolview，省掉 tsdown / ModuleLoader / slots 一整套复杂度；
 *  - 不注册 settings 服务：配置写在 profile 的 cordis.patch.yml 里，
 *    改完重启 DSH 生效（设置页对「本地 ComfyUI 路径」这类一次性配置并不划算）；
 *  - tools 用 ctx.inject(['tools'], cb) 拿，不放进 `inject`——
 *    在无 tools 服务的宿主上优雅跳过而不是 boot 期炸掉。
 */

import { Config, normalizeConfig, resolveConfig } from './config.js'
import { ComfyClient } from './comfy.js'
import { registerComfyUITools } from './tools.js'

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

  const client = new ComfyClient(resolve)

  ctx.inject(['tools'], (sctx) => {
    sctx.effect(() => {
      const disposers = registerComfyUITools(sctx, { client, config: resolve, toolTimeoutMs: resolve().toolTimeoutMs })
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
}
