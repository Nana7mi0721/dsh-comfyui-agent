import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import vm from 'node:vm'

const clientPath = fileURLToPath(new URL('../lib/client.js', import.meta.url))
const packagePath = fileURLToPath(new URL('../package.json', import.meta.url))

/**
 * 载入 lib/client.js 的 CJS wrapper，返回 __ModuleLoader__.load 收到的入口。
 * @returns {{entry: any, loads: any[]}} 入口对象和全部 load 调用。
 */
function loadClientEntry() {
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
  }
  vm.runInNewContext(readFileSync(clientPath, 'utf8'), sandbox, { filename: 'lib/client.js' })
  return { entry: loads[0], loads }
}

/**
 * 创建一个最小 React 桩，足以渲染设置页组件。
 * 注意：useEffect 刻意不执行，避免测试里发起异步 describe 调用。
 * @returns {any} React 桩。
 */
function createReactStub() {
  let stateIndex = 0
  const states = []
  return {
    createElement(type, props, ...children) {
      return { type, props: props || {}, children }
    },
    useState(initial) {
      if (!(stateIndex in states)) {
        states[stateIndex] = typeof initial === 'function' ? initial() : initial
      }
      const index = stateIndex
      const value = states[index]
      const setter = (next) => {
        states[index] = typeof next === 'function' ? next(states[index]) : next
      }
      stateIndex += 1
      return [value, setter]
    },
    useEffect() {
      // 设置页初次加载会在 effect 中调用 describe；这里只验证渲染不抛错。
    },
  }
}

test('client entry loads through window.__ModuleLoader__.load with expected id', () => {
  const { entry, loads } = loadClientEntry()
  assert.equal(loads.length, 1)
  assert.equal(entry.id, 'dsh-comfyui-agent')
  assert.equal(typeof entry.factory, 'function')
})

test('client factory only requires react and returns apply/inject', () => {
  const { entry } = loadClientEntry()
  const required = []
  const react = createReactStub()
  const module = entry.factory((id) => {
    required.push(id)
    if (id === 'react') return react
    throw new Error(`unexpected require: ${id}`)
  })
  assert.deepEqual(required, ['react'])
  assert.equal(typeof module.apply, 'function')
  assert.ok(Array.isArray(module.inject))
  assert.ok(module.inject.includes('slots'))
  assert.ok(module.inject.includes('locale'))
  assert.ok(module.inject.includes('remote'))
  assert.ok(module.inject.includes('remote.settings'))
})

test('apply registers a ComfyUI settings.section through ctx.slots.inject', () => {
  const { entry } = loadClientEntry()
  const module = entry.factory(() => createReactStub())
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
    remote: {
      settings: {
        async describe() {
          return { ok: true, value: { namespaces: [], writable: true } }
        },
        async mutate() {
          return { ok: true, value: {} }
        },
      },
    },
  }
  module.apply(ctx)
  assert.deepEqual(injected, ['settings.section', 'shell.overlay'])
  assert.equal(registrations.length, 2)
  const { config, component } = registrations.find((item) => item.config.name === 'settings.section')
  assert.equal(config.name, 'settings.section')
  assert.equal(config.id, 'comfyui')
  assert.equal(config.order, 20)
  assert.equal(typeof config.label, 'function')
  assert.equal(config.label(), 'ComfyUI')
  assert.equal(typeof component, 'function')
})

test('settings page component renders without JSX at module load time', () => {
  const { entry } = loadClientEntry()
  const module = entry.factory(() => createReactStub())
  let registeredComponent
  module.apply({
    slots: {
      inject(_name, callback) {
        return callback()
      },
      register(config, component) {
        if (config.name === 'settings.section') registeredComponent = component
      },
    },
    remote: { settings: {} },
  })
  const tree = registeredComponent()
  assert.equal(tree.type, 'div')
  assert.ok(Array.isArray(tree.children))
  assert.ok(tree.children.length > 0)
})

test('settings page renders v0.5 allowRemote and instances fields', () => {
  const { entry } = loadClientEntry()
  const module = entry.factory(() => createReactStub())
  let registeredComponent
  module.apply({
    slots: {
      inject(_name, callback) {
        return callback()
      },
      register(config, component) {
        if (config.name === 'settings.section') registeredComponent = component
      },
    },
    remote: { settings: {} },
  })
  const serialized = JSON.stringify(registeredComponent())
  assert.match(serialized, /多实例配置/)
  assert.match(serialized, /允许访问远程实例/)
  assert.match(serialized, /每行一个实例对象/)
  assert.match(serialized, /单次上传字节上限/)
})

test('package.json declares client export and dsh.client platform/injects', () => {
  const pkg = JSON.parse(readFileSync(packagePath, 'utf8'))
  assert.equal(pkg.exports['./client'], './lib/client.js')
  assert.deepEqual(pkg.dsh.client, {
    platform: 'web',
    inject: [
      '@deepseek-ai/dsh-client-ui-settings',
      '@deepseek-ai/dsh-client-locale',
      '@deepseek-ai/dsh-api-remotes',
    ],
  })
})
