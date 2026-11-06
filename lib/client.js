window.__ModuleLoader__.load({
  id: 'dsh-comfyui-agent',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const NS = 'comfyui-agent'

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
      { key: 'allowUpload', label: '允许上传本地文件', kind: 'boolean', hint: 'img2img / 视频参考等场景需要开启。' },
      { key: 'uploadRoots', label: '允许上传的根目录', kind: 'array', rows: 3, hint: '每行一个目录；留空 = ComfyUI 目录与当前工作目录。' },
    ]

    const FIELD_BY_KEY = Object.fromEntries(FIELD_DEFS.map((def) => [def.key, def]))

    const GROUPS = [
      { title: '服务器', keys: ['baseUrl', 'apiKey', 'apiKeyHeader'] },
      { title: '目录', keys: ['comfyuiDirs', 'dataDir', 'outputDir', 'workflowsDir', 'inputDir', 'tempDir'] },
      { title: '运行', keys: ['requestTimeoutMs', 'runTimeoutMs', 'pollIntervalMs', 'toolTimeoutMs', 'maxInlineImages', 'maxInlineImageBytes'] },
      { title: '安全', keys: ['allowUpload', 'uploadRoots'] },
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
        allowUpload: true,
        uploadRoots: '',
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
          const isTextarea = def.kind === 'array'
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

    /** 工作台面板的视觉样式（颜色全部走 --dsw-alias-* token）。 */
    const panelStyles = {
      overlay: { position: 'fixed', inset: 0, zIndex: 1200, pointerEvents: 'none' },
      fab: {
        position: 'fixed', right: '20px', bottom: '20px', width: '52px', height: '52px',
        borderRadius: '50%', border: 'none', padding: 0,
        background: 'var(--dsw-alias-brand-primary-new-colorprimary-new-color, #247bbf)',
        color: '#fff', fontSize: '11px', fontWeight: 600, lineHeight: '1.15', cursor: 'pointer',
        boxShadow: '0 6px 20px rgba(0, 0, 0, 0.22)', pointerEvents: 'auto', zIndex: 1201,
      },
      panel: {
        position: 'fixed', right: '20px', bottom: '84px', width: '420px', maxHeight: '70vh',
        display: 'flex', flexDirection: 'column', overflow: 'hidden',
        borderRadius: '12px', border: '1px solid var(--dsw-alias-border-l2, rgba(127, 127, 127, 0.25))',
        background: 'var(--dsw-alias-bg-layer-2, #fff)', color: 'var(--dsw-alias-label-primary, inherit)',
        boxShadow: '0 14px 42px rgba(0, 0, 0, 0.24)', pointerEvents: 'auto', zIndex: 1201,
      },
      header: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '12px 14px', borderBottom: '1px solid var(--dsw-alias-border-l2, rgba(127, 127, 127, 0.2))' },
      title: { fontSize: '14px', fontWeight: 600 },
      close: { border: 'none', background: 'transparent', color: 'inherit', fontSize: '20px', lineHeight: '20px', cursor: 'pointer', padding: '0 2px' },
      tabs: { display: 'flex', gap: '4px', padding: '8px 12px 0', borderBottom: '1px solid var(--dsw-alias-border-l2, rgba(127, 127, 127, 0.2))' },
      tab: { border: 'none', background: 'transparent', color: 'var(--dsw-alias-label-secondary, inherit)', padding: '7px 10px', cursor: 'pointer', font: 'inherit', borderBottom: '2px solid transparent' },
      tabActive: { color: 'var(--dsw-alias-brand-primary-new-colorprimary-new-color, #247bbf)', borderBottomColor: 'var(--dsw-alias-brand-primary-new-colorprimary-new-color, #247bbf)', fontWeight: 600 },
      body: { padding: '10px 12px 12px', overflowY: 'auto', minHeight: '110px' },
      status: { color: 'var(--dsw-alias-label-secondary, inherit)', padding: '16px 4px', textAlign: 'center' },
      error: { color: 'var(--dsw-alias-state-danger-primary, #b42318)', padding: '10px 4px', fontSize: '13px', whiteSpace: 'pre-wrap' },
      empty: { color: 'var(--dsw-alias-label-secondary, inherit)', padding: '20px 4px', textAlign: 'center', fontSize: '13px' },
      card: { padding: '10px 0', borderBottom: '1px solid var(--dsw-alias-border-l2, rgba(127, 127, 127, 0.16))' },
      row: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' },
      name: { fontSize: '13px', fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
      desc: { color: 'var(--dsw-alias-label-secondary, inherit)', fontSize: '12px', lineHeight: '18px', marginTop: '3px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
      meta: { color: 'var(--dsw-alias-label-secondary, inherit)', fontSize: '12px', lineHeight: '18px', marginTop: '3px' },
      rowMessage: { color: 'var(--dsw-alias-state-success-primary, #1a7f37)', fontSize: '12px', marginTop: '4px' },
      rowError: { color: 'var(--dsw-alias-state-danger-primary, #b42318)', fontSize: '12px', marginTop: '4px' },
      action: { border: '1px solid var(--dsw-alias-border-l2, rgba(127, 127, 127, 0.35))', background: 'transparent', color: 'inherit', borderRadius: '6px', padding: '4px 10px', cursor: 'pointer', font: 'inherit', fontSize: '12px', whiteSpace: 'nowrap' },
      actionPrimary: { border: '1px solid var(--dsw-alias-brand-primary-new-colorprimary-new-color, #247bbf)', background: 'transparent', color: 'var(--dsw-alias-brand-primary-new-colorprimary-new-color, #247bbf)', borderRadius: '6px', padding: '4px 10px', cursor: 'pointer', font: 'inherit', fontSize: '12px', whiteSpace: 'nowrap' },
      queueBar: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', marginBottom: '4px' },
      queueCount: { color: 'var(--dsw-alias-label-secondary, inherit)', fontSize: '12px' },
      assetRow: { display: 'flex', gap: '10px', alignItems: 'center', padding: '9px 0', borderBottom: '1px solid var(--dsw-alias-border-l2, rgba(127, 127, 127, 0.16))', color: 'inherit', textDecoration: 'none' },
      thumb: { width: '68px', height: '68px', flex: '0 0 68px', borderRadius: '6px', objectFit: 'cover', background: 'var(--dsw-alias-bg-layer-1, rgba(127, 127, 127, 0.12))' },
      assetInfo: { minWidth: 0, flex: '1' },
    }

    /**
     * 请求同源面板 API，并把错误统一成可展示的 Error。
     * @param {string} url - 请求地址。
     * @param {RequestInit} [options] - fetch 选项。
     * @returns {Promise<any>} 解析后的 JSON。
     */
    async function panelRequestJson(url, options) {
      const response = await fetch(url, options)
      let body
      if (typeof response.json === 'function') {
        try {
          body = await response.json()
        } catch {
          body = undefined
        }
      } else if (typeof response.text === 'function') {
        const text = await response.text()
        if (text !== '') {
          try {
            body = JSON.parse(text)
          } catch {
            body = undefined
          }
        }
      }
      if (response.ok === false) {
        const detail = body && body.error
        const message = detail && typeof detail === 'object' && typeof detail.message === 'string'
          ? detail.message
          : typeof detail === 'string'
            ? detail
            : body && typeof body.message === 'string'
              ? body.message
              : `请求失败（HTTP ${response.status ?? '?'}）`
        throw new Error(message)
      }
      return body
    }

    /** @param {unknown} error - 任意错误。 @returns {string} 可展示文本。 */
    function panelErrorMessage(error) {
      if (error && typeof error === 'object' && 'message' in error) return String(error.message)
      return String(error)
    }

    /** @param {any} data - API 响应。 @param {string} key - 包裹字段名。 @returns {any[]} 列表。 */
    function panelList(data, key) {
      if (Array.isArray(data)) return data
      if (data && Array.isArray(data[key])) return data[key]
      return []
    }

    /** @param {any} asset - 资产记录。 @returns {string} 媒体代理 URL。 */
    function panelAssetUrl(asset) {
      const file = asset && typeof asset.filename === 'string' ? asset.filename : ''
      const subfolder = asset && typeof asset.subfolder === 'string' ? asset.subfolder : ''
      const type = asset && typeof asset.type === 'string' ? asset.type : 'output'
      return `/comfyui/media?file=${encodeURIComponent(file)}&subfolder=${encodeURIComponent(subfolder)}&type=${encodeURIComponent(type)}`
    }

    /** @param {any} value - 字节数。 @returns {string} 人类可读大小。 */
    function panelFormatBytes(value) {
      const bytes = Number(value)
      if (!Number.isFinite(bytes) || bytes < 0) return '—'
      if (bytes < 1024) return `${bytes} B`
      const units = ['KB', 'MB', 'GB', 'TB']
      let amount = bytes / 1024
      let index = 0
      while (amount >= 1024 && index < units.length - 1) {
        amount /= 1024
        index += 1
      }
      return `${amount.toFixed(1)} ${units[index]}`
    }

    /** @param {any} value - ISO 时间。 @returns {string} 本地时间文本。 */
    function panelFormatTime(value) {
      if (typeof value !== 'string' && typeof value !== 'number') return '—'
      const date = new Date(value)
      return Number.isNaN(date.getTime()) ? '—' : date.toLocaleString()
    }

    /** @param {any} asset - 资产记录。 @returns {boolean} 是否图片。 */
    function panelIsImage(asset) {
      if (asset && asset.kind === 'image') return true
      if (asset && typeof asset.kind === 'string' && asset.kind !== '') return false
      return /\.(png|jpe?g|webp|gif|bmp|svg|avif)$/i.test(String(asset && asset.filename ? asset.filename : ''))
    }

    /**
     * 构造浮动工作台面板。设置页与面板共用同一个 client bundle。
     * @returns {Function} React 组件。
     */
    function createPanel() {
      return function Panel() {
        const [open, setOpen] = React.useState(false)
        const [tab, setTab] = React.useState('workflows')
        const [workflows, setWorkflows] = React.useState([])
        const [workflowStatus, setWorkflowStatus] = React.useState('idle')
        const [workflowError, setWorkflowError] = React.useState('')
        const [runMessages, setRunMessages] = React.useState({})
        const [queue, setQueue] = React.useState({ running: [], pending: [], status: 'idle', error: '' })
        const [queueBusy, setQueueBusy] = React.useState(false)
        const [assets, setAssets] = React.useState([])
        const [assetStatus, setAssetStatus] = React.useState('idle')
        const [assetError, setAssetError] = React.useState('')
        const useEffect = typeof React.useEffect === 'function' ? React.useEffect : () => {}

        async function loadWorkflows() {
          setWorkflowStatus('loading')
          setWorkflowError('')
          try {
            const data = await panelRequestJson('/comfyui/api/workflows')
            setWorkflows(panelList(data, 'workflows'))
            setWorkflowStatus('ready')
          } catch (error) {
            setWorkflowStatus('error')
            setWorkflowError(panelErrorMessage(error))
          }
        }

        async function runWorkflow(workflow, key) {
          setRunMessages((previous) => ({ ...previous, [key]: '运行中…' }))
          try {
            const data = await panelRequestJson('/comfyui/api/run', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ workflowId: workflow.id || workflow.name, parameters: {} }),
            })
            const promptId = data && typeof data.promptId === 'string' ? data.promptId : ''
            setRunMessages((previous) => ({ ...previous, [key]: promptId ? `已提交：${promptId}` : '已提交' }))
          } catch (error) {
            setRunMessages((previous) => ({ ...previous, [key]: `失败：${panelErrorMessage(error)}` }))
          }
        }

        async function loadQueue() {
          try {
            const data = await panelRequestJson('/comfyui/api/queue')
            setQueue({
              running: panelList(data && data.running, 'running'),
              pending: panelList(data && data.pending, 'pending'),
              status: 'ready',
              error: '',
            })
          } catch (error) {
            setQueue((previous) => ({ ...previous, status: 'error', error: panelErrorMessage(error) }))
          }
        }

        async function queueAction(payload) {
          setQueueBusy(true)
          try {
            await panelRequestJson('/comfyui/api/queue', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(payload),
            })
            await loadQueue()
          } catch (error) {
            setQueue((previous) => ({ ...previous, error: panelErrorMessage(error) }))
          } finally {
            setQueueBusy(false)
          }
        }

        async function loadAssets() {
          setAssetStatus('loading')
          setAssetError('')
          try {
            const data = await panelRequestJson('/comfyui/api/assets?limit=40')
            setAssets(panelList(data, 'assets'))
            setAssetStatus('ready')
          } catch (error) {
            setAssetStatus('error')
            setAssetError(panelErrorMessage(error))
          }
        }

        useEffect(() => {
          if (!open || tab !== 'workflows') return undefined
          let disposed = false
          void loadWorkflows().then(() => { if (disposed) return })
          return () => { disposed = true }
        }, [open, tab])

        useEffect(() => {
          if (!open || tab !== 'queue') return undefined
          let disposed = false
          const refresh = async () => {
            if (disposed) return
            await loadQueue()
          }
          void refresh()
          const timer = setInterval(refresh, 2000)
          return () => {
            disposed = true
            clearInterval(timer)
          }
        }, [open, tab])

        useEffect(() => {
          if (!open || tab !== 'assets') return undefined
          void loadAssets()
          return undefined
        }, [open, tab])

        function statusLine(status, error, emptyText) {
          if (status === 'error') return h('div', { style: panelStyles.error }, `加载失败：${error}`)
          if (status === 'loading' || status === 'idle') return h('div', { style: panelStyles.status }, '加载中…')
          return h('div', { style: panelStyles.empty }, emptyText)
        }

        function renderWorkflows() {
          if (workflowStatus !== 'ready') return statusLine(workflowStatus, workflowError, '暂无工作流')
          if (workflows.length === 0) return h('div', { style: panelStyles.empty }, '工作流库为空')
          return workflows.map((workflow, index) => {
            const key = workflow.id || workflow.name || `workflow-${index}`
            const message = runMessages[key] || ''
            const running = message === '运行中…'
            return h(
              'div',
              { key, style: panelStyles.card },
              h('div', { style: panelStyles.row },
                h('span', { style: panelStyles.name }, workflow.name || workflow.id || '未命名工作流'),
                h('button', { type: 'button', style: panelStyles.actionPrimary, disabled: running, onClick: () => runWorkflow(workflow, key) }, running ? '运行中…' : '运行'),
              ),
              workflow.description ? h('div', { style: panelStyles.desc }, workflow.description) : null,
              h('div', { style: panelStyles.meta }, `参数数 ${Array.isArray(workflow.parameters) ? workflow.parameters.length : 0} · 格式 ${workflow.format || 'canvas'}`),
              message && message !== '运行中…' ? h('div', { style: message.startsWith('失败') ? panelStyles.rowError : panelStyles.rowMessage }, message) : null,
            )
          })
        }

        function renderQueue() {
          const running = Array.isArray(queue.running) ? queue.running : []
          const pending = Array.isArray(queue.pending) ? queue.pending : []
          const entries = [
            ...running.map((item) => ({ item, status: 'running' })),
            ...pending.map((item) => ({ item, status: 'pending' })),
          ]
          const queueLoading = queue.status === 'loading' || queue.status === 'idle'
          return h(
            'div',
            null,
            queue.status === 'error' ? h('div', { style: panelStyles.error }, `加载失败：${queue.error}`) : null,
            h('div', { style: panelStyles.queueBar },
              h('span', { style: panelStyles.queueCount }, `运行中 ${running.length} · 等待中 ${pending.length}`),
              h('button', { type: 'button', style: panelStyles.action, disabled: queueBusy, onClick: () => queueAction({ action: 'clear' }) }, '清空'),
            ),
            queueLoading ? h('div', { style: panelStyles.status }, '加载中…') : null,
            entries.length === 0 && !queueLoading && queue.status !== 'error'
              ? h('div', { style: panelStyles.empty }, '队列为空')
              : null,
            ...entries.map(({ item, status }, index) => {
              const promptId = item && typeof item.promptId === 'string' ? item.promptId : ''
              const extras = [
                item && item.position !== undefined ? `位置 ${item.position}` : '',
                item && item.number !== undefined ? `#${item.number}` : '',
                item && item.nodeCount !== undefined ? `${item.nodeCount} 节点` : '',
              ].filter(Boolean).join(' · ')
              return h(
                'div',
                { key: `${status}-${promptId}-${index}`, style: panelStyles.card },
                h('div', { style: panelStyles.row },
                  h('span', { style: panelStyles.name }, promptId || '未知 promptId'),
                  h('span', { style: panelStyles.meta }, status === 'running' ? '运行中' : '等待中'),
                ),
                h('div', { style: panelStyles.meta }, extras || '—'),
                h('div', { style: panelStyles.row, marginTop: '5px' },
                  h('span'),
                  h('button', { type: 'button', style: panelStyles.action, disabled: queueBusy || promptId === '', onClick: () => queueAction({ action: 'cancel', promptId }) }, '取消'),
                ),
              )
            }),
          )
        }

        function renderAssets() {
          if (assetStatus !== 'ready') return statusLine(assetStatus, assetError, '暂无资产')
          if (assets.length === 0) return h('div', { style: panelStyles.empty }, '暂无资产')
          return assets.map((asset, index) => {
            const url = panelAssetUrl(asset)
            const image = panelIsImage(asset)
            return h(
              'a',
              { key: asset.id || asset.filename || `asset-${index}`, href: url, target: '_blank', rel: 'noopener noreferrer', style: panelStyles.assetRow },
              image
                ? h('img', { src: url, alt: asset.filename || '资产', loading: 'lazy', style: panelStyles.thumb })
                : h('div', { style: { ...panelStyles.thumb, display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: '11px' } }, asset.kind || '文件'),
              h('div', { style: panelStyles.assetInfo },
                h('div', { style: panelStyles.name }, asset.filename || '未命名'),
                h('div', { style: panelStyles.meta }, `${panelFormatBytes(asset.bytes)} · ${panelFormatTime(asset.createdAt)}`),
              ),
            )
          })
        }

        const body = tab === 'workflows' ? renderWorkflows() : tab === 'queue' ? renderQueue() : renderAssets()
        return h(
          'div',
          { style: panelStyles.overlay },
          open
            ? h(
                'div',
                { style: panelStyles.panel, role: 'dialog', 'aria-label': 'ComfyUI 工作台' },
                h('div', { style: panelStyles.header },
                  h('div', { style: panelStyles.title }, 'ComfyUI 工作台'),
                  h('button', { type: 'button', style: panelStyles.close, 'aria-label': '关闭工作台', onClick: () => setOpen(false) }, '×'),
                ),
                h('div', { style: panelStyles.tabs },
                  ...[['workflows', '工作流'], ['queue', '队列'], ['assets', '资产']].map(([id, label]) =>
                    h('button', { key: id, type: 'button', style: { ...panelStyles.tab, ...(tab === id ? panelStyles.tabActive : {}) }, onClick: () => setTab(id) }, label),
                  ),
                ),
                h('div', { style: panelStyles.body }, body),
              )
            : null,
          h('button', { type: 'button', style: panelStyles.fab, title: 'ComfyUI 工作台', 'aria-label': '打开 ComfyUI 工作台', onClick: () => setOpen((value) => !value) }, 'ComfyUI'),
        )
      }
    }

    const Panel = createPanel()

    /** 需要的 Cordis 服务。 */
    const inject = ['slots', 'locale', 'remote', 'remote.settings']

    /**
     * 注册设置页。
     * @param {any} ctx - client 插件上下文。
     * @returns {void}
     */
    function apply(ctx) {
      ctx.slots.inject('settings.section', () =>
        ctx.slots.register(
          {
            name: 'settings.section',
            id: 'comfyui',
            order: 20,
            label: () => 'ComfyUI',
          },
          createSettingsPage(ctx),
        ),
      )
      ctx.slots.inject('shell.overlay', () =>
        ctx.slots.register({ name: 'shell.overlay', id: 'comfyui-panel' }, Panel),
      )
    }

    return { apply, inject }
  },
})
