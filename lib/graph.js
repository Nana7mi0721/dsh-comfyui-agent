/**
 * 画布工作流（UI 格式）→ API 工作流（prompt 格式）转换。
 *
 * 为什么存在：ComfyUI 前端保存的是「画布」——节点有位置、连线和 widget 值，
 * 但**不能直接提交**；服务端只吃 `{ "3": { class_type, inputs } }` 这种扁平 prompt。
 * 用户在 ComfyUI 里攒了几十个画布工作流，插件必须能把这些画布跑起来，
 * 否则 Agent 只能自己现搭节点图，等于把用户已有的资产全丢了。
 *
 * 转换里踩过的坑（都在下面的实现里）：
 *  - 坐标行链接与对象行链接（version 0.4）两种格式并存，先归一化；
 *  - `widgets_values` 与节点 widget 的对应关系必须以 object_info 的
 *    required→optional 顺序为准，且带 `control_after_generate` 的 INT widget
 *    后面多吞一个值（种子后面的 "fixed"/"randomize"）——按 inputs 数组对齐会错位；
 *  - `COMFY_DYNAMICCOMBO_V3` 是「一个 key + 选中项的一串嵌套 widget」，
 *    prompt 里要用 `format` / `format.codec` 这种扁平点号键；
 *  - bypass(mode 4) 的节点不在 prompt 里出现，但它的输出要「直通」到第一个有连线的输入；
 *  - Reroute / PrimitiveNode 是前端虚拟节点，没有 class_type，必须就地化掉；
 *  - 子图（definitions.subgraphs）要展开成扁平节点，`-10` 是子图输入节点、`-20` 是输出节点；
 *    子图输入槽必须按 `input.name` 对应到父节点的 widget，而不能拿槽位下标当 widget 下标。
 */

/** 只有这些类型的输入会变成普通 widget（其余都是连线插槽）。 */
const WIDGET_TYPES = new Set(['INT', 'FLOAT', 'STRING', 'BOOLEAN', 'COMBO'])

/** ComfyUI V3 的动态输入类型。 */
const DYNAMIC_COMBO_TYPE = 'COMFY_DYNAMICCOMBO_V3'
const AUTOGROW_TYPE = 'COMFY_AUTOGROW_V3'

/** object_info 里所有 `COMFY_*_V3` 动态输入类型（未知的要显式 warning，不能静默当连线丢值）。 */
const COMFY_V3_TYPE_RE = /^COMFY_[A-Z0-9_]+_V3$/

/** 这些 `_V3` 类型本身是纯连线插槽（类似通配类型），按普通插槽处理不报警。 */
const SOCKET_DYNAMIC_V3_TYPES = new Set(['COMFY_MATCHTYPE_V3', 'COMFY_DYNAMICSLOT_V3'])

/** control_after_generate 的合法字符串值（前端种子控件会写这些值）。 */
const CONTROL_AFTER_GENERATE_VALUES = new Set(['fixed', 'randomize', 'increment', 'decrement'])

/** 纯前端节点：不进 prompt，各自有专门的直通规则。 */
const VIRTUAL_TYPES = new Set(['Reroute', 'PrimitiveNode', 'Note', 'MarkdownNote', 'PreviewAny'])

/**
 * rgthree 的导航/开关类节点。注意：这张表里有一部分在服务器上**有真实实现**
 * （`Any Switch (rgthree)`、`Context (rgthree)`、`Power Primitive (rgthree)`…，见 `object_info`），
 * 跳过它们会让下游连线的来源解析不到；只有服务器确实没有的（Fast Muter / Bypasser、Bookmark、
 * Label、Mute / Bypass Relay / Repeater）才必须跳过。
 */
const RGTHREE_UI_TYPES = /^(Fast Groups Muter|Fast Groups Bypasser|Fast Muter|Fast Bypasser|Mute \/ Bypass Relay|Mute \/ Bypass Repeater|Bookmark|Label|Context|Context Big|Power Primitive|Any Switch) \(rgthree\)$/

/** 服务器上没有、但语义是「把输入原样送到输出」的节点：解析连线时按 Reroute 直通。 */
const REROUTE_LIKE_TYPES = new Set(['Reroute', 'Mute / Bypass Relay (rgthree)', 'Mute / Bypass Repeater (rgthree)'])

/** 命名对（Set/Get）节点：前端用它做「隐形连线」，转换时要按名字重新接上。 */
const SET_NODE_TYPES = new Set(['SetNode', 'easy setNode', 'Set node'])
const GET_NODE_TYPES = new Set(['GetNode', 'easy getNode', 'Get node'])

/** 一个转换结果。 @typedef {{ prompt: Record<string, any>, warnings: string[], skipped: string[] }} ConvertResult */

/**
 * 归一化 link 行：位置行 `[id, origin, slot, target, slot, type]` 与
 * 对象行 `{id, origin_id, origin_slot, target_id, target_slot, type}` 统一成对象。
 * @param {any} row - 原始 link。
 * @returns {{ id: number, originId: string|number, originSlot: number, targetId: string|number, targetSlot: number, type?: string }|undefined} 归一化结果。
 */
function normalizeLink(row) {
  if (Array.isArray(row)) {
    return { id: row[0], originId: row[1], originSlot: row[2], targetId: row[3], targetSlot: row[4], type: row[5] }
  }
  if (row && typeof row === 'object') {
    return {
      id: row.id,
      originId: row.origin_id ?? row.originId,
      originSlot: row.origin_slot ?? row.originSlot,
      targetId: row.target_id ?? row.targetId,
      targetSlot: row.target_slot ?? row.targetSlot,
      type: row.type,
    }
  }
  return undefined
}

/**
 * object_info 里一条输入声明的形状判定。
 * @param {any} spec - `["INT", {...}]` 或 `[["a","b"], {...}]`。
 * @returns {{ typeName: string, options: any, isWidget: boolean, isCombo: boolean, isDynamicCombo: boolean, isAutogrow: boolean, isUnknownDynamic: boolean }} 判定结果。
 */
export function inputSpecInfo(spec) {
  const typeNameRaw = Array.isArray(spec) ? spec[0] : spec
  const options = Array.isArray(spec) && spec.length > 1 && spec[1] !== null && typeof spec[1] === 'object' ? spec[1] : {}
  const isCombo = Array.isArray(typeNameRaw)
  const typeName = isCombo ? 'COMBO' : String(typeNameRaw)
  const isDynamicCombo = typeName === DYNAMIC_COMBO_TYPE
  const isAutogrow = typeName === AUTOGROW_TYPE
  const isUnknownDynamic = !isCombo
    && !isDynamicCombo
    && !isAutogrow
    && COMFY_V3_TYPE_RE.test(typeName)
    && !SOCKET_DYNAMIC_V3_TYPES.has(typeName)
    && !WIDGET_TYPES.has(typeName)
  const isWidget = options.forceInput !== true && (isCombo || WIDGET_TYPES.has(typeName) || isDynamicCombo)
  return { typeName, options, isWidget, isCombo, isDynamicCombo, isAutogrow, isUnknownDynamic }
}

/** `control_after_generate` 是否占一个跟随值（true 或 fixed/randomize/increment/decrement）。 */
function hasControlAfterGenerate(options) {
  const value = options?.control_after_generate
  if (value === true) return true
  if (typeof value !== 'string') return false
  return CONTROL_AFTER_GENERATE_VALUES.has(value.toLowerCase())
}

/** widgetOrder 结果的缓存（object_info 定义对象在一次转换内是稳定的）。 */
const WIDGET_ORDER_CACHE = new WeakMap()

/**
 * 一个节点类的 widget 顺序（含 `control_after_generate` 这种“吞值但不出现在 prompt 里”的伴生 widget）。
 *
 * 顺序规则与 ComfyUI 前端一致：required 先、optional 后，各自按对象键序。
 * 动态 combo 自身占一个 widget 位置，其嵌套 widget 由具体选中项在运行时展开。
 * @param {any} definition - object_info 里该类节点的定义。
 * @returns {Array<{ name: string, spec: any, synthetic: boolean }>} widget 序列。
 */
export function widgetOrder(definition) {
  if (!definition || typeof definition !== 'object') return []
  const cached = WIDGET_ORDER_CACHE.get(definition)
  if (cached) return cached
  const order = []
  for (const group of ['required', 'optional']) {
    const entries = definition?.input?.[group]
    if (!entries || typeof entries !== 'object') continue
    for (const [name, spec] of Object.entries(entries)) {
      const info = inputSpecInfo(spec)
      if (!info.isWidget) continue
      order.push({ name, spec, synthetic: false })
      // 只有 INT 种子类 widget 会多一个 control_after_generate 值；COMBO 上的
      // `control_after_generate:"fixed"` 是 Cocos/自定义节点遗留声明，真实画布不占位。
      if (info.typeName === 'INT' && hasControlAfterGenerate(info.options)) {
        order.push({ name: `${name}.control_after_generate`, spec: null, synthetic: true })
      }
    }
  }
  WIDGET_ORDER_CACHE.set(definition, order)
  return order
}

/**
 * 一个节点实际序列化出来的 widget 顺序（位置与 `node.widgets_values` 一一对应）。
 *
 * 优先用 object_info 的声明顺序——它决定 `widgets_values` 的位置。只有当节点
 * 的 `inputs[].widget` 注解包含 object_info 里没有的自定义 widget（LoraManager 的
 * `text`/`loras` 等）时，才把注解顺序当作补充或唯一依据。
 * @param {any} node - 画布节点。
 * @param {any} definition - object_info 里该类节点的定义（可能没有）。
 * @returns {Array<{ name: string, synthetic: boolean, noSerialize?: boolean }>} widget 序列。
 */
export function buildWidgetOrder(node, definition) {
  const declared = definition ? widgetOrder(definition) : fallbackWidgetOrder(node)
  const annotated = (node.inputs ?? []).filter((input) => input.widget?.name !== undefined)
  if (annotated.length === 0) return declared

  const declaredNames = declared.filter((widget) => !widget.synthetic).map((widget) => widget.name)
  const declaredNameSet = new Set(declaredNames)
  const annotatedNames = annotated.map((input) => input.widget.name)
  const annotatedNameSet = new Set(annotatedNames)
  const declaredByName = new Map(declared.map((widget) => [widget.name, widget]))
  const declaredIndexByName = new Map()
  declared.forEach((widget, index) => {
    if (!widget.synthetic && !declaredIndexByName.has(widget.name)) declaredIndexByName.set(widget.name, index)
  })
  const isUpload = (input) => /UPLOAD$/.test(String(input.type ?? ''))

  // object_info 声明的 widget 全部有注解 → 注解顺序就是前端真实 widget 顺序。
  // 否则按 object_info 声明顺序对齐（部分注解时绝不能把注解项提前，见 R-08）。
  const annotatedCoversAll = definition !== undefined && declaredNames.every((name) => annotatedNameSet.has(name))

  const out = []
  const outNames = new Set()
  if (annotatedCoversAll) {
    for (const input of annotated) {
      const name = input.widget.name
      if (outNames.has(name)) continue
      outNames.add(name)
      const declaredWidget = declaredByName.get(name) ?? { name, synthetic: false }
      out.push({ ...declaredWidget, name, noSerialize: isUpload(input) || declaredWidget.noSerialize === true })
      const index = declaredIndexByName.get(name)
      if (index !== undefined && declared[index + 1]?.synthetic) out.push(declared[index + 1])
    }
    // 注解里额外出现的自定义 widget（object_info 没声明）
    for (const input of annotated) {
      const name = input.widget.name
      if (outNames.has(name) || declaredNameSet.has(name)) continue
      outNames.add(name)
      out.push({ name, synthetic: false, noSerialize: isUpload(input) })
    }
    return out
  }

  const outByName = new Map()
  for (const widget of declared) {
    out.push({ ...widget })
    if (!outByName.has(widget.name)) outByName.set(widget.name, widget)
  }
  for (const input of annotated) {
    const name = input.widget.name
    const existing = outByName.get(name)
    if (existing) {
      if (isUpload(input)) existing.noSerialize = true
      continue
    }
    const created = { name, synthetic: false, noSerialize: isUpload(input) }
    out.push(created)
    outByName.set(name, created)
  }
  return out
}

/**
 * 规则：把「界面状态」类 widget 值（rgthree 的表头、对比图列表…）吃掉不报警。
 * @param {any[]} values - `widgets_values`。
 * @returns {{ inputs: Record<string, any>, consumed: Set<number> }} 规则结果。
 */
function uiStateRule(values) {
  const consumed = new Set()
  values.forEach((value, index) => {
    if (Array.isArray(value)) consumed.add(index)
  })
  return { inputs: {}, consumed }
}

/**
 * 规则工厂：整个 widget 状态是一个对象，序列化成 hidden 输入的 JSON 字符串。
 * @param {string} inputName - hidden 输入名。
 * @returns {(values: any[]) => { inputs: Record<string, any>, consumed: Set<number> }} 规则。
 */
function stateJsonRule(inputName) {
  return (values) => {
    const index = values.findIndex((value) => value && typeof value === 'object' && !Array.isArray(value))
    if (index < 0) return { inputs: {}, consumed: new Set() }
    return { inputs: { [inputName]: JSON.stringify(values[index]) }, consumed: new Set([index]) }
  }
}

/**
 * rgthree Power Lora Loader：把每个 LoRA 对象按出现顺序写成 `lora_1`、`lora_2`…
 * @param {any[]} values - `widgets_values`。
 * @returns {{ inputs: Record<string, any>, consumed: Set<number> }} 规则结果。
 */
function rgthreeLoraRule(values) {
  const inputs = {}
  const consumed = new Set()
  let count = 0
  values.forEach((value, index) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return
    // rgthree 的表头 widget（{type:"PowerLoraLoaderHeaderWidget"}）只是界面元素
    if (typeof value.type === 'string' && value.type.endsWith('HeaderWidget')) {
      consumed.add(index)
      return
    }
    if (typeof value.lora !== 'string' || !('strength' in value)) return
    count += 1
    inputs[`lora_${count}`] = value
    consumed.add(index)
  })
  return { inputs, consumed }
}

/**
 * ComfyUI-Lora-Manager 的 `Lora Loader (LoraManager)`：字符串项是 `text`，数组项或
 * `{__value__: [...]}` 是 `loras`。
 * @param {any[]} values - `widgets_values`。
 * @returns {{ inputs: Record<string, any>, consumed: Set<number> }} 规则结果。
 */
function loraManagerRule(values) {
  const inputs = {}
  const consumed = new Set()
  let hasText = false
  const takeLoras = (candidate, index) => {
    if (Array.isArray(candidate)) {
      inputs.loras = candidate
      consumed.add(index)
      return true
    }
    if (candidate && typeof candidate === 'object' && Array.isArray(candidate.__value__)) {
      inputs.loras = candidate.__value__
      consumed.add(index)
      return true
    }
    if (candidate && typeof candidate === 'object' && Array.isArray(candidate.loras)) {
      inputs.loras = candidate.loras
      consumed.add(index)
      return true
    }
    if (candidate && typeof candidate === 'object' && Array.isArray(candidate.loras?.__value__)) {
      inputs.loras = candidate.loras.__value__
      consumed.add(index)
      return true
    }
    return false
  }
  values.forEach((value, index) => {
    if (takeLoras(value, index)) return
    if (!hasText && typeof value === 'string') {
      inputs.text = value
      hasText = true
      consumed.add(index)
      return
    }
    // `{version, textWidgetName}` 之类的前端 widget 状态：没有参数价值，吃掉别报警告
    if (value && typeof value === 'object' && ('version' in value || 'textWidgetName' in value)) consumed.add(index)
  })
  return { inputs, consumed }
}

/**
 * rgthree Lora Loader Stack：标准扁平值交给通用 widget 映射；这里处理
 * `[{lora, strength}]`、`{lora_01, strength_01}`、`[[lora, strength], ...]` 等变体。
 * @param {any[]} values - `widgets_values`。
 * @returns {{ inputs: Record<string, any>, consumed: Set<number> }} 规则结果。
 */
function rgthreeLoraStackRule(values) {
  const inputs = {}
  const consumed = new Set()
  const setPair = (index, lora, strength) => {
    if (typeof lora !== 'string' || lora === 'None') return false
    const slot = String(index).padStart(2, '0')
    inputs[`lora_${slot}`] = lora
    if (strength !== undefined) inputs[`strength_${slot}`] = strength
    return true
  }

  if (values.length === 1 && values[0] && typeof values[0] === 'object' && !Array.isArray(values[0])) {
    const object = values[0]
    let found = false
    for (const [key, value] of Object.entries(object)) {
      if (/^lora_\d+$/.test(key) || /^strength_\d+$/.test(key)) {
        inputs[key] = value
        found = true
      }
    }
    if (found) consumed.add(0)
    return { inputs, consumed }
  }

  let count = 0
  values.forEach((value, index) => {
    if (value && typeof value === 'object' && !Array.isArray(value) && typeof value.lora === 'string') {
      count += 1
      if (setPair(count, value.lora, value.strength ?? value.strengthTwo ?? 1)) consumed.add(index)
      return
    }
    if (Array.isArray(value) && typeof value[0] === 'string') {
      count += 1
      if (setPair(count, value[0], value[1] ?? 1)) consumed.add(index)
    }
  })
  return { inputs, consumed }
}

/**
 * rgthree Power Prompt 系列：JS 会删掉所有 `insert_/target_/crop_/values_` 开头的
 * 服务端 widget，再按顺序补回实际可用的 `insert_*` combo。这里按真实可见项重新对齐，
 * 避免把 `insert_saved` 的值错读成 `insert_embedding`。
 * @param {any[]} values - `widgets_values`。
 * @param {any} _node - 节点（未使用）。
 * @param {any} definition - object_info 定义。
 * @returns {{ inputs: Record<string, any>, consumed: Set<number>, remove: string[] }} 规则结果。
 */
function powerPromptRule(values, _node, definition) {
  const inputs = {}
  const consumed = new Set()
  const declared = definition ? widgetOrder(definition).filter((widget) => !widget.synthetic) : []
  const dynamicPattern = /^(insert_|target_|crop_|values_)/
  const baseNames = declared.map((widget) => widget.name).filter((name) => !dynamicPattern.test(name))

  // 基础文本 widget（prompt / prompt_g / prompt_l）按声明顺序消费
  let index = 0
  for (const name of baseNames) {
    if (index >= values.length) break
    inputs[name] = values[index]
    consumed.add(index)
    index += 1
  }

  // optional/hidden 里实际存在的 insert_* combo；rgthree 只在选项超过 1 个（且不是
  // `disable xxx` 占位项）时才创建 widget。
  const insertNames = []
  for (const group of ['optional', 'hidden']) {
    const entries = definition?.input?.[group]
    if (!entries || typeof entries !== 'object') continue
    for (const [name, spec] of Object.entries(entries)) {
      if (!/^insert_/.test(name)) continue
      // rgthree 的 JS 只对「选项本身是数组」的 insert_* 输入补 widget；
      // 选项数量为 1 也照样补（insert_embedding/insert_saved 常见只有 1 项）。
      if (inputSpecInfo(spec).isCombo) insertNames.push(name)
    }
  }
  for (const name of insertNames) {
    if (index >= values.length) break
    inputs[name] = values[index]
    consumed.add(index)
    index += 1
  }

  // 其余值只可能是按钮残留（字符串/数字），吃掉避免误报；对象保留给警告。
  for (let i = index; i < values.length; i += 1) {
    const value = values[i]
    if (value === null || value === undefined || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') consumed.add(i)
  }

  const remove = declared.map((widget) => widget.name).filter((name) => dynamicPattern.test(name))
  return { inputs, consumed, remove }
}

/**
 * rgthree Seed：`widgets_values[0]` 是 seed，尾部的 `["","","okay"]` 是三个
 * `serialize:false` 按钮的残留值，不是服务端参数。
 * @param {any[]} values - `widgets_values`。
 * @returns {{ inputs: Record<string, any>, consumed: Set<number> }} 规则结果。
 */
function rgthreeSeedRule(values) {
  const inputs = {}
  const consumed = new Set()
  if (values[0] !== undefined) {
    inputs.seed = values[0]
    consumed.add(0)
  }
  values.forEach((value, index) => {
    if (index === 0) return
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') consumed.add(index)
  })
  return { inputs, consumed }
}

/**
 * 「参数不在 object_info 里」的节点，按各自源码的序列化方式从 `widgets_values` 里捞参数。
 * 每条规则 `(values, node, definition) => ({ inputs, consumed, remove? })`，`consumed` 是它用掉的
 * `widgets_values` 下标。依据（`<ComfyUI>/custom_nodes/` 源码逐条核实）：
 * - `comfyui-aspect-ratio-advanced\js\aspect_ratio_advanced_v2.js:659,2199`：
 *   `entry.inputs[HIDDEN_INPUT_NAME] = JSON.stringify(readState(node))`，`HIDDEN_INPUT_NAME = "ResolutionState"`。
 * - `rgthree-comfy\web\comfyui\power_lora_loader.js:86-87,515`：widget 名 `"lora_" + this.loraWidgetsCounter`，
 *   值是 `{...this.value}`；`rgthree-comfy\py\power_lora_loader.py` 按 `key.startswith('LORA_')` 逐个读 `{on,lora,strength,strengthTwo}`。
 * - `ComfyUI-Lora-Manager\py\nodes\lora_loader.py:130` + `py\nodes\utils.py:97`：`text` 是必填 widget，
 *   LoRA 列表从 `kwargs["loras"]` 取（数组或 `{__value__:[...]}`），画布里的 `{version,textWidgetName}` 是 JS widget 状态。
 * @type {Record<string, (values: any[], node: any, definition: any) => { inputs: Record<string, any>, consumed: Set<number>, remove?: string[] }>}
 */
const DYNAMIC_WIDGET_RULES = {
  AspectRatioAdvanced: stateJsonRule('ResolutionState'),
  dehypnotic_AspectRatio: stateJsonRule('ResolutionState'),
  'Power Lora Loader (rgthree)': rgthreeLoraRule,
  'Lora Loader Stack (rgthree)': rgthreeLoraStackRule,
  'Lora Loader (LoraManager)': loraManagerRule,
  LoraLoaderLM: loraManagerRule,
  'Seed (rgthree)': rgthreeSeedRule,
  // 纯展示节点：widgets_values 里是它预览的图片列表，没有参数价值
  'Image Comparer (rgthree)': uiStateRule,
}

/** 按类名找动态规则（含 Power Prompt 的多个变体）。 */
function dynamicRuleFor(type) {
  if (DYNAMIC_WIDGET_RULES[type]) return DYNAMIC_WIDGET_RULES[type]
  if (typeof type !== 'string' || !type.endsWith('(rgthree)')) return undefined
  if (/Power Prompt/i.test(type)) return powerPromptRule
  if (/^Seed\b/i.test(type)) return rgthreeSeedRule
  if (/Lora Loader Stack/i.test(type)) return rgthreeLoraStackRule
  return undefined
}

/**
 * 一个节点类的全部输入（required + optional，保持声明顺序）。
 * @param {any} definition - object_info 定义。
 * @returns {Array<{ name: string, spec: any, info: ReturnType<typeof inputSpecInfo> }>} 输入清单。
 */
function allInputs(definition) {
  const out = []
  for (const group of ['required', 'optional']) {
    const entries = definition?.input?.[group]
    if (!entries || typeof entries !== 'object') continue
    for (const [name, spec] of Object.entries(entries)) out.push({ name, spec, info: inputSpecInfo(spec) })
  }
  return out
}

/** 把 `{required:{...}, optional:{...}}` 或扁平 `{name: spec}` 统一成数组。 */
function inputEntries(input) {
  if (!input || typeof input !== 'object') return []
  if (input.required || input.optional) {
    const out = []
    for (const group of ['required', 'optional']) {
      const entries = input[group]
      if (!entries || typeof entries !== 'object') continue
      for (const [name, spec] of Object.entries(entries)) out.push({ name, spec })
    }
    return out
  }
  return Object.entries(input).map(([name, spec]) => ({ name, spec }))
}

/** 动态 combo 的 options 里取某个 key 的 inputs（兼容数组/对象两种写法）。 */
function dynamicOptionInputs(options, key) {
  const normalize = (option) => {
    if (!option || typeof option !== 'object') return undefined
    if (option.inputs && typeof option.inputs === 'object') return option.inputs
    if (option.required || option.optional) return option
    return { required: option, optional: {} }
  }
  if (Array.isArray(options)) {
    for (const option of options) {
      if (!option || typeof option !== 'object') continue
      const optionKey = option.key ?? option.name ?? option.value
      if (optionKey !== undefined && String(optionKey) === String(key)) return normalize(option)
    }
    return undefined
  }
  if (options && typeof options === 'object') {
    if (Object.prototype.hasOwnProperty.call(options, key)) {
      const value = options[key]
      if (value && typeof value === 'object') {
        if (value.inputs || value.required || value.optional) return normalize(value)
        return { required: value, optional: {} }
      }
    }
    if (Array.isArray(options.options)) return dynamicOptionInputs(options.options, key)
  }
  return undefined
}

/** 动态 combo 的合法 key 清单（仅用于报错提示，兼容数组/对象两种 options 写法）。 */
function dynamicOptionKeys(options) {
  const keys = []
  const add = (option) => {
    if (!option || typeof option !== 'object') return
    const key = option.key ?? option.name ?? option.value
    if (key !== undefined && !keys.includes(String(key))) keys.push(String(key))
  }
  if (Array.isArray(options)) {
    for (const option of options) add(option)
    return keys
  }
  if (options && typeof options === 'object') {
    if (Array.isArray(options.options)) {
      for (const option of options.options) add(option)
      return keys
    }
    if (options.options && typeof options.options === 'object') {
      for (const key of Object.keys(options.options)) keys.push(key)
      return keys
    }
    // 也兼容直接把 `{mp4: {...}, avi: {...}}` 当作 options 的写法
    if (!('options' in options)) {
      for (const key of Object.keys(options)) {
        if (key !== 'hidden' && key !== 'forceInput' && key !== 'tooltip') keys.push(key)
      }
    }
  }
  return keys
}

/** 解析动态 combo 的值：字符串 key，或 `{key:"mp4"}` / `{mp4:{...}}` 形式。 */
function parseDynamicValue(value) {
  if (Array.isArray(value)) {
    if (value.length === 0) return { key: undefined }
    return { key: String(value[0]) }
  }
  if (value && typeof value === 'object') {
    if (typeof value.key === 'string') {
      const { key, ...rest } = value
      return { key, payload: Object.keys(rest).length > 0 ? rest : undefined }
    }
    const keys = Object.keys(value)
    if (keys.length === 1) return { key: keys[0], payload: value[keys[0]] }
    return { key: undefined, payload: value }
  }
  if (value === null || value === undefined) return { key: undefined }
  return { key: String(value) }
}

/** 这个输入形状里会消费多少个 widgets_values（用于给后面的 widget 预留位置）。 */
function countWidgetSlots(input) {
  let count = 0
  for (const { spec } of inputEntries(input)) {
    const info = inputSpecInfo(spec)
    if (info.isAutogrow) continue
    if (!info.isWidget) continue
    count += 1
    if (info.typeName === 'INT' && hasControlAfterGenerate(info.options)) count += 1
  }
  return count
}

/** 子图输入槽按名字找父节点上的 input 条目（槽位数组顺序可能因版本变化）。 */
function parentInputFor(instance, subInput, index) {
  const inputs = instance?.inputs ?? []
  if (subInput?.name !== undefined) {
    const byName = inputs.find((input) => input.name === subInput.name)
    if (byName) return byName
  }
  return inputs[index]
}

/** 父节点上这个子图输入对应的 widget 值（按 widget.name 在 inputs 里的顺序，不按槽位下标）。 */
function parentWidgetLiteral(instance, parentInput, index) {
  if (parentInput?.widget?.name !== undefined) {
    const annotated = (instance.inputs ?? []).filter((input) => input.widget?.name !== undefined)
    const widgetIndex = annotated.indexOf(parentInput)
    const values = Array.isArray(instance.widgets_values) ? instance.widgets_values : []
    if (widgetIndex >= 0 && values[widgetIndex] !== undefined) return values[widgetIndex]
    if (parentInput.widget.value !== undefined) return parentInput.widget.value
    return undefined
  }
  if (parentInput?.widget?.value !== undefined) return parentInput.widget.value
  // 老画布有时把子图输入默认值放在 definition.inputs[].default/value
  const definitionValue = instance?.__definitionInputs?.[index]?.default ?? instance?.__definitionInputs?.[index]?.value
  return definitionValue
}

/**
 * 某个 input 槽在 widgets_values 里的下标。
 * 优先按 `widget.name` 在该节点 inputs 里的真实顺序；没有注解时退回 object_info 声明顺序。
 */
function widgetIndexForInput(node, inputIndex, definition) {
  const inputs = node?.inputs ?? []
  const input = inputs[inputIndex]
  if (!input) return -1
  const annotated = inputs.map((entry, index) => ({ entry, index })).filter(({ entry }) => entry.widget?.name !== undefined)
  if (input.widget?.name !== undefined) {
    const annotatedIndex = annotated.findIndex(({ entry }) => entry === input)
    const declared = definition ? widgetOrder(definition) : []
    const declaredIndex = declared.findIndex((widget) => !widget.synthetic && widget.name === input.widget.name)
    if (declaredIndex >= 0) return declaredIndex
    if (annotatedIndex >= 0) return annotatedIndex
  }
  if (definition) {
    const declared = widgetOrder(definition)
    const indexByName = declared.findIndex((widget) => !widget.synthetic && widget.name === input.name)
    if (indexByName >= 0) return indexByName
  }
  return -1
}

/**
 * 展开子图：把 `type` 是 `definitions.subgraphs[].id` 的节点就地替换成内部节点。
 *
 * 展开后所有节点 id 变成字符串（内部节点用 `<父id>:<内部id>`），链接全部落到
 * 真实节点上，后续转换只面对「普通节点 + 普通链接」一种形态。
 * 嵌套子图递归展开，外部输入会透传到最内层。
 * @param {any} graph - 画布 JSON。
 * @param {Record<string, any>} [objectInfo] - object_info（用于定位内部节点的 widget 下标）。
 * @returns {{ nodes: any[], links: any[], warnings: string[] }} 扁平化后的图。
 */
function flattenSubgraphs(graph, objectInfo = {}) {
  const warnings = []
  /** @type {Map<string, any>} */
  const definitions = new Map()
  for (const sub of graph?.definitions?.subgraphs ?? []) {
    if (sub && typeof sub.id === 'string') definitions.set(sub.id, sub)
  }

  const nodes = []
  const links = []
  const modules = new Map()
  const expanding = new Set()

  const cloneNode = (node, id) => ({
    id,
    type: node.type,
    mode: node.mode ?? 0,
    title: node.title,
    inputs: (node.inputs ?? []).map((input) => ({ ...input })),
    outputs: (node.outputs ?? []).map((output) => ({ ...output })),
    widgets_values: node.widgets_values,
    properties: node.properties,
  })

  const buildLevel = (rawGraph, prefix, inputNodeId) => {
    const linkMap = new Map()
    for (const row of rawGraph?.links ?? []) {
      const link = normalizeLink(row)
      if (link) linkMap.set(link.id, link)
    }
    const nodeMap = new Map()
    for (const node of rawGraph?.nodes ?? []) {
      if (node) nodeMap.set(node.id, node)
    }
    return { prefix, linkMap, nodeMap, inputNodeId, inputSources: new Map() }
  }

  const setWidgetValue = (node, inputSlot, literal, definition) => {
    const input = node?.inputs?.[inputSlot]
    const widgetIndex = widgetIndexForInput(node, inputSlot, definition)
    if (widgetIndex < 0) {
      // Reroute 之类的直通节点没有 widget：把字面量挂在节点上，由 resolveOutput 继续往下传。
      if (node && REROUTE_LIKE_TYPES.has(node.type)) {
        node.__literal = literal
        return
      }
      warnings.push(`子图输入 ${input?.name ?? inputSlot} 在内部节点 ${node?.type}#${node?.id} 上无法定位 widget 下标，字面量 ${JSON.stringify(literal).slice(0, 80)} 已跳过`)
      return
    }
    if (!Array.isArray(node.widgets_values)) node.widgets_values = []
    node.widgets_values[widgetIndex] = literal
    if (input) input.link = null
  }

  /** 解析某一层里的输出引用；子图实例会递归展开并返回其输出映射。 */
  const resolveOrigin = (level, nodeId, slot, stack) => {
    if (level.inputNodeId !== undefined && String(nodeId) === String(level.inputNodeId)) {
      return level.inputSources.get(Number(slot))
    }
    const rawNode = level.nodeMap.get(nodeId)
    if (rawNode && definitions.has(rawNode.type)) {
      const instance = cloneNode(rawNode, `${level.prefix}${rawNode.id}`)
      const module = expandInstance(instance, level, stack, level.inputSources)
      const output = module.outputs.get(Number(slot))
      if (!output) {
        warnings.push(`子图 ${rawNode.type} 的输出槽 ${slot} 没有内部来源，已丢弃`)
        return undefined
      }
      return output
    }
    return { originId: `${level.prefix}${nodeId}`, originSlot: slot }
  }

  const expandInstance = (instance, parentLevel, stack = [], parentInputSources = new Map()) => {
    const moduleKey = String(instance.id)
    if (modules.has(moduleKey)) return modules.get(moduleKey)
    const definition = definitions.get(instance.type)
    if (!definition) return { outputs: new Map(), nodes: [] }
    if (stack.includes(moduleKey) || stack.length > 64) {
      warnings.push(`子图 ${definition.name ?? definition.id} 出现递归引用，已停止展开`)
      const empty = { outputs: new Map(), nodes: [] }
      modules.set(moduleKey, empty)
      return empty
    }
    const nextStack = [...stack, moduleKey]
    const idPrefix = `${instance.id}:`
    const subInputs = definition.inputs ?? []
    const inputNodeId = definition.inputNode?.id ?? -10
    const outputNodeId = definition.outputNode?.id ?? -20
    const innerLevel = buildLevel(definition, idPrefix, inputNodeId)
    const module = { outputs: new Map(), nodes: [] }
    modules.set(moduleKey, module)
    const inputSources = new Map()
    subInputs.forEach((subInput, index) => {
      const parentInput = parentInputFor(instance, subInput, index)
      if (parentInput && parentInput.link !== null && parentInput.link !== undefined) {
        const link = parentLevel.linkMap.get(parentInput.link)
        if (!link) {
          warnings.push(`子图 ${definition.name ?? definition.id} 的输入 ${subInput.name ?? index} 引用了不存在的连线 ${parentInput.link}`)
          return
        }
        let source
        if (parentLevel.inputNodeId !== undefined && String(link.originId) === String(parentLevel.inputNodeId)) {
          source = parentInputSources.get(Number(link.originSlot))
        } else {
          source = resolveOrigin(parentLevel, link.originId, link.originSlot, nextStack)
        }
        if (source) inputSources.set(index, source)
        return
      }
      const literal = parentWidgetLiteral(instance, parentInput, index)
      if (literal !== undefined) inputSources.set(index, { literal })
    })

    innerLevel.inputSources = inputSources

    // 1) 内部普通节点先克隆进结果；嵌套子图节点留给 resolveOrigin 递归展开
    const innerClones = new Map()
    for (const inner of definition.nodes ?? []) {
      if (!inner || definitions.has(inner.type)) continue
      const cloned = cloneNode(inner, `${idPrefix}${inner.id}`)
      innerClones.set(inner.id, cloned)
      module.nodes.push(cloned)
      nodes.push(cloned)
    }

    // 2) 内部普通连线：origin/target 都在本子图内
    for (const row of definition.links ?? []) {
      const link = normalizeLink(row)
      if (!link) continue
      if (link.originId === inputNodeId) continue // 边界输入稍后处理
      if (link.targetId === outputNodeId) {
        const source = link.originId === inputNodeId
          ? inputSources.get(link.originSlot)
          : resolveOrigin(innerLevel, link.originId, link.originSlot, nextStack)
        if (source) module.outputs.set(Number(link.targetSlot), source)
        else warnings.push(`子图 ${definition.name ?? definition.id} 的输出槽 ${link.targetSlot} 来源无法解析`)
        continue
      }
      const source = link.originId === inputNodeId
        ? inputSources.get(link.originSlot)
        : resolveOrigin(innerLevel, link.originId, link.originSlot, nextStack)
      if (!source) {
        warnings.push(`子图 ${definition.name ?? definition.id} 的连线 ${link.id} 来源无法解析，已丢弃`)
        continue
      }
      const targetId = `${idPrefix}${link.targetId}`
      const target = innerClones.get(link.targetId)
      if (source.literal !== undefined) {
        setWidgetValue(target, link.targetSlot, source.literal, objectInfo[target?.type])
        continue
      }
      const rewritten = {
        id: `${idPrefix}link${link.id}`,
        originId: source.originId,
        originSlot: source.originSlot,
        targetId,
        targetSlot: link.targetSlot,
        type: link.type,
      }
      links.push(rewritten)
      if (target?.inputs?.[link.targetSlot]) target.inputs[link.targetSlot].link = rewritten.id
    }

    // 3) 子图输入边界：-10 的每个槽位接到内部真实节点
    for (const row of definition.links ?? []) {
      const link = normalizeLink(row)
      if (!link || link.originId !== inputNodeId) continue
      const source = inputSources.get(link.originSlot)
      const target = innerClones.get(link.targetId)
      if (!target) continue
      if (!source) {
        warnings.push(`子图 ${definition.name ?? definition.id} 的输入槽 ${link.originSlot} 在父节点上没有连线或字面量，内部节点 ${target.type}#${target.id} 的对应输入留空`)
        if (target.inputs?.[link.targetSlot]) target.inputs[link.targetSlot].link = null
        continue
      }
      if (source.literal !== undefined) {
        setWidgetValue(target, link.targetSlot, source.literal, objectInfo[target.type])
        continue
      }
      const rewritten = {
        id: `${idPrefix}link${link.id}`,
        originId: source.originId,
        originSlot: source.originSlot,
        targetId: target.id,
        targetSlot: link.targetSlot,
        type: link.type,
      }
      links.push(rewritten)
      if (target.inputs?.[link.targetSlot]) target.inputs[link.targetSlot].link = rewritten.id
    }

    return module
  }

  const rootLevel = buildLevel(graph, '', undefined)
  for (const node of graph?.nodes ?? []) {
    if (!node) continue
    if (definitions.has(node.type)) {
      expandInstance(node, rootLevel, [])
      continue
    }
    nodes.push(cloneNode(node, node.id))
  }

  // 父图连线：落在子图输入槽的由 expandInstance 处理；从子图输出出来的按 module.outputs 重定向
  const nodeById = new Map()
  for (const node of nodes) nodeById.set(String(node.id), node)
  for (const row of graph?.links ?? []) {
    const link = normalizeLink(row)
    if (!link) continue
    const targetNode = rootLevel.nodeMap.get(link.targetId)
    if (targetNode && definitions.has(targetNode.type)) continue
    const source = resolveOrigin(rootLevel, link.originId, link.originSlot, [])
    if (!source) {
      warnings.push(`连线 ${link.id} 的来源无法解析（节点 ${link.originId} 输出槽 ${link.originSlot}），已丢弃`)
      continue
    }
    // 用 Map 一次定位，避免对每条父图连线都做一次 O(N) 的 nodes.find（大画布会 O(N×M)）。
    const target = nodeById.get(`${link.targetId}`)
    if (source.literal !== undefined) {
      setWidgetValue(target, link.targetSlot, source.literal, objectInfo[target?.type])
      continue
    }
    const rewritten = {
      id: `link${link.id}`,
      originId: source.originId,
      originSlot: source.originSlot,
      targetId: `${link.targetId}`,
      targetSlot: link.targetSlot,
      type: link.type,
    }
    links.push(rewritten)
    if (target?.inputs?.[link.targetSlot]) target.inputs[link.targetSlot].link = rewritten.id
  }

  // 重写所有节点 inputs[].link 为归一化后的新 id（旧数字 id 已不存在）
  const linkByTarget = new Map()
  for (const link of links) linkByTarget.set(`${link.targetId}#${link.targetSlot}`, link.id)
  for (const node of nodes) {
    for (let index = 0; index < (node.inputs ?? []).length; index += 1) {
      const input = node.inputs[index]
      if (input.link === null || input.link === undefined) continue
      const found = linkByTarget.get(`${node.id}#${index}`)
      input.link = found ?? null
    }
  }

  return { nodes, links, warnings }
}

/**
 * 把画布工作流转成可提交的 API prompt。
 * @param {any} graph - 画布 JSON（`{nodes, links, definitions?}`）。
 * @param {{ objectInfo?: Record<string, any> }} [options] - 转换选项；不给 object_info 时会退化用节点自身 inputs 推断 widget 顺序。
 * @returns {ConvertResult} 转换结果。
 */
export function convertGraphToApi(graph, options = {}) {
  const objectInfo = options.objectInfo ?? {}
  const warnings = []
  const skipped = []
  const flat = flattenSubgraphs(graph, objectInfo)
  warnings.push(...flat.warnings)

  /** @type {Map<string, any>} */
  const nodes = new Map(flat.nodes.map((node) => [String(node.id), node]))
  /** @type {Map<string, any>} */
  const links = new Map(flat.links.map((link) => [link.id, link]))

  /** 每个节点的输入名 → 输入条目 Map（一次性建好，避免每个 widget/连线都扫一遍 inputs）。 */
  const inputMaps = new WeakMap()
  const inputMapOf = (node) => {
    let map = inputMaps.get(node)
    if (map) return map
    map = new Map()
    for (const entry of node?.inputs ?? []) {
      if (entry?.name !== undefined && !map.has(entry.name)) map.set(entry.name, entry)
      if (entry?.widget?.name !== undefined && !map.has(entry.widget.name)) map.set(entry.widget.name, entry)
    }
    inputMaps.set(node, map)
    return map
  }

  /** 取节点上某个输入名对应的连线（兼容 `widget.name` 与 `localized_name`）。 */
  const inputLinkOf = (node, name) => {
    const entry = inputMapOf(node).get(name)
    if (!entry || entry.link === null || entry.link === undefined) return undefined
    return links.get(entry.link)
  }

  /**
   * 这个类名是否「不进 prompt」。画布上有一堆纯前端节点（Note、Reroute、Fast Muter…），
   * 服务器没有对应实现时必须跳过；但只要 `object_info` 里有它，就说明服务器能执行，
   * 跳过反而会让下游连线的来源消失（`Any Switch (rgthree)`、`Context (rgthree)` 就是这种）。
   * `PreviewAny` 例外：它是纯展示节点，且其必填输入没接线时会让整次提交被拒。
   * @param {string} type - 节点类名。
   * @returns {boolean} true 表示不进 prompt。
   */
  function skippedType(type) {
    if (!VIRTUAL_TYPES.has(type) && !RGTHREE_UI_TYPES.test(type)) return false
    if (type === 'PreviewAny' || REROUTE_LIKE_TYPES.has(type)) return true
    return objectInfo[type] === undefined
  }

  /**
   * 节点 widget 的名字键（Set/Get 节点用它配对）。
   * @param {any} node - 节点。
   * @returns {string|undefined} 名字。
   */
  function nameKeyOf(node) {
    const inputs = node.inputs ?? []
    const widgetInput = inputs.find((input) => input.widget?.name !== undefined)
    const entry = inputs.find((input) => input.name === 'Constant' || input.name === 'name' || input.name === 'Name') ?? widgetInput
    if (!entry) return undefined
    const name = entry.name
    const order = definitionWidgetNames(node)
    const index = order.indexOf(entry.widget?.name ?? name)
    const values = Array.isArray(node.widgets_values) ? node.widgets_values : []
    const value = index >= 0 ? values[index] : values[0]
    return value === undefined ? undefined : String(value)
  }

  /** 该节点 widget 名序列（有 object_info 用 object_info，否则退化成节点 inputs 里的 widget 名）。 */
  const definitionWidgetNameCache = new WeakMap()
  function definitionWidgetNames(node) {
    const def = objectInfo[node.type]
    if (def) {
      let names = definitionWidgetNameCache.get(def)
      if (!names) {
        names = widgetOrder(def).filter((widget) => !widget.synthetic).map((widget) => widget.name)
        definitionWidgetNameCache.set(def, names)
      }
      return names
    }
    return (node.inputs ?? []).filter((input) => input.widget?.name !== undefined).map((input) => input.widget.name)
  }

  /** Set/Get 命名对：Get 节点通过 widget 名字找回 Set 节点的来源。 */
  const setNodesByName = new Map()
  for (const node of nodes.values()) {
    if (!SET_NODE_TYPES.has(node.type)) continue
    const key = nameKeyOf(node)
    if (key !== undefined) setNodesByName.set(key, node)
  }

  /**
   * 解析一个输出引用：跳过 bypass(4) 的节点、就地化 Reroute / Get 节点。
   * @param {string|number} nodeId - 来源节点 id。
   * @param {number} slot - 来源输出槽。
   * @param {number} depth - 递归深度。
   * @param {Set<string>} seen - 当前递归路径上的节点标记（Set/Get 环检测）。
   * @returns {any} `{ originId, originSlot }` 或 `{ literal }`。
   */
  function resolveOutput(nodeId, slot, depth = 0, seen = new Set()) {
    if (depth > 64) {
      warnings.push(`连线解析超过 64 层，疑似环形直通（节点 ${nodeId}）`)
      return undefined
    }
    const node = nodes.get(String(nodeId))
    if (!node) return undefined
    if (node.__literal !== undefined) return { literal: node.__literal }
    if (GET_NODE_TYPES.has(node.type)) return getNodeSource(node, depth, seen)
    if (node.type === 'PrimitiveNode') {
      const values = Array.isArray(node.widgets_values) ? node.widgets_values : []
      return values[0] === undefined ? undefined : { literal: values[0] }
    }
    if (REROUTE_LIKE_TYPES.has(node.type) || node.mode === 4) {
      // bypass / Reroute：输出跟着第一个有连线的输入走（类型相同的优先）
      const wanted = node.outputs?.[slot]?.type
      const candidates = (node.inputs ?? []).filter((input) => input.link != null)
      const picked = candidates.find((input) => wanted === undefined || input.type === wanted) ?? candidates[0]
      if (!picked) return undefined
      const link = links.get(picked.link)
      if (!link) return undefined
      const marker = `node:${nodeId}:${slot}`
      if (seen.has(marker)) {
        warnings.push(`连线解析出现环（节点 ${nodeId} 输出槽 ${slot}），已停止`)
        return undefined
      }
      const next = new Set(seen)
      next.add(marker)
      return resolveOutput(link.originId, link.originSlot, depth + 1, next)
    }
    // 纯前端节点（Note / 标尺 / 没有服务端实现的 rgthree 开关…）：它们不会进 prompt，取不到输出
    if (skippedType(node.type)) return undefined
    return { originId: String(nodeId), originSlot: slot }
  }

  /**
   * Set/Get 节点取来源；路径上重复解析同一 Get/Set 说明成环，抛中文 Error 而不是 RangeError。
   * @param {any} node - Get 节点。
   * @param {number} depth - 递归深度。
   * @param {Set<string>} seen - 当前递归路径标记。
   * @returns {any} 来源。
   */
  function getNodeSource(node, depth = 0, seen = new Set()) {
    const key = nameKeyOf(node)
    const setNode = key === undefined ? undefined : setNodesByName.get(key)
    if (!setNode) return undefined
    const getMarker = `get:${node.id}`
    const setMarker = `set:${setNode.id}`
    if (seen.has(getMarker) || seen.has(setMarker)) {
      throw new Error(`Set/Get 引用成环：节点 ${node.id}（${node.type}）与 Set 节点 ${setNode.id} 互相引用，无法解析`)
    }
    if (depth > 64) {
      throw new Error(`Set/Get 引用成环：从节点 ${node.id}（${node.type}）出发超过 64 层仍未解析到真实来源`)
    }
    const next = new Set(seen)
    next.add(getMarker)
    next.add(setMarker)
    const input = (setNode.inputs ?? []).find((entry) => entry.link != null)
    if (!input) return undefined
    const link = links.get(input.link)
    return link ? resolveOutput(link.originId, link.originSlot, depth + 1, next) : undefined
  }

  const prompt = {}
  const ordered = [...nodes.values()].sort((a, b) => (a.order ?? 0) - (b.order ?? 0))

  for (const node of ordered) {
    if (node.mode === 2) {
      skipped.push(`${node.type}#${node.id}（已静音）`)
      continue
    }
    if (node.mode === 4) {
      skipped.push(`${node.type}#${node.id}（已 bypass，改为直通）`)
      continue
    }
    if (skippedType(node.type)) continue
    if (SET_NODE_TYPES.has(node.type)) continue

    const definition = objectInfo[node.type]
    if (!definition) {
      // 没有 object_info 时仍然尝试转换：widget 顺序退化用节点自身 inputs 的 widget 名
      warnings.push(`服务器上没有节点类型 ${node.type}（画布节点 ${node.id}）：可能缺少对应的自定义节点，该节点的输入按画布自身推断`)
    }

    const inputs = {}
    // 1) 连线插槽（含动态 combo / autogrow 展开出的非 widget 子输入）
    for (const entry of allInputs(definition ?? {})) {
      if (entry.info.isWidget) continue
      if (entry.info.isAutogrow) continue // 具体子输入名在 widget 序列化里按实际节点 inputs 补
      const link = inputLinkOf(node, entry.name)
      if (!link) continue
      const resolved = resolveOutput(link.originId, link.originSlot, 0)
      if (resolved?.literal !== undefined) inputs[entry.name] = resolved.literal
      else if (resolved) inputs[entry.name] = [String(resolved.originId), resolved.originSlot]
      else warnings.push(`${node.type}#${node.id} 的输入 ${entry.name} 来源无法解析，已留空`)
    }
    // 没有 object_info 时，用节点自身的 inputs 兜底（只补连线型输入）
    if (!definition) {
      for (const input of node.inputs ?? []) {
        if (input.link == null || input.widget !== undefined) continue
        const link = links.get(input.link)
        if (!link) continue
        const resolved = resolveOutput(link.originId, link.originSlot, 0)
        if (resolved?.literal !== undefined) inputs[input.name] = resolved.literal
        else if (resolved) inputs[input.name] = [String(resolved.originId), resolved.originSlot]
      }
    }

    // 2) widget 值：按 object_info 声明顺序（动态 combo 深度优先）吃 widgets_values。
    //    少数节点（例如 VHS_VideoCombine）把 widget 状态存成对象；这时按输入名直接映射，
    //    不再按位置消费，否则整组视频参数都会被当成"非数组"丢掉。
    const objectValues = node.widgets_values !== null &&
      typeof node.widgets_values === 'object' &&
      !Array.isArray(node.widgets_values)
      ? node.widgets_values
      : undefined
    const values = Array.isArray(node.widgets_values) ? node.widgets_values : []
    if (node.widgets_values !== undefined && !Array.isArray(node.widgets_values) && objectValues === undefined) {
      warnings.push(`${node.type}#${node.id} 的 widgets_values 不是数组（${typeof node.widgets_values}），已按空值处理`)
    }
    const consumed = new Set()
    const definitionInputs = definition?.input ?? {}
    const objectInputNames = new Set([
      ...allInputs(definition ?? {}).map((entry) => entry.name),
      ...(node.inputs ?? []).map((entry) => entry?.name).filter((name) => typeof name === 'string'),
    ])

    /** 把节点上一个已存在的 widget 输入当连线读取（widget 被转成 socket 时没有值可吃）。 */
    const assignLinkedInput = (name) => {
      const link = inputLinkOf(node, name)
      if (!link) return false
      const resolved = resolveOutput(link.originId, link.originSlot, 0)
      if (resolved?.literal !== undefined) inputs[name] = resolved.literal
      else if (resolved) inputs[name] = [String(resolved.originId), resolved.originSlot]
      else warnings.push(`${node.type}#${node.id} 的输入 ${name} 来源无法解析，已留空`)
      return true
    }

    /** 序列化一组输入（required/optional 或动态 combo 的 option inputs）。 */
    const serializeInputs = (inputShape, startIndex, prefix, depth, reserveAfter) => {
      const entries = inputEntries(inputShape)
      let index = startIndex
      for (let entryIndex = 0; entryIndex < entries.length; entryIndex += 1) {
        const entry = entries[entryIndex]
        const info = inputSpecInfo(entry.spec)
        const fullName = prefix ? `${prefix}.${entry.name}` : entry.name
        const later = countWidgetSlots({ required: Object.fromEntries(entries.slice(entryIndex + 1).map((item) => [item.name, item.spec])) }) + reserveAfter

        if (info.isUnknownDynamic) {
          // 未知的 COMFY_*_V3（例如 COMFY_DYNAMICGROUP_V3）不能按普通 widget 猜着消费，
          // 也不能静默当连线：至少明确告诉用户这一项没有专门规则。
          warnings.push(`${node.type}#${node.id} 的输入 ${fullName} 使用了未支持的动态类型 ${info.typeName}，已按普通连线处理`)
          if (prefix || !info.isWidget) assignLinkedInput(fullName)
          continue
        }

        if (info.isAutogrow) {
          if (!info.options?.template || typeof info.options.template !== 'object') {
            warnings.push(`${node.type}#${node.id} 的 autogrow 输入 ${fullName} 缺少 template 定义，已跳过`)
            continue
          }
          const template = info.options.template
          const templateEntries = inputEntries(template.input)
          const widgetSlots = countWidgetSlots(template.input)
          if (widgetSlots === 0) {
            // 纯连线模板（IMAGE/MESH/*）：按节点上实际展开的输入名逐个接
            for (const input of node.inputs ?? []) {
              if (input.name === fullName || (typeof input.name === 'string' && input.name.startsWith(`${fullName}.`))) {
                if (input.link != null) assignLinkedInput(input.name)
              }
            }
            continue
          }
          const available = Math.max(0, values.length - index - later)
          const min = Math.max(0, Number(info.options?.min ?? template.min ?? 0) || 0)
          const names = Array.isArray(template.names) ? template.names : Array.isArray(info.options?.names) ? info.options.names : []
          const maxRaw = info.options?.max ?? template.max
          const max = Number.isFinite(Number(maxRaw)) ? Number(maxRaw) : Number.MAX_SAFE_INTEGER
          const fit = Math.floor(available / widgetSlots)
          const groupCount = Math.max(0, Math.min(names.length > 0 ? names.length : max, Math.max(min, fit)))
          for (let group = 0; group < groupCount; group += 1) {
            for (const templateEntry of templateEntries) {
              const templateInfo = inputSpecInfo(templateEntry.spec)
              if (!templateInfo.isWidget) continue
              const generated = names.length > 0
                ? names[group]
                : templateEntries.length === 1
                  ? `${info.options?.prefix ?? template.prefix ?? templateEntry.name}${group}`
                  : `${templateEntry.name}${group}`
              index = serializeOne(templateEntry.name, templateEntry.spec, `${fullName}.${generated}`, index, depth + 1, later)
            }
          }
          continue
        }

        if (info.isDynamicCombo) {
          const optionKeys = dynamicOptionKeys(info.options)
          if (optionKeys.length === 0) {
            warnings.push(`${node.type}#${node.id} 的动态 combo 输入 ${fullName} 缺少 options 定义，无法展开嵌套 widget`)
          }
          const linked = assignLinkedInput(fullName)
          const value = values[index]
          if (value === undefined) continue
          consumed.add(index)
          index += 1
          if (linked) continue
          const parsed = parseDynamicValue(value)
          if (!parsed.key) {
            warnings.push(`${node.type}#${node.id} 的动态 combo 输入 ${fullName} 的值 ${JSON.stringify(value).slice(0, 80)} 无法识别出 key`)
            inputs[fullName] = value
            continue
          }
          const optionInputs = dynamicOptionInputs(info.options, parsed.key)
          if (!optionInputs) {
            if (optionKeys.length > 0) {
              warnings.push(`${node.type}#${node.id} 的动态 combo 输入 ${fullName} 使用了未知 key "${parsed.key}"（可选：${optionKeys.join(' / ')}），该值不会被静默丢弃`)
            }
            inputs[fullName] = parsed.key
            continue
          }
          inputs[fullName] = parsed.key
          // 兼容 `{mp4: {codec: "h264"}}` 这种把整个选中项塞进一个对象的写法
          if (parsed.payload && typeof parsed.payload === 'object' && !Array.isArray(parsed.payload)) {
            const flatten = (object, pathPrefix) => {
              for (const [key, item] of Object.entries(object)) {
                const path = `${pathPrefix}.${key}`
                if (item && typeof item === 'object' && !Array.isArray(item)) flatten(item, path)
                else inputs[path] = item
              }
            }
            flatten(parsed.payload, fullName)
            continue
          }
          // 老画布的 option schema 可能没有嵌套 widget：值不够给嵌套项时，留给后面的顶层 widget
          const nestedNeeded = countWidgetSlots(optionInputs)
          if (values.length - index - later >= nestedNeeded) {
            index = serializeInputs(optionInputs, index, fullName, depth + 1, later)
          }
          continue
        }

        if (!info.isWidget) {
          if (prefix) assignLinkedInput(fullName)
          continue
        }
        index = serializeOne(entry.name, entry.spec, fullName, index, depth, later)
      }
      return index
    }

    const serializeOne = (name, spec, fullName, index, _depth, _later) => {
      const info = inputSpecInfo(spec)
      const linked = assignLinkedInput(fullName)
      const value = values[index]
      // 即使 widget 被前端转成了输入，`widgets_values` 里仍保留它原来的位置
      //（只是值不再使用），所以这里必须照样占位，否则后面的 widget 全部错位。
      if (value !== undefined) {
        consumed.add(index)
        index += 1
      } else {
        return index
      }
      if (!linked) inputs[fullName] = value
      if (info.typeName === 'INT' && hasControlAfterGenerate(info.options)) {
        const follower = values[index]
        if (follower !== undefined && typeof follower !== 'object') {
          consumed.add(index)
          index += 1
        }
      }
      return index
    }

    let widgetIndex = 0
    if (objectValues !== undefined) {
      let matched = 0
      for (const [name, value] of Object.entries(objectValues)) {
        if (!objectInputNames.has(name)) continue
        matched += 1
        // 连线输入优先：widgets_values 里的旧值不能覆盖真实连线。
        if (inputLinkOf(node, name)) continue
        inputs[name] = value
      }
      if (matched === 0) {
        warnings.push(`${node.type}#${node.id} 的 widgets_values 不是数组（对象形式），但没有键能对应到输入名，已跳过`)
      }
    } else if (definition) {
      widgetIndex = serializeInputs(definitionInputs, 0, '', 0, 0)
    } else {
      // 没有 object_info 时，按节点自身 inputs 的 widget 注解顺序兜底
      for (const widget of fallbackWidgetOrder(node)) {
        widgetIndex = serializeOne(widget.name, [undefined], widget.name, widgetIndex, 0, 0)
      }
    }

    // 3) object_info 没声明的自定义 widget（LoadImage 的 upload、LoraManager 的 text/loras…）
    // 这里只处理注解里有、声明里没有、且没有专门动态规则的尾部 widget。
    if (definition && objectValues === undefined && !dynamicRuleFor(node.type)) {
      const declaredNames = new Set(widgetOrder(definition).filter((widget) => !widget.synthetic).map((widget) => widget.name))
      for (const input of node.inputs ?? []) {
        const name = input.widget?.name
        if (name === undefined || declaredNames.has(name)) continue
        const value = values[widgetIndex]
        if (value === undefined) continue
        consumed.add(widgetIndex)
        widgetIndex += 1
        if (/UPLOAD$/i.test(String(input.type ?? '')) || /^upload$/i.test(name)) continue
        inputs[name] = value
      }
    }

    // 3) object_info 里看不到的动态 widget：整块状态对象 / 个数不定的自定义 widget
    const rule = dynamicRuleFor(node.type)
    if (rule && objectValues === undefined) {
      const dynamic = rule(values, node, definition)
      for (const index of dynamic.consumed) consumed.add(index)
      if (Array.isArray(dynamic.remove)) for (const name of dynamic.remove) delete inputs[name]
      Object.assign(inputs, dynamic.inputs)
    }

    // 4) 没被任何规则认领的值 = 真要丢参数了：显式报警，不静默丢
    values.forEach((value, index) => {
      if (consumed.has(index) || value === null || value === undefined) return
      if (typeof value === 'string' && value.length === 0) return
      if (Array.isArray(value) && value.length === 0) return
      if (value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length === 0) return
      warnings.push(`${node.type}#${node.id} 的第 ${index + 1} 个 widget 值还原不出输入名（${JSON.stringify(value).slice(0, 120)}），已跳过`)
    })

    const nodeEntry = { class_type: node.type, inputs }
    if (typeof node.title === 'string' && node.title.length > 0) nodeEntry._meta = { title: node.title }
    prompt[String(node.id)] = nodeEntry
  }

  // 引用完整性：prompt 里出现的每个 [id, slot] 都必须指向本次提交内的节点
  for (const [id, entry] of Object.entries(prompt)) {
    for (const [name, value] of Object.entries(entry.inputs)) {
      if (!Array.isArray(value) || value.length !== 2 || typeof value[0] !== 'string') continue
      if (prompt[value[0]] === undefined) {
        warnings.push(`节点 ${id} 的输入 ${name} 指向不存在的节点 ${value[0]}，已移除该引用`)
        delete entry.inputs[name]
      }
    }
  }

  // 可达性剪枝：ComfyUI 会校验 prompt 里**每一个**节点的必填输入，与输出无关的散落节点
  // （没选文件的 LoadImage、没接线的预览节点…）会让整次提交被拒。只保留能从输出节点回溯到的部分。
  const roots = Object.keys(prompt).filter((id) => objectInfo[prompt[id].class_type]?.output_node === true)
  if (roots.length === 0) {
    warnings.push('画布里没有输出节点（SaveImage / PreviewImage / 保存视频…），ComfyUI 可能会拒绝这次提交')
  } else {
    const keep = new Set()
    const stack = [...roots]
    while (stack.length > 0) {
      const id = stack.pop()
      if (keep.has(id) || prompt[id] === undefined) continue
      keep.add(id)
      for (const value of Object.values(prompt[id].inputs)) {
        if (Array.isArray(value) && value.length === 2 && typeof value[0] === 'string') stack.push(value[0])
      }
    }
    const dropped = Object.keys(prompt).filter((id) => !keep.has(id))
    if (dropped.length > 0) {
      const names = dropped.map((id) => `${prompt[id].class_type}#${id}`)
      skipped.push(`与输出无关、不参与执行的节点 ${dropped.length} 个：${names.slice(0, 8).join('、')}${names.length > 8 ? ' 等' : ''}`)
      for (const id of dropped) delete prompt[id]
    }
  }

  if (Object.keys(prompt).length === 0) {
    throw new Error('画布转换后没有任何可执行节点：请确认画布里有输出节点（SaveImage / PreviewImage / SaveVideo 等），且没有被全部静音')
  }
  return { prompt, warnings, skipped }
}

/**
 * 没有 object_info 时的 widget 顺序：按节点自身 inputs 里带 `widget` 注解的条目。
 * @param {any} node - 节点。
 * @returns {Array<{ name: string, synthetic: boolean }>} widget 序列。
 */
function fallbackWidgetOrder(node) {
  return (node.inputs ?? []).filter((input) => input.widget?.name !== undefined).map((input) => ({ name: input.widget.name, synthetic: false }))
}

/**
 * 画布里的输出节点（决定一次运行会产出什么文件）。
 * @param {any} graph - 画布 JSON。
 * @param {Record<string, any>} objectInfo - 节点定义。
 * @returns {string[]} 节点类名清单。
 */
export function outputNodeTypes(graph, objectInfo) {
  const types = new Set()
  for (const node of graph?.nodes ?? []) {
    if (!node || typeof node.type !== 'string') continue
    const definition = objectInfo[node.type]
    if (definition?.output_node === true) types.add(node.type)
  }
  return [...types]
}
