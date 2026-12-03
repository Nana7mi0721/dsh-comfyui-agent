import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import vm from 'node:vm'

const clientPath = fileURLToPath(new URL('../lib/client.js', import.meta.url))

/**
 * 载入 client bundle；返回入口和一个小型 React 桩。
 * @param {(url: string, options?: any) => Promise<any>} [fetchImpl] - fetch 桩。
 * @param {{console?: any, window?: any}} [environment] - 可选的沙箱环境覆盖。
 * @returns {{entry: any, createReact: Function, window: any}} 入口、React 桩工厂与 window 对象。
 */
function loadClient(fetchImpl, environment = {}) {
  const loads = []
  const window = {
    __ModuleLoader__: {
      load(entry) {
        loads.push(entry)
      },
    },
    ...(environment.window || {}),
  }
  const sandbox = {
    window,
    console: environment.console || console,
    fetch: (...args) => (fetchImpl ?? globalThis.fetch)(...args),
    setInterval,
    clearInterval,
    setTimeout,
    clearTimeout,
  }
  vm.runInNewContext(readFileSync(clientPath, 'utf8'), sandbox, { filename: 'lib/client.js' })
  return { entry: loads[0], createReact: createReactStub, window }
}

/**
 * 最小 React 桩：首状态（面板 open）设为 true，并记录 effect 供测试手动执行。
 * @returns {any} 渲染工具。
 */
function createReactStub() {
  const states = []
  const effects = []
  let cursor = 0
  const React = {
    createElement(type, props, ...children) {
      return { type, props: props || {}, children }
    },
    useState(initial) {
      const index = cursor
      cursor += 1
      if (!(index in states)) states[index] = index === 0 ? true : (typeof initial === 'function' ? initial() : initial)
      const setter = (next) => {
        states[index] = typeof next === 'function' ? next(states[index]) : next
      }
      return [states[index], setter]
    },
    useEffect(effect) {
      effects.push(effect)
    },
  }
  return {
    React,
    render(component) {
      cursor = 0
      effects.length = 0
      return component()
    },
    runEffects() {
      return effects.map((effect) => effect())
    },
  }
}

/**
 * 简单提取 React 元素树里的文本，供空状态断言。
 * @param {any} node - 元素/数组/字符串。
 * @returns {string} 拼接文本。
 */
function textOf(node) {
  if (node === null || node === undefined) return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map((child) => textOf(child)).join('')
  return textOf(node.children)
}

/**
 * 在 React 元素树里查找满足条件的节点。
 * @param {any} node - 元素树。
 * @param {(node: any) => boolean} predicate - 条件。
 * @returns {any[]} 匹配节点。
 */
function findNodes(node, predicate) {
  const found = []
  if (node === null || node === undefined) return found
  if (Array.isArray(node)) {
    for (const child of node) found.push(...findNodes(child, predicate))
    return found
  }
  if (typeof node !== 'object') return found
  if (predicate(node)) found.push(node)
  found.push(...findNodes(node.children, predicate))
  return found
}

/** @param {number} ms - 毫秒。 @returns {Promise<void>} 等待。 */
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

test('apply 同时注册 settings.section 与 shell.overlay 工作台面板', () => {
  const { entry, createReact } = loadClient()
  const module = entry.factory(() => createReact().React)
  const injected = []
  const registrations = []
  const ctx = {
    slots: {
      inject(name, callback) {
        injected.push(name)
        return callback()
      },
      register(config, component) {
        registrations.push({ config, component })
        return () => {}
      },
    },
    remote: { settings: {} },
  }
  module.apply(ctx)
  assert.deepEqual(injected, ['settings.section', 'shell.overlay'])
  assert.equal(registrations.length, 2)
  const panelRegistration = registrations.find((item) => item.config.name === 'shell.overlay')
  assert.ok(panelRegistration)
  assert.equal(panelRegistration.config.id, 'comfyui-panel')
  assert.equal(typeof panelRegistration.component, 'function')
  assert.notEqual(panelRegistration.component, registrations[0].component)
})

test('工作台面板空数据渲染不抛错，并呈现四个 tab 与空状态', async () => {
  const calls = []
  const fetchImpl = async (url) => {
    calls.push(String(url))
    return {
      ok: true,
      status: 200,
      async json() {
        return {}
      },
    }
  }
  const { entry, createReact } = loadClient(fetchImpl)
  const react = createReact()
  const module = entry.factory(() => react.React)
  let panel
  module.apply({
    slots: {
      inject(_name, callback) {
        return callback()
      },
      register(config, component) {
        if (config.name === 'shell.overlay') panel = component
      },
    },
    remote: { settings: {} },
  })
  assert.equal(typeof panel, 'function')
  const first = react.render(panel)
  assert.equal(first.type, 'div')
  react.runEffects()
  await sleep(10)
  const second = react.render(panel)
  const text = textOf(second)
  assert.match(text, /工作流/)
  assert.match(text, /队列/)
  assert.match(text, /资产/)
  assert.match(text, /技能/)
  assert.match(text, /工作流库为空/)
  assert.ok(calls.some((url) => url.includes('/comfyui/api/workflows')))
})

test('面板入口是右下角固定按钮，点击切换展开状态', () => {
  const { entry, createReact } = loadClient()
  const react = createReact()
  const module = entry.factory(() => react.React)
  module.apply({
    slots: {
      inject(_name, callback) {
        return callback()
      },
      register(_config, component) {
        if (_config.name === 'shell.overlay') {
          const tree = component()
          assert.equal(tree.type, 'div')
          const button = tree.children[tree.children.length - 1]
          assert.equal(button.type, 'button')
          assert.equal(button.props.title, 'ComfyUI 工作台')
          assert.equal(button.props.style.position, 'fixed')
          assert.equal(button.props.style.pointerEvents, 'auto')
        }
      },
    },
    remote: { settings: {} },
  })
})

/**
 * 在元素树里按按钮文本查找按钮。
 * @param {any} tree - 元素树。
 * @param {string} text - 按钮文本。
 * @returns {any|undefined} 按钮节点。
 */
function buttonByText(tree, text) {
  return findNodes(tree, (node) => node.type === 'button' && textOf(node.children) === text)[0]
}

test('工作流 tab 提供导入、导出、删除入口并调用对应 API', async () => {
  const calls = []
  const openCalls = []
  const fetchImpl = async (url, options = {}) => {
    calls.push({ url: String(url), method: options.method || 'GET', body: options.body })
    if (String(url).includes('/comfyui/api/workflows/save')) {
      return { ok: true, status: 200, async json() { return { id: 'imported' } } }
    }
    if (String(url).includes('/comfyui/api/workflows/delete')) {
      return { ok: true, status: 200, async json() { return { deleted: true } } }
    }
    return { ok: true, status: 200, async json() { return { workflows: [{ id: 'wf-1', name: 'Demo', parameters: [], nodeCount: 3 }], canvas: [] } } }
  }
  const { entry, createReact } = loadClient(fetchImpl, { window: { open: (...args) => openCalls.push(args) } })
  const react = createReact()
  const module = entry.factory(() => react.React)
  let panel
  module.apply({
    slots: {
      inject(_name, callback) { return callback() },
      register(config, component) { if (config.name === 'shell.overlay') panel = component },
    },
    remote: { settings: {} },
  })
  react.render(panel)
  react.runEffects()
  await sleep(10)
  let tree = react.render(panel)
  const exportButton = buttonByText(tree, '导出')
  assert.ok(exportButton, '应存在导出按钮')
  exportButton.props.onClick()
  assert.ok(openCalls.some((args) => String(args[0]).includes('/comfyui/api/workflows/export?id=wf-1')))

  const fileInput = findNodes(tree, (node) => node.type === 'input' && node.props.type === 'file')[0]
  assert.ok(fileInput, '应存在导入文件输入')
  await fileInput.props.onChange({
    target: {
      files: [{ name: 'demo.json', text: async () => JSON.stringify({ name: 'Imported', nodes: [] }) }],
      value: 'demo.json',
    },
  })
  await sleep(15)
  const saveCall = calls.find((item) => item.url.includes('/comfyui/api/workflows/save'))
  assert.ok(saveCall, '导入应调用 save API')
  assert.equal(saveCall.method, 'POST')
  assert.equal(JSON.parse(saveCall.body).name, 'Imported')

  const exportTree = react.render(panel)
  const exportFileInput = findNodes(exportTree, (node) => node.type === 'input' && node.props.type === 'file')[0]
  const exportedGraph = { nodes: [{ id: 1, type: 'KSampler' }], links: [] }
  await exportFileInput.props.onChange({
    target: {
      files: [{
        name: 'exported.json',
        text: async () => JSON.stringify({
          name: 'Exported',
          graph: exportedGraph,
          api: { 1: { class_type: 'KSampler', inputs: { seed: 1 } } },
        }),
      }],
      value: 'exported.json',
    },
  })
  await sleep(15)
  const saveCalls = calls.filter((item) => item.url.includes('/comfyui/api/workflows/save'))
  const exportSave = saveCalls[saveCalls.length - 1]
  assert.equal(JSON.parse(exportSave.body).name, 'Exported')
  assert.deepEqual(JSON.parse(exportSave.body).workflow, exportedGraph)

  tree = react.render(panel)
  const deleteButton = buttonByText(tree, '删除')
  assert.ok(deleteButton, '应存在删除按钮')
  await deleteButton.props.onClick()
  assert.ok(calls.some((item) => item.url.includes('/comfyui/api/workflows/delete')))
})

test('工作台支持实例切换与动态参数表单', async () => {
  const calls = []
  const fetchImpl = async (url, options = {}) => {
    calls.push({ url: String(url), method: options.method || 'GET', body: options.body })
    if (String(url).includes('/comfyui/api/status')) {
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            instances: [
              { id: 'default', name: '本机', remote: false },
              { id: 'remote-1', name: '远程一', remote: true },
            ],
          }
        },
      }
    }
    if (String(url).includes('/comfyui/api/run')) {
      return { ok: true, status: 200, async json() { return { promptId: 'p-run' } } }
    }
    return {
      ok: true,
      status: 200,
      async json() {
        return {
          workflows: [{
            id: 'wf-param',
            name: '参数流',
            parameters: [
              { name: 'steps', type: 'number', default: 20, min: 1, max: 50 },
              { name: 'prompt', type: 'string', default: 'a cat' },
              { name: 'seed', type: 'number', default: 7, random: true },
            ],
            nodeCount: 2,
          }],
        }
      },
    }
  }
  const { entry, createReact } = loadClient(fetchImpl)
  const react = createReact()
  const module = entry.factory(() => react.React)
  let panel
  module.apply({
    slots: {
      inject(_name, callback) { return callback() },
      register(config, component) { if (config.name === 'shell.overlay') panel = component },
    },
    remote: { settings: {} },
  })
  react.render(panel)
  react.runEffects()
  await sleep(15)
  let tree = react.render(panel)
  const instanceSelect = findNodes(tree, (node) => node.type === 'select' && node.props['aria-label'] === 'ComfyUI 实例')[0]
  assert.ok(instanceSelect, '应存在实例选择器')
  assert.equal(findNodes(tree, (node) => node.type === 'option').length, 2)

  const stepsInput = findNodes(tree, (node) => node.type === 'input' && node.props.type === 'number' && node.props.min === 1)[0]
  assert.ok(stepsInput, '应渲染数字参数')
  stepsInput.props.onChange({ target: { value: '30' } })
  instanceSelect.props.onChange({ target: { value: 'remote-1' } })
  react.render(panel)
  react.runEffects()
  await sleep(15)
  tree = react.render(panel)
  const runButton = buttonByText(tree, '运行')
  assert.ok(runButton)
  await runButton.props.onClick()
  await sleep(10)
  const runCall = calls.find((item) => item.url.includes('/comfyui/api/run'))
  assert.ok(runCall)
  const body = JSON.parse(runCall.body)
  assert.equal(body.instance, 'remote-1')
  assert.deepEqual(body.parameters, { steps: 30 })
  assert.ok(calls.some((item) => item.url.includes('/comfyui/api/workflows') && item.url.includes('instance=remote-1')))
})

test('切换实例后，旧实例运行中与运行结果都不显示在新实例', async () => {
  const pendingRuns = []
  const response = (value) => ({
    ok: true,
    status: 200,
    async json() { return value },
  })
  const fetchImpl = async (url, options = {}) => {
    const text = String(url)
    if (text.includes('/comfyui/api/status')) {
      return response({
        instances: [
          { id: 'default', name: '本机', remote: false },
          { id: 'remote-1', name: '远程一', remote: true },
        ],
      })
    }
    if (text.includes('/comfyui/api/run')) {
      const body = JSON.parse(options.body)
      return new Promise((resolve) => {
        pendingRuns.push({
          instance: body.instance,
          resolve: () => resolve(response({ promptId: `p-${body.instance}` })),
        })
      })
    }
    if (text.includes('/comfyui/api/workflows')) {
      return response({
        workflows: [{ id: 'wf-shared', name: '共享工作流', parameters: [], nodeCount: 1 }],
      })
    }
    return response({})
  }

  const { entry, createReact } = loadClient(fetchImpl)
  const react = createReact()
  const module = entry.factory(() => react.React)
  let panel
  module.apply({
    slots: {
      inject(_name, callback) { return callback() },
      register(config, component) { if (config.name === 'shell.overlay') panel = component },
    },
    remote: { settings: {} },
  })

  react.render(panel)
  react.runEffects()
  await sleep(10)
  let tree = react.render(panel)
  const runButton = buttonByText(tree, '运行')
  assert.ok(runButton)
  const running = runButton.props.onClick()
  tree = react.render(panel)
  assert.match(textOf(tree), /运行中…/)

  const instanceSelect = findNodes(tree, (node) => node.type === 'select' && node.props['aria-label'] === 'ComfyUI 实例')[0]
  assert.ok(instanceSelect)
  instanceSelect.props.onChange({ target: { value: 'remote-1' } })
  react.render(panel)
  react.runEffects()
  await sleep(10)
  tree = react.render(panel)
  assert.ok(buttonByText(tree, '运行'), '新实例不应沿用旧实例的运行中状态')
  assert.doesNotMatch(textOf(tree), /运行中…/)

  assert.equal(pendingRuns.length, 1)
  assert.equal(pendingRuns[0].instance, 'default')
  pendingRuns[0].resolve()
  await running
  await sleep(10)
  tree = react.render(panel)
  assert.doesNotMatch(textOf(tree), /p-default/)
  assert.ok(buttonByText(tree, '运行'))

  const remoteSelect = findNodes(tree, (node) => node.type === 'select' && node.props['aria-label'] === 'ComfyUI 实例')[0]
  remoteSelect.props.onChange({ target: { value: 'default' } })
  react.render(panel)
  react.runEffects()
  await sleep(10)
  tree = react.render(panel)
  assert.match(textOf(tree), /p-default/)
})

test('切换实例后，旧实例工作流导入/删除提示不显示在新实例', async () => {
  let resolveRead
  let resolveDelete
  const calls = []
  const response = (value) => ({
    ok: true,
    status: 200,
    async json() { return value },
  })
  const fetchImpl = async (url, options = {}) => {
    const text = String(url)
    calls.push({ url: text, method: options.method || 'GET' })
    if (text.includes('/comfyui/api/status')) {
      return response({
        instances: [
          { id: 'default', name: '本机', remote: false },
          { id: 'remote-1', name: '远程一', remote: true },
        ],
      })
    }
    if (text.includes('/comfyui/api/workflows/save')) return response({ id: 'imported' })
    if (text.includes('/comfyui/api/workflows/delete')) {
      return new Promise((resolve) => {
        resolveDelete = () => resolve(response({ deleted: true }))
      })
    }
    if (text.includes('/comfyui/api/workflows')) {
      return response({
        workflows: [{ id: 'wf-1', name: 'Demo', parameters: [], nodeCount: 1 }],
      })
    }
    return response({})
  }

  const { entry, createReact } = loadClient(fetchImpl)
  const react = createReact()
  const module = entry.factory(() => react.React)
  let panel
  module.apply({
    slots: {
      inject(_name, callback) { return callback() },
      register(config, component) { if (config.name === 'shell.overlay') panel = component },
    },
    remote: { settings: {} },
  })

  react.render(panel)
  react.runEffects()
  await sleep(10)
  let tree = react.render(panel)
  const fileInput = findNodes(tree, (node) => node.type === 'input' && node.props.type === 'file')[0]
  assert.ok(fileInput)
  const importing = fileInput.props.onChange({
    target: {
      files: [{
        name: 'demo.json',
        text: () => new Promise((resolve) => {
          resolveRead = () => resolve(JSON.stringify({ name: 'Imported', nodes: [] }))
        }),
      }],
      value: 'demo.json',
    },
  })
  tree = react.render(panel)
  assert.match(textOf(tree), /正在导入/)

  let instanceSelect = findNodes(tree, (node) => node.type === 'select' && node.props['aria-label'] === 'ComfyUI 实例')[0]
  instanceSelect.props.onChange({ target: { value: 'remote-1' } })
  tree = react.render(panel)
  assert.doesNotMatch(textOf(tree), /正在导入/)
  react.runEffects()
  await sleep(10)

  assert.ok(resolveRead)
  resolveRead()
  await importing
  await sleep(10)
  tree = react.render(panel)
  assert.doesNotMatch(textOf(tree), /已导入/)
  assert.equal(calls.some((call) => call.url.includes('/comfyui/api/workflows/save')), false)

  instanceSelect = findNodes(tree, (node) => node.type === 'select' && node.props['aria-label'] === 'ComfyUI 实例')[0]
  instanceSelect.props.onChange({ target: { value: 'default' } })
  react.render(panel)
  react.runEffects()
  await sleep(10)
  tree = react.render(panel)
  const deleteButton = buttonByText(tree, '删除')
  assert.ok(deleteButton)
  const deleting = deleteButton.props.onClick()
  tree = react.render(panel)
  assert.match(textOf(tree), /正在删除/)

  instanceSelect = findNodes(tree, (node) => node.type === 'select' && node.props['aria-label'] === 'ComfyUI 实例')[0]
  instanceSelect.props.onChange({ target: { value: 'remote-1' } })
  tree = react.render(panel)
  assert.doesNotMatch(textOf(tree), /正在删除/)
  react.runEffects()
  await sleep(10)

  assert.ok(resolveDelete)
  resolveDelete()
  await deleting
  await sleep(10)
  tree = react.render(panel)
  assert.doesNotMatch(textOf(tree), /已删除/)
})

test('切换实例后，旧实例的慢响应不能覆盖新实例工作流', async () => {
  const pending = new Map()
  const calls = []
  const response = (value) => ({
    ok: true,
    status: 200,
    async json() { return value },
  })
  const fetchImpl = async (url) => {
    const text = String(url)
    if (text.includes('/comfyui/api/status')) {
      return response({
        instances: [
          { id: 'default', name: '本机', remote: false },
          { id: 'remote-1', name: '远程一', remote: true },
        ],
      })
    }
    if (text.includes('/comfyui/api/workflows')) {
      const instance = new URLSearchParams(text.split('?')[1] || '').get('instance') || 'default'
      calls.push({ instance, url: text })
      return new Promise((resolve) => {
        pending.set(instance, (workflows) => resolve(response({ workflows })))
      })
    }
    return response({})
  }

  const { entry, createReact } = loadClient(fetchImpl)
  const react = createReact()
  const module = entry.factory(() => react.React)
  let panel
  module.apply({
    slots: {
      inject(_name, callback) { return callback() },
      register(config, component) { if (config.name === 'shell.overlay') panel = component },
    },
    remote: { settings: {} },
  })

  react.render(panel)
  react.runEffects()
  await sleep(10)
  let tree = react.render(panel)
  const instanceSelect = findNodes(tree, (node) => node.type === 'select' && node.props['aria-label'] === 'ComfyUI 实例')[0]
  assert.ok(instanceSelect)
  instanceSelect.props.onChange({ target: { value: 'remote-1' } })
  react.render(panel)
  react.runEffects()
  await sleep(10)

  assert.ok(pending.has('remote-1'), '切换实例后应请求远程实例')
  pending.get('remote-1')([{ id: 'remote-wf', name: '远程工作流', parameters: [] }])
  await sleep(10)
  tree = react.render(panel)
  assert.match(textOf(tree), /远程工作流/)

  assert.ok(pending.has('default'), '旧实例请求应仍在进行')
  pending.get('default')([{ id: 'default-wf', name: '默认工作流', parameters: [] }])
  await sleep(10)
  tree = react.render(panel)
  assert.match(textOf(tree), /远程工作流/)
  assert.doesNotMatch(textOf(tree), /默认工作流/)
  assert.ok(calls.some((item) => item.instance === 'remote-1'))
})

test('队列卡片展示 WebSocket 进度而不是固定百分比', async () => {
  const fetchImpl = async (url) => {
    if (String(url).includes('/comfyui/api/queue')) {
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            running: [{ promptId: 'p-live', status: 'running', progress: { percent: 42, value: 8, max: 20 } }],
            pending: [],
          }
        },
      }
    }
    return { ok: true, status: 200, async json() { return { workflows: [], instances: [] } } }
  }
  const { entry, createReact } = loadClient(fetchImpl)
  const react = createReact()
  const module = entry.factory(() => react.React)
  let panel
  module.apply({
    slots: {
      inject(_name, callback) { return callback() },
      register(config, component) { if (config.name === 'shell.overlay') panel = component },
    },
    remote: { settings: {} },
  })
  react.render(panel)
  react.runEffects()
  await sleep(10)
  let tree = react.render(panel)
  const queueTab = buttonByText(tree, '队列')
  queueTab.props.onClick()
  react.render(panel)
  const cleanup = react.runEffects()
  await sleep(15)
  tree = react.render(panel)
  const text = textOf(tree)
  assert.match(text, /42%/)
  assert.doesNotMatch(text, /55%/)
  for (const fn of cleanup) if (typeof fn === 'function') fn()
})

test('切换实例后，旧实例队列操作的忙碌与错误不串到新实例', async () => {
  let rejectAction
  const response = (value) => ({
    ok: true,
    status: 200,
    async json() { return value },
  })
  const fetchImpl = async (url, options = {}) => {
    const text = String(url)
    if (text.includes('/comfyui/api/status')) {
      return response({
        instances: [
          { id: 'default', name: '本机', remote: false },
          { id: 'remote-1', name: '远程一', remote: true },
        ],
      })
    }
    if (text.includes('/comfyui/api/queue')) {
      if (String(options.method || 'GET').toUpperCase() === 'POST') {
        return new Promise((_resolve, reject) => {
          rejectAction = () => reject(new Error('旧队列操作失败'))
        })
      }
      const instance = new URLSearchParams(text.split('?')[1] || '').get('instance') || 'default'
      return response(instance === 'default'
        ? { running: [{ promptId: 'old-prompt', status: 'running' }], pending: [] }
        : { running: [], pending: [] })
    }
    if (text.includes('/comfyui/api/workflows')) return response({ workflows: [] })
    return response({})
  }

  const { entry, createReact } = loadClient(fetchImpl)
  const react = createReact()
  const module = entry.factory(() => react.React)
  let panel
  module.apply({
    slots: {
      inject(_name, callback) { return callback() },
      register(config, component) { if (config.name === 'shell.overlay') panel = component },
    },
    remote: { settings: {} },
  })

  react.render(panel)
  react.runEffects()
  await sleep(10)
  let tree = react.render(panel)
  const queueTab = buttonByText(tree, '队列')
  assert.ok(queueTab)
  queueTab.props.onClick()
  react.render(panel)
  const cleanups = react.runEffects()
  await sleep(15)
  tree = react.render(panel)
  assert.match(textOf(tree), /old-prompt/)
  const clearButton = buttonByText(tree, '清空')
  assert.ok(clearButton)
  assert.equal(clearButton.props.disabled, false)

  const acting = clearButton.props.onClick()
  tree = react.render(panel)
  assert.equal(buttonByText(tree, '清空').props.disabled, true)

  const instanceSelect = findNodes(tree, (node) => node.type === 'select' && node.props['aria-label'] === 'ComfyUI 实例')[0]
  assert.ok(instanceSelect)
  instanceSelect.props.onChange({ target: { value: 'remote-1' } })
  tree = react.render(panel)
  assert.equal(buttonByText(tree, '清空').props.disabled, false, '新实例不应沿用旧实例的忙碌状态')
  assert.doesNotMatch(textOf(tree), /old-prompt/)
  cleanups.push(...react.runEffects())
  await sleep(15)

  assert.ok(rejectAction, '队列操作请求应已发出')
  rejectAction()
  await acting
  await sleep(10)
  tree = react.render(panel)
  assert.doesNotMatch(textOf(tree), /旧队列操作失败/)
  assert.equal(buttonByText(tree, '清空').props.disabled, false)

  for (const fn of cleanups) if (typeof fn === 'function') fn()
})

test('资产 tab 点击缩略图打开 Lightbox，支持关闭与上一张/下一张', async () => {
  const fetchImpl = async (url) => {
    if (String(url).includes('/comfyui/api/assets')) {
      return {
        ok: true,
        status: 200,
        async json() {
          return [{ id: 'a1', instance: 'remote-1', filename: 'a.png', kind: 'image', width: 800, height: 600, bytes: 1234, createdAt: '2026-01-01T00:00:00.000Z' }]
        },
      }
    }
    if (String(url).includes('/comfyui/api/queue')) return { ok: true, status: 200, async json() { return { running: [], pending: [] } } }
    return { ok: true, status: 200, async json() { return { workflows: [] } } }
  }
  const { entry, createReact } = loadClient(fetchImpl)
  const react = createReact()
  const module = entry.factory(() => react.React)
  let panel
  module.apply({
    slots: {
      inject(_name, callback) { return callback() },
      register(config, component) { if (config.name === 'shell.overlay') panel = component },
    },
    remote: { settings: {} },
  })
  react.render(panel)
  react.runEffects()
  await sleep(10)
  let tree = react.render(panel)
  const assetsTab = buttonByText(tree, '资产')
  assert.ok(assetsTab)
  assetsTab.props.onClick()
  react.render(panel)
  react.runEffects()
  await sleep(10)
  tree = react.render(panel)
  const thumb = findNodes(tree, (node) => node.type === 'img' && String(node.props.src || '').includes('/comfyui/media'))[0]
  assert.ok(thumb, '应渲染资产缩略图')
  assert.match(thumb.props.src, /instance=remote-1/)
  thumb.props.onClick()
  tree = react.render(panel)
  const dialog = findNodes(tree, (node) => node.props && node.props.role === 'dialog' && node.props['aria-label'] === '资产预览')[0]
  assert.ok(dialog, '点击缩略图应打开 Lightbox')
  assert.match(textOf(dialog), /a\.png/)
  assert.match(textOf(dialog), /800 × 600/)
  const closeButton = findNodes(dialog, (node) => node.type === 'button' && node.props['aria-label'] === '关闭预览')[0]
  assert.ok(closeButton)
  closeButton.props.onClick()
  tree = react.render(panel)
  assert.equal(findNodes(tree, (node) => node.props && node.props['aria-label'] === '资产预览').length, 0)
  const removeButton = buttonByText(tree, '删除索引')
  assert.ok(removeButton, '应存在删除索引按钮')
  removeButton.props.onClick()
  tree = react.render(panel)
  assert.equal(findNodes(tree, (node) => node.type === 'img' && String(node.props.src || '').includes('/comfyui/media')).length, 0)
})

test('资产删除失败后切换实例，旧实例错误与刷新不覆盖新实例资产', async () => {
  let rejectDelete
  const assetRequests = []
  const response = (value) => ({
    ok: true,
    status: 200,
    async json() { return value },
  })
  const fetchImpl = async (url) => {
    const text = String(url)
    if (text.includes('/comfyui/api/status')) {
      return response({
        instances: [
          { id: 'default', name: '本机', remote: false },
          { id: 'remote-1', name: '远程一', remote: true },
        ],
      })
    }
    if (text.includes('/comfyui/api/assets/delete')) {
      return new Promise((_resolve, reject) => {
        rejectDelete = () => reject(new Error('删除请求失败'))
      })
    }
    if (text.includes('/comfyui/api/assets')) {
      const instance = new URLSearchParams(text.split('?')[1] || '').get('instance') || 'default'
      assetRequests.push(instance)
      return response([{
        id: `${instance}-asset`,
        instance,
        filename: `${instance}.png`,
        kind: 'image',
        width: 640,
        height: 480,
        bytes: 1024,
        createdAt: '2026-01-01T00:00:00.000Z',
      }])
    }
    if (text.includes('/comfyui/api/queue')) return response({ running: [], pending: [] })
    return response({ workflows: [] })
  }

  const { entry, createReact } = loadClient(fetchImpl)
  const react = createReact()
  const module = entry.factory(() => react.React)
  let panel
  module.apply({
    slots: {
      inject(_name, callback) { return callback() },
      register(config, component) { if (config.name === 'shell.overlay') panel = component },
    },
    remote: { settings: {} },
  })

  react.render(panel)
  react.runEffects()
  await sleep(10)
  let tree = react.render(panel)
  const assetsTab = buttonByText(tree, '资产')
  assert.ok(assetsTab)
  assetsTab.props.onClick()
  react.render(panel)
  react.runEffects()
  await sleep(10)

  tree = react.render(panel)
  const removeButton = buttonByText(tree, '删除索引')
  assert.ok(removeButton)
  const deleting = removeButton.props.onClick()
  tree = react.render(panel)
  const instanceSelect = findNodes(tree, (node) => node.type === 'select' && node.props['aria-label'] === 'ComfyUI 实例')[0]
  assert.ok(instanceSelect)
  instanceSelect.props.onChange({ target: { value: 'remote-1' } })
  react.render(panel)
  react.runEffects()
  await sleep(10)

  assert.ok(rejectDelete, '删除请求应已发出')
  rejectDelete()
  await deleting
  await sleep(10)
  tree = react.render(panel)
  const text = textOf(tree)
  assert.match(text, /remote-1\.png/)
  assert.doesNotMatch(text, /default\.png/)
  assert.doesNotMatch(text, /删除失败/)
  assert.equal(assetRequests.filter((item) => item === 'default').length, 1)
})

test('技能 tab 加载 SKILL.md 并保存 append=false', async () => {
  const calls = []
  const fetchImpl = async (url, options = {}) => {
    calls.push({ url: String(url), method: options.method || 'GET', body: options.body })
    if (String(url).includes('/comfyui/api/skills/read')) return { ok: true, status: 200, async json() { return { path: 'SKILL.md', content: '# Hello' } } }
    if (String(url).includes('/comfyui/api/skills/write')) return { ok: true, status: 200, async json() { return { path: 'SKILL.md', bytes: 7 } } }
    if (String(url).includes('/comfyui/api/skills')) return { ok: true, status: 200, async json() { return [{ workflowId: 'wf-1', name: 'Demo Skill' }] } }
    if (String(url).includes('/comfyui/api/queue')) return { ok: true, status: 200, async json() { return { running: [], pending: [] } } }
    return { ok: true, status: 200, async json() { return { workflows: [] } } }
  }
  const { entry, createReact } = loadClient(fetchImpl)
  const react = createReact()
  const module = entry.factory(() => react.React)
  let panel
  module.apply({
    slots: {
      inject(_name, callback) { return callback() },
      register(config, component) { if (config.name === 'shell.overlay') panel = component },
    },
    remote: { settings: {} },
  })
  react.render(panel)
  react.runEffects()
  await sleep(10)
  let tree = react.render(panel)
  const skillsTab = buttonByText(tree, '技能')
  assert.ok(skillsTab)
  skillsTab.props.onClick()
  react.render(panel)
  react.runEffects()
  await sleep(10)
  tree = react.render(panel)
  const editor = findNodes(tree, (node) => node.type === 'textarea')[0]
  assert.ok(editor, '技能 tab 应显示编辑框')
  assert.equal(editor.props.value, '# Hello')
  const saveButton = buttonByText(tree, '保存技能')
  assert.ok(saveButton)
  await saveButton.props.onClick()
  const writeCall = calls.find((item) => item.url.includes('/comfyui/api/skills/write'))
  assert.ok(writeCall)
  assert.equal(writeCall.method, 'POST')
  assert.equal(JSON.parse(writeCall.body).append, false)
})

test('切换实例后技能加载会重新发起，旧响应不会覆盖或卡住加载', async () => {
  const pendingSkills = []
  const response = (value) => ({
    ok: true,
    status: 200,
    async json() { return value },
  })
  const fetchImpl = async (url) => {
    const text = String(url)
    if (text.includes('/comfyui/api/status')) {
      return response({
        instances: [
          { id: 'default', name: '本机', remote: false },
          { id: 'remote-1', name: '远程一', remote: true },
        ],
      })
    }
    if (text.includes('/comfyui/api/skills/read')) return response({ path: 'SKILL.md', content: '# Remote' })
    if (text.includes('/comfyui/api/skills')) {
      return new Promise((resolve) => {
        pendingSkills.push((skills) => resolve(response(skills)))
      })
    }
    if (text.includes('/comfyui/api/queue')) return response({ running: [], pending: [] })
    return response({ workflows: [] })
  }

  const { entry, createReact } = loadClient(fetchImpl)
  const react = createReact()
  const module = entry.factory(() => react.React)
  let panel
  module.apply({
    slots: {
      inject(_name, callback) { return callback() },
      register(config, component) { if (config.name === 'shell.overlay') panel = component },
    },
    remote: { settings: {} },
  })

  react.render(panel)
  react.runEffects()
  await sleep(10)
  let tree = react.render(panel)
  const skillsTab = buttonByText(tree, '技能')
  assert.ok(skillsTab)
  skillsTab.props.onClick()
  react.render(panel)
  react.runEffects()
  await sleep(10)
  assert.equal(pendingSkills.length, 1)

  tree = react.render(panel)
  const instanceSelect = findNodes(tree, (node) => node.type === 'select' && node.props['aria-label'] === 'ComfyUI 实例')[0]
  assert.ok(instanceSelect)
  instanceSelect.props.onChange({ target: { value: 'remote-1' } })
  react.render(panel)
  react.runEffects()
  await sleep(10)
  assert.equal(pendingSkills.length, 2, '切换实例后应重新发起技能加载')

  pendingSkills[1]([{ workflowId: 'wf-remote', name: 'Remote Skill' }])
  await sleep(15)
  tree = react.render(panel)
  let editor = findNodes(tree, (node) => node.type === 'textarea')[0]
  assert.ok(editor)
  assert.equal(editor.props.value, '# Remote')
  assert.match(textOf(tree), /wf-remote/)

  pendingSkills[0]([{ workflowId: 'wf-default', name: 'Default Skill' }])
  await sleep(15)
  tree = react.render(panel)
  editor = findNodes(tree, (node) => node.type === 'textarea')[0]
  assert.equal(editor.props.value, '# Remote')
  assert.doesNotMatch(textOf(tree), /wf-default/)
})

test('client bundle 加载与面板渲染不产生 console.error', async () => {
  const errors = []
  const consoleStub = { error: (...args) => errors.push(args), warn: () => {}, log: () => {} }
  const fetchImpl = async () => ({ ok: true, status: 200, async json() { return {} } })
  const { entry, createReact } = loadClient(fetchImpl, { console: consoleStub })
  const react = createReact()
  const module = entry.factory(() => react.React)
  let panel
  module.apply({
    slots: {
      inject(_name, callback) { return callback() },
      register(config, component) { if (config.name === 'shell.overlay') panel = component },
    },
    remote: { settings: {} },
  })
  react.render(panel)
  react.runEffects()
  await sleep(10)
  react.render(panel)
  assert.deepEqual(errors, [])
})
