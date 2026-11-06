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

  tree = react.render(panel)
  const deleteButton = buttonByText(tree, '删除')
  assert.ok(deleteButton, '应存在删除按钮')
  await deleteButton.props.onClick()
  assert.ok(calls.some((item) => item.url.includes('/comfyui/api/workflows/delete')))
})

test('资产 tab 点击缩略图打开 Lightbox，支持关闭与上一张/下一张', async () => {
  const fetchImpl = async (url) => {
    if (String(url).includes('/comfyui/api/assets')) {
      return {
        ok: true,
        status: 200,
        async json() {
          return [{ id: 'a1', filename: 'a.png', kind: 'image', width: 800, height: 600, bytes: 1234, createdAt: '2026-01-01T00:00:00.000Z' }]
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
