import test from 'node:test'
import assert from 'node:assert/strict'
import { ComfyProgress } from '../lib/progress.js'

class FakeWebSocket {
  static instances = []

  constructor(url) {
    this.url = url
    this.listeners = new Map()
    this.readyState = 0
    FakeWebSocket.instances.push(this)
  }

  addEventListener(name, handler) {
    const list = this.listeners.get(name) ?? []
    list.push(handler)
    this.listeners.set(name, list)
  }

  emit(name, event = {}) {
    if (name === 'open') this.readyState = 1
    for (const handler of this.listeners.get(name) ?? []) handler(event)
  }

  close() {
    this.readyState = 3
    this.emit('close')
  }
}

function message(type, data) {
  return { data: JSON.stringify({ type, data }) }
}

test('ComfyProgress 连接 /ws 并跟踪 progress / executing / error', () => {
  FakeWebSocket.instances.length = 0
  const tracker = new ComfyProgress(
    { base: 'http://127.0.0.1:8188', clientId: 'client-1' },
    { WebSocketImpl: FakeWebSocket, reconnectMs: 60_000 },
  )
  assert.equal(tracker.available, true)
  assert.equal(tracker.ensureConnected(), true)
  const socket = FakeWebSocket.instances[0]
  assert.equal(socket.url, 'ws://127.0.0.1:8188/ws?clientId=client-1')
  socket.emit('open')
  assert.equal(tracker.connected, true)

  socket.emit('message', message('execution_start', { prompt_id: 'p1' }))
  assert.equal(tracker.snapshot('p1').status, 'running')
  assert.equal(tracker.snapshot('p1').percent, 0)

  socket.emit('message', message('progress', { prompt_id: 'p1', node: '7', value: 3, max: 10 }))
  const progress = tracker.snapshot('p1')
  assert.equal(progress.percent, 30)
  assert.equal(progress.value, 3)
  assert.equal(progress.max, 10)
  assert.equal(progress.node, '7')
  assert.equal(progress.connected, true)

  socket.emit('message', message('executing', { prompt_id: 'p1', node: null }))
  assert.equal(tracker.snapshot('p1').status, 'completed')
  assert.equal(tracker.snapshot('p1').percent, 100)

  socket.emit('message', message('execution_start', { prompt_id: 'p2' }))
  socket.emit('message', message('execution_error', { prompt_id: 'p2', exception_message: 'CUDA OOM' }))
  assert.equal(tracker.snapshot('p2').status, 'error')
  tracker.close()
  assert.equal(tracker.connected, false)
})

test('ComfyProgress 支持 progress_state 与 HTTPS → WSS', () => {
  FakeWebSocket.instances.length = 0
  const tracker = new ComfyProgress(
    {
      base: 'https://comfy.example.com/root/',
      clientId: 'secure',
      instance: { baseUrl: 'https://comfy.example.com', allowRemote: true },
    },
    { WebSocketImpl: FakeWebSocket, reconnectMs: 60_000 },
  )
  tracker.ensureConnected()
  const socket = FakeWebSocket.instances[0]
  assert.equal(socket.url, 'wss://comfy.example.com/root/ws?clientId=secure')
  socket.emit('open')
  socket.emit('message', message('status', { status: { exec_info: { queue_remaining: 3 } } }))
  socket.emit('message', message('execution_start', { prompt_id: 'p3' }))
  socket.emit('message', message('progress_state', {
    prompt_id: 'p3',
    nodes: {
      1: { state: 'finished' },
      2: { state: 'running', value: 5, max: 10 },
    },
  }))
  const snapshot = tracker.snapshot('p3')
  assert.equal(snapshot.percent, 75)
  assert.equal(snapshot.queueRemaining, 3)
  assert.equal(snapshot.node, '2')
  tracker.close()
})

test('ComfyProgress 对远程实例执行 allowRemote 与 API key 门禁', () => {
  FakeWebSocket.instances.length = 0
  const denied = new ComfyProgress(
    {
      base: 'https://comfy.example.com',
      clientId: 'denied',
      instance: { baseUrl: 'https://comfy.example.com', allowRemote: false },
    },
    { WebSocketImpl: FakeWebSocket, reconnectMs: 60_000 },
  )
  assert.equal(denied.ensureConnected(), false)
  assert.match(denied.lastError, /allowRemote:true/)
  denied.close()

  const keyed = new ComfyProgress(
    {
      base: 'https://comfy.example.com',
      clientId: 'keyed',
      instance: { baseUrl: 'https://comfy.example.com', allowRemote: true, apiKey: 'secret' },
    },
    { WebSocketImpl: FakeWebSocket, reconnectMs: 60_000 },
  )
  assert.equal(keyed.ensureConnected(), false)
  assert.match(keyed.lastError, /API key/)
  keyed.close()

  assert.equal(FakeWebSocket.instances.length, 0)

  const allowed = new ComfyProgress(
    {
      base: 'https://comfy.example.com',
      clientId: 'allowed',
      instance: { baseUrl: 'https://comfy.example.com', allowRemote: true },
    },
    { WebSocketImpl: FakeWebSocket, reconnectMs: 60_000 },
  )
  assert.equal(allowed.ensureConnected(), true)
  assert.equal(FakeWebSocket.instances.length, 1)
  allowed.close()
})

test('ComfyProgress 在没有 WebSocket 时静默降级', () => {
  const tracker = new ComfyProgress(
    { base: 'http://127.0.0.1:8188', clientId: 'none' },
    { WebSocketImpl: null },
  )
  assert.equal(tracker.available, false)
  assert.equal(tracker.ensureConnected(), false)
  assert.equal(tracker.snapshot('missing'), undefined)
  tracker.close()
})
