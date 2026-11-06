import { test } from 'node:test'
import assert from 'node:assert/strict'
import { detectModels, img2img, inpaint, TEMPLATE_DEFAULTS, templateByName, txt2img } from '../lib/templates.js'

/** 一个标准的 checkpoint 模型清单。 */
const models = (overrides = {}) => ({
  checkpoints: ['standard.safetensors'],
  diffusionModels: [],
  textEncoders: [],
  vaes: [],
  ...overrides,
})

test('txt2img：通用默认值走 checkpoint，不再硬绑 Anima', () => {
  assert.equal(TEMPLATE_DEFAULTS.width, 512)
  assert.equal(TEMPLATE_DEFAULTS.height, 512)
  assert.equal(TEMPLATE_DEFAULTS.steps, 20)
  assert.equal(TEMPLATE_DEFAULTS.cfg, 7)
  assert.equal(TEMPLATE_DEFAULTS.scheduler, 'normal')
  const { prompt, notes } = txt2img(models(), { prompt: 'a cat' })
  assert.equal(prompt['4'].class_type, 'CheckpointLoaderSimple')
  assert.equal(prompt['4'].inputs.ckpt_name, 'standard.safetensors')
  assert.equal(prompt['3'].inputs.steps, 20)
  assert.equal(prompt['3'].inputs.cfg, 7)
  assert.equal(prompt['3'].inputs.scheduler, 'normal')
  assert.equal(prompt['6'].inputs.text, 'a cat')
  assert.equal(prompt['9'].class_type, 'SaveImage')
  assert.match(notes.join(' '), /使用 checkpoint/)
})

test('txt2img：没有 checkpoint 时按 diffusion_models 第一项选择，不偏好 Anima', () => {
  const { prompt } = txt2img(
    models({ checkpoints: [], diffusionModels: ['flux.safetensors', 'anima.safetensors'], textEncoders: ['t5.safetensors'], vaes: ['vae.safetensors'] }),
    {},
  )
  assert.equal(prompt['4'].class_type, 'UNETLoader')
  assert.equal(prompt['4'].inputs.unet_name, 'flux.safetensors')
  assert.equal(prompt['10'].class_type, 'CLIPLoader')
  assert.equal(prompt['11'].class_type, 'VAELoader')
})

test('img2img：保留 txt2img 兼容并替换为空 Latent 为 LoadImage + VAEEncode', () => {
  const { prompt } = img2img(models(), { image: 'input.png', prompt: 'repaint', denoise: 0.5 })
  assert.equal(prompt['5'], undefined)
  assert.equal(prompt['12'].class_type, 'LoadImage')
  assert.equal(prompt['12'].inputs.image, 'input.png')
  assert.equal(prompt['13'].class_type, 'VAEEncode')
  assert.deepEqual(prompt['3'].inputs.latent_image, ['13', 0])
  assert.equal(prompt['3'].inputs.denoise, 0.5)
})

test('inpaint：包含 LoadImage + LoadImageMask + VAEEncodeForInpaint + KSampler + SaveImage', () => {
  const { prompt } = inpaint(models(), { image: 'photo.png', maskImage: 'mask.png' })
  assert.equal(prompt['5'], undefined)
  assert.equal(prompt['12'].class_type, 'LoadImage')
  assert.equal(prompt['12'].inputs.image, 'photo.png')
  assert.equal(prompt['13'].class_type, 'LoadImageMask')
  assert.equal(prompt['13'].inputs.image, 'mask.png')
  assert.equal(prompt['14'].class_type, 'VAEEncodeForInpaint')
  assert.deepEqual(prompt['14'].inputs.pixels, ['12', 0])
  assert.deepEqual(prompt['14'].inputs.mask, ['13', 0])
  assert.deepEqual(prompt['3'].inputs.latent_image, ['14', 0])
  assert.equal(prompt['3'].class_type, 'KSampler')
  assert.equal(prompt['9'].class_type, 'SaveImage')
})

test('inpaint：maskImage 省略时复用原图，缺 image 时报错', () => {
  const { prompt } = inpaint(models(), { image: 'same.png' })
  assert.equal(prompt['13'].inputs.image, 'same.png')
  assert.throws(() => inpaint(models(), {}), /inpaint 需要 image 参数/)
})

test('templateByName 支持 txt2img/img2img/inpaint，未知模板返回 undefined', () => {
  assert.equal(templateByName('txt2img'), txt2img)
  assert.equal(templateByName('img2img'), img2img)
  assert.equal(templateByName('inpaint'), inpaint)
  assert.equal(templateByName('unknown'), undefined)
})

test('detectModels：单个目录不可用不拖垮其它目录，并保留不可枚举 errors', async () => {
  const fake = {
    async models(folder) {
      if (folder === 'clip') throw Object.assign(new Error('目录不存在'), { code: 'COMFY_MODELS_UNAVAILABLE', status: 404 })
      if (folder === 'checkpoints') return ['a.safetensors', 'put_checkpoints_here']
      return []
    },
  }
  const inventory = await detectModels(fake)
  assert.deepEqual(inventory.checkpoints, ['a.safetensors'])
  assert.equal(Object.keys(inventory).includes('errors'), false)
  assert.equal(inventory.errors.length, 1)
  assert.equal(inventory.errors[0].folder, 'clip')
})
