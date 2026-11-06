/**
 * ComfyUI 错误归一化。
 *
 * 为什么存在：ComfyUI 的失败信息分散在三层——网络层（fetch/AbortError）、HTTP 层
 * （4xx/5xx 文本）、业务层（/prompt 返回的 node_errors、队列满、上传拒绝）。工具层
 * 如果直接把原始异常抛给模型，模型只能看到一句 "fetch failed" 或一坨 JSON，既不知道
 * 该改工作流还是该启动 ComfyUI。这里把所有失败收敛成稳定的
 * `{ errorCode, message, suggestion, details? }`，让 comfyui_run 的错误既保留
 * nodeId/class/input 这些可操作信息，也能给出下一步建议。
 */

/** 稳定的错误码；工具层和宿主 UI 都只依赖这些值。 */
export const ERROR_CODES = Object.freeze({
  OFFLINE: 'COMFY_OFFLINE',
  TIMEOUT: 'COMFY_TIMEOUT',
  AUTH: 'COMFY_AUTH',
  NODE_VALIDATION: 'COMFY_NODE_VALIDATION',
  QUEUE_FULL: 'COMFY_QUEUE_FULL',
  UPLOAD_REJECTED: 'COMFY_UPLOAD_REJECTED',
  UNKNOWN: 'COMFY_UNKNOWN',
})

const OFFLINE_CODES = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ECONNRESET', 'EHOSTUNREACH', 'ENETUNREACH', 'UND_ERR_SOCKET'])
const TIMEOUT_CODES = new Set(['ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT'])

/**
 * 把任意异常转成可读文本。
 * @param {unknown} error - 异常。
 * @returns {string} 文本。
 */
function messageOf(error) {
  if (error === null || error === undefined) return '未知错误'
  if (typeof error === 'string') return error
  if (typeof error.message === 'string' && error.message !== '') return error.message
  try {
    return String(error)
  } catch {
    return '未知错误'
  }
}

/**
 * 从异常或错误文本里提取 HTTP 状态码。
 * @param {any} error - 异常。
 * @param {string} text - 错误文本。
 * @returns {number|undefined} 状态码。
 */
function statusOf(error, text) {
  const direct = error?.status ?? error?.statusCode ?? error?.response?.status
  if (Number.isInteger(direct)) return direct
  const matched = /(?:返回|HTTP|status(?:\s*code)?[：:\s]*)\s*([45]\d{2})/i.exec(text)
  return matched === null ? undefined : Number(matched[1])
}

/**
 * 取底层 errno（Node 的 fetch 把网络原因放在 cause 里）。
 * @param {any} error - 异常。
 * @returns {string} 大写 errno，可能为空串。
 */
function codeOf(error) {
  return String(error?.code ?? error?.cause?.code ?? '').toUpperCase()
}

/**
 * 从文本里截取第一段 JSON（ComfyUI 的 /prompt 400 响应会拼进错误消息）。
 * @param {string} text - 错误文本。
 * @returns {any} 解析结果；没有 JSON 时为 undefined。
 */
function embeddedJson(text) {
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start < 0 || end <= start) return undefined
  try {
    return JSON.parse(text.slice(start, end + 1))
  } catch {
    return undefined
  }
}

/**
 * 从异常/错误响应里寻找 node_errors。
 * @param {any} error - 异常。
 * @param {string} text - 错误文本。
 * @returns {Record<string, any>|undefined} node_errors 对象。
 */
function nodeErrorsOf(error, text) {
  if (error?.nodeErrors && typeof error.nodeErrors === 'object') return error.nodeErrors
  if (error?.details?.nodeErrors && typeof error.details.nodeErrors === 'object') return error.details.nodeErrors
  const body = embeddedJson(text)
  if (body?.node_errors && typeof body.node_errors === 'object') return body.node_errors
  return undefined
}

/**
 * 把 ComfyUI 的 node_errors 压成一行可读文本，并取第一个节点的定位信息。
 * @param {Record<string, any>} nodeErrors - `/prompt` 返回的 node_errors。
 * @returns {{ text: string, first: { nodeId?: string, classType?: string, input?: string, type?: string } }} 摘要。
 */
function summarizeNodeErrors(nodeErrors) {
  const parts = []
  const first = {}
  for (const [nodeId, node] of Object.entries(nodeErrors)) {
    const classType = node?.class_type ?? node?.classType ?? node?.type
    const list = Array.isArray(node?.errors) ? node.errors : Array.isArray(node) ? node : []
    if (list.length === 0) {
      parts.push(`节点 ${nodeId}${classType === undefined ? '' : `（${String(classType)}）`}校验失败`)
      if (first.nodeId === undefined) Object.assign(first, { nodeId })
      if (first.classType === undefined && classType !== undefined) first.classType = String(classType)
      continue
    }
    for (const item of list) {
      const input = item?.extra_info?.input_name ?? item?.extraInfo?.inputName
      const message = item?.message ?? item?.details ?? '输入校验不通过'
      const type = item?.type
      const suffix = [
        input === undefined ? '' : `（输入 ${String(input)}）`,
        type === undefined ? '' : ` [${String(type)}]`,
      ].join('')
      parts.push(`节点 ${nodeId}${classType === undefined ? '' : `（${String(classType)}）`}：${String(message)}${suffix}`)
      if (first.nodeId === undefined) {
        Object.assign(first, { nodeId })
        if (classType !== undefined) first.classType = String(classType)
        if (input !== undefined) first.input = String(input)
        if (type !== undefined) first.type = String(type)
      }
    }
  }
  return { text: parts.join('；'), first }
}

/**
 * 从 buildPrompt 抛出的中文错误里提取节点定位信息。
 * 例：`节点 76（KSampler）没有输入 seed。它有的是：...`
 * @param {string} text - 错误文本。
 * @returns {{ nodeId: string, classType?: string, input?: string }|undefined} 定位信息。
 */
function nodeFromText(text) {
  const matched = /节点\s*([^\s（(：:]+)\s*(?:[（(]\s*([^）)]+?)\s*[）)])?\s*(?:没有输入|缺少(?:必填)?输入|does not have input)\s*([^\s。；，,]+)/i.exec(text)
  if (matched === null) return undefined
  return {
    nodeId: matched[1],
    ...(matched[2] === undefined ? {} : { classType: matched[2] }),
    ...(matched[3] === undefined ? {} : { input: matched[3] }),
  }
}

/**
 * 生成 details（只放有值的字段，保证结果能直接进 lossless JSON）。
 * @param {Record<string, any>} fields - 候选字段。
 * @returns {Record<string, any>|undefined} details。
 */
function compactDetails(fields) {
  const out = {}
  for (const [key, value] of Object.entries(fields)) if (value !== undefined && value !== '') out[key] = value
  return Object.keys(out).length === 0 ? undefined : out
}

/**
 * 把 ComfyUI 相关异常映射成稳定错误对象。
 * @param {unknown} error - 原始异常（Error、字符串或已映射错误）。
 * @returns {{ errorCode: string, message: string, suggestion: string, details?: Record<string, any> }} 映射结果。
 */
export function mapComfyError(error) {
  const text = messageOf(error)
  const code = codeOf(error)
  const status = statusOf(error, text)

  // 已经是本函数产物的错误（例如工具层二次包装）直接透传，避免重复加前缀。
  if (typeof error?.errorCode === 'string' && typeof error?.suggestion === 'string') {
    return {
      errorCode: error.errorCode,
      message: text,
      suggestion: error.suggestion,
      ...(error.details === undefined ? {} : { details: error.details }),
    }
  }

  const nodeErrors = nodeErrorsOf(error, text)
  const nodeSummary = nodeErrors === undefined ? undefined : summarizeNodeErrors(nodeErrors)
  const nodeInfo = nodeSummary?.first ?? nodeFromText(text)

  // 超时：AbortError / Node errno / 中英文超时文案。放在离线之前，
  // 因为连接超时本质上也是 timeout，应提示调大超时或看队列。
  if (
    error?.name === 'AbortError' ||
    TIMEOUT_CODES.has(code) ||
    /请求超时|等待\s*comfyui\s*运行超时|timed?\s*out|timeout/i.test(text)
  ) {
    return {
      errorCode: ERROR_CODES.TIMEOUT,
      message: /超时|timed?\s*out|timeout/i.test(text) ? text : `ComfyUI 请求超时：${text}`,
      suggestion: '稍等再试；大模型/大图任务可调大插件配置的 requestTimeoutMs，或改用 wait:false 提交后用 comfyui_queue 查看进度。',
      ...(compactDetails({ code: code === '' ? undefined : code }) === undefined ? {} : { details: compactDetails({ code: code === '' ? undefined : code }) }),
    }
  }

  // 离线：fetch failed / ECONNREFUSED / 明确说连不上 ComfyUI。
  if (OFFLINE_CODES.has(code) || /fetch failed|failed to fetch|network\s*error|socket hang up|连不上\s*comfyui|无法连接|连接被拒绝|connection refused/i.test(text)) {
    return {
      errorCode: ERROR_CODES.OFFLINE,
      message: /连不上\s*comfyui/i.test(text) ? text : `连不上 ComfyUI：${text}`,
      suggestion: '确认 ComfyUI 已启动、插件配置的 baseUrl 正确；如果是远端地址，检查网络/VPN/防火墙。',
      ...(compactDetails({ code: code === '' ? undefined : code }) === undefined ? {} : { details: compactDetails({ code: code === '' ? undefined : code }) }),
    }
  }

  // 鉴权：401/403 或鉴权插件文案。
  if (status === 401 || status === 403 || /unauthorized|forbidden|authentication|invalid\s*api\s*key|鉴权|认证失败/i.test(text)) {
    return {
      errorCode: ERROR_CODES.AUTH,
      message: `ComfyUI 鉴权失败${status === undefined ? '' : `（HTTP ${status}）`}：${text}`,
      suggestion: '检查插件配置的 apiKey / apiKeyHeader 是否与 ComfyUI 的鉴权插件一致。',
      ...(compactDetails({ status, code: code === '' ? undefined : code }) === undefined ? {} : { details: compactDetails({ status, code: code === '' ? undefined : code }) }),
    }
  }

  // 节点校验：/prompt 的 node_errors 或 buildPrompt 的「节点 x 没有输入 y」。
  if (
    nodeErrors !== undefined ||
    nodeInfo !== undefined ||
    /工作流校验失败|prompt\s+outputs?\s+failed\s+validation|prompt\s+validation\s+failed|required_input_missing|invalid\s+prompt/i.test(text)
  ) {
    const message = nodeSummary !== undefined && nodeSummary.text !== ''
      ? `工作流校验失败：${nodeSummary.text}`
      : /工作流校验失败/.test(text)
        ? text
        : `工作流校验失败：${text}`
    return {
      errorCode: ERROR_CODES.NODE_VALIDATION,
      message,
      suggestion: '用 comfyui_nodes 查对应节点类的输入定义，按提示补齐或修正 inputs 后重试。',
      ...(compactDetails({
        nodeId: nodeInfo?.nodeId,
        classType: nodeInfo?.classType,
        input: nodeInfo?.input,
        type: nodeInfo?.type,
        nodeErrors,
      }) === undefined
        ? {}
        : {
            details: compactDetails({
              nodeId: nodeInfo?.nodeId,
              classType: nodeInfo?.classType,
              input: nodeInfo?.input,
              type: nodeInfo?.type,
              nodeErrors,
            }),
          }),
    }
  }

  // 队列满：ComfyUI 自定义节点/网关常见文案；429 也归到这里。
  if (status === 429 || /队列已满|queue\s*(?:is\s*)?full|too\s+many\s+(?:queued|pending)|max(?:imum)?\s+queue|排队任务过多/i.test(text)) {
    return {
      errorCode: ERROR_CODES.QUEUE_FULL,
      message: `ComfyUI 队列已满：${text}`,
      suggestion: '等队列里的任务跑完，或先用 comfyui_queue { action: "list" } 查看、取消不需要的任务再提交。',
      ...(compactDetails({ status }) === undefined ? {} : { details: compactDetails({ status }) }),
    }
  }

  // 上传拒绝：路径校验、413、上传接口的 invalid image / too large。
  if (
    status === 413 ||
    /上传(?:被)?拒绝|拒绝上传|上传文件不存在|上传路径不是文件|allowupload=false|upload.*(?:reject|not\s+allowed|invalid)|invalid\s+image|unsupported\s+image|payload\s+too\s+large|文件过大/i.test(text)
  ) {
    return {
      errorCode: ERROR_CODES.UPLOAD_REJECTED,
      message: `上传被拒绝：${text}`,
      suggestion: '确认文件存在、是图片，且位于插件配置的 uploadRoots（或 comfyuiDirs / 当前工作目录）内；不要用 .. 跳出允许目录。',
      ...(compactDetails({ status }) === undefined ? {} : { details: compactDetails({ status }) }),
    }
  }

  return {
    errorCode: ERROR_CODES.UNKNOWN,
    message: /^comfyui\s/i.test(text) ? text : `ComfyUI 操作失败：${text}`,
    suggestion: '先用 comfyui_status 检查连接；仍失败时把完整报错和 ComfyUI 后台日志发给开发者。',
    ...(compactDetails({ status, code: code === '' ? undefined : code }) === undefined ? {} : { details: compactDetails({ status, code: code === '' ? undefined : code }) }),
  }
}
