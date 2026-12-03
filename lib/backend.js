/**
 * 多实例 ComfyUI 客户端管理。
 *
 * 为什么存在：配置里可以同时声明本机默认实例与多个远程实例。工具层只拿到一个
 * `runtime.client`，但这个引用必须在配置热改后自动切换到新客户端；同时远程实例
 * 默认必须被拒绝，避免把 API key 发给错误的主机。
 *
 * 设计：
 *  - `BackendManager.get(id)` 按实例 id 缓存 ComfyClient；配置指纹变了才重建。
 *  - `BackendManager.client` 是一个动态代理，每次属性访问都落到当前默认实例，
 *    这样 `registerComfyUITools` / `registerComfyRoutes` 不需要感知热改。
 *  - `createClientForInstance(config, instance)` 用子类包住 ComfyClient.request，
 *    在真正发请求前检查 allowRemote；不修改 lib/comfy.js。
 */

import { ComfyClient } from './comfy.js'
import {
  DEFAULT_INSTANCE_ID,
  isLoopbackUrl,
  listInstances,
  normalizeConfig,
  resolveConfig,
  resolveInstance,
} from './config.js'

/**
 * 判断一个实例地址是否为远程地址。
 * @param {unknown} baseUrl - 实例地址。
 * @returns {boolean} 非回环为 true。
 */
export function isRemoteInstance(baseUrl) {
  return !isLoopbackUrl(baseUrl)
}

/**
 * 请求前的远程安全门禁。
 * @param {Record<string, any>} instance - 规范化实例。
 * @returns {void}
 */
export function assertRemoteAllowed(instance) {
  if (instance === null || typeof instance !== 'object') return
  if (!isRemoteInstance(instance.baseUrl)) return
  if (instance.allowRemote === true) return
  throw new Error(`远程实例需 allowRemote:true 才能访问：${instance.baseUrl}`)
}

/** 带远程安全门禁的 ComfyClient。 */
export class InstanceComfyClient extends ComfyClient {
  /**
   * @param {() => Record<string, any>} configOf - 当前实例的配置读取函数。
   * @param {Record<string, any>} instance - 实例元数据（id/name/baseUrl/allowRemote）。
   */
  constructor(configOf, instance) {
    super(configOf)
    this.instance = instance
    this.instanceId = instance?.id ?? DEFAULT_INSTANCE_ID
  }

  /** 当前实例是否为远程地址。 */
  #isRemote() {
    return isRemoteInstance(this.configOf()?.baseUrl ?? this.base)
  }

  /** 远程实例没有可信的本地目录，避免误读默认实例的 output/input/workflows。 */
  get comfyuiDirs() {
    return this.#isRemote() ? [] : super.comfyuiDirs
  }

  get workflowsDir() {
    return this.#isRemote() ? '' : super.workflowsDir
  }

  get outputDir() {
    return this.#isRemote() ? '' : super.outputDir
  }

  get tempDir() {
    return this.#isRemote() ? '' : super.tempDir
  }

  get inputDir() {
    return this.#isRemote() ? '' : super.inputDir
  }

  /**
   * 发请求前检查远程实例是否被允许。
   * @param {string} route - 路由。
   * @param {object} [options] - 请求选项。
   * @returns {Promise<any>} 请求结果。
   */
  async request(route, options = {}) {
    const config = this.configOf() ?? {}
    assertRemoteAllowed({
      ...this.instance,
      baseUrl: config.baseUrl ?? this.instance?.baseUrl,
      allowRemote: config.allowRemote ?? this.instance?.allowRemote,
    })
    return await super.request(route, options)
  }
}

/**
 * 为单个实例创建客户端。
 * @param {Record<string, any>|(() => Record<string, any>)} config - 规范化配置或配置读取函数。
 * @param {Record<string, any>} instance - `resolveInstance` 返回的实例。
 * @returns {InstanceComfyClient} 实例客户端。
 */
export function createClientForInstance(config, instance) {
  if (instance === null || typeof instance !== 'object') throw new Error('createClientForInstance 需要一个实例对象')
  const readGlobal = typeof config === 'function' ? () => normalizeConfig(resolveConfig(config())) : () => normalizeConfig(config)
  const configOf = () => {
    const global = readGlobal()
    return {
      ...global,
      baseUrl: instance.baseUrl,
      // 实例密钥必须显式配置；不回退到默认实例，避免把默认实例的密钥发给远程地址。
      apiKey: instance.apiKey ?? '',
      apiKeyHeader: instance.apiKeyHeader ?? global.apiKeyHeader,
      allowRemote: instance.allowRemote ?? global.allowRemote,
    }
  }
  return new InstanceComfyClient(configOf, instance)
}

/**
 * 生成配置指纹：只有会影响客户端行为的字段才纳入，避免改名/改描述导致重建。
 * @param {Record<string, any>} config - 规范化配置。
 * @param {Record<string, any>} instance - 实例。
 * @returns {string} 指纹。
 */
function fingerprintOf(config, instance) {
  const keys = [
    'requestTimeoutMs',
    'runTimeoutMs',
    'pollIntervalMs',
    'comfyuiDirs',
    'outputDir',
    'workflowsDir',
    'inputDir',
    'tempDir',
    'uploadRoots',
    'allowUpload',
  ]
  return JSON.stringify({
    instance: [instance.id, instance.baseUrl, instance.apiKey, instance.apiKeyHeader, instance.allowRemote],
    global: keys.map((key) => config[key]),
  })
}

/**
 * 动态客户端代理：每次访问都取当前默认实例，实现配置热改后无缝换客户端。
 * @param {BackendManager} manager - 管理器。
 * @returns {any} 代理对象。
 */
function createClientProxy(manager) {
  return new Proxy(
    {},
    {
      get(_target, property) {
        const client = manager.get()
        const value = client[property]
        return typeof value === 'function' ? value.bind(client) : value
      },
      set(_target, property, value) {
        manager.get()[property] = value
        return true
      },
      has(_target, property) {
        return property in manager.get()
      },
    },
  )
}

/** 多实例客户端管理器。 */
export class BackendManager {
  /**
   * @param {() => Record<string, any>} configOf - 返回原始/规范化配置的函数（通常就是 index 的 resolve）。
   */
  constructor(configOf) {
    if (typeof configOf !== 'function') throw new TypeError('BackendManager 需要一个 configOf 函数')
    this.configOf = configOf
    /** @type {Map<string, {fingerprint: string, client: InstanceComfyClient}>} */
    this.cache = new Map()
    this.proxy = createClientProxy(this)
  }

  /** @returns {string} 默认实例 id。 */
  get defaultId() {
    return DEFAULT_INSTANCE_ID
  }

  /**
   * 取指定实例的客户端；不传 id 取默认实例。
   * @param {string|Record<string, any>} [id] - 实例 id 或实例对象。
   * @returns {InstanceComfyClient} 客户端。
   */
  get(id) {
    const config = normalizeConfig(resolveConfig(this.configOf()))
    const instance = id !== null && typeof id === 'object' ? id : resolveInstance(config, id)
    if (instance === null || typeof instance !== 'object' || typeof instance.id !== 'string' || instance.id === '') {
      throw new Error('无效的 ComfyUI 实例')
    }
    const fingerprint = fingerprintOf(config, instance)
    const cached = this.cache.get(instance.id)
    if (cached !== undefined && cached.fingerprint === fingerprint) return cached.client
    const client = createClientForInstance(config, instance)
    this.cache.set(instance.id, { fingerprint, client })
    return client
  }

  /**
   * `get(id)` 的别名，供 runtime.getClient 直接使用。
   * @param {string|Record<string, any>} [id] - 实例 id 或实例对象。
   * @returns {InstanceComfyClient} 客户端。
   */
  getClient(id) {
    return this.get(id)
  }

  /**
   * 列出实例元数据（不创建客户端）。
   * @returns {Array<Record<string, any>>} 实例列表。
   */
  list() {
    const config = normalizeConfig(resolveConfig(this.configOf()))
    return listInstances(config).map((instance) => ({
      id: instance.id,
      name: instance.name,
      baseUrl: instance.baseUrl,
      allowRemote: instance.allowRemote === true,
      remote: isRemoteInstance(instance.baseUrl),
      default: instance.id === DEFAULT_INSTANCE_ID,
      hasApiKey: typeof instance.apiKey === 'string' && instance.apiKey !== '',
    }))
  }

  /** @returns {any} 动态默认客户端代理。 */
  get client() {
    return this.proxy
  }
}
