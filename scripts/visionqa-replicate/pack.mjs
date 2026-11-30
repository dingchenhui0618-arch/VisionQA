// 打包成可以发给用户的 zip（visionqa-replicate）。
//
// 为什么自己写 zip 而不是调 Compress-Archive / zip：
//   1) 同一份源码每次打出来必须字节一致（时间戳固定为 1980-01-01，条目按名字排序），
//      否则「SHA256 稳定」这句话就是假的，用户没法拿哈希核对版本；
//   2) 用户的机器上不一定有 zip 命令，也不想为了打个包去依赖 PowerShell 的转义规则；
//   3) 只存不压（store）+ UTF-8 名字，几十 KB 的包没必要压，实现也短。
//
// 包内不含 AGPL 代码，也不含 ffmpeg 二进制：ffmpeg 由用户本机自备（见 install.md / LICENSE）。
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const PACKAGE_DIR = path.dirname(fileURLToPath(import.meta.url))
export const TOP_DIR = 'visionqa-replicate'
export const PACKAGE_FILES = Object.freeze([
  'cli.mjs',
  'api.mjs',
  'render.mjs',
  'manifest.mjs',
  'pack.mjs',
  'install.md',
  'LICENSE',
  'package.json',
  path.join('skill', 'SKILL.md'),
  path.join('schema', 'replicate-1.json'),
])
export const EXCLUDED_DIRS = Object.freeze(['node_modules', 'test', 'dist-installer', '.tmp'])

let CRC_TABLE = null

function crcTable() {
  if (CRC_TABLE) return CRC_TABLE
  const table = new Int32Array(256)
  for (let index = 0; index < 256; index += 1) {
    let value = index
    for (let bit = 0; bit < 8; bit += 1) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1
    table[index] = value
  }
  CRC_TABLE = table
  return table
}

export function crc32(buffer) {
  const table = crcTable()
  let value = 0xffffffff
  for (const byte of buffer) value = table[(value ^ byte) & 0xff] ^ (value >>> 8)
  return (value ^ 0xffffffff) >>> 0
}

// DOS 时间固定：1980-01-01 00:00:00（DOS 日期最小合法值 0x0021）。
const DOS_TIME = 0
const DOS_DATE = 0x0021
const UTF8_FLAG = 0x0800

/** 按给定顺序、固定时间戳写出一个 store 方式的 zip（同一输入 → 同一字节）。 */
export function writeZip(entries = []) {
  const locals = []
  const centrals = []
  let offset = 0
  for (const entry of entries) {
    const name = Buffer.from(String(entry.name), 'utf8')
    const data = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(String(entry.data || ''), 'utf8')
    const crc = crc32(data)

    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(UTF8_FLAG, 6)
    local.writeUInt16LE(0, 8)
    local.writeUInt16LE(DOS_TIME, 10)
    local.writeUInt16LE(DOS_DATE, 12)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(data.length, 18)
    local.writeUInt32LE(data.length, 22)
    local.writeUInt16LE(name.length, 26)
    local.writeUInt16LE(0, 28)
    locals.push(local, name, data)

    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(UTF8_FLAG, 8)
    central.writeUInt16LE(0, 10)
    central.writeUInt16LE(DOS_TIME, 12)
    central.writeUInt16LE(DOS_DATE, 14)
    central.writeUInt32LE(crc, 16)
    central.writeUInt32LE(data.length, 20)
    central.writeUInt32LE(data.length, 24)
    central.writeUInt16LE(name.length, 28)
    central.writeUInt16LE(0, 30)
    central.writeUInt16LE(0, 32)
    central.writeUInt16LE(0, 34)
    central.writeUInt16LE(0, 36)
    central.writeUInt32LE(0, 38)
    central.writeUInt32LE(offset, 42)
    centrals.push(central, name)

    offset += local.length + name.length + data.length
  }
  const centralBuffer = Buffer.concat(centrals)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(0, 4)
  end.writeUInt16LE(0, 6)
  end.writeUInt16LE(entries.length, 8)
  end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(centralBuffer.length, 12)
  end.writeUInt32LE(offset, 16)
  end.writeUInt16LE(0, 20)
  return Buffer.concat([...locals, centralBuffer, end])
}

/** 读回 zip 的中央目录并逐条校验 CRC（打包测试与 --verify 用，不依赖外部工具）。 */
export function readZip(buffer) {
  const endOffset = buffer.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]))
  if (endOffset < 0) throw new Error('不是 zip：找不到中央目录结束记录')
  const count = buffer.readUInt16LE(endOffset + 10)
  const centralOffset = buffer.readUInt32LE(endOffset + 16)
  const entries = []
  let cursor = centralOffset
  for (let index = 0; index < count; index += 1) {
    if (buffer.readUInt32LE(cursor) !== 0x02014b50) throw new Error('中央目录坏了：第 ' + index + ' 条不是 0x02014b50')
    const crc = buffer.readUInt32LE(cursor + 16)
    const size = buffer.readUInt32LE(cursor + 24)
    const nameLength = buffer.readUInt16LE(cursor + 28)
    const extraLength = buffer.readUInt16LE(cursor + 30)
    const commentLength = buffer.readUInt16LE(cursor + 32)
    const localOffset = buffer.readUInt32LE(cursor + 42)
    const name = buffer.toString('utf8', cursor + 46, cursor + 46 + nameLength)
    cursor += 46 + nameLength + extraLength + commentLength

    if (buffer.readUInt32LE(localOffset) !== 0x04034b50) throw new Error('本地头坏了：' + name)
    const localNameLength = buffer.readUInt16LE(localOffset + 26)
    const localExtraLength = buffer.readUInt16LE(localOffset + 28)
    const dataStart = localOffset + 30 + localNameLength + localExtraLength
    const data = buffer.subarray(dataStart, dataStart + size)
    entries.push({ name, size, crcOk: crc32(data) === crc, data })
  }
  return entries
}

/** 只收白名单里的文件：test/、node_modules、dist-installer 一律不进口袋。 */
export function collectPackageFiles(dir = PACKAGE_DIR) {
  const entries = []
  for (const relative of PACKAGE_FILES) {
    const file = path.join(dir, relative)
    if (!fs.existsSync(file)) throw new Error('打包缺文件：' + relative + '（先补齐再打，别打一个残包发给用户）')
    const parts = relative.split(/[\\/]+/)
    if (parts.some((part) => EXCLUDED_DIRS.includes(part))) throw new Error('白名单里混进了不该发的目录：' + relative)
    entries.push({ name: TOP_DIR + '/' + parts.join('/'), data: fs.readFileSync(file) })
  }
  entries.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0))
  return entries
}

export function packPackage({ dir = PACKAGE_DIR, outDir = '', version = '' } = {}) {
  const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'))
  const release = String(version || pkg.version || '0.0.0')
  const target = path.resolve(outDir || path.join(dir, '..', '..', 'dist-installer'))
  fs.mkdirSync(target, { recursive: true })
  const zipPath = path.join(target, 'visionqa-replicate-' + release + '.zip')
  const entries = collectPackageFiles(dir)
  const zip = writeZip(entries)
  fs.writeFileSync(zipPath, zip)
  const sha256 = crypto.createHash('sha256').update(zip).digest('hex')
  return {
    zipPath,
    bytes: zip.length,
    sha256,
    version: release,
    entries: entries.map((entry) => entry.name),
    zip,
  }
}

function printUsage(out) {
  out.write(
    [
      '用法：node pack.mjs [--out <目录>] [--json]',
      '',
      '  打一个 visionqa-replicate-<version>.zip，并打印 SHA256 与字节数。',
      '  默认输出到 <仓库>/dist-installer/（这个目录不该进 git，发给用户的是 zip 本身）。',
      '',
    ].join('\n'),
  )
}

export function main(argv = process.argv.slice(2), io = {}) {
  const out = io.out || process.stdout
  const err = io.err || process.stderr
  const args = [...argv]
  let outDir = ''
  let json = false
  while (args.length) {
    const raw = String(args.shift())
    if (raw === '--help' || raw === '-h') {
      printUsage(out)
      return 0
    }
    if (raw === '--json') {
      json = true
      continue
    }
    if (raw === '--out') {
      outDir = String(args.shift() || '')
      if (!outDir) {
        err.write('--out 后面要跟一个目录\n')
        return 2
      }
      continue
    }
    if (raw.startsWith('--out=')) {
      outDir = raw.slice('--out='.length)
      continue
    }
    err.write('不认识的参数：' + raw + '\n')
    printUsage(err)
    return 2
  }
  const result = packPackage({ outDir })
  if (json) {
    out.write(JSON.stringify({ zipPath: result.zipPath, bytes: result.bytes, sha256: result.sha256, version: result.version, entries: result.entries }, null, 2) + '\n')
    return 0
  }
  out.write('打包完成：' + result.zipPath + '\n')
  out.write('版本 ' + result.version + ' / 条目 ' + result.entries.length + ' 个 / ' + result.bytes + ' 字节\n')
  out.write('sha256: ' + result.sha256 + '\n')
  for (const name of result.entries) out.write('  ' + name + '\n')
  return 0
}

const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))
if (invokedDirectly) {
  process.exitCode = main()
}
