// 架构守卫（r390）：把「说好的架构」变成 CI 会红的事实。
//   1. src 不许直接 import server（跨层依赖）
//   2. src 内部不许出现循环依赖
//   3. 不许新增「没人 import 的页面」（存量两条已登记，删掉后这里再收紧）
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import path from 'node:path'

const ROOT = path.resolve(import.meta.dirname, '..')
const report = JSON.parse(execFileSync(process.execPath, ['scripts/arch/scan.mjs', '--json'], { cwd: ROOT, encoding: 'utf8' }))

// r390 T-1 已完成：两个死页面删掉了，白名单清零；以后任何新增无引用页面都直接红

test('src 不许直接 import server（跨层依赖）', () => {
  assert.deepEqual(report.crossLayer, [], '这些文件越层了：\n' + report.crossLayer.map((item) => item.file + ' → ' + item.spec).join('\n'))
})

test('src 内部不许有循环依赖', () => {
  assert.deepEqual(report.cycles, [], '循环依赖：\n' + report.cycles.map((cycle) => cycle.join(' → ')).join('\n'))
})

test('没有被任何源文件引入的 CSS 一律红（页面死掉时样式不许留在原地）', () => {
  assert.deepEqual(report.unimportedCss, [], '这些 CSS 没人 import：\n' + report.unimportedCss.join('\n'))
})

test('任何页面都必须有人 import（无引用页面一律红）', () => {
  assert.deepEqual(report.unreachablePages, [], '这些页面没人 import，要么接进路由要么删掉：\n' + report.unreachablePages.join('\n'))
})
