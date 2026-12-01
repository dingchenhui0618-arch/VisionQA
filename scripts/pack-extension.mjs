// 打包采集端（r359）：把 extension/ 打成一个可「加载已解压」的 zip，并给出 SHA256。
//
// 用法：node scripts/pack-extension.mjs
// 产物：dist-installer/visionqa-insight-extension-1.0.0.zip + 同目录 SHA256SUMS.txt
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import zlib from 'node:zlib'

const ROOT = process.cwd()
const SRC = path.join(ROOT, 'extension')
const OUT_DIR = path.join(ROOT, 'dist-installer')

function walk(dir, base = '') {
  const out = []
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const rel = path.posix.join(base, entry.name)
    if (entry.isDirectory()) out.push(...walk(path.join(dir, entry.name), rel))
    else out.push(rel)
  }
  return out
}

function crc32(buffer) {
  let crc = ~0
  for (const byte of buffer) {
    crc ^= byte
    for (let i = 0; i < 8; i += 1) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1))
  }
  return ~crc >>> 0
}

// 手写 zip（stored，不压缩）：零依赖，产物在任何解压工具里都正常
function makeZip(files) {
  const parts = []
  const central = []
  let offset = 0
  for (const { name, data } of files) {
    const encoded = Buffer.from(name, 'utf8')
    const body = data
    const crc = crc32(body)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0x0800, 6)
    local.writeUInt16LE(0, 8)
    local.writeUInt16LE(0, 10)
    local.writeUInt16LE(0, 12)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(body.length, 18)
    local.writeUInt32LE(body.length, 22)
    local.writeUInt16LE(encoded.length, 26)
    local.writeUInt16LE(0, 28)
    parts.push(local, encoded, body)
    const cd = Buffer.alloc(46)
    cd.writeUInt32LE(0x02014b50, 0)
    cd.writeUInt16LE(20, 4)
    cd.writeUInt16LE(20, 6)
    cd.writeUInt16LE(0x0800, 8)
    cd.writeUInt16LE(0, 10)
    cd.writeUInt16LE(0, 12)
    cd.writeUInt16LE(0, 14)
    cd.writeUInt32LE(crc, 16)
    cd.writeUInt32LE(body.length, 20)
    cd.writeUInt32LE(body.length, 24)
    cd.writeUInt16LE(encoded.length, 28)
    cd.writeUInt16LE(0, 30)
    cd.writeUInt16LE(0, 32)
    cd.writeUInt16LE(0, 34)
    cd.writeUInt16LE(0, 36)
    cd.writeUInt32LE(0, 38)
    cd.writeUInt32LE(offset, 42)
    central.push(cd, encoded)
    offset += local.length + encoded.length + body.length
  }
  const centralBuffer = Buffer.concat(central)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(0, 4)
  end.writeUInt16LE(0, 6)
  end.writeUInt16LE(files.length, 8)
  end.writeUInt16LE(files.length, 10)
  end.writeUInt32LE(centralBuffer.length, 12)
  end.writeUInt32LE(offset, 16)
  end.writeUInt16LE(0, 20)
  return Buffer.concat([...parts, centralBuffer, end])
}

const manifest = JSON.parse(fs.readFileSync(path.join(SRC, 'manifest.json'), 'utf8'))
const names = walk(SRC).map((rel) => rel.split(path.sep).join('/')).filter((rel) => !rel.endsWith('.md'))
const files = names.map((rel) => ({ name: 'visionqa-insight/' + rel, data: fs.readFileSync(path.join(SRC, rel)) }))
// 顶层 README 一起放进去（安装说明跟着包走）
files.push({ name: 'visionqa-insight/README.md', data: fs.readFileSync(path.join(SRC, 'README.md')) })

const zip = makeZip(files)
fs.mkdirSync(OUT_DIR, { recursive: true })
const zipName = 'visionqa-insight-extension-' + manifest.version + '.zip'
const zipPath = path.join(OUT_DIR, zipName)
fs.writeFileSync(zipPath, zip)
const sha = createHash('sha256').update(zip).digest('hex')
fs.writeFileSync(path.join(OUT_DIR, 'SHA256SUMS.txt'), sha + '  ' + zipName + '\n')
// 站点下载目录也放一份：这个目录进仓库，CI 才能核对「public 里的 zip 与这里一致」。
// （dist-installer/ 是构建产物、不入库，只有它的话 CI 上必然 ENOENT —— r359 的 CI 就这么红过一次）
const PUBLIC_DIR = path.join(ROOT, 'public', 'downloads')
fs.mkdirSync(PUBLIC_DIR, { recursive: true })
fs.writeFileSync(path.join(PUBLIC_DIR, zipName), zip)
fs.writeFileSync(path.join(PUBLIC_DIR, 'SHA256SUMS.txt'), sha + '  ' + zipName + '\n')
console.log('打包完成：' + zipPath)
console.log('大小 ' + zip.length + ' 字节 · 文件 ' + files.length + ' 个')
console.log('SHA256 ' + sha)
