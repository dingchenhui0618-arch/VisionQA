#!/usr/bin/env node
// 架构扫描（arch/scan）：把「靠人记」的架构事实变成可重复执行的报告。
//   node scripts/arch/scan.mjs            → 人类可读报告
//   node scripts/arch/scan.mjs --json     → 机器可读（守卫测试用）
import fs from 'node:fs'
import path from 'node:path'

const ROOT = process.cwd()
const SRC = path.join(ROOT, 'src')
const SERVER = path.join(ROOT, 'server')

const read = (file) => fs.readFileSync(file, 'utf8')
function walk(dir, exts, out = []) {
  if (!fs.existsSync(dir)) return out
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name.startsWith('.tmp')) continue
      walk(full, exts, out)
    } else if (exts.test(entry.name)) out.push(full)
  }
  return out
}

const rel = (file) => path.relative(ROOT, file).replace(/\\/g, '/')
const importsOf = (source) => {
  const out = []
  // 也要认「副作用导入」：import './App.css' 没有 from 关键字，漏了它会把所有 CSS 都判成没人用
  const re = /(?:from\s+|import\s*\(|require\s*\(|import\s+)['"]([^'"]+)['"]/g
  let match
  while ((match = re.exec(source))) out.push(match[1].replace(/\\/g, '/'))
  return out
}
const baseName = (spec) => spec.split('/').pop().replace(/\.(ts|tsx|mjs|js)$/, '')

const tsFiles = walk(SRC, /\.(ts|tsx)$/)
const serverFiles = walk(SERVER, /\.mjs$/)
const sourceText = new Map([...tsFiles, ...serverFiles].map((file) => [rel(file), read(file)]))

// 1) 页面可达性：src/pages 下的页面必须被别的 src 文件 import
const pageFiles = tsFiles.map(rel).filter((file) => file.startsWith('src/pages/'))
const srcEntries = [...sourceText.entries()].filter(([file]) => file.startsWith('src/'))
const unreachablePages = pageFiles
  .filter((self) => {
    const name = baseName(self)
    return !srcEntries.some(([other, text]) => other !== self && importsOf(text).some((spec) => baseName(spec) === name))
  })

// 2) 重复实现：domain / lib / server 里同名模块（后缀不同也算）
const dupByBase = []
const seen = new Map()
for (const file of [...tsFiles, ...serverFiles].map(rel)) {
  if (!file.includes('/domain/') && !file.includes('/lib/') && !file.startsWith('server/')) continue
  const base = baseName(file)
  if (!seen.has(base)) seen.set(base, [])
  seen.get(base).push(rel(file))
}
for (const [base, files] of seen) if (files.length > 1) dupByBase.push({ base, files })

// 3) 跨层依赖：src 直接 import server 的
const crossLayer = []
for (const [file, text] of sourceText) {
  if (!file.startsWith('src/')) continue
  for (const spec of importsOf(text)) {
    if (spec.includes('/server/') || spec.startsWith('server/')) crossLayer.push({ file, spec })
  }
}

// 4) 循环依赖（只查 src 内部相对导入）
const graph = new Map()
for (const file of tsFiles) {
  const targets = []
  for (const spec of importsOf(read(file))) {
    if (!spec.startsWith('.')) continue
    const dir = path.dirname(path.join(ROOT, rel(file)))
    const base = path.resolve(dir, spec)
    for (const candidate of [base + '.ts', base + '.tsx', base + '/index.ts', base + '/index.tsx']) {
      if (fs.existsSync(candidate)) { targets.push(rel(candidate)); break }
    }
  }
  graph.set(rel(file), targets)
}
const cycles = []
const state = new Map()
function dfs(node, stack) {
  if (state.get(node) === 'done') return
  state.set(node, 'visiting')
  for (const next of graph.get(node) || []) {
    if (state.get(next) === 'visiting') {
      const at = stack.indexOf(next)
      cycles.push(stack.slice(at).concat(next))
      continue
    }
    dfs(next, stack.concat(next))
  }
  state.set(node, 'done')
}
for (const node of graph.keys()) if (!state.get(node)) dfs(node, [node])

// 5) 没有被任何源文件引入的 CSS（r390 删掉两个页面后，这份检查挡住了「样式跟着页面死掉却没人发现」）
const cssFiles = walk(SRC, /\.css$/).map(rel)
const unimportedCss = cssFiles.filter((file) => {
  const name = path.basename(file).replace(/\.css$/, '')
  return ![...sourceText.entries()].some(([other, source]) =>
    other !== file && importsOf(source).some((spec) => spec.replace(/\\/g, '/').endsWith(name + '.css')),
  )
})
// 6) 超大文件：>1200 行 或 >90KB
const bigFiles = [...sourceText.entries()]
  .map(([file, text]) => ({ file, kb: Math.round(text.length / 1024), lines: text.split('\n').length }))
  .filter((item) => item.lines > 1200 || item.kb > 90)
  .sort((a, b) => b.lines - a.lines)

const report = { generatedAt: new Date().toISOString(), counts: { ts: tsFiles.length, server: serverFiles.length }, unreachablePages, dupByBase, crossLayer, cycles, unimportedCss, bigFiles }

if (process.argv.includes('--json')) {
  process.stdout.write(JSON.stringify(report, null, 2))
} else {
  console.log('文件：src ' + tsFiles.length + ' 个 TS/TSX，server ' + serverFiles.length + ' 个 MJS')
  console.log('\n[1] 无引用的页面（没人 import、也不是入口）')
  for (const file of unreachablePages) console.log('  · ' + file)
  if (!unreachablePages.length) console.log('  （无）')
  console.log('\n[2] 同名模块（domain / lib / server）')
  for (const item of dupByBase) console.log('  · ' + item.base + ' → ' + item.files.join(', '))
  if (!dupByBase.length) console.log('  （无）')
  console.log('\n[3] 跨层依赖（src 直接 import server）')
  for (const item of crossLayer) console.log('  · ' + item.file + ' → ' + item.spec)
  if (!crossLayer.length) console.log('  （无）')
  console.log('\n[4] 循环依赖（' + cycles.length + ' 条）')
  for (const cycle of cycles.slice(0, 12)) console.log('  · ' + cycle.join(' → '))
  if (!cycles.length) console.log('  （无）')
  console.log('\n[5] 没有被引入的 CSS')
  for (const file of unimportedCss) console.log('  · ' + file)
  if (!unimportedCss.length) console.log('  （无）')
  console.log('\n[6] 超大文件（>1200 行 或 >90KB）')
  for (const item of bigFiles.slice(0, 15)) console.log('  · ' + item.file + '  ' + item.lines + ' 行 / ' + item.kb + 'KB')
  if (!bigFiles.length) console.log('  （无）')
}