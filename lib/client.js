/**
 * 自动生成文件，请勿直接编辑。
 * 源码：lib/client/settings.js、lib/client/panel.js、lib/client/main.js
 * 重新生成：npm run build:client
 */
window.__ModuleLoader__.load({
  id: 'dsh-comfyui-agent',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const NS = 'comfyui-agent'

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

    /**
     * 工作台面板模块。
     *
     * 由 scripts/build-client.js 注入 React 与 createElement 后，返回 createPanel。
     */
    function createPanelModule({ React, h }) {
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
        toolbar: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', marginBottom: '8px', flexWrap: 'wrap' },
        toolbarText: { color: 'var(--dsw-alias-label-secondary, inherit)', fontSize: '12px', lineHeight: '18px' },
        actionsRow: { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap', marginTop: '6px' },
        progressTrack: { height: '5px', borderRadius: '999px', background: 'var(--dsw-alias-bg-layer-1, rgba(127, 127, 127, 0.16))', overflow: 'hidden', marginTop: '7px' },
        progressFill: { height: '100%', borderRadius: '999px', background: 'var(--dsw-alias-brand-primary-new-colorprimary-new-color, #247bbf)', transition: 'width 240ms ease' },
        statusRunning: { color: 'var(--dsw-alias-state-success-primary, #1a7f37)', fontSize: '12px' },
        statusPending: { color: 'var(--dsw-alias-state-warning-primary, #9a6700)', fontSize: '12px' },
        headerMeta: { display: 'flex', alignItems: 'center', gap: '8px', minWidth: 0 },
        instanceSelect: { maxWidth: '150px', border: '1px solid var(--dsw-alias-border-l2, rgba(127, 127, 127, 0.35))', borderRadius: '6px', background: 'var(--dsw-alias-bg-layer-1, transparent)', color: 'inherit', font: 'inherit', fontSize: '11px', padding: '3px 6px' },
        parameterGrid: { display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: '6px 8px', marginTop: '8px' },
        parameterField: { display: 'flex', flexDirection: 'column', gap: '2px', minWidth: 0, color: 'var(--dsw-alias-label-secondary, inherit)', fontSize: '11px', lineHeight: '16px' },
        parameterInput: { boxSizing: 'border-box', width: '100%', minWidth: 0, border: '1px solid var(--dsw-alias-border-l2, rgba(127, 127, 127, 0.3))', borderRadius: '5px', background: 'var(--dsw-alias-bg-layer-1, transparent)', color: 'inherit', font: 'inherit', fontSize: '12px', padding: '4px 6px' },
        skillList: { display: 'flex', gap: '6px', overflowX: 'auto', paddingBottom: '8px', marginBottom: '8px' },
        skillChip: { border: '1px solid var(--dsw-alias-border-l2, rgba(127, 127, 127, 0.35))', background: 'transparent', color: 'inherit', borderRadius: '999px', padding: '4px 9px', cursor: 'pointer', font: 'inherit', fontSize: '12px', whiteSpace: 'nowrap' },
        skillChipActive: { borderColor: 'var(--dsw-alias-brand-primary-new-colorprimary-new-color, #247bbf)', color: 'var(--dsw-alias-brand-primary-new-colorprimary-new-color, #247bbf)', fontWeight: 600 },
        skillEditor: { boxSizing: 'border-box', width: '100%', minHeight: '150px', resize: 'vertical', fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace', fontSize: '12px', lineHeight: '18px', padding: '8px', border: '1px solid var(--dsw-alias-border-l2, currentColor)', borderRadius: '6px', background: 'var(--dsw-alias-bg-layer-1, transparent)', color: 'inherit' },
        lightbox: { position: 'fixed', inset: 0, zIndex: 1400, background: 'rgba(0, 0, 0, 0.55)', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '20px', pointerEvents: 'auto' },
        lightboxCard: { width: 'min(760px, 92vw)', maxHeight: '88vh', display: 'flex', flexDirection: 'column', gap: '8px', padding: '12px', borderRadius: '10px', background: 'var(--dsw-alias-bg-layer-2, #fff)', color: 'var(--dsw-alias-label-primary, inherit)', boxShadow: '0 18px 60px rgba(0, 0, 0, 0.35)' },
        lightboxHeader: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '10px' },
        lightboxImage: { display: 'block', maxWidth: '100%', maxHeight: '66vh', margin: '0 auto', objectFit: 'contain', borderRadius: '6px', background: 'var(--dsw-alias-bg-layer-1, rgba(127, 127, 127, 0.12))' },
        lightboxActions: { display: 'flex', justifyContent: 'space-between', gap: '8px' },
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

      /**
       * 给面板 API 地址附加实例 id。
       * @param {string} url - 原始地址。
       * @param {string} instanceId - 实例 id。
       * @returns {string} 带 instance 查询参数的地址。
       */
      function panelWithInstance(url, instanceId) {
        if (typeof instanceId !== 'string' || instanceId === '') return url
        return `${url}${url.includes('?') ? '&' : '?'}instance=${encodeURIComponent(instanceId)}`
      }

      /** @param {string} instanceId - 实例 id。 @param {string} key - 工作流 key。 @returns {string} 按实例隔离的状态键。 */
      function panelRunMessageKey(instanceId, key) {
        return `${instanceId}\u0000${key}`
      }

      /** @param {any} asset - 资产记录。 @returns {string} 媒体代理 URL。 */
      function panelAssetUrl(asset) {
        const file = asset && typeof asset.filename === 'string' ? asset.filename : ''
        const subfolder = asset && typeof asset.subfolder === 'string' ? asset.subfolder : ''
        const type = asset && typeof asset.type === 'string' ? asset.type : 'output'
        const instance = asset && typeof asset.instance === 'string' && asset.instance !== '' ? asset.instance : 'default'
        return `/comfyui/media?file=${encodeURIComponent(file)}&subfolder=${encodeURIComponent(subfolder)}&type=${encodeURIComponent(type)}&instance=${encodeURIComponent(instance)}`
      }

      /** 参数默认值。 @param {any} parameter - 参数定义。 @returns {any} 默认值。 */
      function panelParameterDefault(parameter) {
        if (parameter && parameter.random === true) return ''
        if (parameter && parameter.default !== undefined) return parameter.default
        if (parameter && Array.isArray(parameter.options) && parameter.options.length > 0) return parameter.options[0]
        if (parameter && String(parameter.type).toLowerCase() === 'boolean') return false
        return ''
      }

      /** @param {any} object - 对象。 @param {string} key - 键。 @returns {boolean} 自有属性。 */
      function panelHasOwn(object, key) {
        return object !== null && typeof object === 'object' && Object.prototype.hasOwnProperty.call(object, key)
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

      /** @param {any} file - 浏览器 File 对象。 @returns {Promise<string>} 文件文本。 */
      async function panelReadFileText(file) {
        if (file && typeof file.text === 'function') return file.text()
        if (typeof FileReader !== 'undefined') {
          return new Promise((resolve, reject) => {
            const reader = new FileReader()
            reader.onload = () => resolve(String(reader.result ?? ''))
            reader.onerror = () => reject(reader.error || new Error('读取文件失败'))
            reader.readAsText(file)
          })
        }
        throw new Error('当前环境不支持读取本地文件')
      }

      /** @param {string} url - 目标地址。 @returns {void} */
      function panelOpenUrl(url) {
        if (typeof window !== 'undefined' && typeof window.open === 'function') {
          window.open(url, '_blank', 'noopener,noreferrer')
        }
      }

      /** @param {any} asset - 资产记录。 @returns {string} 尺寸文本。 */
      function panelDimensions(asset) {
        const width = Number(asset && asset.width)
        const height = Number(asset && asset.height)
        if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return '尺寸未知'
        return `${width} × ${height}`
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
          const [queueBusyByInstance, setQueueBusyByInstance] = React.useState({})
          const [assets, setAssets] = React.useState([])
          const [assetStatus, setAssetStatus] = React.useState('idle')
          const [assetError, setAssetError] = React.useState('')
          const [workflowMessage, setWorkflowMessage] = React.useState('')
          const [skillList, setSkillList] = React.useState([])
          const [skillStatus, setSkillStatus] = React.useState('idle')
          const [skillError, setSkillError] = React.useState('')
          const [selectedSkill, setSelectedSkill] = React.useState('')
          const [skillContent, setSkillContent] = React.useState('')
          const [skillMessage, setSkillMessage] = React.useState('')
          const [skillBusy, setSkillBusy] = React.useState(false)
          const [lightboxIndex, setLightboxIndex] = React.useState(null)
          const [instances, setInstances] = React.useState([])
          const [instance, setInstance] = React.useState('default')
          const [workflowEdits, setWorkflowEdits] = React.useState({})
          const useEffect = typeof React.useEffect === 'function' ? React.useEffect : () => {}
          const [viewState] = React.useState(() => ({
            open: false,
            tab: 'workflows',
            instance: 'default',
            queueActionIds: {},
          }))
          viewState.open = open
          viewState.tab = tab
          viewState.instance = instance

          function isCurrentView(expected) {
            return viewState.open === true &&
              viewState.instance === expected.instance &&
              (expected.tab === undefined || viewState.tab === expected.tab)
          }

          async function loadInstances() {
            const expected = { instance }
            if (!isCurrentView(expected)) return
            try {
              const data = await panelRequestJson(panelWithInstance('/comfyui/api/status', instance))
              if (!isCurrentView(expected)) return
              const list = data && Array.isArray(data.instances) ? data.instances : []
              if (list.length === 0) return
              setInstances(list)
              if (!list.some((item) => item && item.id === instance)) {
                const nextInstance = list[0].id || 'default'
                viewState.instance = nextInstance
                setInstance(nextInstance)
              }
            } catch {
              if (!isCurrentView(expected)) return
              setInstances((previous) => previous.length > 0 ? previous : [{ id: 'default', name: '默认实例' }])
            }
          }

          async function loadWorkflows() {
            const expected = { instance, tab: 'workflows' }
            if (!isCurrentView(expected)) return
            setWorkflowStatus('loading')
            setWorkflowError('')
            try {
              const data = await panelRequestJson(panelWithInstance('/comfyui/api/workflows', instance))
              if (!isCurrentView(expected)) return
              setWorkflows(panelList(data, 'workflows'))
              setWorkflowStatus('ready')
            } catch (error) {
              if (!isCurrentView(expected)) return
              setWorkflowStatus('error')
              setWorkflowError(panelErrorMessage(error))
            }
          }

          async function runWorkflow(workflow, key) {
            const targetInstance = instance
            const messageKey = panelRunMessageKey(targetInstance, key)
            setRunMessages((previous) => ({ ...previous, [messageKey]: '运行中…' }))
            try {
              const parameters = {}
              for (const parameter of Array.isArray(workflow.parameters) ? workflow.parameters : []) {
                const editKey = `${key}:${parameter.name}`
                if (!panelHasOwn(workflowEdits, editKey)) continue
                let value = workflowEdits[editKey]
                if (String(parameter.type).toLowerCase() === 'number') {
                  if (String(value).trim() === '') continue
                  value = Number(value)
                  if (!Number.isFinite(value)) continue
                }
                parameters[parameter.name] = value
              }
              const data = await panelRequestJson('/comfyui/api/run', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ instance: targetInstance, workflowId: workflow.id || workflow.name, parameters }),
              })
              const promptId = data && typeof data.promptId === 'string' ? data.promptId : ''
              setRunMessages((previous) => ({ ...previous, [messageKey]: promptId ? `已提交：${promptId}` : '已提交' }))
            } catch (error) {
              setRunMessages((previous) => ({ ...previous, [messageKey]: `失败：${panelErrorMessage(error)}` }))
            }
          }

          async function importWorkflow(event) {
            const file = event && event.target && event.target.files ? event.target.files[0] : null
            if (!file) return
            const expected = { instance, tab: 'workflows' }
            if (!isCurrentView(expected)) return
            setWorkflowMessage('正在导入…')
            try {
              const text = await panelReadFileText(file)
              const parsed = JSON.parse(text)
              const source = parsed && typeof parsed === 'object' ? parsed : {}
              const workflow = source.workflow ?? source.graph ?? source.api ?? source
              const fallbackName = String(file.name || '导入的工作流').replace(/\.json$/i, '')
              const name = typeof source.name === 'string' && source.name.trim() !== '' ? source.name.trim() : fallbackName
              if (!isCurrentView(expected)) return
              await panelRequestJson('/comfyui/api/workflows/save', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  instance,
                  name,
                  description: typeof source.description === 'string' ? source.description : undefined,
                  tags: Array.isArray(source.tags) ? source.tags : undefined,
                  workflow,
                  ...(source.requireSkill === true ? { requireSkill: true } : {}),
                }),
              })
              if (!isCurrentView(expected)) return
              setWorkflowMessage(`已导入：${name}`)
              await loadWorkflows()
            } catch (error) {
              if (!isCurrentView(expected)) return
              setWorkflowMessage(`导入失败：${panelErrorMessage(error)}`)
            } finally {
              if (event && event.target) event.target.value = ''
            }
          }

          function exportWorkflow(workflow) {
            const id = workflow && (workflow.id || workflow.name)
            if (!id) {
              setWorkflowMessage('导出失败：工作流缺少 id')
              return
            }
            panelOpenUrl(`/comfyui/api/workflows/export?id=${encodeURIComponent(id)}`)
            setWorkflowMessage(`已打开导出：${id}`)
          }

          async function deleteWorkflow(workflow) {
            const id = workflow && workflow.id
            const expected = { instance, tab: 'workflows' }
            if (!isCurrentView(expected)) return
            if (!id) {
              setWorkflowMessage('删除失败：工作流缺少 id')
              return
            }
            setWorkflowMessage(`正在删除：${id}`)
            try {
              const data = await panelRequestJson('/comfyui/api/workflows/delete', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ id }),
              })
              if (!isCurrentView(expected)) return
              setWorkflowMessage(data && data.deleted === false ? `未找到工作流：${id}` : `已删除：${id}`)
              await loadWorkflows()
            } catch (error) {
              if (!isCurrentView(expected)) return
              setWorkflowMessage(`删除失败：${panelErrorMessage(error)}`)
            }
          }

          async function loadQueue() {
            const expected = { instance, tab: 'queue' }
            if (!isCurrentView(expected)) return
            try {
              const data = await panelRequestJson(panelWithInstance('/comfyui/api/queue', instance))
              if (!isCurrentView(expected)) return
              setQueue({
                running: panelList(data && data.running, 'running'),
                pending: panelList(data && data.pending, 'pending'),
                status: 'ready',
                error: '',
              })
            } catch (error) {
              if (!isCurrentView(expected)) return
              setQueue((previous) => ({ ...previous, status: 'error', error: panelErrorMessage(error) }))
            }
          }

          async function queueAction(payload) {
            const targetInstance = instance
            const expected = { instance: targetInstance, tab: 'queue' }
            if (!isCurrentView(expected)) return
            const actionId = (viewState.queueActionIds[targetInstance] || 0) + 1
            viewState.queueActionIds[targetInstance] = actionId
            const isLatest = () => viewState.queueActionIds[targetInstance] === actionId
            setQueueBusyByInstance((previous) => ({ ...previous, [targetInstance]: true }))
            try {
              await panelRequestJson('/comfyui/api/queue', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ ...payload, instance: targetInstance }),
              })
              await loadQueue()
            } catch (error) {
              if (!isLatest() || !isCurrentView(expected)) return
              setQueue((previous) => ({ ...previous, error: panelErrorMessage(error) }))
            } finally {
              if (!isLatest()) return
              setQueueBusyByInstance((previous) => {
                if (previous[targetInstance] !== true) return previous
                const next = { ...previous }
                delete next[targetInstance]
                return next
              })
            }
          }

          async function loadAssets() {
            const expected = { instance, tab: 'assets' }
            if (!isCurrentView(expected)) return
            setAssetStatus('loading')
            setAssetError('')
            try {
              const data = await panelRequestJson(panelWithInstance('/comfyui/api/assets?limit=40', instance))
              if (!isCurrentView(expected)) return
              setAssets(panelList(data, 'assets'))
              setAssetStatus('ready')
            } catch (error) {
              if (!isCurrentView(expected)) return
              setAssetStatus('error')
              setAssetError(panelErrorMessage(error))
            }
          }

          async function readSkill(workflowId) {
            const expected = { instance, tab: 'skills' }
            if (!isCurrentView(expected)) return
            setSelectedSkill(workflowId)
            setSkillMessage('')
            setSkillError('')
            try {
              const data = await panelRequestJson(`/comfyui/api/skills/read?workflowId=${encodeURIComponent(workflowId)}&path=SKILL.md`)
              if (!isCurrentView(expected)) return
              setSkillContent(data && typeof data.content === 'string' ? data.content : '')
            } catch (error) {
              if (!isCurrentView(expected)) return
              setSkillContent('')
              setSkillError(panelErrorMessage(error))
            }
          }

          async function loadSkills() {
            const expected = { instance, tab: 'skills' }
            if (!isCurrentView(expected)) return
            setSkillStatus('loading')
            setSkillError('')
            try {
              const data = await panelRequestJson('/comfyui/api/skills')
              if (!isCurrentView(expected)) return
              const list = panelList(data, 'skills')
              setSkillList(list)
              if (list.length > 0) await readSkill(list[0].workflowId)
              else {
                setSelectedSkill('')
                setSkillContent('')
              }
              if (!isCurrentView(expected)) return
              setSkillStatus('ready')
            } catch (error) {
              if (!isCurrentView(expected)) return
              setSkillStatus('error')
              setSkillError(panelErrorMessage(error))
            }
          }

          async function saveSkill() {
            if (!selectedSkill) {
              setSkillMessage('请先选择一个技能包')
              return
            }
            setSkillBusy(true)
            setSkillMessage('正在保存…')
            try {
              const data = await panelRequestJson('/comfyui/api/skills/write', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ workflowId: selectedSkill, path: 'SKILL.md', content: skillContent, append: false }),
              })
              setSkillMessage(data && data.bytes !== undefined ? `已保存（${data.bytes} 字节）` : '已保存')
            } catch (error) {
              setSkillMessage(`保存失败：${panelErrorMessage(error)}`)
            } finally {
              setSkillBusy(false)
            }
          }

          async function createSkill() {
            const suggested = selectedSkill || (skillList[0] && skillList[0].workflowId) || ''
            let workflowId = suggested
            if (typeof window !== 'undefined' && typeof window.prompt === 'function') {
              const answer = window.prompt('要创建技能包的工作流 ID：', suggested)
              if (answer === null) return
              workflowId = answer
            }
            workflowId = String(workflowId || '').trim()
            if (!workflowId) {
              setSkillMessage('创建失败：需要工作流 ID')
              return
            }
            setSkillBusy(true)
            setSkillMessage('正在创建…')
            try {
              await panelRequestJson('/comfyui/api/skills/write', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ workflowId, path: 'SKILL.md', content: `# ${workflowId}\n\n## 使用说明\n`, append: false }),
              })
              setSkillMessage(`已创建：${workflowId}`)
              await loadSkills()
            } catch (error) {
              setSkillMessage(`创建失败：${panelErrorMessage(error)}`)
            } finally {
              setSkillBusy(false)
            }
          }

          function openLightbox(index) {
            if (index >= 0 && index < assets.length) setLightboxIndex(index)
          }

          function closeLightbox() {
            setLightboxIndex(null)
          }

          function stepLightbox(delta) {
            setLightboxIndex((previous) => {
              if (previous === null || assets.length === 0) return previous
              const next = previous + delta
              if (next < 0 || next >= assets.length) return previous
              return next
            })
          }

          async function removeAsset(asset) {
            const expected = { instance, tab: 'assets' }
            if (!isCurrentView(expected)) return
            if (!asset || !asset.id) {
              setAssetError('删除失败：资产缺少 id')
              return
            }
            setAssets((previous) => previous.filter((item) => item !== asset))
            setLightboxIndex(null)
            setAssetError('')
            setAssetStatus('ready')
            try {
              await panelRequestJson('/comfyui/api/assets/delete', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ id: asset.id }),
              })
            } catch (error) {
              if (!isCurrentView(expected)) return
              setAssetError(`删除失败：${error instanceof Error ? error.message : String(error)}`)
              try {
                const refreshed = await panelRequestJson(panelWithInstance('/comfyui/api/assets?limit=40', instance))
                if (!isCurrentView(expected)) return
                setAssets(panelList(refreshed, 'assets'))
              } catch {}
            }
          }

          useEffect(() => {
            if (!open) return undefined
            void loadInstances()
            return undefined
          }, [open])

          useEffect(() => {
            if (!open || tab !== 'workflows') return undefined
            let disposed = false
            void loadWorkflows().then(() => { if (disposed) return })
            return () => { disposed = true }
          }, [open, tab, instance])

          useEffect(() => {
            if (!open || tab !== 'queue') return undefined
            let disposed = false
            let inFlight = false
            const refresh = async () => {
              if (disposed || inFlight) return
              inFlight = true
              try {
                await loadQueue()
              } finally {
                inFlight = false
              }
            }
            void refresh()
            const timer = setInterval(refresh, 2000)
            return () => {
              disposed = true
              clearInterval(timer)
            }
          }, [open, tab, instance])

          useEffect(() => {
            if (!open || tab !== 'assets') return undefined
            void loadAssets()
            return undefined
          }, [open, tab, instance])

          useEffect(() => {
            if (!open || tab !== 'skills') return undefined
            void loadSkills()
            return undefined
          }, [open, tab, instance])

          useEffect(() => {
            if (lightboxIndex === null) return undefined
            function onKeyDown(event) {
              if (!event) return
              if (event.key === 'Escape') closeLightbox()
              else if (event.key === 'ArrowLeft') stepLightbox(-1)
              else if (event.key === 'ArrowRight') stepLightbox(1)
            }
            if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
              window.addEventListener('keydown', onKeyDown)
              return () => window.removeEventListener('keydown', onKeyDown)
            }
            return undefined
          }, [lightboxIndex, assets.length])

          function statusLine(status, error, emptyText) {
            if (status === 'error') return h('div', { style: panelStyles.error }, `加载失败：${error}`)
            if (status === 'loading' || status === 'idle') return h('div', { style: panelStyles.status }, '加载中…')
            return h('div', { style: panelStyles.empty }, emptyText)
          }

          function renderWorkflowParameters(workflow, key) {
            const parameters = Array.isArray(workflow.parameters) ? workflow.parameters : []
            if (parameters.length === 0) return null
            const fields = parameters.slice(0, 16).map((parameter) => {
              const name = typeof parameter.name === 'string' ? parameter.name : ''
              if (name === '') return null
              const editKey = `${key}:${name}`
              const edited = panelHasOwn(workflowEdits, editKey)
              const rawValue = edited ? workflowEdits[editKey] : panelParameterDefault(parameter)
              const type = String(parameter.type).toLowerCase()
              let control
              if (Array.isArray(parameter.options) && parameter.options.length > 0) {
                control = h('select', {
                  style: panelStyles.parameterInput,
                  value: rawValue,
                  onChange: (event) => setWorkflowEdits((previous) => ({ ...previous, [editKey]: event.target.value })),
                }, ...parameter.options.map((option) => h('option', { key: String(option), value: option }, String(option))))
              } else if (type === 'boolean') {
                control = h('input', {
                  type: 'checkbox',
                  checked: rawValue === true,
                  onChange: (event) => setWorkflowEdits((previous) => ({ ...previous, [editKey]: event.target.checked })),
                })
              } else {
                control = h('input', {
                  type: type === 'number' ? 'number' : 'text',
                  style: panelStyles.parameterInput,
                  value: rawValue === undefined || rawValue === null ? '' : String(rawValue),
                  placeholder: parameter.random === true ? '随机' : '',
                  min: typeof parameter.min === 'number' ? parameter.min : undefined,
                  max: typeof parameter.max === 'number' ? parameter.max : undefined,
                  step: typeof parameter.step === 'number' ? parameter.step : undefined,
                  onChange: (event) => setWorkflowEdits((previous) => ({ ...previous, [editKey]: event.target.value })),
                })
              }
              return h('label', { key: editKey, style: panelStyles.parameterField, title: parameter.description || name },
                h('span', null, parameter.label || name),
                control,
              )
            }).filter(Boolean)
            if (fields.length === 0) return null
            return h('div', null,
              h('div', { style: panelStyles.parameterGrid }, ...fields),
              parameters.length > fields.length
                ? h('div', { style: panelStyles.meta }, `另有 ${parameters.length - fields.length} 个参数未显示，可用 Agent 工具传入。`)
                : null,
            )
          }

          function renderWorkflows() {
            const toolbar = h(
              'div',
              { style: panelStyles.toolbar },
              h('span', { style: panelStyles.toolbarText }, workflowMessage || `共 ${workflows.length} 个工作流`),
              h(
                'label',
                { style: { ...panelStyles.action, cursor: 'pointer' } },
                '导入 JSON',
                h('input', {
                  type: 'file',
                  accept: 'application/json,.json',
                  style: { display: 'none' },
                  onChange: importWorkflow,
                }),
              ),
            )
            if (workflowStatus !== 'ready') return h('div', null, toolbar, statusLine(workflowStatus, workflowError, '暂无工作流'))
            if (workflows.length === 0) return h('div', null, toolbar, h('div', { style: panelStyles.empty }, '工作流库为空'))
            return h(
              'div',
              null,
              toolbar,
              workflows.map((workflow, index) => {
                const key = workflow.id || workflow.name || `workflow-${index}`
                const message = runMessages[panelRunMessageKey(instance, key)] || ''
                const running = message === '运行中…'
                return h(
                  'div',
                  { key, style: panelStyles.card },
                  h('div', { style: panelStyles.row },
                    h('span', { style: panelStyles.name }, workflow.name || workflow.id || '未命名工作流'),
                    h('span', { style: panelStyles.meta }, workflow.format || 'canvas'),
                  ),
                  workflow.description ? h('div', { style: panelStyles.desc }, workflow.description) : null,
                  h('div', { style: panelStyles.meta }, `参数数 ${Array.isArray(workflow.parameters) ? workflow.parameters.length : 0} · 节点 ${workflow.nodeCount ?? '—'}`),
                  renderWorkflowParameters(workflow, key),
                  h('div', { style: panelStyles.actionsRow },
                    h('button', { type: 'button', style: panelStyles.actionPrimary, disabled: running, onClick: () => runWorkflow(workflow, key) }, running ? '运行中…' : '运行'),
                    h('button', { type: 'button', style: panelStyles.action, onClick: () => exportWorkflow(workflow) }, '导出'),
                    h('button', { type: 'button', style: panelStyles.action, onClick: () => deleteWorkflow(workflow) }, '删除'),
                  ),
                  message && message !== '运行中…' ? h('div', { style: message.startsWith('失败') ? panelStyles.rowError : panelStyles.rowMessage }, message) : null,
                )
              }),
            )
          }

          function renderQueue() {
            const running = Array.isArray(queue.running) ? queue.running : []
            const pending = Array.isArray(queue.pending) ? queue.pending : []
            const queueBusy = queueBusyByInstance[instance] === true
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
                const live = status === 'running' && item && item.progress ? item.progress : undefined
                const rawPercent = live && Number(live.percent)
                const progress = Number.isFinite(rawPercent) ? Math.max(0, Math.min(100, rawPercent)) : 0
                const progressText = status !== 'running'
                  ? '等待中'
                  : live
                    ? `${Math.round(progress)}%${live.value !== undefined && live.max !== undefined ? `（${live.value}/${live.max}）` : ''}`
                    : '等待进度…'
                return h(
                  'div',
                  { key: `${status}-${promptId}-${index}`, style: panelStyles.card },
                  h('div', { style: panelStyles.row },
                    h('span', { style: panelStyles.name }, promptId || '未知 promptId'),
                    h('span', { style: status === 'running' ? panelStyles.statusRunning : panelStyles.statusPending }, status === 'running' ? '运行中' : '等待中'),
                  ),
                  h('div', { style: panelStyles.meta }, [extras, progressText].filter(Boolean).join(' · ')),
                  h('div', { style: panelStyles.progressTrack },
                    h('div', { style: { ...panelStyles.progressFill, width: `${progress}%`, background: status === 'running' ? 'var(--dsw-alias-state-success-primary, #1a7f37)' : 'var(--dsw-alias-state-warning-primary, #9a6700)' } }),
                  ),
                  h('div', { style: { ...panelStyles.row, marginTop: '5px' } },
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
            return h(
              'div',
              null,
              assets.map((asset, index) => {
                const url = panelAssetUrl(asset)
                const image = panelIsImage(asset)
                const kind = asset && typeof asset.kind === 'string' ? asset.kind : ''
                const placeholder = kind === 'video' ? '视频' : kind === 'audio' ? '音频' : (kind || '文件')
                return h(
                  'div',
                  { key: asset.id || asset.filename || `asset-${index}`, style: panelStyles.assetRow },
                  image
                    ? h('img', { src: url, alt: asset.filename || '资产', loading: 'lazy', style: { ...panelStyles.thumb, cursor: 'pointer' }, onClick: () => openLightbox(index) })
                    : h('div', { style: { ...panelStyles.thumb, display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: '11px', cursor: 'pointer' }, onClick: () => panelOpenUrl(url) }, placeholder),
                  h('div', { style: panelStyles.assetInfo },
                    h('div', { style: panelStyles.name }, asset.filename || '未命名'),
                    h('div', { style: panelStyles.meta }, `${panelFormatBytes(asset.bytes)} · ${panelDimensions(asset)} · ${panelFormatTime(asset.createdAt)}`),
                  ),
                  h('button', { type: 'button', style: panelStyles.action, onClick: () => removeAsset(asset) }, '删除索引'),
                )
              }),
            )
          }

          function renderSkills() {
            if (skillStatus !== 'ready') return statusLine(skillStatus, skillError, '暂无技能包')
            const chips = skillList.map((skill) => {
              const workflowId = skill.workflowId || skill.id || ''
              return h(
                'button',
                {
                  key: workflowId,
                  type: 'button',
                  style: { ...panelStyles.skillChip, ...(selectedSkill === workflowId ? panelStyles.skillChipActive : {}) },
                  onClick: () => readSkill(workflowId),
                },
                workflowId || '未命名',
              )
            })
            return h(
              'div',
              null,
              h('div', { style: panelStyles.toolbar },
                h('span', { style: panelStyles.toolbarText }, `共 ${skillList.length} 个技能包`),
                h('button', { type: 'button', style: panelStyles.actionPrimary, disabled: skillBusy, onClick: createSkill }, '新建技能包'),
              ),
              skillList.length === 0
                ? h('div', { style: panelStyles.empty }, '暂无技能包')
                : h('div', null,
                  h('div', { style: panelStyles.skillList }, ...chips),
                  h('textarea', {
                    style: panelStyles.skillEditor,
                    value: skillContent,
                    disabled: skillBusy || !selectedSkill,
                    placeholder: selectedSkill ? 'SKILL.md 内容' : '请选择技能包',
                    onChange: (event) => setSkillContent(event.target.value),
                  }),
                  h('div', { style: panelStyles.actionsRow },
                    h('button', { type: 'button', style: panelStyles.actionPrimary, disabled: skillBusy || !selectedSkill, onClick: saveSkill }, skillBusy ? '处理中…' : '保存技能'),
                  ),
                ),
              skillMessage ? h('div', { style: panelStyles.rowMessage }, skillMessage) : null,
              skillError ? h('div', { style: panelStyles.rowError }, skillError) : null,
            )
          }

          function renderLightbox() {
            if (lightboxIndex === null || !assets[lightboxIndex]) return null
            const asset = assets[lightboxIndex]
            const url = panelAssetUrl(asset)
            return h(
              'div',
              { style: panelStyles.lightbox, role: 'dialog', 'aria-label': '资产预览', onClick: closeLightbox },
              h('div', { style: panelStyles.lightboxCard, onClick: (event) => event.stopPropagation() },
                h('div', { style: panelStyles.lightboxHeader },
                  h('span', { style: panelStyles.name }, asset.filename || '未命名'),
                  h('button', { type: 'button', style: panelStyles.close, 'aria-label': '关闭预览', onClick: closeLightbox }, '×'),
                ),
                asset.kind === 'video'
                  ? h('video', { src: url, controls: true, autoPlay: true, style: panelStyles.lightboxImage })
                  : asset.kind === 'audio'
                    ? h('audio', { src: url, controls: true, style: panelStyles.lightboxImage })
                    : panelIsImage(asset)
                      ? h('img', { src: url, alt: asset.filename || '资产预览', style: panelStyles.lightboxImage })
                      : h('a', { href: url, target: '_blank', rel: 'noreferrer', style: panelStyles.action }, '打开文件'),
                h('div', { style: panelStyles.meta }, `${panelDimensions(asset)} · ${panelFormatBytes(asset.bytes)} · ${panelFormatTime(asset.createdAt)}`),
                h('div', { style: panelStyles.lightboxActions },
                  h('button', { type: 'button', style: panelStyles.action, disabled: lightboxIndex <= 0, onClick: () => stepLightbox(-1) }, '上一张'),
                  h('button', { type: 'button', style: panelStyles.action, disabled: lightboxIndex >= assets.length - 1, onClick: () => stepLightbox(1) }, '下一张'),
                ),
              ),
            )
          }

          const body = tab === 'workflows' ? renderWorkflows() : tab === 'queue' ? renderQueue() : tab === 'assets' ? renderAssets() : renderSkills()
          const instanceChoices = instances.length > 0 ? instances : [{ id: 'default', name: '默认实例' }]
          return h(
            'div',
            { style: panelStyles.overlay },
            open
              ? h(
                  'div',
                  { style: panelStyles.panel, role: 'dialog', 'aria-label': 'ComfyUI 工作台' },
                  h('div', { style: panelStyles.header },
                    h('div', { style: panelStyles.headerMeta },
                      h('span', { style: panelStyles.title }, 'ComfyUI 工作台'),
                      h('select', {
                        style: panelStyles.instanceSelect,
                        value: instance,
                        'aria-label': 'ComfyUI 实例',
                        onChange: (event) => {
                          const nextInstance = event.target.value
                          viewState.instance = nextInstance
                          setInstance(nextInstance)
                          setQueue({ running: [], pending: [], status: 'idle', error: '' })
                          setWorkflowMessage('')
                          setLightboxIndex(null)
                        },
                      }, ...instanceChoices.map((item) => h('option', {
                        key: item.id || item.name,
                        value: item.id || 'default',
                      }, `${item.name || item.id || 'default'}${item.remote ? '（远程）' : ''}`))),
                    ),
                    h('button', { type: 'button', style: panelStyles.close, 'aria-label': '关闭工作台', onClick: () => {
                      viewState.open = false
                      setOpen(false)
                    } }, '×'),
                  ),
                  h('div', { style: panelStyles.tabs },
                    ...[['workflows', '工作流'], ['queue', '队列'], ['assets', '资产'], ['skills', '技能']].map(([id, label]) =>
                      h('button', {
                        key: id,
                        type: 'button',
                        style: { ...panelStyles.tab, ...(tab === id ? panelStyles.tabActive : {}) },
                        onClick: () => {
                          viewState.tab = id
                          setTab(id)
                        },
                      }, label),
                    ),
                  ),
                  h('div', { style: panelStyles.body }, body),
                  renderLightbox(),
                )
              : null,
            h('button', {
              type: 'button',
              style: panelStyles.fab,
              title: 'ComfyUI 工作台',
              'aria-label': '打开 ComfyUI 工作台',
              onClick: () => {
                viewState.open = !open
                setOpen((value) => !value)
              },
            }, 'ComfyUI'),
          )
        }
      }

      return createPanel
    }

    /**
     * 客户端入口模块。
     *
     * 组合设置页与工作台面板，并注册到 Cordis slots。
     */
    function createClientModule() {
      const createSettingsPage = createSettingsModule({ React, h, NS })
      const createPanel = createPanelModule({ React, h })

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
    }

    return createClientModule()
  },
})
