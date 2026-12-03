import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  appendSkillFile,
  deleteSkillFile,
  ensureSkill,
  listSkills,
  MAX_SKILL_FILE_BYTES,
  mkdirSkill,
  parseSummary,
  readSkillFile,
  skillFiles,
  writeSkillFile,
} from '../lib/skillpack.js'

async function makeDataDir(t) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-skillpack-test-'))
  t.after(async () => {
    await rm(dir, { recursive: true, force: true })
  })
  return dir
}

test('ensureSkill 生成模板，第二次调用不覆盖', async (t) => {
  const dataDir = await makeDataDir(t)
  const first = await ensureSkill(dataDir, 'wf-1', { name: '测试工作流', summary: '生成一张图' })
  assert.equal(first.created, true)
  assert.ok(first.path.endsWith('SKILL.md'))
  const content = await readSkillFile(dataDir, 'wf-1')
  assert.match(content, /^---\n/)
  assert.match(content, /summary: 生成一张图/)
  assert.match(content, /# 测试工作流/)
  assert.match(content, /comfyui_run \{ workflowId: "wf-1", parameters: \{ \.\.\. \} \}/)

  const second = await ensureSkill(dataDir, 'wf-1', { name: '另一个名字', summary: '不应覆盖' })
  assert.equal(second.created, false)
  assert.equal(second.path, first.path)
  assert.equal(await readSkillFile(dataDir, 'wf-1'), content)
})

test('readSkillFile / writeSkillFile：默认 SKILL.md、嵌套目录与 256KB 上限', async (t) => {
  const dataDir = await makeDataDir(t)
  const write = await writeSkillFile(dataDir, 'wf-2', 'notes/a.md', '# 笔记\n')
  assert.equal(write.bytes, Buffer.byteLength('# 笔记\n', 'utf8'))
  assert.equal(await readSkillFile(dataDir, 'wf-2', 'notes/a.md'), '# 笔记\n')

  await writeSkillFile(dataDir, 'wf-2', 'SKILL.md', '# 主文件\n')
  assert.equal(await readSkillFile(dataDir, 'wf-2'), '# 主文件\n')

  const exact = 'x'.repeat(MAX_SKILL_FILE_BYTES)
  await writeSkillFile(dataDir, 'wf-2', 'exact.md', exact)
  assert.equal((await readSkillFile(dataDir, 'wf-2', 'exact.md')).length, MAX_SKILL_FILE_BYTES)

  await assert.rejects(writeSkillFile(dataDir, 'wf-2', 'too-big.md', `${exact}x`), /256KB/)
  await assert.rejects(readSkillFile(dataDir, 'wf-2', 'missing.md'), /不存在/)
})

test('appendSkillFile：文件不存在时创建，存在时追加', async (t) => {
  const dataDir = await makeDataDir(t)
  await appendSkillFile(dataDir, 'wf-3', 'SKILL.md', '# 标题\n')
  assert.equal(await readSkillFile(dataDir, 'wf-3'), '# 标题\n')
  await appendSkillFile(dataDir, 'wf-3', 'SKILL.md', '第二行\n')
  assert.equal(await readSkillFile(dataDir, 'wf-3'), '# 标题\n第二行\n')
  await appendSkillFile(dataDir, 'wf-3', 'sub/日志.md', '日志\n')
  assert.equal(await readSkillFile(dataDir, 'wf-3', 'sub/日志.md'), '日志\n')
})

test('listSkills：空目录、技能包统计、frontmatter name/summary', async (t) => {
  const dataDir = await makeDataDir(t)
  assert.deepEqual(await listSkills(dataDir), [])

  await writeSkillFile(
    dataDir,
    'wf-a',
    'SKILL.md',
    '---\nname: 图像生成\nsummary: 用提示词生成图片\n---\n\n# 图像生成\n\n说明\n',
  )
  await writeSkillFile(dataDir, 'wf-a', 'notes/tips.md', '提示\n')
  await writeSkillFile(dataDir, 'wf-b', 'SKILL.md', '# 视频工作流\n')

  const skills = await listSkills(dataDir)
  assert.equal(skills.length, 2)
  const a = skills.find((item) => item.workflowId === 'wf-a')
  assert.equal(a.name, '图像生成')
  assert.equal(a.summary, '用提示词生成图片')
  assert.equal(a.files, 2)
  assert.ok(a.bytes > 0)
  assert.ok(a.modified > 0)
  const b = skills.find((item) => item.workflowId === 'wf-b')
  assert.equal(b.name, '视频工作流')
  assert.equal(b.summary, '视频工作流')
  assert.equal(b.files, 1)
})

test('skillFiles：递归列文件并跳过符号链接', async (t) => {
  const dataDir = await makeDataDir(t)
  const skillDir = join(dataDir, 'skills', 'wf-4')
  await mkdir(join(skillDir, 'assets'), { recursive: true })
  await writeFile(join(skillDir, 'SKILL.md'), '# A\n')
  await writeFile(join(skillDir, 'assets', 'cover.png'), Buffer.from([1, 2, 3, 4]))
  const files = await skillFiles(dataDir, 'wf-4')
  assert.deepEqual(
    files.map((file) => file.path),
    ['SKILL.md', 'assets/cover.png'],
  )
  assert.equal(files.find((file) => file.path === 'assets/cover.png').bytes, 4)

  try {
    await symlink(join(dataDir, 'outside.txt'), join(skillDir, 'link.txt'))
    assert.deepEqual((await skillFiles(dataDir, 'wf-4')).map((file) => file.path), ['SKILL.md', 'assets/cover.png'])
  } catch (error) {
    // Windows 未开启开发者模式时可能不允许创建符号链接；实现已处理，这里不因环境失败。
    if (error?.code !== 'EPERM' && error?.code !== 'EACCES') throw error
  }
})

test('技能文件读写拒绝符号链接', async (t) => {
  const dataDir = await makeDataDir(t)
  const skillDir = join(dataDir, 'skills', 'wf-link')
  await mkdir(skillDir, { recursive: true })
  const outside = join(dataDir, 'outside.txt')
  await writeFile(outside, 'outside\n')
  try {
    await symlink(outside, join(skillDir, 'SKILL.md'))
  } catch (error) {
    if (error?.code === 'EPERM' || error?.code === 'EACCES') return
    throw error
  }
  await assert.rejects(readSkillFile(dataDir, 'wf-link'), /符号链接/)
  await assert.rejects(writeSkillFile(dataDir, 'wf-link', 'SKILL.md', 'x'), /符号链接/)
  await assert.rejects(appendSkillFile(dataDir, 'wf-link', 'SKILL.md', 'x'), /符号链接/)
  await assert.rejects(ensureSkill(dataDir, 'wf-link'), /符号链接/)
  assert.equal(await readFile(outside, 'utf8'), 'outside\n')
})

test('deleteSkillFile：只删文件，目录与缺失文件报错', async (t) => {
  const dataDir = await makeDataDir(t)
  await writeSkillFile(dataDir, 'wf-5', 'sub/a.md', 'x')
  assert.equal(await readSkillFile(dataDir, 'wf-5', 'sub/a.md'), 'x')
  await deleteSkillFile(dataDir, 'wf-5', 'sub/a.md')
  await assert.rejects(readSkillFile(dataDir, 'wf-5', 'sub/a.md'), /不存在/)
  await assert.rejects(deleteSkillFile(dataDir, 'wf-5', 'sub'), /目录/)
  await assert.rejects(deleteSkillFile(dataDir, 'wf-5', 'missing.md'), /不存在/)
})

test('mkdirSkill：创建多级目录并返回绝对路径', async (t) => {
  const dataDir = await makeDataDir(t)
  const result = await mkdirSkill(dataDir, 'wf-6', 'assets/images')
  assert.equal(result.path, join(await realpath(dataDir), 'skills', 'wf-6', 'assets', 'images'))
  assert.equal((await stat(result.path)).isDirectory(), true)
  await assert.rejects(mkdirSkill(dataDir, 'wf-6', '../escape'), /\.\./)
})

test('路径穿越与非法路径全部拒绝', async (t) => {
  const dataDir = await makeDataDir(t)
  const badPaths = ['', '../outside.md', '..\\outside.md', '/outside.md', 'C:\\outside.md', 'C:outside.md', 'a/../../b.md', 'a//b.md']
  for (const path of badPaths) {
    await assert.rejects(writeSkillFile(dataDir, 'wf-7', path, 'x'), /relativePath|相对路径|盘符|反斜杠|空段|\.\./)
    await assert.rejects(readSkillFile(dataDir, 'wf-7', path), /relativePath|相对路径|盘符|反斜杠|空段|\.\./)
  }
  const badIds = ['', '..', '../wf', '..\\wf', '/wf', 'C:\\wf', 'C:wf']
  for (const id of badIds) {
    await assert.rejects(ensureSkill(dataDir, id), /workflowId|非法字符/)
  }
})

test('parseSummary：frontmatter summary 优先，否则取标题', () => {
  assert.equal(parseSummary('---\nname: x\nsummary: 一句话摘要\n---\n\n# 标题\n'), '一句话摘要')
  assert.equal(parseSummary('# 一级标题\n\n正文\n'), '一级标题')
  assert.equal(parseSummary('---\nname: x\n---\n\n## 二级标题\n'), '二级标题')
  assert.equal(parseSummary(''), '')
  assert.equal(parseSummary('普通文本\n第二行'), '普通文本')
})
