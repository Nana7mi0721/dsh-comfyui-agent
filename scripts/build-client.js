import { readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const outputPath = join(root, 'lib/client.js')
const sourcePaths = [
  join(root, 'lib/client/settings.js'),
  join(root, 'lib/client/panel.js'),
  join(root, 'lib/client/main.js'),
]

/**
 * 统一源码换行，避免 Windows 与 CI 生成结果不同。
 * @param {string} text - 文件内容。
 * @returns {string} LF 换行内容。
 */
function normalizeNewlines(text) {
  return text.replace(/\r\n/g, '\n')
}

/**
 * 将源码片段缩进到模块工厂内部。
 * @param {string} text - 源码片段。
 * @param {number} spaces - 缩进空格数。
 * @returns {string} 缩进后的文本。
 */
function indent(text, spaces) {
  const prefix = ' '.repeat(spaces)
  return text
    .split('\n')
    .map((line) => (line === '' ? '' : `${prefix}${line}`))
    .join('\n')
}

/**
 * 生成浏览器可直接加载的单文件客户端 bundle。
 * @returns {Promise<string>} bundle 文本。
 */
async function buildClient() {
  const sources = await Promise.all(sourcePaths.map(async (path) => {
    const source = normalizeNewlines(await readFile(path, 'utf8')).trim()
    return indent(source, 4)
  }))

  return `/**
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

${sources.join('\n\n')}

    return createClientModule()
  },
})
`
}

const generated = await buildClient()

if (process.argv.includes('--check')) {
  let current = ''
  try {
    current = normalizeNewlines(await readFile(outputPath, 'utf8'))
  } catch (error) {
    console.error(`无法读取 ${outputPath}：${error.message}`)
    process.exitCode = 1
  }
  if (process.exitCode === 1) {
    // 读取失败时保留具体错误，不再报告过期。
  } else if (current !== generated) {
    console.error('lib/client.js 与 lib/client/ 源码不同步，请运行 npm run build:client。')
    process.exitCode = 1
  } else {
    console.log('lib/client.js 与源码一致。')
  }
} else {
  await writeFile(outputPath, generated)
  console.log(`已生成 lib/client.js（${Buffer.byteLength(generated)} 字节）。`)
}
