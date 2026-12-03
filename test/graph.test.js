import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { buildWidgetOrder, convertGraphToApi, inputSpecInfo, outputNodeTypes, widgetOrder } from '../lib/graph.js'

/** 构造一个最简单的 object_info 节点定义。 */
const def = (required = {}, optional = {}, outputNode = false) => ({
  input: { required, optional },
  output_node: outputNode,
})

/** 构造一个节点。 */
const node = (id, type, inputs = [], widgetsValues) => ({ id, type, inputs, widgets_values: widgetsValues })

/** 构造一个输入槽。 */
const input = (name, type, extra = {}) => ({ name, type, link: null, ...extra })

/** 构造一个 widget 输入槽。 */
const widgetInput = (name, type = 'STRING') => input(name, type, { widget: { name } })

/** 构造一张画布。 */
const graph = (nodes, links = [], definitions) => ({ nodes, links, ...(definitions ? { definitions } : {}) })

/** 只有 SaveImage 输出节点的对象信息。 */
const saveImageInfo = def({ images: ['IMAGE'], filename_prefix: ['STRING', {}] }, {}, true)

test('inputSpecInfo 识别动态 combo / autogrow', () => {
  const dynamic = inputSpecInfo(['COMFY_DYNAMICCOMBO_V3', { options: [] }])
  assert.equal(dynamic.typeName, 'COMFY_DYNAMICCOMBO_V3')
  assert.equal(dynamic.isDynamicCombo, true)
  assert.equal(dynamic.isWidget, true)

  const autogrow = inputSpecInfo(['COMFY_AUTOGROW_V3', { template: { input: { required: {} } } }])
  assert.equal(autogrow.typeName, 'COMFY_AUTOGROW_V3')
  assert.equal(autogrow.isAutogrow, true)
  assert.equal(autogrow.isWidget, false)

  const forceInput = inputSpecInfo(['STRING', { forceInput: true }])
  assert.equal(forceInput.isWidget, false)
})

test('widgetOrder 为 control_after_generate 字符串值生成 synthetic，并保持声明顺序', () => {
  const definition = def({
    seed: ['INT', { control_after_generate: 'fixed' }],
    text: ['STRING', {}],
  })
  assert.deepEqual(widgetOrder(definition).map((item) => item.name), ['seed', 'seed.control_after_generate', 'text'])

  for (const value of ['fixed', 'randomize', 'increment', 'decrement']) {
    const order = widgetOrder(def({ seed: ['INT', { control_after_generate: value }] }))
    assert.deepEqual(order.map((item) => item.name), ['seed', 'seed.control_after_generate'])
  }

  // COMBO 上的 control_after_generate 是 LoraManager 的遗留声明，不占真实画布值。
  const combo = widgetOrder(def({ ckpt_name: [['a', 'b'], { control_after_generate: 'fixed' }] }))
  assert.deepEqual(combo.map((item) => item.name), ['ckpt_name'])
})

test('convertGraphToApi 序列化 SaveVideo 的动态 combo（含嵌套 codec/encoding/crf）', () => {
  const saveVideo = def({
    video: ['VIDEO'],
    filename_prefix: ['STRING', { default: 'video/ComfyUI' }],
    format: ['COMFY_DYNAMICCOMBO_V3', {
      options: [
        {
          key: 'auto',
          inputs: {
            required: {
              codec: ['COMFY_DYNAMICCOMBO_V3', {
                options: [{ key: 'auto', inputs: { required: {} } }],
              }],
            },
          },
        },
        {
          key: 'mp4',
          inputs: {
            required: {
              codec: ['COMFY_DYNAMICCOMBO_V3', {
                options: [
                  { key: 'auto', inputs: { required: {} } },
                  {
                    key: 'h264',
                    inputs: {
                      required: {},
                      optional: {
                        encoding: ['COMFY_DYNAMICCOMBO_V3', {
                          options: [
                            { key: 'auto', inputs: { required: {} } },
                            {
                              key: 're-encode',
                              inputs: { required: { crf: ['FLOAT', { default: 18, min: 0, max: 51 }] } },
                            },
                          ],
                        }],
                      },
                    },
                  },
                ],
              }],
            },
          },
        },
      ],
    }],
  }, {
    codec: ['COMFY_DYNAMICCOMBO_V3', { hidden: true, options: [{ key: 'auto', inputs: { required: {} } }] }],
  }, true)

  const result = convertGraphToApi(graph([
    node(1, 'SaveVideo', [input('video', 'VIDEO')], ['video/out', 'mp4', 'h264', 're-encode', 18, 'auto']),
  ]), { objectInfo: { SaveVideo: saveVideo } })

  assert.deepEqual(result.prompt['1'].inputs, {
    filename_prefix: 'video/out',
    format: 'mp4',
    'format.codec': 'h264',
    'format.codec.encoding': 're-encode',
    'format.codec.encoding.crf': 18,
    codec: 'auto',
  })
  assert.deepEqual(result.warnings, [])
})

test('动态 combo 未知 key 必须 warning 且保留原值，不能静默丢', () => {
  const saveVideo = def({
    filename_prefix: ['STRING', {}],
    format: ['COMFY_DYNAMICCOMBO_V3', { options: [{ key: 'mp4', inputs: { required: {} } }] }],
  }, {}, true)
  const result = convertGraphToApi(graph([
    node(1, 'SaveVideo', [], ['out', 'not-a-real-format']),
  ]), { objectInfo: { SaveVideo: saveVideo } })

  assert.equal(result.prompt['1'].inputs.format, 'not-a-real-format')
  assert.equal(result.warnings.length, 1)
  assert.match(result.warnings[0], /未知 key "not-a-real-format"/)
})

test('动态 combo 兼容 {key, ...} 与 {optionKey:{...}} 两种对象写法', () => {
  const dynamicDef = def({
    format: ['COMFY_DYNAMICCOMBO_V3', { options: [{ key: 'mp4', inputs: { required: { codec: ['STRING', {}] } } }] }],
  }, {}, true)

  const first = convertGraphToApi(graph([
    node(1, 'N', [], [{ key: 'mp4', codec: 'h264' }]),
  ]), { objectInfo: { N: dynamicDef } })
  assert.deepEqual(first.prompt['1'].inputs, { format: 'mp4', 'format.codec': 'h264' })
  assert.equal('format.key' in first.prompt['1'].inputs, false)

  const second = convertGraphToApi(graph([
    node(1, 'N', [], [{ mp4: { codec: 'av1' } }]),
  ]), { objectInfo: { N: dynamicDef } })
  assert.deepEqual(second.prompt['1'].inputs, { format: 'mp4', 'format.codec': 'av1' })
})

test('COMFY_AUTOGROW_V3：非 widget 模板接实际展开输入，后续普通 widget 不错位', () => {
  const stringFormat = def({
    values: ['COMFY_AUTOGROW_V3', { template: { input: { required: { value: ['*', {}] } }, names: ['a', 'b', 'c'], min: 0 } }],
    f_string: ['STRING', { default: '{a}' }],
  }, {}, true)

  const result = convertGraphToApi(graph([
    node(10, 'LoadImage', [widgetInput('image', 'COMBO')], ['a.png']),
    node(20, 'StringFormat', [input('values.a', '*', { link: 1 }), widgetInput('f_string')], ['result: {a}']),
  ], [[1, 10, 0, 20, 0, '*']]), {
    objectInfo: {
      LoadImage: def({ image: [['a.png'], {}] }),
      StringFormat: stringFormat,
    },
  })

  assert.deepEqual(result.prompt['20'].inputs, { 'values.a': ['10', 0], f_string: 'result: {a}' })
  assert.deepEqual(result.warnings, [])
})

test('COMFY_AUTOGROW_V3：widget 模板按 min 组生成值，尾部 widget 仍能对齐', () => {
  const grow = def({
    grow: ['COMFY_AUTOGROW_V3', { template: { input: { required: { value: ['FLOAT', {}] } }, prefix: 'g', min: 2, max: 5 } }],
    tail: ['STRING', {}],
  }, {}, true)
  const result = convertGraphToApi(graph([
    node(1, 'GrowNode', [], [0.1, 0.2, 'tail-value']),
  ]), { objectInfo: { GrowNode: grow } })

  assert.deepEqual(result.prompt['1'].inputs, { 'grow.g0': 0.1, 'grow.g1': 0.2, tail: 'tail-value' })
  assert.deepEqual(result.warnings, [])
})

test('子图输入按 input.name 映射 widget，非 widget 槽在前也不会错位', () => {
  const sub = {
    id: 'sub',
    name: 'sub',
    inputNode: { id: -10 },
    outputNode: { id: -20 },
    inputs: [
      { id: 'i0', name: 'image', type: 'IMAGE' },
      { id: 'i1', name: 'value', type: 'STRING' },
    ],
    nodes: [
      node(5, 'SaveImage', [
        input('images', 'IMAGE', { link: 600 }),
        input('filename_prefix', 'STRING', { link: 601, widget: { name: 'filename_prefix' } }),
      ], ['']),
    ],
    links: [
      [600, -10, 0, 5, 0, 'IMAGE'],
      [601, -10, 1, 5, 1, 'STRING'],
      [602, 5, 0, -20, 0, 'IMAGE'],
    ],
  }
  const result = convertGraphToApi(graph([
    node(10, 'LoadImage', [widgetInput('image', 'COMBO')], ['a.png']),
    node(1, 'sub', [
      input('image', 'IMAGE', { link: 1 }),
      input('value', 'STRING', { widget: { name: 'value' } }),
    ], [7]),
  ], [[1, 10, 0, 1, 0, 'IMAGE']], { subgraphs: [sub] }), {
    objectInfo: { LoadImage: def({ image: [['a.png'], {}] }), SaveImage: saveImageInfo },
  })

  assert.deepEqual(result.prompt['1:5'].inputs, { images: ['10', 0], filename_prefix: 7 })
  assert.deepEqual(result.warnings, [])
})

test('嵌套子图递归展开时保留最外层输入（outer → inner → SaveImage）', () => {
  const inner = {
    id: 'inner',
    name: 'inner',
    inputNode: { id: -10 },
    outputNode: { id: -20 },
    inputs: [{ id: 'i0', name: 'image', type: 'IMAGE' }],
    nodes: [
      node(5, 'SaveImage', [
        input('images', 'IMAGE', { link: 700 }),
        input('filename_prefix', 'STRING', { widget: { name: 'filename_prefix' } }),
      ], ['nested']),
    ],
    links: [
      [700, -10, 0, 5, 0, 'IMAGE'],
      [701, 5, 0, -20, 0, 'IMAGE'],
    ],
  }
  const outer = {
    id: 'outer',
    name: 'outer',
    inputNode: { id: -10 },
    outputNode: { id: -20 },
    inputs: [{ id: 'i0', name: 'image', type: 'IMAGE' }],
    nodes: [node(2, 'inner', [input('image', 'IMAGE', { link: 500 })])],
    links: [
      [500, -10, 0, 2, 0, 'IMAGE'],
      [501, 2, 0, -20, 0, 'IMAGE'],
    ],
  }
  const result = convertGraphToApi(graph([
    node(10, 'LoadImage', [widgetInput('image', 'COMBO')], ['a.png']),
    node(1, 'outer', [input('image', 'IMAGE', { link: 1 })]),
  ], [[1, 10, 0, 1, 0, 'IMAGE']], { subgraphs: [outer, inner] }), {
    objectInfo: { LoadImage: def({ image: [['a.png'], {}] }), SaveImage: saveImageInfo },
  })

  assert.deepEqual(result.prompt['1:2:5'].inputs, { images: ['10', 0], filename_prefix: 'nested' })
  assert.deepEqual(result.warnings, [])
})

test('Set/Get 成环时抛清晰中文 Error，而不是 RangeError', () => {
  const objectInfo = {
    SetNode: def({ name: ['STRING', {}], value: ['*', {}] }),
    GetNode: def({ name: ['STRING', {}] }),
    SaveImage: saveImageInfo,
  }
  const canvas = graph([
    node(1, 'SetNode', [widgetInput('name'), input('value', '*', { link: 2 })], ['x']),
    node(2, 'GetNode', [widgetInput('name')], ['x']),
    node(3, 'SaveImage', [input('images', 'IMAGE', { link: 1 })], ['out']),
  ], [
    [1, 2, 0, 3, 0, 'IMAGE'],
    [2, 2, 0, 1, 1, '*'],
  ])

  assert.throws(
    () => convertGraphToApi(canvas, { objectInfo }),
    (error) => {
      assert.notEqual(error.name, 'RangeError')
      assert.match(error.message, /Set\/Get 引用成环/)
      return true
    },
  )
})

test('普通 Set/Get 仍能正常解析', () => {
  const objectInfo = {
    SetNode: def({ name: ['STRING', {}], value: ['*', {}] }),
    GetNode: def({ name: ['STRING', {}] }),
    SaveImage: saveImageInfo,
  }
  const result = convertGraphToApi(graph([
    node(10, 'LoadImage', [widgetInput('image', 'COMBO')], ['a.png']),
    node(1, 'SetNode', [widgetInput('name'), input('value', '*', { link: 1 })], ['IMG']),
    node(2, 'GetNode', [widgetInput('name')], ['IMG']),
    node(3, 'SaveImage', [input('images', 'IMAGE', { link: 2 })], ['out']),
  ], [
    [1, 10, 0, 1, 1, '*'],
    [2, 2, 0, 3, 0, 'IMAGE'],
  ]), { objectInfo })

  assert.deepEqual(result.prompt['3'].inputs, { images: ['10', 0], filename_prefix: 'out' })
  assert.equal(result.prompt['1'], undefined)
  assert.equal(result.prompt['2'], undefined)
})

test('control_after_generate:"fixed" 生成 synthetic，后续 widget 不丢值', () => {
  const fakeSeed = def({ seed: ['INT', { control_after_generate: 'fixed' }], text: ['STRING', {}] }, {}, true)
  const result = convertGraphToApi(graph([
    node(1, 'FakeSeed', [widgetInput('seed', 'INT'), widgetInput('text')], [123, 'fixed', 'hello']),
  ]), { objectInfo: { FakeSeed: fakeSeed } })

  assert.deepEqual(result.prompt['1'].inputs, { seed: 123, text: 'hello' })
  assert.deepEqual(result.warnings, [])
})

test('部分 annotated 时 buildWidgetOrder 不重排，按 object_info 声明顺序输出', () => {
  const definition = def({ a: ['INT', {}], b: ['FLOAT', {}], c: ['STRING', {}] }, {}, true)
  const partial = node(1, 'Partial', [widgetInput('a', 'INT'), widgetInput('b', 'FLOAT')], [1, 2, 'hello'])
  assert.deepEqual(buildWidgetOrder(partial, definition).map((item) => item.name), ['a', 'b', 'c'])

  const result = convertGraphToApi(graph([partial]), { objectInfo: { Partial: definition } })
  assert.deepEqual(result.prompt['1'].inputs, { a: 1, b: 2, c: 'hello' })
  assert.deepEqual(result.warnings, [])
})

test('LoraManager 支持 {__value__:[...]} 且不丢 text/loras', () => {
  const loraManager = def({
    model: ['MODEL'],
    text: ['AUTOCOMPLETE_TEXT_LORAS', {}],
    loras: ['LORAS', {}],
  })
  const result = convertGraphToApi(graph([
    node(1, 'Lora Loader (LoraManager)', [input('model', 'MODEL')], [
      { version: 1, textWidgetName: 'text' },
      'masterpiece',
      { __value__: [{ lora: 'a.safetensors', strength: 0.7 }] },
    ]),
    node(2, 'SaveImage', [input('images', 'IMAGE', { link: 1 })], ['out']),
  ], [[1, 1, 0, 2, 0, 'MODEL']]), {
    objectInfo: { 'Lora Loader (LoraManager)': loraManager, SaveImage: saveImageInfo },
  })

  assert.deepEqual(result.prompt['1'].inputs, {
    text: 'masterpiece',
    loras: [{ lora: 'a.safetensors', strength: 0.7 }],
  })
  assert.deepEqual(result.warnings, [])
})

test('rgthree Lora Loader Stack 的标准 widget 值不丢', () => {
  const loraStack = def({
    model: ['MODEL'],
    clip: ['CLIP'],
    lora_01: [['None'], {}],
    strength_01: ['FLOAT', { default: 1 }],
    lora_02: [['None'], {}],
    strength_02: ['FLOAT', { default: 1 }],
  })
  const result = convertGraphToApi(graph([
    node(1, 'Lora Loader Stack (rgthree)', [], ['None', 1, 'detail.safetensors', 0.5]),
    node(2, 'SaveImage', [input('images', 'IMAGE', { link: 1 })], ['out']),
  ], [[1, 1, 0, 2, 0, 'MODEL']]), {
    objectInfo: { 'Lora Loader Stack (rgthree)': loraStack, SaveImage: saveImageInfo },
  })

  assert.deepEqual(result.prompt['1'].inputs, {
    lora_01: 'None',
    strength_01: 1,
    lora_02: 'detail.safetensors',
    strength_02: 0.5,
  })
  assert.deepEqual(result.warnings, [])
})

test('rgthree Power Prompt 的 insert_* widget 按真实顺序消费', () => {
  const powerPrompt = def({
    prompt: ['STRING', { multiline: true }],
  }, {
    opt_model: ['MODEL'],
    opt_clip: ['CLIP'],
    insert_lora: [['a', 'b', 'c'], {}],
    insert_embedding: [['e1'], {}],
    insert_saved: [['s1'], {}],
  })
  const result = convertGraphToApi(graph([
    node(1, 'Power Prompt (rgthree)', [widgetInput('prompt')], ['a cat', 'loraA', 'embedA', 'savedA']),
    node(2, 'SaveImage', [input('images', 'IMAGE', { link: 1 })], ['out']),
  ], [[1, 1, 0, 2, 0, 'MODEL']]), {
    objectInfo: { 'Power Prompt (rgthree)': powerPrompt, SaveImage: saveImageInfo },
  })

  assert.deepEqual(result.prompt['1'].inputs, {
    prompt: 'a cat',
    insert_lora: 'loraA',
    insert_embedding: 'embedA',
    insert_saved: 'savedA',
  })
  assert.deepEqual(result.warnings, [])
})

test('rgthree Seed 的按钮残留值被消费，seed 正确', () => {
  const seedDef = def({ seed: ['INT', { default: 0 }] }, {}, true)
  const result = convertGraphToApi(graph([
    node(1, 'Seed (rgthree)', [widgetInput('seed', 'INT')], [42, '', '', 'okay']),
  ]), { objectInfo: { 'Seed (rgthree)': seedDef } })

  assert.deepEqual(result.prompt['1'].inputs, { seed: 42 })
  assert.deepEqual(result.warnings, [])
})

test('widgets_values 非数组时 warning 且不崩溃', () => {
  const result = convertGraphToApi(graph([
    node(1, 'TextNode', [widgetInput('text')], { bad: true }),
  ]), { objectInfo: { TextNode: def({ text: ['STRING', {}] }, {}, true) } })

  assert.deepEqual(result.prompt['1'].inputs, {})
  assert.equal(result.warnings.length, 1)
  assert.match(result.warnings[0], /widgets_values 不是数组/)
})

test('对象型 widgets_values 按输入名恢复 VHS 视频参数', () => {
  const definition = def({
    frame_rate: ['INT', { default: 8 }],
    filename_prefix: ['STRING', { default: 'ComfyUI' }],
    format: ['STRING', { default: 'video/h264-mp4' }],
    save_output: ['BOOLEAN', { default: true }],
  }, {}, true)
  const result = convertGraphToApi(graph([
    node(1, 'VHS_VideoCombine', [
      widgetInput('frame_rate', 'INT'),
      widgetInput('filename_prefix'),
      widgetInput('format'),
      widgetInput('save_output', 'BOOLEAN'),
    ], {
      frame_rate: 24,
      filename_prefix: 'clips/demo',
      format: 'video/h264-mp4',
      save_output: false,
      videopreview: { hidden: false },
    }),
  ]), { objectInfo: { VHS_VideoCombine: definition } })

  assert.deepEqual(result.prompt['1'].inputs, {
    frame_rate: 24,
    filename_prefix: 'clips/demo',
    format: 'video/h264-mp4',
    save_output: false,
  })
  assert.deepEqual(result.warnings, [])
})

test('真实 VHS 视频画布 fixture 可完整转换', () => {
  const canvas = JSON.parse(readFileSync(new URL('./fixtures/vhs-video-workflow.json', import.meta.url), 'utf8'))
  const vhs = def({
    images: ['IMAGE'],
    frame_rate: ['INT', { default: 8, min: 1, max: 60 }],
    loop_count: ['INT', { default: 0 }],
    filename_prefix: ['STRING', { default: 'ComfyUI' }],
    format: ['STRING', { default: 'video/h264-mp4' }],
    pix_fmt: ['STRING', { default: 'yuv420p' }],
    crf: ['INT', { default: 20, min: 0, max: 51 }],
    save_metadata: ['BOOLEAN', { default: true }],
    trim_to_audio: ['BOOLEAN', { default: false }],
    pingpong: ['BOOLEAN', { default: false }],
    save_output: ['BOOLEAN', { default: true }],
  }, {}, true)
  const result = convertGraphToApi(canvas, {
    objectInfo: {
      LoadImage: def({ image: [['sample.png'], {}] }),
      VHS_VideoCombine: vhs,
    },
  })
  assert.equal(result.prompt['1'].inputs.image, 'sample.png')
  assert.equal(result.prompt['2'].inputs.images[0], '1')
  assert.equal(result.prompt['2'].inputs.frame_rate, 24)
  assert.equal(result.prompt['2'].inputs.filename_prefix, 'video/dsh-fixture')
  assert.equal(result.prompt['2'].inputs.crf, 20)
  assert.equal(result.prompt['2'].inputs.save_output, true)
  assert.deepEqual(result.warnings, [])
})

test('outputNodeTypes 从 object_info 收集输出节点类名', () => {
  const types = outputNodeTypes(graph([
    node(1, 'SaveImage'),
    node(2, 'PreviewImage'),
    node(3, 'KSampler'),
  ]), { SaveImage: def({}, {}, true), PreviewImage: def({}, {}, true), KSampler: def({}) })
  assert.deepEqual(types.sort(), ['PreviewImage', 'SaveImage'])
})

test('control_after_generate 的四个字符串与 true 都生成 synthetic，后续 widget 不丢', () => {
  for (const value of ['fixed', 'randomize', 'increment', 'decrement', true]) {
    const definition = def({ seed: ['INT', { control_after_generate: value }], text: ['STRING', {}] }, {}, true)
    const result = convertGraphToApi(graph([node(1, 'SeedNode', [], [7, value, 'hello'])]), {
      objectInfo: { SeedNode: definition },
    })
    assert.deepEqual(result.prompt['1'].inputs, { seed: 7, text: 'hello' })
    assert.deepEqual(result.warnings, [])
  }
})

test('未知动态类型 COMFY_DYNAMICGROUP_V3 明确 warning，不静默丢', () => {
  const unknown = def({ value: ['COMFY_DYNAMICGROUP_V3', { template: { required: { lora_name: [['a'], {}] } } }] }, {}, true)
  const result = convertGraphToApi(graph([node(1, 'UnknownDynamic', [])]), {
    objectInfo: { UnknownDynamic: unknown },
  })

  assert.equal(result.warnings.length, 1)
  assert.match(result.warnings[0], /未支持的动态类型 COMFY_DYNAMICGROUP_V3/)
})

test('COMFY_MATCHTYPE_V3 作为通配连线插槽不产生未知动态 warning', () => {
  const wildcard = def({ value: ['COMFY_MATCHTYPE_V3', { template: { allowed_types: '*' } }] }, {}, true)
  const result = convertGraphToApi(graph([node(1, 'SwitchNode', [input('value', 'COMFY_MATCHTYPE_V3')])]), {
    objectInfo: { SwitchNode: wildcard },
  })
  assert.deepEqual(result.warnings, [])
})

test('动态 combo 缺少 options 时明确 warning，不静默', () => {
  const malformed = def({
    filename_prefix: ['STRING', {}],
    format: ['COMFY_DYNAMICCOMBO_V3', { options: [] }],
  }, {}, true)
  const result = convertGraphToApi(graph([node(1, 'SaveVideo', [], ['out', 'mp4'])]), {
    objectInfo: { SaveVideo: malformed },
  })

  assert.equal(result.prompt['1'].inputs.format, 'mp4')
  assert.ok(result.warnings.some((message) => message.includes('缺少 options 定义')))
})

test('COMFY_AUTOGROW_V3 缺少 template 时明确 warning，不崩溃', () => {
  const malformed = def({ grow: ['COMFY_AUTOGROW_V3', {}], tail: ['STRING', {}] }, {}, true)
  const result = convertGraphToApi(graph([node(1, 'GrowNode', [], ['tail-value'])]), {
    objectInfo: { GrowNode: malformed },
  })

  assert.equal(result.prompt['1'].inputs.tail, 'tail-value')
  assert.ok(result.warnings.some((message) => message.includes('缺少 template 定义')))
})

test('LoraManager 直接数组与 {loras:{__value__}} 变体都保留 loras', () => {
  const loraManager = def({
    model: ['MODEL'],
    text: ['AUTOCOMPLETE_TEXT_LORAS', {}],
    loras: ['LORAS', {}],
  })
  const variants = [
    ['LoraLoaderLM', 'first', [{ lora: 'a.safetensors', strength: 0.8 }]],
    ['Lora Loader (LoraManager)', 'second', { loras: { __value__: [{ lora: 'b.safetensors', strength: 0.4 }] } }],
  ]
  for (const [type, text, loras] of variants) {
    const result = convertGraphToApi(graph([
      node(1, type, [input('model', 'MODEL')], [{ version: 1, textWidgetName: 'text' }, text, loras]),
      node(2, 'SaveImage', [input('images', 'IMAGE', { link: 1 })], ['out']),
    ], [[1, 1, 0, 2, 0, 'MODEL']]), { objectInfo: { [type]: loraManager, SaveImage: saveImageInfo } })

    assert.deepEqual(result.prompt['1'].inputs, {
      text,
      loras: Array.isArray(loras) ? loras : loras.loras.__value__,
    })
    assert.deepEqual(result.warnings, [])
  }
})

test('rgthree Power Prompt - Simple 没有 insert_lora 时不会错位', () => {
  const powerPrompt = def({
    prompt: ['STRING', { multiline: true }],
  }, {
    opt_clip: ['CLIP'],
    insert_embedding: [['e1', 'e2'], {}],
    insert_saved: [['s1'], {}],
  }, true)
  const result = convertGraphToApi(graph([
    node(1, 'Power Prompt - Simple (rgthree)', [widgetInput('prompt')], ['a prompt', 'embedA', 'savedA']),
  ]), { objectInfo: { 'Power Prompt - Simple (rgthree)': powerPrompt } })

  assert.deepEqual(result.prompt['1'].inputs, {
    prompt: 'a prompt',
    insert_embedding: 'embedA',
    insert_saved: 'savedA',
  })
  assert.deepEqual(result.warnings, [])
})

test('大画布转换走 Map 索引，3000 节点链在 5 秒内完成', () => {
  const chain = def({ value: ['INT', {}] })
  const N = 3000
  const nodes = []
  const links = []
  for (let id = 1; id <= N; id += 1) {
    nodes.push(node(id, 'ChainNode', [input('value', 'INT', { link: id === 1 ? null : id - 1 })], [id]))
    if (id > 1) links.push([id - 1, id - 1, 0, id, 0, 'INT'])
  }
  nodes.push(node(N + 1, 'SaveImage', [input('images', 'IMAGE', { link: N }), widgetInput('filename_prefix')], ['out']))
  links.push([N, N, 0, N + 1, 0, 'INT'])

  const start = performance.now()
  const result = convertGraphToApi(graph(nodes, links), {
    objectInfo: { ChainNode: chain, SaveImage: saveImageInfo },
  })
  const elapsed = performance.now() - start

  assert.equal(Object.keys(result.prompt).length, N + 1)
  assert.deepEqual(result.prompt[String(N + 1)].inputs, { images: [String(N), 0], filename_prefix: 'out' })
  assert.ok(elapsed < 5000, `大画布转换耗时 ${elapsed.toFixed(0)}ms，超过 5000ms`)
})
