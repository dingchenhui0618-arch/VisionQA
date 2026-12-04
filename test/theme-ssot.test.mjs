// 主题色 SSOT（r390）：--muted / --faint / --ink-soft / --ink-faint 的**字面值**只允许在 tokens.css 里出现一次。
// 背景：r382 调对比度时改了 tokens.css 却「线上没变化」——shell.css 与 agents.css 各自又写了一遍字面值把它盖掉了。
// 允许 var(--muted) 这类别名：它指向 SSOT，本身不是第二份定义。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

const ROOT = path.resolve(import.meta.dirname, '..')
const STYLES = path.join(ROOT, 'src', 'styles')
const OWNER = 'tokens.css'
const TOKENS = ['--muted', '--faint', '--ink-soft', '--ink-faint']
const LITERAL_START = ['#', 'rgb(', 'rgba(', 'hsl(', 'hsla(', 'oklch(', 'oklab(']

function offendersIn(name, text) {
  const out = []
  if (name === OWNER) return out
  text.split('\n').forEach((line, index) => {
    const trimmed = line.trim()
    for (const token of TOKENS) {
      // 令牌允许出现在行内任意位置（.a { --muted: #123 } 这种也要抓）
      const at = trimmed.indexOf(token + ':')
      if (at < 0) continue
      const value = trimmed.slice(at + token.length + 1).trim()
      if (LITERAL_START.some((head) => value.startsWith(head))) out.push(name + ':' + (index + 1) + ' ' + trimmed)
    }
  })
  return out
}

const files = fs.readdirSync(STYLES).filter((name) => name.endsWith('.css'))
const offenders = files.flatMap((name) => offendersIn(name, fs.readFileSync(path.join(STYLES, name), 'utf8')))

test('主题色字面值只允许在 tokens.css 里出现一次', () => {
  assert.deepEqual(offenders, [], '这些地方又把主题色写了一遍字面值：\n' + offenders.join('\n'))
})

test('tokens.css 里确实把这四个定义全了（守卫不是空转）', () => {
  const tokens = fs.readFileSync(path.join(STYLES, OWNER), 'utf8')
  for (const token of TOKENS) assert.ok(tokens.includes(token + ':'), '缺少 ' + token)
})

test('别名不算第二份定义；字面值算', () => {
  assert.deepEqual(offendersIn('x.css', '.a { --muted: var(--muted); }'), [])
  assert.equal(offendersIn('x.css', '.a { --muted: #123456; }').length, 1)
  assert.equal(offendersIn('x.css', '  --faint: rgb(1, 2, 3);').length, 1)
})
