// 本地渲染（visionqa-replicate v1）。
//
// 诚实边界（装不出来就说清楚，不假装）：
//   v1 **没有动效引擎**。这一步只做「分镜图 → 预览成片」——把给定图片按顺序做成定帧拼接，
//   或（没有图时）一张纯色底 + 标题文字，输出 h264/mp4。manifest 里写死
//   renderer: 'preview-montage' / engine: 'none'，不冒充动效引擎出的片。
//
// 二进制解析与 server/replicate-agent.mjs 同一套判断：静态包优先（ffmpeg-static / ffprobe-static），
// 找不到就退到 PATH 上的 ffmpeg / ffprobe，再不行就报错退出——绝不写一个空文件冒充成片。
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const run = promisify(execFile)

export const RENDERER = 'preview-montage'
export const ENGINE = 'none'
export const RATIO_SIZES = Object.freeze({ '9:16': [720, 1280], '16:9': [1280, 720], '1:1': [720, 720] })
export const RATIO_VALUES = Object.freeze({ '9:16': 9 / 16, '16:9': 16 / 9, '1:1': 1 })
export const RATIO_TOLERANCE = 0.02
export const BLACK_LUMA_MIN = 12
export const MAX_PREVIEW_SEC = 15
export const MIN_BYTES = 2048
export const FONT_CANDIDATES = Object.freeze([
  'C:/Windows/Fonts/msyh.ttc',
  'C:/Windows/Fonts/msyhbd.ttc',
  'C:/Windows/Fonts/simhei.ttf',
  'C:/Windows/Fonts/arial.ttf',
  '/System/Library/Fonts/PingFang.ttc',
  '/System/Library/Fonts/Helvetica.ttc',
  '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',
  '/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc',
  '/usr/share/fonts/truetype/noto/NotoSansCJK-Regular.ttc',
])

export class RenderError extends Error {
  constructor(code, message, detail = {}) {
    super(message)
    this.name = 'RenderError'
    this.code = String(code || 'RENDER_FAILED')
    this.detail = detail && typeof detail === 'object' ? detail : {}
  }
}

function firstLine(text) {
  return String(text || '').split(/\r?\n/)[0].trim()
}

async function tryVersion(cmd) {
  try {
    const { stdout, stderr } = await run(cmd, ['-version'], { timeout: 20000, windowsHide: true, maxBuffer: 8 * 1024 * 1024 })
    return firstLine(stdout) || firstLine(stderr)
  } catch {
    return ''
  }
}

async function staticModulePath(pkg, pick) {
  try {
    const mod = await import(pkg)
    const value = pick(mod)
    return typeof value === 'string' && value ? value : ''
  } catch {
    // 发给用户的包里没有 node_modules：这是正常情况，退 PATH
    return ''
  }
}

async function pickBinary(candidate, fallback) {
  if (candidate && fs.existsSync(candidate)) return { path: candidate, source: 'static' }
  if (await tryVersion(fallback)) return { path: fallback, source: 'path' }
  return null
}

/**
 * 解析 ffmpeg / ffprobe：VISIONQA_FFMPEG / VISIONQA_FFPROBE → 静态包 → PATH。
 * 两个都没有就抛 FFMPEG_MISSING / FFPROBE_MISSING（不降级、不假装）。
 */
export async function detectBinaries(env = process.env) {
  const ffmpegStatic = await staticModulePath('ffmpeg-static', (mod) => mod.default || mod)
  const ffprobeStatic = await staticModulePath('ffprobe-static', (mod) => (mod.default && mod.default.path) || mod.path || '')
  const ffmpegEnv = String(env.VISIONQA_FFMPEG || '').trim()
  const ffprobeEnv = String(env.VISIONQA_FFPROBE || '').trim()

  const ffmpeg = ffmpegEnv && fs.existsSync(ffmpegEnv) ? { path: ffmpegEnv, source: 'env' } : await pickBinary(ffmpegStatic, 'ffmpeg')
  if (!ffmpeg) {
    throw new RenderError(
      'FFMPEG_MISSING',
      '找不到 ffmpeg：装一个放进 PATH，或用 VISIONQA_FFMPEG 指到可执行文件（v1 没有动效引擎，但预览成片要 ffmpeg 编码）',
    )
  }
  const ffprobe = ffprobeEnv && fs.existsSync(ffprobeEnv) ? { path: ffprobeEnv, source: 'env' } : await pickBinary(ffprobeStatic, 'ffprobe')
  if (!ffprobe) {
    throw new RenderError('FFPROBE_MISSING', '找不到 ffprobe：装一个放进 PATH，或用 VISIONQA_FFPROBE 指到可执行文件（成片要读容器与时长，读不出不交）')
  }
  return {
    ffmpeg: { ...ffmpeg, version: await tryVersion(ffmpeg.path) },
    ffprobe: { ...ffprobe, version: await tryVersion(ffprobe.path) },
  }
}

async function call(bin, args, options = {}) {
  try {
    return await run(bin, args, { windowsHide: true, maxBuffer: 8 * 1024 * 1024, ...options })
  } catch (cause) {
    const stderr = String((cause && cause.stderr) || '').trim()
    const reason = stderr || String((cause && cause.message) || cause)
    throw new RenderError('FFMPEG_FAILED', 'ffmpeg 执行失败：' + reason.slice(0, 400), { bin, args: args.slice(0, 12) })
  }
}

/** 单次 ffprobe：容器 / 编码 / 时长 / 尺寸 / 有没有音轨（契约 §2 同一个口径）。 */
export async function probeVideo(file, ffprobe) {
  const bin = ffprobe || (await detectBinaries()).ffprobe.path
  const { stdout } = await call(bin, ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file])
  let info
  try {
    info = JSON.parse(String(stdout))
  } catch {
    throw new RenderError('PROBE_BAD_JSON', 'ffprobe 没回可解析的 JSON：' + file)
  }
  const streams = Array.isArray(info.streams) ? info.streams : []
  const video = streams.find((item) => item && item.codec_type === 'video') || null
  const audio = streams.find((item) => item && item.codec_type === 'audio') || null
  const durationSec = Number((info.format && info.format.duration) || (video && video.duration) || 0)
  const width = Number((video && video.width) || 0)
  const height = Number((video && video.height) || 0)
  return {
    container: String((info.format && info.format.format_name) || ''),
    codec: String((video && video.codec_name) || ''),
    durationSec: Number.isFinite(durationSec) ? durationSec : 0,
    width,
    height,
    ratio: ratioLabel(width, height),
    hasAudio: Boolean(audio),
  }
}

export function ratioLabel(width, height) {
  if (!width || !height) return ''
  const actual = width / height
  for (const [label, target] of Object.entries(RATIO_VALUES)) {
    if (Math.abs(actual - target) <= target * RATIO_TOLERANCE) return label
  }
  return ''
}

/** 第 0 帧的平均亮度（0–255）：抽一张 64×64 灰度图算平均，阈值 12 与契约 §2 一致。 */
export async function firstFrameLuma(file, ffmpeg, workDir) {
  const out = path.join(workDir, 'luma-' + process.pid + '-' + Date.now() + '.gray')
  try {
    await call(ffmpeg, [
      '-y', '-hide_banner', '-loglevel', 'error',
      '-i', file,
      '-vf', 'select=eq(n\\,0),scale=64:64,format=gray',
      '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'gray', out,
    ])
    const bytes = fs.readFileSync(out)
    if (!bytes.length) return null
    let sum = 0
    for (const value of bytes) sum += value
    return Math.round((sum / bytes.length) * 100) / 100
  } finally {
    try {
      fs.rmSync(out, { force: true })
    } catch {
      // 临时帧删不掉不影响成片
    }
  }
}

/** 服务端要的 facts（duration / videoCodec / format 这套）与本地断言用的字段一次给全。 */
export function factsFromProbe(probe, luma) {
  return {
    container: probe.container,
    format: probe.container,
    duration: Math.round(probe.durationSec * 1000) / 1000,
    durationSec: Math.round(probe.durationSec * 1000) / 1000,
    width: probe.width,
    height: probe.height,
    ratio: probe.ratio,
    videoCodec: probe.codec,
    codec: probe.codec,
    hasAudio: probe.hasAudio === true,
    firstFrameLuma: typeof luma === 'number' ? luma : null,
  }
}

function parseHexColor(value) {
  const text = String(value || '').trim()
  const match = /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.exec(text)
  if (!match) return null
  const body = match[1].length === 3 ? match[1].split('').map((c) => c + c).join('') : match[1]
  return [parseInt(body.slice(0, 2), 16), parseInt(body.slice(2, 4), 16), parseInt(body.slice(4, 6), 16)]
}

function lumaOf(rgb) {
  return 0.299 * rgb[0] + 0.587 * rgb[1] + 0.114 * rgb[2]
}

/**
 * 纯色底的取色：品牌色照用，但保证平均亮度 ≥ 64——
 * 否则「首帧非黑」（阈值 12）在本地就会红，等于让用户白跑一趟。
 */
export function backgroundHex(colors = [], fallback = '#2B3242') {
  const list = Array.isArray(colors) ? colors : []
  for (const item of list) {
    const rgb = parseHexColor(item)
    if (!rgb) continue
    const luma = lumaOf(rgb)
    if (luma >= 64) return '#' + rgb.map((v) => v.toString(16).padStart(2, '0')).join('')
    const t = (64 - luma) / (255 - luma || 1)
    const lifted = rgb.map((v) => Math.max(0, Math.min(255, Math.round(v + (255 - v) * t))))
    return '#' + lifted.map((v) => v.toString(16).padStart(2, '0')).join('')
  }
  return fallback
}

export function pickFont(env = process.env) {
  const custom = String(env.VISIONQA_FONT || '').trim()
  if (custom && fs.existsSync(custom)) return custom
  for (const item of FONT_CANDIDATES) {
    if (fs.existsSync(item)) return item
  }
  return ''
}

function escapeFontPath(file) {
  return String(file).replace(/\\/g, '/').replace(/:/g, '\\:')
}

function ffmpegColor(hex) {
  return '0x' + String(hex).replace('#', '')
}

function scaleChain(index, width, height, fps) {
  return (
    '[' + index + ':v]scale=' + width + ':' + height + ':force_original_aspect_ratio=decrease,' +
    'pad=' + width + ':' + height + ':(ow-iw)/2:(oh-ih)/2,setsar=1,fps=' + fps + ',format=yuv420p[v' + index + ']'
  )
}

function drawTextChain(width) {
  return (
    '[0:v]drawtext=fontfile=\'' + '__FONT__' + '\':textfile=title.txt:expansion=none:' +
    'fontcolor=white:fontsize=' + Math.round(width / 12) + ':x=(w-text_w)/2:y=(h-text_h)/2:line_spacing=18,' +
    'setsar=1,format=yuv420p[v]'
  )
}

function encodeArgs(fps, seconds, outputName) {
  return ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-pix_fmt', 'yuv420p', '-r', String(fps), '-movflags', '+faststart', '-t', seconds.toFixed(3), outputName]
}

export function sha256File(file) {
  const hash = crypto.createHash('sha256')
  hash.update(fs.readFileSync(file))
  return hash.digest('hex')
}

/** 准备图片输入：拷进工作目录、用相对文件名，避开 Windows 路径转义。 */
function stageImages(images, workDir) {
  const staged = []
  for (const [index, file] of (Array.isArray(images) ? images : []).entries()) {
    const absolute = path.resolve(String(file))
    let stat = null
    try {
      stat = fs.statSync(absolute)
    } catch {
      throw new RenderError('IMAGE_MISSING', '找不到这张分镜图：' + absolute)
    }
    if (!stat.isFile() || stat.size === 0) throw new RenderError('IMAGE_EMPTY', '这张分镜图是空文件：' + absolute)
    const target = path.join(workDir, 'in-' + String(index).padStart(3, '0') + (path.extname(absolute).toLowerCase() || '.png'))
    fs.copyFileSync(absolute, target)
    staged.push({ file: path.basename(target), source: absolute })
  }
  return staged
}

/**
 * 分镜图 → 预览成片。
 * audio: 'none' | 'file'（给 audioPath）| 'silent'（要 has_audio 但没有素材时垫一条静音轨）
 */
export async function renderPreviewMontage({
  outPath,
  workDir,
  durationSec = MAX_PREVIEW_SEC,
  ratio = '9:16',
  images = [],
  title = '',
  audioPath = '',
  audio = 'none',
  colors = [],
  fps = 30,
  binaries = null,
  env = process.env,
  fontFile = '',
} = {}) {
  if (!outPath) throw new RenderError('OUT_REQUIRED', '没有指定输出文件')
  if (!workDir) throw new RenderError('WORKDIR_REQUIRED', '没有指定工作目录')
  const seconds = Math.max(1, Math.min(MAX_PREVIEW_SEC, Number(durationSec) || MAX_PREVIEW_SEC))
  const label = RATIO_SIZES[ratio] ? ratio : '9:16'
  const [width, height] = RATIO_SIZES[label]
  const bins = binaries || (await detectBinaries(env))
  fs.mkdirSync(workDir, { recursive: true })

  const staged = stageImages(images, workDir)
  const finalPath = path.resolve(outPath)
  fs.mkdirSync(path.dirname(finalPath), { recursive: true })
  const outputName = path.basename(finalPath)

  let audioMode = 'none'
  let audioInput = null
  if (audioPath) {
    const absolute = path.resolve(String(audioPath))
    if (!fs.existsSync(absolute)) throw new RenderError('AUDIO_MISSING', '找不到这条音轨：' + absolute)
    audioMode = 'file'
    audioInput = { args: ['-i', absolute], index: staged.length || 1 }
  } else if (audio === 'silent' || audio === true) {
    audioMode = 'silent'
    audioInput = { args: ['-f', 'lavfi', '-i', 'anullsrc=channel_layout=stereo:sample_rate=48000'], index: staged.length || 1 }
  }

  const base = ['-y', '-hide_banner', '-loglevel', 'error']
  const chains = []
  let textUsed = false
  let plainGraph = ''
  const font = title && !staged.length ? fontFile || pickFont(env) : ''
  if (staged.length) {
    const per = Math.max(0.6, seconds / staged.length)
    staged.forEach((item, index) => {
      base.push('-loop', '1', '-t', per.toFixed(3), '-i', item.file)
      chains.push(scaleChain(index, width, height, fps))
    })
    chains.push(staged.map((_, index) => '[v' + index + ']').join('') + 'concat=n=' + staged.length + ':v=1:a=0[v]')
    plainGraph = chains.join(';')
  } else {
    base.push('-f', 'lavfi', '-i', 'color=c=' + ffmpegColor(backgroundHex(colors)) + ':s=' + width + 'x' + height + ':d=' + seconds + ':r=' + fps)
    plainGraph = '[0:v]setsar=1,format=yuv420p[v]'
    if (font) {
      fs.writeFileSync(path.join(workDir, 'title.txt'), String(title).slice(0, 120), 'utf8')
      chains.push(drawTextChain(width).replace('__FONT__', escapeFontPath(font)))
      textUsed = true
    } else {
      chains.push(plainGraph)
    }
  }
  if (audioInput) base.push(...audioInput.args)

  const buildArgs = (withText) => {
    const graph = withText && textUsed ? chains.join(';') : plainGraph
    const args = [...base, '-filter_complex', graph, '-map', '[v]']
    if (audioInput) args.push('-map', String(audioInput.index) + ':a:0', '-c:a', 'aac', '-b:a', '128k')
    args.push(...encodeArgs(fps, seconds, outputName))
    return args
  }

  const produced = path.join(workDir, outputName)
  fs.rmSync(produced, { force: true })
  if (textUsed) {
    try {
      await call(bins.ffmpeg.path, buildArgs(true), { cwd: workDir })
    } catch (error) {
      // drawtext 在部分 ffmpeg 构建里没编进来：退回纯色底（不写文字，也不假装写了）
      if (!(error instanceof RenderError)) throw error
      textUsed = false
      await call(bins.ffmpeg.path, buildArgs(false), { cwd: workDir })
    }
  } else {
    await call(bins.ffmpeg.path, buildArgs(false), { cwd: workDir })
  }

  if (!fs.existsSync(produced)) throw new RenderError('OUTPUT_MISSING', 'ffmpeg 跑完了但没有成片：' + produced)
  if (path.resolve(produced) !== finalPath) fs.copyFileSync(produced, finalPath)

  const bytes = fs.statSync(finalPath).size
  if (bytes < MIN_BYTES) {
    fs.rmSync(finalPath, { force: true })
    throw new RenderError('OUTPUT_TOO_SMALL', '成片只有 ' + bytes + ' 字节，不像一段真视频（不交）', { bytes })
  }

  const probe = await probeVideo(finalPath, bins.ffprobe.path)
  if (!/mp4/i.test(probe.container)) throw new RenderError('CONTAINER', '成片容器不是 mp4：' + probe.container, { probe })
  if (probe.codec !== 'h264') throw new RenderError('CODEC', '成片编码不是 h264：' + probe.codec, { probe })
  if (!(probe.durationSec > 0)) throw new RenderError('DURATION', '成片时长读不出来：' + probe.durationSec, { probe })
  if (probe.durationSec > seconds + 1.5) {
    throw new RenderError('DURATION', '成片比要的还长：' + probe.durationSec + 's > ' + seconds + 's', { probe })
  }
  if (probe.ratio !== label) throw new RenderError('RATIO', '成片比例不对：' + probe.width + 'x' + probe.height + '（要 ' + label + '）', { probe })

  const luma = await firstFrameLuma(finalPath, bins.ffmpeg.path, workDir)
  if (luma === null) throw new RenderError('NO_FRAME', '抽不出第 0 帧，没法确认首帧不是黑的（不交）')

  return {
    path: finalPath,
    bytes,
    sha256: sha256File(finalPath),
    probe,
    luma,
    facts: factsFromProbe(probe, luma),
    durationSec: probe.durationSec,
    width: probe.width,
    height: probe.height,
    ratio: probe.ratio,
    titleDrawn: textUsed,
    audio: audioMode,
    images: staged.length,
  }
}

/** 交付物里有 cover.png 时抽第 0 帧当封面（PNG，不裁不修）。 */
export async function extractCover(file, outPath, binaries = null, workDir = '') {
  const bins = binaries || (await detectBinaries())
  const finalPath = path.resolve(outPath)
  const dir = workDir || path.dirname(finalPath)
  fs.mkdirSync(dir, { recursive: true })
  const name = path.basename(finalPath)
  await call(bins.ffmpeg.path, ['-y', '-hide_banner', '-loglevel', 'error', '-i', path.resolve(file), '-vf', 'select=eq(n\\,0)', '-frames:v', '1', name], { cwd: dir })
  if (!fs.existsSync(finalPath) || fs.statSync(finalPath).size === 0) {
    throw new RenderError('COVER_FAILED', '封面抽不出来：' + finalPath)
  }
  return { path: finalPath, bytes: fs.statSync(finalPath).size }
}
