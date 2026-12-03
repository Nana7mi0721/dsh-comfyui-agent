import assert from 'node:assert/strict'
import test from 'node:test'

import {
  applyNamedParameters,
  buildParameterList,
  buildParameterSchema,
  describeParams,
} from '../lib/params.js'
import { templateByName } from '../lib/templates.js'

const converted = {
  prompt: {
    1: {
      class_type: 'CLIPTextEncode',
      inputs: { text: 'a photo of a cat' },
      _meta: { title: 'Positive Prompt' },
    },
    2: {
      class_type: 'CLIPTextEncode',
      inputs: { text: 'worst quality, low quality' },
      _meta: { title: 'Negative Prompt' },
    },
    3: {
      class_type: 'KSampler',
      inputs: {
        seed: 123,
        steps: 20,
        cfg: 7.5,
        denoise: 1,
        sampler_name: 'euler',
        scheduler: 'normal',
        tiled: false,
      },
    },
    4: {
      class_type: 'EmptyLatentImage',
      inputs: { width: 512, height: 768, batch_size: 1 },
    },
    5: {
      class_type: 'SaveImage',
      inputs: { filename_prefix: 'cat' },
    },
  },
}

const objectInfo = {
  CLIPTextEncode: {
    input: { required: { text: ['STRING', { multiline: true }] } },
  },
  KSampler: {
    input: {
      required: {
        seed: ['INT', { min: 0, max: 4294967295 }],
        steps: ['INT', { min: 1, max: 100 }],
        cfg: ['FLOAT', { min: 1, max: 20, step: 0.5 }],
        denoise: ['FLOAT', { min: 0, max: 1 }],
        sampler_name: [['euler', 'dpmpp_2m', 'ddim'], { default: 'euler' }],
        scheduler: [['normal', 'karras'], { default: 'normal' }],
        tiled: ['BOOLEAN', { default: false }],
      },
    },
  },
  EmptyLatentImage: {
    input: {
      required: {
        width: ['INT', { min: 64, max: 2048, step: 64 }],
        height: ['INT', { min: 64, max: 2048, step: 64 }],
        batch_size: ['INT', { min: 1, max: 16 }],
      },
    },
  },
  SaveImage: {
    input: { required: { filename_prefix: ['STRING'] } },
  },
}

test('describeParams 按节点分组并保留 options/min/max/step', () => {
  const groups = describeParams(converted, objectInfo)
  assert.equal(groups.length, 5)
  assert.equal(groups[0].id, '1')
  assert.equal(groups[0].class_type, 'CLIPTextEncode')
  assert.equal(groups[0].title, 'Positive Prompt')
  assert.equal(groups[0].fields[0].name, 'text')
  assert.equal(groups[0].fields[0].value, 'a photo of a cat')

  const sampler = groups.find((group) => group.id === '3')
  const samplerField = sampler.fields.find((field) => field.name === 'sampler_name')
  assert.deepEqual(samplerField.options, ['euler', 'dpmpp_2m', 'ddim'])
  assert.equal(sampler.fields.find((field) => field.name === 'steps').min, 1)
  const width = groups.find((group) => group.id === '4').fields.find((field) => field.name === 'width')
  assert.equal(width.step, 64)
})

test('buildParameterSchema 智能命名文本参数、区分 int/float 并标记 seed random', () => {
  const parameters = buildParameterList(converted, objectInfo)
  const names = parameters.map((parameter) => parameter.name)
  assert.ok(names.includes('prompt'))
  assert.ok(names.includes('negative_prompt'))
  assert.ok(names.includes('text_3') === false) // KSampler 没有文本字段
  assert.ok(names.includes('seed'))
  assert.ok(names.includes('steps'))
  assert.ok(names.includes('cfg'))
  assert.ok(names.includes('sampler_name'))
  assert.ok(names.includes('width'))
  assert.ok(names.includes('filename_prefix'))

  const prompt = parameters.find((parameter) => parameter.name === 'prompt')
  assert.equal(prompt.nodeId, '1')
  assert.equal(prompt.inputKey, 'text')
  assert.equal(prompt.type, 'string')
  assert.equal(prompt.default, 'a photo of a cat')

  const negative = parameters.find((parameter) => parameter.name === 'negative_prompt')
  assert.equal(negative.nodeId, '2')
  assert.equal(negative.inputKey, 'text')

  const seed = parameters.find((parameter) => parameter.name === 'seed')
  assert.equal(seed.type, 'number')
  assert.equal(seed.numberKind, 'int')
  assert.equal(seed.random, true)
  assert.equal(seed.default, 123)

  const steps = parameters.find((parameter) => parameter.name === 'steps')
  assert.equal(steps.numberKind, 'int')
  const cfg = parameters.find((parameter) => parameter.name === 'cfg')
  assert.equal(cfg.numberKind, 'float')
  assert.equal(cfg.step, 0.5)

  const sampler = parameters.find((parameter) => parameter.name === 'sampler_name')
  assert.equal(sampler.type, 'string')
  assert.deepEqual(sampler.options, ['euler', 'dpmpp_2m', 'ddim'])
})

test('buildParameterSchema 对重复字段名追加节点 id，多个文本节点使用 text_<id>', () => {
  const groups = [
    {
      id: '10',
      class_type: 'CLIPTextEncode',
      fields: [{ name: 'text', value: 'first' }],
    },
    {
      id: '11',
      class_type: 'CLIPTextEncode',
      fields: [{ name: 'text', value: 'second' }],
    },
    {
      id: '12',
      class_type: 'CLIPTextEncode',
      title: 'Negative',
      fields: [{ name: 'text', value: 'bad' }],
    },
    {
      id: '20',
      class_type: 'KSampler',
      fields: [{ name: 'steps', value: 20, inputType: 'INT' }],
    },
    {
      id: '21',
      class_type: 'KSampler',
      fields: [{ name: 'steps', value: 30, inputType: 'INT' }],
    },
  ]
  const parameters = buildParameterSchema(groups)
  assert.deepEqual(
    parameters.map((parameter) => parameter.name),
    ['prompt', 'text_11', 'negative_prompt', 'steps', 'steps_21'],
  )
})

test('buildParameterSchema 与 buildParameterList 等价', () => {
  assert.deepEqual(
    buildParameterSchema(describeParams(converted, objectInfo)),
    buildParameterList(converted, objectInfo),
  )
})

test('applyNamedParameters 写回参数并做数字/布尔转换', () => {
  const parameters = buildParameterList(converted, objectInfo)
  const result = applyNamedParameters(converted.prompt, parameters, {
    prompt: 'a photo of a dog',
    negative_prompt: 'blurry',
    steps: '30',
    cfg: '6.5',
    seed: '42',
    sampler_name: 'dpmpp_2m',
    tiled: 'false',
  })

  assert.equal(result.prompt['1'].inputs.text, 'a photo of a dog')
  assert.equal(result.prompt['2'].inputs.text, 'blurry')
  assert.equal(result.prompt['3'].inputs.steps, 30)
  assert.equal(result.prompt['3'].inputs.cfg, 6.5)
  assert.equal(result.prompt['3'].inputs.seed, 42)
  assert.equal(result.prompt['3'].inputs.sampler_name, 'dpmpp_2m')
  assert.equal(result.prompt['3'].inputs.tiled, false)
  assert.equal(result.applied.length, 7)
  assert.deepEqual(
    result.applied.find((item) => item.name === 'seed'),
    { name: 'seed', nodeId: '3', inputKey: 'seed', value: 42 },
  )

  // 返回的是新 prompt，不修改调用方对象
  assert.equal(converted.prompt['1'].inputs.text, 'a photo of a cat')
  assert.equal(converted.prompt['3'].inputs.steps, 20)
})

test('applyNamedParameters 严格拒绝未知参数并列出可用参数', () => {
  const parameters = buildParameterList(converted, objectInfo)
  assert.throws(
    () => applyNamedParameters(converted.prompt, parameters, { not_a_parameter: 1 }),
    /未知参数：not_a_parameter。可用参数：prompt、negative_prompt、/,
  )
})

test('applyNamedParameters 校验 options、整数和节点存在性', () => {
  const parameters = buildParameterList(converted, objectInfo)
  assert.throws(
    () => applyNamedParameters(converted.prompt, parameters, { sampler_name: 'no_such_sampler' }),
    /不在允许选项内/,
  )
  assert.throws(
    () => applyNamedParameters(converted.prompt, parameters, { steps: '1.5' }),
    /需要整数/,
  )
  assert.throws(
    () => applyNamedParameters(converted.prompt, [{ name: 'x', nodeId: '404', inputKey: 'text', type: 'string' }], { x: 'value' }),
    /节点 404 不存在/,
  )
})

test('applyNamedParameters 拒绝越界数字与原型键名', () => {
  const parameters = buildParameterList(converted, objectInfo)
  assert.throws(
    () => applyNamedParameters(converted.prompt, parameters, { steps: 999999 }),
    /不能大于 100/,
  )
  const protoValues = JSON.parse('{"__proto__":1}')
  assert.throws(
    () => applyNamedParameters(converted.prompt, parameters, protoValues),
    /保留键/,
  )
})

test('templateByName 不返回 Object.prototype 上的成员', () => {
  assert.equal(templateByName('constructor'), undefined)
  assert.equal(templateByName('__proto__'), undefined)
  assert.equal(templateByName('toString'), undefined)
})
