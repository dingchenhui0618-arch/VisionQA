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

// 存量的两个死页面：T-1 删除任务里一次清理掉；删除前用白名单钉住，避免又有新的悄悄长出来
const UNREACHABLE_ALLOWLIST = ['src/pages/OverviewPage.tsx', 'src/pages/ReviewPage.tsx']

test('src 不许直接 import server（跨层依赖）', () => {
  assert.deepEqual(report.crossLayer, [], '这些文件越层了：\n' + report.crossLayer.map((item) => item.file + ' → ' + item.spec).join('\n'))
})

test('src 内部不许有循环依赖', () => {
  assert.deepEqual(report.cycles, [], '循环依赖：\n' + report.cycles.map((cycle) => cycle.join(' → ')).join('\n'))
})

test('不许新增无引用的页面（存量两条在任务池里等删除）', () => {
  const extra = report.unreachablePages.filter((file) => !UNREACHABLE_ALLOWLIST.includes(file))
  assert.deepEqual(extra, [], '这些页面没人 import，要么接进路由要么删掉：\n' + extra.join('\n'))
})

test('存量死页面确实还在（白名单不是空转）；删完后这条会把这个测试逼着改小', () => {
  for (const file of UNREACHABLE_ALLOWLIST) {
    assert.ok(report.unreachablePages.includes(file), file + ' 已经不在了：T-1 做完后请把它从白名单删掉')
  }
})
