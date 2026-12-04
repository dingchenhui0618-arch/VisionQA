// 格式化函数 SSOT（arch/R5）：数量、时长、字节、秒数、时间戳的展示实现只允许在 src/lib/format.ts 里定义一次。
// 背景：formatCount / formatDuration 原先长在 api 层（页面反过来从 API 模块拿展示函数），
// formatBytes 在三个页面各写一份；api/agents 里还有一个同名不同义的 formatClock（ISO → HH:mm）。
// 例外：admin/data.ts 的 formatDuration(ms) 是「运行耗时」的毫秒口径，与展示时长语义不同，保持独立。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

const ROOT = path.resolve(import.meta.dirname, '..')
const SRC = path.join(ROOT, 'src')
const OWNER = 'src/lib/format.ts'
const NAMES = ['formatCount', 'formatMediaClock', 'formatClipSeconds', 'formatBytes', 'formatIsoClock']

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) walk(full, out)
    else if (/\.(ts|tsx)$/.test(entry.name)) out.push(full)
  }
  return out
}

const isDefinition = (line) => {
  const text = line.trim()
  if (text.startsWith('//') || text.startsWith('*')) return false
  return NAMES.some((name) => new RegExp('^(export )?(const|function) ' + name + '\\b').test(text))
}

const files = walk(SRC).map((file) => ({ rel: path.relative(ROOT, file).replace(/\\/g, '/'), text: fs.readFileSync(file, 'utf8') }))
const duplicates = []
for (const file of files) {
  if (file.rel === OWNER) continue
  file.text.split('\n').forEach((line, index) => { if (isDefinition(line)) duplicates.push(file.rel + ':' + (index + 1) + ' ' + line.trim()) })
}

test('格式化函数只允许在 lib/format.ts 定义一次', () => {
  assert.deepEqual(duplicates, [], '这些地方又写了一份格式化函数：\n' + duplicates.join('\n'))
})

test('API 层不许导出展示格式化（它只是传输契约）', () => {
  const apiDir = path.join(SRC, 'api')
  const offenders = fs.readdirSync(apiDir)
    .filter((name) => name.endsWith('.ts'))
    .filter((name) => {
      const text = fs.readFileSync(path.join(apiDir, name), 'utf8')
      return NAMES.some((token) => text.includes('export function ' + token))
    })
  assert.deepEqual(offenders, [])
})

test('反证：在别处写一份会被抓出来（守卫不是空转）', () => {
  assert.equal(isDefinition('export function formatBytes(value: number) { return String(value) }'), true)
  assert.equal(isDefinition('// export function formatBytes(value: number)'), false)
})
