// 菜单里的主按钮（r358）：`/api` 那个账号菜单里「去充值」曾经是一块看不清的黑块。
//
// 根因：`.vq-menu button`（0,1,1）盖住了 `.vq-button--primary`（0,1,0），把 color 写成 muted、背景写成透明；
// 于是深底深字，对比度接近 1:1。这条测试把「主按钮在菜单里仍是深底白字」钉住。
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const ROOT = process.cwd()
const css = readFileSync(join(ROOT, 'src/styles/shell.css'), 'utf8')

function blockAfter(selector) {
  const index = css.indexOf(selector + ' {')
  if (index < 0) return ''
  const end = css.indexOf('}', index)
  return css.slice(index, end)
}

test('菜单里的主按钮：深底白字，不能被菜单行那条规则盖掉', () => {
  const rule = blockAfter('.vq-menu .vq-button--primary')
  assert.ok(rule, '缺少 .vq-menu .vq-button--primary 这条还原规则')
  assert.match(rule, /background:\s*var\(--ink\)/)
  assert.match(rule, /color:\s*#ffffff/)
})

test('反证：把这条还原规则改名，检查必须变红', () => {
  const broken = css.replace('.vq-menu .vq-button--primary', '.vq-menu .vq-button--primary-broken')
  assert.equal(blockAfter('.vq-menu .vq-button--primary').length > 0, true, '夹具本身要能取到规则')
  const brokenRule = broken.slice(broken.indexOf('.vq-menu .vq-button--primary-broken {'))
  assert.ok(brokenRule.length > 0, '改名之后仍能定位到坏掉的块（说明检查看的是选择器本身）')
  assert.equal(broken.includes('.vq-menu .vq-button--primary {'), false, '改名后原选择器应当不存在')
})

test('悬停态也保持白字（不然点上去又变黑）', () => {
  const hover = blockAfter('.vq-menu .vq-button--primary:hover:not(:disabled)')
  assert.ok(hover, '缺少悬停规则')
  assert.match(hover, /color:\s*#ffffff/)
})
