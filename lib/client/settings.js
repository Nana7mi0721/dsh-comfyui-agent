/**
 * 设置页模块。
 *
 * 由 scripts/build-client.js 注入 React 与命名空间后，返回 createSettingsPage。
 */
function createSettingsModule({ React, h, NS }) {
  /**
   * 设置页字段定义。
   *
   * 这里刻意不引入任何构建期依赖：DSH 的 client 入口是手写的 CJS 包装，
   * `require('react')` 由页面的模块表提供。数组字段用 textarea 每行一个，
   * 布尔字段用 checkbox，数值字段用 number input。
   */
  const FIELD_DEFS = [
    { key: 'baseUrl', label: '服务器地址', kind: 'text', placeholder: 'http://127.0.0.1:8188', hint: 'ComfyUI 服务地址；支持反向代理路径。' },
    { key: 'apiKey', label: 'API Key', kind: 'password', hint: 'secret 字段；留空表示不修改已保存的密钥。' },
    { key: 'apiKeyHeader', label: '发送 Authorization 请求头', kind: 'boolean', hint: '关闭后不向 ComfyUI 发送 Bearer 认证头。' },
    {
      key: 'instances',
      label: '多实例配置',
      kind: 'json',
      rows: 6,
      placeholder: '[{"id":"remote-1","name":"远程实例","baseUrl":"http://192.168.1.10:8188","apiKeyEnv":"COMFYUI_REMOTE_API_KEY","allowRemote":true}]',
      hint: 'JSON 数组，或每行一个实例对象；字段 id/name/baseUrl/apiKey/apiKeyEnv/apiKeyHeader/allowRemote。建议用 apiKeyEnv 引用环境变量。',
    },
    { key: 'comfyuiDirs', label: 'ComfyUI 安装目录', kind: 'array', rows: 3, hint: '每行一个目录；填写包含 output / input / user 的那一层。' },
    { key: 'dataDir', label: '插件数据目录', kind: 'text', placeholder: '留空 = $DSH_HOME/data/dsh-comfyui-agent' },
    { key: 'outputDir', label: '输出目录', kind: 'text', placeholder: '留空 = <comfyuiDirs[0]>/output' },
    { key: 'workflowsDir', label: '工作流目录', kind: 'text', placeholder: '留空 = <comfyuiDirs[0]>/user/default/workflows' },
    { key: 'inputDir', label: '输入目录', kind: 'text', placeholder: '留空 = <comfyuiDirs[0]>/input' },
    { key: 'tempDir', label: '临时目录', kind: 'text', placeholder: '留空 = <comfyuiDirs[0]>/temp' },
    { key: 'requestTimeoutMs', label: '单次请求超时 (ms)', kind: 'number', min: 1000 },
    { key: 'runTimeoutMs', label: '运行超时 (ms)', kind: 'number', min: 1000 },
    { key: 'pollIntervalMs', label: '轮询间隔 (ms)', kind: 'number', min: 100 },
    { key: 'toolTimeoutMs', label: '工具调用超时 (ms)', kind: 'number', min: 1000 },
    { key: 'maxInlineImages', label: '最多回显图片数', kind: 'number', min: 0 },
    { key: 'maxInlineImageBytes', label: '单张回显字节上限', kind: 'number', min: 1024 },
    { key: 'maxUploadBytes', label: '单次上传字节上限', kind: 'number', min: 1024 },
    { key: 'allowUpload', label: '允许上传本地文件', kind: 'boolean', hint: 'img2img / 视频参考等场景需要开启。' },
    { key: 'uploadRoots', label: '允许上传的根目录', kind: 'array', rows: 3, hint: '每行一个目录；留空 = ComfyUI 目录与当前工作目录。' },
    { key: 'allowRemote', label: '允许访问远程实例', kind: 'boolean', hint: '关闭时非回环地址（127.0.0.1/localhost/::1 之外）会被拒绝；远程实例必须显式开启。' },
  ]

  const FIELD_BY_KEY = Object.fromEntries(FIELD_DEFS.map((def) => [def.key, def]))

  const GROUPS = [
    { title: '服务器', keys: ['baseUrl', 'apiKey', 'apiKeyHeader', 'instances'] },
    { title: '目录', keys: ['comfyuiDirs', 'dataDir', 'outputDir', 'workflowsDir', 'inputDir', 'tempDir'] },
    { title: '运行', keys: ['requestTimeoutMs', 'runTimeoutMs', 'pollIntervalMs', 'toolTimeoutMs', 'maxInlineImages', 'maxInlineImageBytes'] },
      { title: '安全', keys: ['allowRemote', 'allowUpload', 'maxUploadBytes', 'uploadRoots'] },
  ]

  const styles = {
    root: {
      display: 'flex',
      flexDirection: 'column',
      gap: '16px',
      maxWidth: '720px',
      padding: '4px 4px 24px',
      color: 'var(--dsw-alias-label-primary, inherit)',
      fontSize: '14px',
      lineHeight: '22px',
    },
    header: { display: 'flex', flexDirection: 'column', gap: '4px' },
    title: { margin: 0, fontSize: '18px', fontWeight: 600, lineHeight: '26px' },
    subtitle: { color: 'var(--dsw-alias-label-secondary, var(--dsw-alias-label-primary, inherit))', fontSize: '12px', lineHeight: '18px' },
    group: {
      display: 'flex',
      flexDirection: 'column',
      gap: '12px',
      padding: '14px 16px',
      border: '1px solid var(--dsw-alias-border-l2, var(--dsw-alias-bg-layer-1, transparent))',
      borderRadius: 'var(--dsw-radius-md, 8px)',
      background: 'var(--dsw-alias-bg-layer-2, transparent)',
    },
    groupTitle: { margin: 0, fontSize: '14px', fontWeight: 600, lineHeight: '22px' },
    field: { display: 'flex', flexDirection: 'column', gap: '5px' },
    label: { fontWeight: 500 },
    hint: { color: 'var(--dsw-alias-label-secondary, var(--dsw-alias-label-primary, inherit))', fontSize: '12px', lineHeight: '18px' },
    input: {
      boxSizing: 'border-box',
      width: '100%',
      padding: '7px 10px',
      border: '1px solid var(--dsw-alias-border-l2, currentColor)',
      borderRadius: 'var(--dsw-radius-sm, 6px)',
      background: 'var(--dsw-alias-bg-layer-1, transparent)',
      color: 'inherit',
      font: 'inherit',
    },
    textarea: {
      minHeight: '72px',
      resize: 'vertical',
      fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
    },
    checkRow: { display: 'flex', alignItems: 'center', gap: '8px', fontWeight: 500 },
    actions: { display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' },
    primary: {
      border: 'none',
      borderRadius: 'var(--dsw-radius-sm, 6px)',
      padding: '7px 16px',
      background: 'var(--dsw-alias-brand-primary-new-colorprimary-new-color, #247bbf)',
      color: '#fff',
      cursor: 'pointer',
      font: 'inherit',
      fontWeight: 500,
    },
    secondary: {
      border: '1px solid var(--dsw-alias-border-l2, currentColor)',
      borderRadius: 'var(--dsw-radius-sm, 6px)',
      padding: '7px 16px',
      background: 'transparent',
      color: 'inherit',
      cursor: 'pointer',
      font: 'inherit',
    },
    notice: { padding: '8px 10px', borderRadius: '6px', fontSize: '13px', lineHeight: '20px' },
    noticeMuted: { background: 'var(--dsw-alias-bg-layer-1, transparent)', color: 'var(--dsw-alias-label-secondary, inherit)' },
    noticeSuccess: { background: 'var(--dsw-alias-state-success-bg, transparent)', color: 'var(--dsw-alias-state-success-primary, #1a7f37)' },
    noticeWarning: { background: 'var(--dsw-alias-state-warning-bg, transparent)', color: 'var(--dsw-alias-state-warning-primary, #9a6700)' },
    noticeError: { background: 'var(--dsw-alias-state-danger-bg, transparent)', color: 'var(--dsw-alias-state-danger-primary, #b42318)' },
  }

  /** @returns {Record<string, string|boolean>} 一份空表单，默认值与 Host 配置默认值一致。 */
  function emptyDraft() {
    return {
      baseUrl: 'http://127.0.0.1:8188',
      apiKey: '',
      apiKeyHeader: true,
      instances: '',
      comfyuiDirs: '',
      dataDir: '',
      outputDir: '',
      workflowsDir: '',
      inputDir: '',
      tempDir: '',
      requestTimeoutMs: '120000',
      runTimeoutMs: '900000',
      pollIntervalMs: '1000',
      toolTimeoutMs: '2400000',
      maxInlineImages: '4',
      maxInlineImageBytes: '15728640',
        maxUploadBytes: '52428800',
      allowUpload: true,
      uploadRoots: '',
      allowRemote: false,
    }
  }

  /**
   * 把 Host 的 namespace view.value 转成表单草稿。
   * @param {any} view - `settings.describe()` / `settings.mutate()` 返回的 namespace view。
   * @returns {Record<string, string|boolean>} 表单草稿。
   */
  function draftFromView(view) {
    const draft = emptyDraft()
    const source = view && view.value && typeof view.value === 'object' ? view.value : {}
    for (const def of FIELD_DEFS) {
      if (def.key === 'apiKey') continue
      const value = source[def.key]
      if (value === undefined || value === null) continue
      if (def.kind === 'json') {
        draft[def.key] = Array.isArray(value) && value.length === 0 ? '' : JSON.stringify(value, null, 2)
        continue
      }
      if (def.kind === 'array') draft[def.key] = Array.isArray(value) ? value.join('\n') : ''
      else if (def.kind === 'boolean') draft[def.key] = value !== false
      else if (def.kind === 'number') draft[def.key] = String(value)
      else draft[def.key] = String(value)
    }
    return draft
  }

  /** @param {any} view - namespace view。 @returns {boolean} apiKey secret 是否已设置。 */
  function secretIsSet(view) {
    const secrets = view && Array.isArray(view.secrets) ? view.secrets : []
    return secrets.some((item) => item && item.set === true && Array.isArray(item.path) && item.path.length === 1 && item.path[0] === 'apiKey')
  }

  /** @param {any} response - settings RPC 的 `{ok,value}` 包装。 @returns {any} 解包后的值。 */
  function unwrapResponse(response) {
    if (response && typeof response === 'object' && 'ok' in response) {
      if (!response.ok) {
        const message = response.error && response.error.message ? response.error.message : '设置服务返回失败'
        const error = new Error(message)
        if (response.error) {
          error.code = response.error.code
          error.details = response.error.details
        }
        throw error
      }
      return response.value
    }
    return response
  }

  /** @param {any} response - `settings.describe()` 的结果。 @returns {{view:any,writable:boolean}} 命名空间视图。 */
  function namespaceOf(response) {
    const document = unwrapResponse(response)
    if (!document || !Array.isArray(document.namespaces)) {
      const error = new Error('设置服务返回的配置格式无效')
      error.code = 'invalid_response'
      throw error
    }
    const view = document.namespaces.find((item) => item && item.ns === NS)
    if (!view) {
      const error = new Error('未找到 comfyui-agent 的配置命名空间')
      error.code = 'namespace_missing'
      throw error
    }
    return { view, writable: document.writable !== false && view.writable !== false }
  }

  /** @param {any} response - `settings.mutate()` 的结果。 @returns {any|null} 命名空间视图或 null。 */
  function mutateView(response) {
    if (response === true) return null
    if (response === false) throw new Error('保存被拒绝')
    let value = response
    if (value && typeof value === 'object' && 'ok' in value) {
      if (!value.ok) {
        const message = value.error && value.error.message ? value.error.message : '设置服务返回失败'
        const error = new Error(message)
        if (value.error) {
          error.code = value.error.code
          error.details = value.error.details
        }
        throw error
      }
      value = value.value
    }
    if (!value || typeof value !== 'object') return null
    if (Array.isArray(value.namespaces)) return value.namespaces.find((item) => item && item.ns === NS) || null
    if (value.ns === NS) return value
    if (value.value && value.value.ns === NS) return value.value
    return null
  }

  /** @param {unknown} error - 任意错误。 @returns {string} 可展示的错误文本。 */
  function errorText(error) {
    if (error && typeof error === 'object' && 'message' in error) return String(error.message)
    return String(error)
  }

  /** @param {unknown} error - 任意错误。 @returns {boolean} 是否为 revision 冲突。 */
  function isConflict(error) {
    const text = [error && error.code, error && error.message, errorText(error)].filter(Boolean).join(' ').toLowerCase()
    return /conflict|revision|stale|version|冲突|版本/.test(text)
  }

  /** @param {string} value - textarea 内容。 @returns {string[]} 每行一个、去掉空行。 */
  function linesOf(value) {
    return String(value == null ? '' : value)
      .split(/\r?\n/)
      .map((item) => item.trim())
      .filter((item) => item.length > 0)
  }

  /**
   * 解析 JSON 数组字段：支持整体 JSON（数组或单个对象）以及每行一个 JSON 对象。
   * @param {string} value - textarea 内容。
   * @param {string} label - 字段名，用于错误提示。
   * @returns {any[]} 解析后的数组。
   */
  function parseJsonField(value, label) {
    const text = String(value == null ? '' : value).trim()
    if (text === '') return []
    const asArray = (parsed) => {
      if (Array.isArray(parsed)) return parsed
      if (parsed && typeof parsed === 'object') return [parsed]
      throw new Error(`“${label}”必须是 JSON 数组或对象`)
    }
    try {
      return asArray(JSON.parse(text))
    } catch (error) {
      if (error && typeof error.message === 'string' && error.message.startsWith(`“${label}”`)) throw error
      const lines = linesOf(text)
      if (lines.length > 1) {
        const parsed = []
        lines.forEach((line, index) => {
          try {
            parsed.push(...asArray(JSON.parse(line)))
          } catch (lineError) {
            throw new Error(`“${label}”第 ${index + 1} 行不是合法 JSON：${errorText(lineError)}`)
          }
        })
        return parsed
      }
      throw new Error(`“${label}”不是合法 JSON：${errorText(error)}`)
    }
  }

  /**
   * 把表单草稿转成 settings.mutate 的 ops（只提交发生变化的值）。
   * apiKey 为空时不提交，符合 secret “留空表示不改”的语义。
   * @param {Record<string, string|boolean>} draft - 当前表单。
   * @param {Record<string, string|boolean>} baseline - 上次从 Host 读取的值。
   * @returns {Array<{op:'set',path:string[],value:any}>} 操作列表。
   */
  function buildOps(draft, baseline) {
    const ops = []
    for (const def of FIELD_DEFS) {
      if (def.key === 'apiKey') continue
      if (def.kind === 'boolean') {
        if (Boolean(draft[def.key]) !== Boolean(baseline[def.key])) {
          ops.push({ op: 'set', path: [def.key], value: Boolean(draft[def.key]) })
        }
        continue
      }
      if (def.kind === 'json') {
        const next = parseJsonField(draft[def.key], def.label)
        const before = parseJsonField(baseline[def.key], def.label)
        if (JSON.stringify(next) !== JSON.stringify(before)) {
          ops.push({ op: 'set', path: [def.key], value: next })
        }
        continue
      }
      if (def.kind === 'array') {
        const next = linesOf(draft[def.key])
        const before = linesOf(baseline[def.key])
        if (JSON.stringify(next) !== JSON.stringify(before)) {
          ops.push({ op: 'set', path: [def.key], value: next })
        }
        continue
      }
      if (def.kind === 'number') {
        const text = String(draft[def.key] == null ? '' : draft[def.key]).trim()
        if (text === '') throw new Error(`“${def.label}”不能为空`)
        const next = Number(text)
        if (!Number.isFinite(next)) throw new Error(`“${def.label}”必须是数字`)
        if (def.min !== undefined && next < def.min) throw new Error(`“${def.label}”不能小于 ${def.min}`)
        if (next !== Number(baseline[def.key])) {
          ops.push({ op: 'set', path: [def.key], value: next })
        }
        continue
      }
      const next = String(draft[def.key] == null ? '' : draft[def.key]).trim()
      const before = String(baseline[def.key] == null ? '' : baseline[def.key]).trim()
      if (next !== before) ops.push({ op: 'set', path: [def.key], value: next })
    }
    const apiKey = String(draft.apiKey == null ? '' : draft.apiKey).trim()
    if (apiKey !== '') ops.push({ op: 'set', path: ['apiKey'], value: apiKey })
    return ops
  }

  /**
   * 构造一个带 React hooks 的设置页组件，并闭包捕获 Cordis 上下文。
   * @param {any} ctx - client 插件上下文（提供 slots / remote.settings）。
   * @returns {Function} React 组件。
   */
  function createSettingsPage(ctx) {
    return function SettingsPage() {
      const [draft, setDraft] = React.useState(emptyDraft)
      const [baseline, setBaseline] = React.useState(emptyDraft)
      const [phase, setPhase] = React.useState('loading')
      const [message, setMessage] = React.useState('正在读取配置…')
      const [revision, setRevision] = React.useState(undefined)
      const [secretSet, setSecretSet] = React.useState(false)
      const [writable, setWritable] = React.useState(true)

      function applyView(view) {
        const next = draftFromView(view)
        setDraft(next)
        setBaseline(next)
        setRevision(view && view.revision)
        setSecretSet(secretIsSet(view))
        setWritable(!view || view.writable !== false)
      }

      async function refresh() {
        setPhase('loading')
        setMessage('正在读取配置…')
        try {
          const { view, writable: canWrite } = namespaceOf(await ctx.remote.settings.describe())
          applyView(view)
          setWritable(canWrite)
          setPhase('ready')
          setMessage('')
        } catch (error) {
          setPhase('error')
          setMessage(`读取失败：${errorText(error)}`)
        }
      }

      React.useEffect(() => {
        let cancelled = false
        ;(async () => {
          try {
            const { view, writable: canWrite } = namespaceOf(await ctx.remote.settings.describe())
            if (cancelled) return
            const next = draftFromView(view)
            setDraft(next)
            setBaseline(next)
            setRevision(view && view.revision)
            setSecretSet(secretIsSet(view))
            setWritable(canWrite)
            setPhase('ready')
            setMessage('')
          } catch (error) {
            if (!cancelled) {
              setPhase('error')
              setMessage(`读取失败：${errorText(error)}`)
            }
          }
        })()
        return () => {
          cancelled = true
        }
      }, [])

      function change(key, value) {
        setDraft((previous) => ({ ...previous, [key]: value }))
        if (phase === 'saved' || phase === 'error' || phase === 'conflict') {
          setPhase('ready')
          setMessage('')
        }
      }

      async function save() {
        let ops
        try {
          ops = buildOps(draft, baseline)
        } catch (error) {
          setPhase('error')
          setMessage(errorText(error))
          return
        }
        if (ops.length === 0) {
          setPhase('saved')
          setMessage('没有需要保存的修改')
          return
        }
        setPhase('saving')
        setMessage('正在保存…')
        try {
          const answer = await ctx.remote.settings.mutate(NS, ops, revision)
          const view = mutateView(answer)
          if (view) {
            applyView(view)
            setPhase('saved')
            setMessage('已保存')
          } else {
            await refresh()
            setPhase('saved')
            setMessage('已保存')
          }
        } catch (error) {
          if (isConflict(error)) {
            setPhase('conflict')
            setMessage('冲突：配置已被其他页面修改，请点击“重新加载”后重试。')
            try {
              const { view } = namespaceOf(await ctx.remote.settings.describe())
              const nextBaseline = draftFromView(view)
              setBaseline(nextBaseline)
              setRevision(view && view.revision)
              setSecretSet(secretIsSet(view))
            } catch (_) {
              // 冲突后的刷新失败不覆盖原来的冲突提示。
            }
          } else {
            setPhase('error')
            setMessage(`保存失败：${errorText(error)}`)
          }
        }
      }

      function renderField(def) {
        const id = `comfyui-agent-${def.key}`
        const disabled = !writable || phase === 'loading' || phase === 'saving'
        if (def.kind === 'boolean') {
          return h(
            'label',
            { key: def.key, style: styles.checkRow, htmlFor: id },
            h('input', {
              id,
              type: 'checkbox',
              checked: Boolean(draft[def.key]),
              disabled,
              onChange: (event) => change(def.key, event.target.checked),
              style: { accentColor: 'var(--dsw-alias-brand-primary-new-colorprimary-new-color, #247bbf)' },
            }),
            h('span', null, def.label),
          )
        }
        const isTextarea = def.kind === 'array' || def.kind === 'json'
        const common = {
          id,
          disabled,
          value: String(draft[def.key] == null ? '' : draft[def.key]),
          onChange: (event) => change(def.key, event.target.value),
          style: isTextarea ? { ...styles.input, ...styles.textarea } : styles.input,
        }
        if (isTextarea) {
          common.rows = def.rows || 3
          common.placeholder = def.placeholder || '每行一个'
        } else if (def.kind === 'number') {
          common.type = 'number'
          if (def.min !== undefined) common.min = def.min
          common.step = 1
        } else if (def.kind === 'password') {
          common.type = 'password'
          common.autoComplete = 'new-password'
          common.placeholder = secretSet ? '已设置，留空表示不修改' : '未设置'
        } else {
          common.type = 'text'
          common.placeholder = def.placeholder || ''
        }
        const hint = def.key === 'apiKey' ? (secretSet ? '已配置密钥；输入新值可替换，留空表示不修改。' : '未配置密钥；留空表示不修改。') : def.hint
        return h(
          'div',
          { key: def.key, style: styles.field },
          h('label', { htmlFor: id, style: styles.label }, def.label),
          isTextarea ? h('textarea', common) : h('input', common),
          hint ? h('div', { style: styles.hint }, hint) : null,
        )
      }

      let noticeStyle = styles.noticeMuted
      if (phase === 'saved') noticeStyle = styles.noticeSuccess
      else if (phase === 'conflict') noticeStyle = styles.noticeWarning
      else if (phase === 'error') noticeStyle = styles.noticeError

      return h(
        'div',
        { style: styles.root },
        h(
          'div',
          { style: styles.header },
          h('h2', { style: styles.title }, 'ComfyUI'),
          h('div', { style: styles.subtitle }, '管理 ComfyUI 连接、目录、运行与上传安全设置。'),
        ),
        message ? h('div', { role: 'status', 'aria-live': 'polite', style: { ...styles.notice, ...noticeStyle } }, message) : null,
        ...GROUPS.map((group) =>
          h(
            'section',
            { key: group.title, style: styles.group },
            h('h3', { style: styles.groupTitle }, group.title),
            ...group.keys.map((key) => renderField(FIELD_BY_KEY[key])),
          ),
        ),
        h(
          'div',
          { style: styles.actions },
          h('button', { type: 'button', style: styles.primary, disabled: !writable || phase === 'loading' || phase === 'saving', onClick: save }, phase === 'saving' ? '正在保存…' : '保存'),
          h('button', { type: 'button', style: styles.secondary, disabled: phase === 'loading' || phase === 'saving', onClick: refresh }, '重新加载'),
          writable ? null : h('span', { style: styles.hint }, '当前部署的设置为只读。'),
        ),
      )
    }
  }

  return createSettingsPage
}
