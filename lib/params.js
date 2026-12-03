/**
 * 工作流参数描述与命名参数应用工具。
 *
 * 这个模块只做纯数据变换，不连接 ComfyUI，也不读写文件。
 */

/** 值得暴露给用户的输入名（提示词、尺寸、采样、模型、文件名）。 */
const INTERESTING_INPUT =
  /^(text|prompt|negative|positive|width|height|batch_size|steps|cfg|seed|noise_seed|denoise|sampler_name|scheduler|filename_prefix|image|file|audio|vae_name|unet_name|ckpt_name|clip_name|lora_name|strength|strength_model|strength_clip|model_name|weight_dtype|type|device|text_encoder|resolution|megapixels|aspect_ratio)$/

/** 常见的可调节点类别。 */
const LOADER_CLASS =
  /Loader|LoadImage|LoadVideo|LoadAudio|SaveImage|SaveVideo|SaveAudio|CLIPTextEncode|KSampler|EmptyLatentImage|Resize|Scale|Txt|Caption|Preview/

const TEXT_FIELD_NAMES = new Set(['text', 'prompt', 'negative', 'positive'])

/**
 * 从转换后的 API 工作流里挑出「人想改」的参数，连同节点 id 与取值范围返回。
 * 沿用 lib/tools.js 里原来的 describeParams 逻辑。
 *
 * @param {{ prompt?: Record<string, any> } | Record<string, any>} converted - 转换结果。
 * @param {any} objectInfo - object_info。
 * @returns {Array<{ id: string, class_type: string, title?: string, fields: Array<any> }>} 参数分组。
 */
export function describeParams(converted, objectInfo = {}) {
  const prompt = converted?.prompt ?? converted ?? {}
  const info = objectInfo ?? {}
  const groups = []
  for (const [id, node] of Object.entries(prompt)) {
    if (node === null || typeof node !== 'object' || typeof node.class_type !== 'string') continue
    if (!LOADER_CLASS.test(node.class_type)) continue
    const definition = info[node.class_type]
    const fields = []
    for (const [name, value] of Object.entries(node.inputs ?? {})) {
      // 连线（["节点id", 输出槽]）不是可调参数
      if (Array.isArray(value) && typeof value[0] === 'string') continue
      const required = definition?.input?.required?.[name]
      const optional = definition?.input?.optional?.[name]
      const declaredType = String(required?.[0] ?? optional?.[0] ?? '')
      if (!INTERESTING_INPUT.test(name) && !/^(INT|FLOAT|STRING|BOOLEAN)$/.test(declaredType)) continue
      const spec = required ?? optional
      const options = Array.isArray(spec?.[0]) ? spec[0].map(String) : undefined
      const limits = typeof spec?.[1] === 'object' && spec[1] !== null ? spec[1] : {}
      const field = {
        name,
        value,
        ...(options === undefined ? {} : { options }),
        ...(typeof limits.min === 'number' ? { min: limits.min } : {}),
        ...(typeof limits.max === 'number' ? { max: limits.max } : {}),
      }
      // 这些是给 buildParameterSchema 用的元数据，保持 describeParams 对外的旧字段形状。
      const addMeta = (key, metaValue) => {
        if (metaValue !== undefined) Object.defineProperty(field, key, { value: metaValue, enumerable: false, configurable: true })
      }
      addMeta('step', (typeof limits.step === 'number' ? limits.step : undefined))
      addMeta('description', (typeof limits.description === 'string'
        ? limits.description
        : typeof limits.tooltip === 'string'
          ? limits.tooltip
          : undefined))
      addMeta('inputType', (typeof required?.[0] === 'string' ? required[0] : typeof optional?.[0] === 'string' ? optional[0] : undefined))
      fields.push(field)
    }
    if (fields.length === 0) continue
    groups.push({
      id,
      class_type: node.class_type,
      ...(node._meta?.title === undefined ? {} : { title: node._meta.title }),
      fields,
    })
  }
  return groups
}

function inferType(field) {
  const declared = String(field.inputType ?? field.input_type ?? field.type ?? '').toUpperCase()
  if (declared === 'INT' || declared === 'FLOAT') return 'number'
  if (declared === 'BOOLEAN') return 'boolean'
  const sample = field.value ?? field.default ?? (Array.isArray(field.options) ? field.options[0] : undefined)
  if (typeof sample === 'boolean') return 'boolean'
  if (typeof sample === 'number') return 'number'
  return 'string'
}

function inferNumberKind(field, type) {
  if (type !== 'number') return undefined
  const declared = String(field.inputType ?? field.input_type ?? '').toUpperCase()
  if (declared === 'INT') return 'int'
  if (declared === 'FLOAT') return 'float'
  const sample = field.value ?? field.default
  return typeof sample === 'number' && Number.isInteger(sample) ? 'int' : 'float'
}

function uniqueName(base, nodeId, used) {
  const clean = String(base ?? '').trim() || `param_${nodeId}`
  let candidate = clean
  if (used.has(candidate)) candidate = `${clean}_${nodeId}`
  let suffix = 2
  while (used.has(candidate)) candidate = `${clean}_${nodeId}_${suffix++}`
  used.add(candidate)
  return candidate
}

function isTextField(group, field) {
  const name = String(field.name ?? '').toLowerCase()
  if (TEXT_FIELD_NAMES.has(name)) return true
  const classText = String(group.class_type ?? '')
  return /CLIPTextEncode|TextEncode|Prompt|Caption/i.test(classText) &&
    typeof field.value === 'string' &&
    !/prefix|path|file|image|audio|video/i.test(name)
}

function hasNegativeTone(group, field) {
  const haystack = `${field.name ?? ''} ${group.title ?? ''} ${typeof field.value === 'string' ? field.value.slice(0, 120) : ''}`
  return /negative|负向|负面/i.test(haystack)
}

/**
 * 把 describeParams 返回的分组转换成扁平、可命名应用的参数 schema。
 *
 * @param {Array<{ id: string, class_type?: string, title?: string, fields: Array<any> }>} groups
 * @returns {Array<object>}
 */
export function buildParameterSchema(groups) {
  const parameters = []
  const usedNames = new Set()
  let promptAssigned = false

  for (const group of groups ?? []) {
    const nodeId = String(group?.id ?? '')
    for (const field of group?.fields ?? []) {
      let baseName = String(field.name ?? '')
      if (isTextField(group, field)) {
        if (hasNegativeTone(group, field)) {
          baseName = 'negative_prompt'
        } else if (!promptAssigned) {
          baseName = 'prompt'
          promptAssigned = true
        } else {
          baseName = `text_${nodeId}`
        }
      }

      const name = uniqueName(baseName, nodeId, usedNames)
      const type = inferType(field)
      const defaultValue = field.value ?? field.default ?? null
      const numberKind = inferNumberKind(field, type)
      parameters.push({
        name,
        label: field.label ?? field.title ?? field.name ?? name,
        type,
        nodeId,
        inputKey: String(field.name ?? ''),
        default: defaultValue,
        ...(numberKind === undefined ? {} : { numberKind }),
        ...(typeof field.min === 'number' ? { min: field.min } : {}),
        ...(typeof field.max === 'number' ? { max: field.max } : {}),
        ...(typeof field.step === 'number' ? { step: field.step } : {}),
        ...(Array.isArray(field.options) ? { options: [...field.options] } : {}),
        ...(field.name === 'seed' || field.name === 'noise_seed' || field.random === true ? { random: true } : {}),
        ...(typeof field.description === 'string' ? { description: field.description } : {}),
      })
    }
  }

  return parameters
}

/**
 * 直接从转换后的 API prompt 生成命名参数列表。
 *
 * @param {{ prompt?: Record<string, any> } | Record<string, any>} converted
 * @param {any} objectInfo
 * @returns {Array<object>}
 */
export function buildParameterList(converted, objectInfo) {
  return buildParameterSchema(describeParams(converted, objectInfo))
}

function clone(value) {
  if (typeof structuredClone === 'function') return structuredClone(value)
  return JSON.parse(JSON.stringify(value))
}

function coerceValue(parameter, rawValue) {
  const name = parameter.name
  const type = String(parameter.type ?? '').toLowerCase()

  if (type === 'number') {
    if (rawValue === null || rawValue === undefined || (typeof rawValue === 'string' && rawValue.trim() === '')) {
      throw new Error(`参数「${name}」需要数字，收到 ${JSON.stringify(rawValue)}`)
    }
    const number = typeof rawValue === 'number' ? rawValue : Number(String(rawValue).trim())
    if (!Number.isFinite(number)) {
      throw new Error(`参数「${name}」需要数字，收到 ${JSON.stringify(rawValue)}`)
    }
    if (parameter.numberKind === 'int' && !Number.isInteger(number)) {
      throw new Error(`参数「${name}」需要整数，收到 ${JSON.stringify(rawValue)}`)
    }
    if (typeof parameter.min === 'number' && number < parameter.min) {
      throw new Error(`参数「${name}」不能小于 ${parameter.min}，收到 ${number}`)
    }
    if (typeof parameter.max === 'number' && number > parameter.max) {
      throw new Error(`参数「${name}」不能大于 ${parameter.max}，收到 ${number}`)
    }
    return number
  }

  if (type === 'boolean') {
    if (typeof rawValue === 'boolean') return rawValue
    if (typeof rawValue === 'number' && (rawValue === 0 || rawValue === 1)) return rawValue === 1
    const text = String(rawValue).trim().toLowerCase()
    if (['true', '1', 'yes', 'on'].includes(text)) return true
    if (['false', '0', 'no', 'off'].includes(text)) return false
    throw new Error(`参数「${name}」需要布尔值，收到 ${JSON.stringify(rawValue)}`)
  }

  if (typeof rawValue === 'string') return rawValue
  if (typeof rawValue === 'number' || typeof rawValue === 'boolean') return String(rawValue)
  throw new Error(`参数「${name}」需要字符串，收到 ${JSON.stringify(rawValue)}`)
}

/**
 * 按命名参数 schema 把 values 写回 API prompt。
 * 严格校验未知参数名、节点/输入是否存在、数字/布尔转换和 options 取值。
 *
 * @param {Record<string, any>} prompt - 转换后的 API prompt。
 * @param {Array<object>} parameters - buildParameterList 生成的参数数组。
 * @param {Record<string, any>} values - 参数名到值的映射。
 * @returns {{ prompt: Record<string, any>, applied: Array<{ name: string, nodeId: string, inputKey: string, value: any }> }}
 */
export function applyNamedParameters(prompt, parameters, values = {}) {
  if (prompt === null || typeof prompt !== 'object' || Array.isArray(prompt)) {
    throw new Error('prompt 必须是 API prompt 对象')
  }
  if (!Array.isArray(parameters)) {
    throw new Error('parameters 必须是参数数组')
  }
  if (values === null || values === undefined) values = {}
  if (typeof values !== 'object' || Array.isArray(values)) {
    throw new Error('values 必须是参数名到值的对象')
  }

  const parameterMap = new Map()
  for (const parameter of parameters) {
    if (parameter && typeof parameter.name === 'string') parameterMap.set(parameter.name, parameter)
  }

  const names = Object.keys(values)
  const forbidden = new Set(['__proto__', 'constructor', 'prototype'])
  if (names.some((name) => forbidden.has(name))) {
    throw new Error(`参数名不能使用保留键：${names.filter((name) => forbidden.has(name)).join('、')}`)
  }
  const unknown = names.filter((name) => !parameterMap.has(name))
  if (unknown.length > 0) {
    const available = [...parameterMap.keys()].join('、') || '（无）'
    throw new Error(`未知参数：${unknown.join('、')}。可用参数：${available}`)
  }

  const result = clone(prompt)
  const applied = []
  for (const name of names) {
    const parameter = parameterMap.get(name)
    const nodeId = String(parameter.nodeId)
    const node = result[nodeId]
    if (node === null || typeof node !== 'object') {
      throw new Error(`节点 ${nodeId} 不存在（参数「${name}」）`)
    }
    const inputs = node.inputs
    if (
      inputs === null ||
      typeof inputs !== 'object' ||
      forbidden.has(parameter.inputKey) ||
      !Object.hasOwn(inputs, parameter.inputKey)
    ) {
      throw new Error(`节点 ${nodeId}（${node.class_type ?? '未知'}）没有输入 ${parameter.inputKey}（参数「${name}」）`)
    }

    const value = coerceValue(parameter, values[name])
    if (Array.isArray(parameter.options) && parameter.options.length > 0) {
      const allowed = parameter.options.map((item) => String(item))
      if (!allowed.includes(String(value))) {
        throw new Error(`参数「${name}」的值 ${JSON.stringify(value)} 不在允许选项内：${allowed.join('、')}`)
      }
    }

    inputs[parameter.inputKey] = value
    applied.push({ name, nodeId, inputKey: parameter.inputKey, value })
  }

  return { prompt: result, applied }
}
