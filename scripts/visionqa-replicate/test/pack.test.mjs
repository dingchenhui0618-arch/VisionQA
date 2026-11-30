import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { collectPackageFiles, crc32, packPackage, readZip, writeZip } from '../pack.mjs'

// 包是发给用户的：要能解开、要有 install.md 与 LICENSE、不许夹带 test/ 与 node_modules，
// 而且同一份源码打两次必须字节一致——否则「 SHA256 稳定」这句话就是假的。

const run = promisify(execFile)
const HERE = path.dirname(fileURLToPath(import.meta.url))
const PACKAGE_DIR = path.join(HERE, '..')
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vq-pack-'))

test('crc32 与标准值一致', () => {
  // "123456789" 的 CRC32 是 0xCBF43926（标准测试向量）
  assert.equal(crc32(Buffer.from('123456789')), 0xcbf43926)
  assert.equal(crc32(Buffer.alloc(0)), 0)
})

test('writeZip / readZip：自己写的包自己能完整读回来（CRC 逐条对）', () => {
  const zip = writeZip([
    { name: 'a/one.txt', data: Buffer.from('hello') },
    { name: 'b/二.txt', data: Buffer.from('中文内容', 'utf8') },
  ])
  const entries = readZip(zip)
  assert.deepEqual(entries.map((entry) => entry.name), ['a/one.txt', 'b/二.txt'])
  assert.equal(entries.every((entry) => entry.crcOk), true)
  assert.equal(entries[1].data.toString('utf8'), '中文内容')
})

test('packPackage：产出 zip，条目齐全，不含 test/ 与 node_modules', () => {
  const result = packPackage({ outDir: path.join(dir, 'out1') })
  assert.equal(fs.existsSync(result.zipPath), true)
  assert.match(path.basename(result.zipPath), /^visionqa-replicate-\d+\.\d+\.\d+\.zip$/)
  assert.ok(result.bytes > 5000, '包太小了，肯定缺文件：' + result.bytes)
  assert.match(result.sha256, /^[0-9a-f]{64}$/)

  const raw = fs.readFileSync(result.zipPath)
  const entries = readZip(raw)
  const names = entries.map((entry) => entry.name)
  for (const required of ['cli.mjs', 'api.mjs', 'render.mjs', 'manifest.mjs', 'pack.mjs', 'install.md', 'LICENSE', 'package.json', 'skill/SKILL.md', 'schema/replicate-1.json']) {
    assert.ok(names.includes('visionqa-replicate/' + required), 'zip 里缺 ' + required)
  }
  assert.equal(names.some((name) => name.includes('/test/')), false, '测试不该跟着发给用户')
  assert.equal(names.some((name) => name.includes('node_modules')), false)
  assert.equal(entries.every((entry) => entry.crcOk), true)
  // 包里那份 manifest.mjs 就是仓库里这份（不是占位文件）
  const shipped = entries.find((entry) => entry.name.endsWith('/manifest.mjs'))
  assert.deepEqual(shipped.data, fs.readFileSync(path.join(PACKAGE_DIR, 'manifest.mjs')))
})

test('packPackage：同一份源码打两次，字节与 SHA256 完全一致', () => {
  const first = packPackage({ outDir: path.join(dir, 'out2a') })
  const second = packPackage({ outDir: path.join(dir, 'out2b') })
  assert.equal(first.sha256, second.sha256, '两次打包的 SHA256 必须一致')
  assert.equal(first.bytes, second.bytes)
  assert.deepEqual(fs.readFileSync(first.zipPath), fs.readFileSync(second.zipPath))
  assert.equal(crypto.createHash('sha256').update(fs.readFileSync(first.zipPath)).digest('hex'), first.sha256)
})

test('collectPackageFiles：缺一个文件就报错，不打残包', () => {
  const broken = path.join(dir, 'broken-package')
  fs.mkdirSync(broken, { recursive: true })
  for (const name of ['cli.mjs', 'api.mjs', 'render.mjs', 'manifest.mjs', 'pack.mjs', 'package.json', 'LICENSE']) {
    fs.writeFileSync(path.join(broken, name), 'x')
  }
  assert.throws(() => collectPackageFiles(broken), /打包缺文件/)
})

test('pack.mjs 自己跑：--json 输出可解析的 SHA256 / 字节数，且与函数调用一致', async () => {
  const outDir = path.join(dir, 'out3')
  const { stdout } = await run(process.execPath, [path.join(PACKAGE_DIR, 'pack.mjs'), '--out', outDir, '--json'], { encoding: 'utf8' })
  const parsed = JSON.parse(stdout)
  assert.match(parsed.sha256, /^[0-9a-f]{64}$/)
  assert.equal(parsed.bytes, fs.statSync(parsed.zipPath).size)
  assert.ok(Array.isArray(parsed.entries) && parsed.entries.length >= 10)
  const direct = packPackage({ outDir: path.join(dir, 'out4') })
  assert.equal(parsed.sha256, direct.sha256, 'CLI 打出来的包与直接调函数必须一致')
})
