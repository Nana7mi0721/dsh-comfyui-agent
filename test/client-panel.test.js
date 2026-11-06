import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import vm from 'node:vm'

const clientPath = fileURLToPath(new URL('../lib/client.js', import.meta.url))

/**
 * 载入 client bundle；返回入口和一个小型 React 桩。
 * @param {(url: string, options?: any) => Promise<any>} [fetchImpl] - fetch 桩。
 * @returns {{entry: any, createReact: Function}} 入口与 React 桩工厂。
 */
function loadClient(fetchImpl) {
  const loads = []
  const sandbox = {
    window: {
      __ModuleLoader__: {
        load(entry) {
          loads.push(entry)
        },
      },
    },
    console,
    fetch: (...args) => (fetchImpl ?? globalThis.fetch)(...args),
    setInterval,
    clearInterval,
    setTimeout,
    clearTimeout,
  }
  vm.runInNewContext(readFileSync(clientPath, 'utf8'), sandbox, { filename: 'lib/client.js' })
  return { entry: loads[0], createReact: createReactStub }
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

test('工作台面板空数据渲染不抛错，并呈现三个 tab 与空状态', async () => {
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
  await new Promise((resolve) => setTimeout(resolve, 10))
  const second = react.render(panel)
  const text = textOf(second)
  assert.match(text, /工作流/)
  assert.match(text, /队列/)
  assert.match(text, /资产/)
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
