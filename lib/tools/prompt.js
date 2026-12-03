/** 运行工具共享的 API prompt 组装逻辑。 */

import { normalizeInputImageName } from '../comfy.js'
import { isLoopbackUrl } from '../config.js'
import { convertGraphToApi } from '../graph.js'
import { applyNamedParameters, buildParameterList } from '../params.js'
import { detectModels, TEMPLATE_NAMES, templateByName } from '../templates.js'

/**
 * 校验用户直接传入的 API 工作流形状，避免把明显错误的对象提交给 ComfyUI。
 * @param {unknown} workflow - 待校验的 API prompt。
 * @returns {Record<string, any>} 通过校验的 prompt（原对象）。
 */
export function validateApiWorkflow(workflow) {
  if (workflow === null || typeof workflow !== 'object' || Array.isArray(workflow)) throw new Error('workflow 必须是对象：{ "节点id": { class_type, inputs } }')
  const entries = Object.entries(workflow)
  if (entries.length === 0) throw new Error('workflow 不能为空：至少需要一个节点')
  const seen = new WeakSet()
  const visit = (value, path) => {
    if (value === null || typeof value !== 'object') return
    if (seen.has(value)) throw new Error(`workflow 存在循环引用：${path}`)
    seen.add(value)
    for (const [key, child] of Object.entries(value)) visit(child, `${path}.${key}`)
    seen.delete(value)
  }
  for (const [nodeId, node] of entries) {
    if (node === null || typeof node !== 'object' || Array.isArray(node)) throw new Error(`workflow 节点 ${nodeId} 必须是对象`)
    if (typeof node.class_type !== 'string' || node.class_type === '') throw new Error(`workflow 节点 ${nodeId} 缺少 class_type`)
    if (node.inputs === null || typeof node.inputs !== 'object' || Array.isArray(node.inputs)) throw new Error(`workflow 节点 ${nodeId} 的 inputs 必须是对象`)
    visit(node.inputs, `${nodeId}.inputs`)
  }
  return workflow
}

/**
 * 把 `@last` 指针替换成最近一次产出的图片文件名。
 * @param {Record<string, any>} args - comfyui_run/comfyui_batch 参数。
 * @param {{value?: string}} lastState - 最近产出状态。
 * @returns {number} 替换数量。
 */
function resolveLastPointerArgs(args, lastState) {
  const replaceIn = (object) => {
    if (object === null || typeof object !== 'object' || Array.isArray(object)) return 0
    let count = 0
    for (const [key, value] of Object.entries(object)) {
      if (value === '@last') {
        if (typeof lastState?.value !== 'string' || lastState.value === '') {
          throw new Error('还没有可复用的上一张图：先成功运行一次出图任务，再用 @last。')
        }
        object[key] = lastState.value
        count++
      }
    }
    return count
  }
  let count = 0
  count += replaceIn(args.parameters)
  count += replaceIn(args.params)
  if (args.inputs && typeof args.inputs === 'object' && !Array.isArray(args.inputs)) {
    for (const fields of Object.values(args.inputs)) count += replaceIn(fields)
  }
  return count
}

/**
 * 如果 `@last` 被用于 LoadImage，把上一张产出同步到 ComfyUI 的 input 目录。
 * @param {Record<string, any>} prompt - 已组装好的 API prompt。
 * @param {{client: any, lastState: {value?: string, media?: any}, notes: string[]}} context - 运行上下文。
 * @returns {Promise<boolean>} 是否做了同步。
 */
async function syncLastImageToInput(prompt, { client, lastState, notes }) {
  if (typeof lastState?.value !== 'string' || lastState.value === '') return false
  const targets = Object.values(prompt ?? {}).filter((node) => (
    (node?.class_type === 'LoadImage' || node?.class_type === 'LoadImageMask') &&
    node?.inputs?.image === lastState.value
  ))
  if (targets.length === 0) return false
  if (typeof client.fetchMedia !== 'function' || typeof client.uploadImage !== 'function') return false
  const media = lastState.media
  if (media === undefined || media === null) {
    throw new Error(`@last 指向 ${lastState.value}，但它不是本次进程记录的图片；请先用 comfyui_show 上传该图再运行。`)
  }
  const sourceClient = lastState.client ?? client
  if (
    sourceClient === client &&
    media.type === 'input' &&
    typeof client.inputImageExists === 'function' &&
    client.inputImageExists(lastState.value)
  ) {
    return false
  }
  let data
  try {
    data = await sourceClient.fetchMedia(media)
  } catch (error) {
    throw new Error(`@last 的上一张图 ${lastState.value} 取回失败：${error instanceof Error ? error.message : String(error)}`)
  }
  const uploaded = await client.uploadImage({ data, filename: lastState.value })
  const name = typeof uploaded?.name === 'string' && uploaded.name !== '' ? uploaded.name : lastState.value
  for (const node of targets) node.inputs.image = name
  notes.push(`已把上一张产出 ${lastState.value} 同步到 ComfyUI input，@last 可以直接用于 LoadImage。`)
  return true
}

/**
 * 组装要提交的 API 工作流。
 * @param {any} args - 工具参数。
 * @param {{client: any, config: any, randomize: boolean, notes: string[], store: any, skillRead: Set<string>, lastState: any}} context - 运行上下文。
 * @returns {Promise<{prompt: Record<string, any>, source: string, seeds: number[], workflowId?: string}>} 结果。
 */
export async function buildPrompt(args, context) {
  const { client, config, randomize, notes, store, skillRead, lastState } = context
  resolveLastPointerArgs(args, lastState)
  const parametersGiven = args.parameters !== undefined && args.parameters !== null
    && typeof args.parameters === 'object' && !Array.isArray(args.parameters) && Object.keys(args.parameters).length > 0

  if ((args.workflowId === undefined || typeof args.workflowId !== 'string' || args.workflowId.trim() === '') && parametersGiven) {
    throw new Error('parameters 只用于运行工作流库（workflowId）：先用 comfyui_workflows action:"list" 选一个库工作流，再用 comfyui_run { workflowId, parameters } 运行。')
  }

  let prompt
  let source
  let workflowId
  let templateRun = false
  let appliedParameters = []
  if (typeof args.workflowId === 'string' && args.workflowId.trim() !== '') {
    if (store === undefined) throw new Error('工作流库没有初始化（内部错误）')
    const record = await store.get(args.workflowId.trim())
    if (record === undefined) throw new Error(`工作流库里没有「${args.workflowId}」。先用 comfyui_workflows action:"list" 查看可用 id。`)
    workflowId = record.id
    if (record.requireSkill === true && !(skillRead instanceof Set && skillRead.has(record.id))) {
      throw new Error(`工作流「${record.name}」要求先读技能包：请先执行 comfyui_skill { action: "read", workflowId: ${JSON.stringify(record.id)} } 看完 SKILL.md，再运行。`)
    }
    let objectInfo
    if (record.api !== undefined) {
      prompt = structuredClone(record.api)
    } else if (record.graph !== undefined) {
      objectInfo = await client.objectInfo()
      const converted = convertGraphToApi(record.graph, { objectInfo })
      prompt = converted.prompt
      notes.push(...(converted.warnings ?? []).slice(0, 6))
      if ((converted.warnings ?? []).length > 6) notes.push(`另有 ${converted.warnings.length - 6} 条转换告警。`)
      if ((converted.skipped ?? []).length > 0) notes.push(`未参与运行：${converted.skipped.slice(0, 6).join('；')}`)
    } else {
      throw new Error(`工作流「${record.name}」没有 graph/api 数据。`)
    }
    source = `工作流库「${record.name}」`
    if (parametersGiven) {
      const parameters = Array.isArray(record.parameters) && record.parameters.length > 0
        ? record.parameters
        : buildParameterList({ prompt }, objectInfo ?? {})
      const applied = applyNamedParameters(prompt, parameters, args.parameters)
      prompt = applied.prompt
      appliedParameters = applied.applied
      if (appliedParameters.length > 0) {
        notes.push(`已应用命名参数：${appliedParameters.map((item) => `${item.name}=${JSON.stringify(item.value)}`).join('、')}`)
      }
    }
  } else if (args.workflow !== undefined && typeof args.workflow === 'object' && args.workflow !== null) {
    prompt = structuredClone(validateApiWorkflow(args.workflow))
    source = 'inline workflow'
  } else if (typeof args.file === 'string' && args.file.length > 0) {
    const { graph } = await client.readWorkflow(args.file)
    const objectInfo = await client.objectInfo()
    const converted = convertGraphToApi(graph, { objectInfo })
    prompt = converted.prompt
    source = `画布工作流「${args.file}」`
    notes.push(...converted.warnings.slice(0, 6))
    if (converted.warnings.length > 6) notes.push(`另有 ${converted.warnings.length - 6} 条转换告警。`)
    if (converted.skipped.length > 0) notes.push(`未参与运行：${converted.skipped.slice(0, 6).join('；')}`)
  } else if (typeof args.template === 'string' && args.template.length > 0) {
    const factory = templateByName(args.template)
    if (factory === undefined) throw new Error(`没有内置模板「${args.template}」，可选：${TEMPLATE_NAMES.join('、')}`)
    templateRun = true
    const models = await detectModels(client)
    const objectInfo = await client.objectInfo()
    const params = { ...(args.params ?? {}) }
    if (typeof args.savePrefix === 'string' && args.savePrefix.length > 0) params.savePrefix = args.savePrefix
    if (typeof params.image === 'string') {
      const cleaned = normalizeInputImageName(params.image)
      if (cleaned !== params.image) notes.push(`params.image 去掉 input 注解后是「${cleaned}」。`)
      params.image = cleaned
    }
    const built = factory(models, params, objectInfo)
    prompt = built.prompt
    source = `内置模板 ${args.template}`
    notes.push(...built.notes)
  } else {
    throw new Error('必须给 workflowId（工作流库 id）、file（画布工作流名）、template（txt2img/img2img/inpaint）或 workflow（API 工作流对象）之一')
  }

  if (!templateRun) {
    if (args.params !== undefined && args.params !== null && typeof args.params === 'object' && Object.keys(args.params).length > 0) {
      notes.push('这是库/file/workflow 运行，params 里的模板参数不生效。库工作流请用 parameters 按名字传参；file/workflow 请用 inputs 按节点 id 覆盖。')
    }
    if (typeof args.savePrefix === 'string' && args.savePrefix.length > 0) {
      notes.push('savePrefix 只在 template 运行时生效；库/file/workflow 运行请改 SaveImage 节点的 filename_prefix。')
    }
  }

  const inputs = args.inputs
  if (inputs !== undefined && inputs !== null && typeof inputs === 'object') {
    for (const [nodeId, fields] of Object.entries(inputs)) {
      const node = prompt[nodeId]
      if (node === undefined) {
        throw new Error(`inputs 里的节点 ${nodeId} 不在这次运行的工作流里。可用 comfyui_workflows action:"params" 看有哪些节点。`)
      }
      if (fields === null || typeof fields !== 'object') continue
      for (const [field, value] of Object.entries(fields)) {
        if (!(field in (node.inputs ?? {}))) {
          const known = Object.keys(node.inputs ?? {}).join('、')
          throw new Error(`节点 ${nodeId}（${node.class_type}）没有输入 ${field}。它有的是：${known}`)
        }
        node.inputs[field] = value
      }
    }
  }

  await syncLastImageToInput(prompt, { client, lastState, notes })
  if (templateRun) {
    const wantedImage = Object.values(prompt).find((node) => node?.class_type === 'LoadImage')?.inputs?.image
    const baseUrl = typeof client.base === 'string' && client.base !== '' ? client.base : config?.baseUrl
    const hasLocalInputDir = isLoopbackUrl(baseUrl) && typeof client.inputDir === 'string' && client.inputDir !== ''
    if (typeof wantedImage === 'string' && wantedImage.length > 0 && hasLocalInputDir && !client.inputImageExists(wantedImage)) {
      throw new Error(`ComfyUI 的 input 目录里没有「${wantedImage}」。先用 comfyui_show { action:"upload", path:"<本机图片绝对路径>" } 把它传进去，再把返回的文件名交给 params.image。`)
    }
  }

  const seeds = []
  const overridden = new Set()
  for (const [nodeId, fields] of Object.entries(inputs ?? {})) {
    for (const field of Object.keys(fields ?? {})) overridden.add(`${nodeId}.${field}`)
  }
  for (const item of appliedParameters) overridden.add(`${item.nodeId}.${item.inputKey}`)
  const pinnedSeed = templateRun && typeof args.params?.seed === 'number'
  for (const [nodeId, node] of Object.entries(prompt)) {
    for (const field of ['seed', 'noise_seed']) {
      const current = node?.inputs?.[field]
      if (typeof current !== 'number') continue
      if (overridden.has(`${nodeId}.${field}`)) {
        seeds.push(current)
        continue
      }
      if (randomize && !pinnedSeed) node.inputs[field] = Math.floor(Math.random() * 0xffffffff)
      seeds.push(node.inputs[field])
    }
  }
  if (seeds.length === 0) notes.push('这次运行的节点里没有种子输入（没有采样器？）。')
  return { prompt, source, seeds, workflowId }
}
