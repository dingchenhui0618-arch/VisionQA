#!/usr/bin/env node
// VisionQA 复刻执行器 v1（visionqa-replicate）。
//
// 它只干契约 §3 允许的三件事：用配对码换令牌、长轮询领任务、在本地把片子做出来交给平台。
// 它不持有任何模型 key，不直连任何上游模型；平台工具由服务端跑、服务端扣费。
//
// 诚实边界（v1）：本地「渲染」只出**预览成片**——分镜图定帧拼接（或纯色底 + 标题），
// 没有动效引擎，manifest 里写 renderer: preview-montage / engine: none。
// 不加这一行，用户会把预览片当成动效成品。
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import * as api from './api.mjs'
import { detectBinaries, extractCover, renderPreviewMontage, MAX_PREVIEW_SEC } from './render.mjs'
import { RATIOS, SpecError, assertRunnableSpec, buildManifest, checkAssertions, manifestBytes } from './manifest.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PKG = JSON.parse(fs.readFileSync(path.join(HERE, 'package.json'), 'utf8'))
export const VERSION = String(PKG.version || '0.0.0')
export const RUNNER_NAME = 'visionqa-replicate'
export const IMAGE_EXTENSIONS = Object.freeze(['.png', '.jpg', '.jpeg', '.webp', '.bmp'])
export const DEFAULT_SPEC_DIR = '.'

export class UsageError extends Error {
  constructor(message) {
    super(message)
    this.name = 'UsageError'
  }
}

const USAGE_LINES = [
  'VisionQA 复刻执行器 v' + VERSION + '（replicate-1）',
  '',
  '用法：visionqa-replicate <命令> [选项]',
  '',
  '命令：',
  '  login --pair <8位码> --server <https://…>   用房间里的配对码换令牌（存到 ~/.visionqa/replicate.json）',
  '  claim [--wait 25]                            领一条复刻任务，spec 落到当前目录 spec-<jobId>.json',
  '  run --spec <spec-*.json> [--images a.png,b.png] [--audio bgm.mp3] [--title 文案]',
  '                                               执行一条 spec：平台步调平台工具、render 出预览成片、交片',
  '  daemon [--wait 25]                           长轮询：领到就做，失败不退出',
  '  status --job <rj_…> | --spec <spec-*.json>   看一条任务的状态',
  '  version                                      打印版本号',
  '',
  '通用选项：',
  '  --server <url>    覆盖令牌文件里记的服务器地址',
  '  --json            机器可读的输出（只影响部分命令）',
  '  --keep            保留 work/ 中间文件（排查渲染问题时用）',
  '  --help            打印这份帮助',
  '',
  '本机要求：Node 22+；ffmpeg / ffprobe（VISIONQA_FFMPEG / VISIONQA_FFPROBE 可指定，找不到就退 PATH）。',
  '',
  'v1 不做什么：没有动效引擎（只出预览成片：分镜图定帧拼接）；不跑 review（交付后的人审）；',
  '不代用户花积分（平台工具由服务端判权、服务端扣费）；不下载/不搬运来源片子。',
].join('\n') + '\n'

export const USAGE = USAGE_LINES

const STRING_OPTIONS = Object.freeze(['pair', 'server', 'name', 'spec', 'job', 'dir', 'audio', 'title', 'out'])
const NUMBER_OPTIONS = Object.freeze(['wait', 'duration'])
const LIST_OPTIONS = Object.freeze(['images'])
const FLAG_OPTIONS = Object.freeze(['reclaim', 'keep', 'json'])

/**
 * 自己解析参数（零依赖）：只认 --name value / --name=value 与几个开关。
 * 位置参数只允许出现在最前面的命令位；多出来的直接拒，避免「打错一个字却照跑」。
 */
export function parseArgs(argv = []) {
  const rest = [...argv]
  const options = { command: '', images: [], help: false, version: false, keep: false }
  if (rest.length && !String(rest[0]).startsWith('-')) options.command = String(rest.shift())
  while (rest.length) {
    const raw = String(rest.shift())
    if (!raw.startsWith('--')) throw new UsageError('多余的参数：' + raw + '（选项要写成 --name value）')
    let name = raw.slice(2)
    let inline
    const eq = name.indexOf('=')
    if (eq >= 0) {
      inline = name.slice(eq + 1)
      name = name.slice(0, eq)
    }
    if (name === 'help') {
      options.help = true
      continue
    }
    if (name === 'version') {
      options.version = true
      continue
    }
    if (FLAG_OPTIONS.includes(name)) {
      options[name] = true
      continue
    }
    const known = STRING_OPTIONS.includes(name) || NUMBER_OPTIONS.includes(name) || LIST_OPTIONS.includes(name)
    if (!known) throw new UsageError('不认识的选项：--' + name)
    let value = inline
    if (value === undefined) {
      if (!rest.length) throw new UsageError('--' + name + ' 后面要跟一个值')
      value = String(rest.shift())
    }
    if (NUMBER_OPTIONS.includes(name)) {
      const num = Number(value)
      if (!Number.isFinite(num)) throw new UsageError('--' + name + ' 要一个数字，收到 ' + JSON.stringify(value))
      options[name] = num
    } else if (LIST_OPTIONS.includes(name)) {
      for (const part of String(value).split(',')) {
        const trimmed = part.trim()
        if (trimmed) options.images.push(trimmed)
      }
    } else {
      options[name] = String(value)
    }
  }
  if (options.help) options.command = ''
  return options
}

/** 契约 §1 的固定 6 步；render 的断言跟着任务的画幅走，否则本地必红一条无关的。 */
export function contractSteps(ratios = ['9:16']) {
  const ratio = Array.isArray(ratios) && RATIOS.includes(ratios[0]) ? ratios[0] : '9:16'
  return [
    { id: 'analyze', kind: 'platform', tool: 'source.inspect', assert: ['duration>0'] },
    { id: 'script', kind: 'platform', tool: 'script.fromSource', gate: 'human' },
    { id: 'shots', kind: 'platform', tool: 'shots.plan', gate: 'preRender' },
    { id: 'assets', kind: 'local', op: 'prepare' },
    { id: 'render', kind: 'local', op: 'motion.render', assert: ['mp4', 'ratio=' + ratio, 'duration<=45', '首帧非黑'] },
    { id: 'review', kind: 'platform', tool: 'review.run', gate: 'human' },
  ]
}

/**
 * 服务端 claim 只回 spec 摘要（source / intent / budget / deliverables），
 * steps 不在里面：按契约的固定 6 步补齐，并标 stepsInferred——本地断言只是预检，
 * 真正生效的断言以服务端存的 spec 为准（判不过会回 409 ASSERT_FAILED）。
 */
export function specFromClaim(job = {}) {
  const summary = job && typeof job.spec === 'object' && job.spec !== null ? job.spec : {}
  const intent = summary.intent && typeof summary.intent === 'object' ? summary.intent : {}
  const ratios = Array.isArray(intent.ratios) && intent.ratios.length ? intent.ratios : ['9:16']
  return {
    specVersion: String(summary.specVersion || 'replicate-1'),
    jobId: String(job.id || summary.jobId || ''),
    createdAt: Number(job.createdAt || summary.createdAt) || Date.now(),
    source: summary.source || null,
    intent: { ...intent, ratios },
    budget: summary.budget || {},
    steps: contractSteps(ratios),
    deliverables:
      Array.isArray(summary.deliverables) && summary.deliverables.length
        ? [...summary.deliverables]
        : ['final.mp4', 'manifest.json', 'cover.png'],
    claimedAt: Date.now(),
    stepsInferred: true,
  }
}

/** spec 旁边的 shots/ 目录就是分镜图（按文件名排序）；没有就返回空，走纯色底。 */
export function discoverShots(specPath) {
  const dir = path.join(path.dirname(path.resolve(specPath || DEFAULT_SPEC_DIR)), 'shots')
  let names = []
  try {
    names = fs.readdirSync(dir)
  } catch {
    return []
  }
  return names
    .filter((name) => IMAGE_EXTENSIONS.includes(path.extname(name).toLowerCase()))
    .sort()
    .map((name) => path.join(dir, name))
}

function describeSource(source) {
  if (!source || typeof source !== 'object') return '未给来源'
  const kind = String(source.kind || '')
  const platform = String(source.platform || '')
  const head = kind === 'url' ? platform || '链接' : kind || '未知'
  const duration = Number(source.durationSec) > 0 ? Number(source.durationSec).toFixed(0) + ' 秒' : '时长未知'
  return head + ' · ' + duration
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function log(out, text) {
  out.write(text + '\n')
}

async function resolveSession(parsed, io) {
  const token = api.loadToken({ env: io.env })
  const server = api.normalizeServer(parsed.server || io.env.VISIONQA_SERVER || token.server)
  return { server, token }
}

// ── 命令 ──────────────────────────────────────────────────────────────────

async function cmdLogin(parsed, io) {
  const code = String(parsed.pair || '').trim()
  if (!code) throw new UsageError('login 要带 --pair <8 位配对码>（房间右栏「接入我的智能体」里拿，24 小时有效）')
  const server = api.normalizeServer(parsed.server || io.env.VISIONQA_SERVER || '')
  const name = String(parsed.name || RUNNER_NAME).trim()
  const data = await api.pair({ server, code, name, reclaim: parsed.reclaim === true })
  const room = data.room && typeof data.room === 'object' ? data.room : {}
  const member = data.member && typeof data.member === 'object' ? data.member : {}
  const file = api.saveTokenFile(
    {
      server,
      token: data.token,
      roomId: room.id || '',
      roomName: room.name || '',
      memberId: member.id || '',
      name: member.name || name,
    },
    { env: io.env },
  )
  log(io.out, '已接入：房间「' + (room.name || room.id || '未知') + '」，成员「' + (member.name || name) + '」' + (data.reclaim ? '（换机重接入）' : ''))
  log(io.out, '令牌存到 ' + file + '（只有你能读；泄露了回房间撤销再重配）')
  log(io.out, '下一步：visionqa-replicate claim --wait 25')
  return 0
}

async function cmdClaim(parsed, io) {
  const { server, token } = await resolveSession(parsed, io)
  const waitSec = parsed.wait === undefined ? api.MAX_WAIT_SEC : parsed.wait
  const data = await api.claim({ server, token: token.token, waitSec })
  if (!data.job) {
    log(io.out, '没有任务（等了 ' + Math.round((Number(data.waitedMs) || 0) / 1000) + ' 秒）；过一会儿再 claim')
    return 0
  }
  const job = data.job
  const spec = specFromClaim(job)
  const dir = path.resolve(parsed.dir || process.cwd())
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, 'spec-' + job.id + '.json')
  fs.writeFileSync(file, JSON.stringify(spec, null, 2) + '\n')
  log(io.out, '领到任务 ' + job.id + '（状态 ' + (job.status || '') + '，租约 ' + Math.round((Number(data.leaseMs) || 0) / 60000) + ' 分钟）')
  log(io.out, '  来源：' + describeSource(spec.source))
  log(io.out, '  目标：' + spec.intent.targetDurationSec + ' 秒 · ' + spec.intent.ratios.join('/') + ' · 预算 ' + spec.budget.credits + ' 积分')
  log(io.out, '  spec 已落到 ' + file)
  log(io.out, '  说明：服务端只回 spec 摘要，steps 按契约 §1 的固定 6 步补齐；真正生效的断言以服务端存的 spec 为准')
  log(io.out, '下一步：visionqa-replicate run --spec "' + file + '"')
  return 0
}

function readSpecFile(file) {
  const specPath = path.resolve(file)
  if (!fs.existsSync(specPath)) throw new UsageError('找不到 spec 文件：' + specPath)
  let spec
  try {
    spec = JSON.parse(fs.readFileSync(specPath, 'utf8'))
  } catch {
    throw new UsageError('spec 不是合法 JSON：' + specPath)
  }
  assertRunnableSpec(spec)
  return { spec, specPath }
}

async function cmdRun(parsed, io) {
  if (!parsed.spec) throw new UsageError('run 要带 --spec <spec-*.json>（先 claim 领一条）')
  const { spec, specPath } = readSpecFile(parsed.spec)
  const { server, token } = await resolveSession(parsed, io)
  const jobId = String(parsed.job || spec.jobId)
  const images = parsed.images.length ? parsed.images.map((item) => path.resolve(item)) : discoverShots(specPath)
  const result = await executeJob({
    server,
    token,
    spec,
    jobId,
    options: {
      images,
      imagesSource: parsed.images.length ? 'cli' : images.length ? 'shots-dir' : 'none',
      audio: parsed.audio || '',
      title: parsed.title || '',
      duration: parsed.duration,
      keep: parsed.keep === true,
      outDir: parsed.out ? path.resolve(parsed.out) : '',
    },
    io,
  })
  return result.ok ? 0 : 1
}

async function cmdStatus(parsed, io) {
  const { server, token } = await resolveSession(parsed, io)
  let jobId = String(parsed.job || '').trim()
  if (!jobId && parsed.spec) {
    try {
      jobId = String(JSON.parse(fs.readFileSync(path.resolve(parsed.spec), 'utf8')).jobId || '')
    } catch {
      throw new UsageError('读不到 spec 里的 jobId：' + parsed.spec)
    }
  }
  if (!jobId) throw new UsageError('status 要带 --job <rj_…> 或 --spec <spec-*.json>')
  const data = await api.getJob({ server, token: token.token, jobId })
  const job = data.job || {}
  log(io.out, '任务 ' + job.id + '：' + job.status + '（尝试 ' + (job.attempts || 0) + ' 次，已花 ' + (job.spent || 0) + ' 积分）')
  if (job.error) log(io.out, '  错误：' + job.error + (job.errorMessage ? ' · ' + job.errorMessage : ''))
  for (const step of Array.isArray(job.steps) ? job.steps : []) {
    log(io.out, '  ' + String(step.id).padEnd(8) + step.status + (step.error ? '（' + step.error + '）' : ''))
  }
  if (job.finish && Array.isArray(job.finish.checks)) {
    const failed = job.finish.checks.filter((item) => !item.ok)
    log(io.out, '  成片校验：' + (failed.length ? '不通过 ' + failed.map((item) => item.check).join(', ') : '全部通过'))
  }
  return 0
}

async function cmdDaemon(parsed, io) {
  const { server, token } = await resolveSession(parsed, io)
  log(io.out, '开始守候（Ctrl+C 停）：领到任务就在本机做，失败不退出')
  let stopping = false
  const stop = () => {
    stopping = true
    log(io.out, '收到 Ctrl+C：交完手上这条就退出')
  }
  process.once('SIGINT', stop)
  const waitSec = parsed.wait === undefined ? api.MAX_WAIT_SEC : parsed.wait
  let claimed = 0
  while (!stopping) {
    let job = null
    try {
      const data = await api.claim({ server, token: token.token, waitSec })
      job = data.job
    } catch (error) {
      const code = error instanceof api.ApiError ? error.code : 'ERROR'
      log(io.out, '领任务失败（' + code + '）：' + String(error && error.message || error).slice(0, 200) + '；5 秒后重试')
      await sleep(5000)
      continue
    }
    if (!job) continue
    claimed += 1
    log(io.out, '领到任务 ' + job.id + '（第 ' + claimed + ' 条）')
    const spec = specFromClaim(job)
    try {
      const dir = path.resolve(parsed.dir || process.cwd())
      fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(path.join(dir, 'spec-' + job.id + '.json'), JSON.stringify(spec, null, 2) + '\n')
      const result = await executeJob({
        server,
        token,
        spec,
        jobId: job.id,
        options: {
          images: parsed.images.length ? parsed.images.map((item) => path.resolve(item)) : discoverShots(path.join(dir, 'spec-' + job.id + '.json')),
          imagesSource: parsed.images.length ? 'cli' : 'auto',
          audio: parsed.audio || '',
          title: parsed.title || '',
          duration: parsed.duration,
          keep: parsed.keep === true,
        },
        io,
      })
      log(io.out, result.ok ? '任务 ' + job.id + ' 交片完成' : '任务 ' + job.id + ' 没交成，原因见上')
    } catch (error) {
      log(io.out, '任务 ' + job.id + ' 失败：' + String((error && error.message) || error).slice(0, 300))
    }
  }
  return 0
}

// ── 执行一条 spec ─────────────────────────────────────────────────────────

function platformToolArgs(step, spec) {
  const source = spec.source && typeof spec.source === 'object' ? spec.source : {}
  const intent = spec.intent && typeof spec.intent === 'object' ? spec.intent : {}
  switch (step.tool) {
    case 'source.inspect':
      return { url: source.url || '', platform: source.platform || '' }
    case 'script.fromSource':
      return {
        mode: intent.mode || 'structure',
        targetDurationSec: Number(intent.targetDurationSec) || 0,
        keep: Array.isArray(intent.keep) ? intent.keep : [],
        replace: Array.isArray(intent.replace) ? intent.replace : [],
      }
    case 'shots.plan':
      return {
        targetDurationSec: Number(intent.targetDurationSec) || 0,
        ratios: Array.isArray(intent.ratios) ? intent.ratios : ['9:16'],
      }
    default:
      return {}
  }
}

/** analyze 的 facts：v1 不重新探测远端来源，用 spec 里记的来源时长（manifest 会写明来源）。 */
function analyzeFacts(spec) {
  const source = spec.source && typeof spec.source === 'object' ? spec.source : {}
  const seconds = Number(source.durationSec)
  if (!Number.isFinite(seconds) || seconds <= 0) return { facts: {}, factsSource: '' }
  return { facts: { duration: seconds, durationSec: seconds }, factsSource: 'spec.source.durationSec' }
}

function isToolMissing(error) {
  return (
    error instanceof api.ApiError &&
    error.status === 403 &&
    (error.code === 'TOOL_DISABLED' || error.code === 'TOOL_UNKNOWN' || error.code === 'TOOL_NOT_IN_SPEC')
  )
}

/**
 * 按 spec 顺序跑：平台步调平台工具（没开就本地跳过并标注），local 步 prepare 什么都不做、
 * motion.render 出预览成片；每步上报；最后交片。断言不过就停，绝不硬交。
 */
export async function executeJob({ server, token, spec, jobId, options = {}, io = {} } = {}) {
  const out = io.out || process.stdout
  const env = io.env || process.env
  const startedAt = Date.now()
  const notes = []
  const stepRecords = []
  const ratios = Array.isArray(spec.intent && spec.intent.ratios) ? spec.intent.ratios : ['9:16']
  const outDir = path.resolve(options.outDir || path.join(process.cwd(), 'replicate-' + jobId))
  const workDir = path.join(outDir, 'work')
  fs.mkdirSync(outDir, { recursive: true })

  const before = await api.getJob({ server, token: token.token, jobId })
  const remote = before.job || {}
  const doneIds = new Set((Array.isArray(remote.steps) ? remote.steps : []).filter((step) => step && step.status === 'done').map((step) => step.id))
  if (doneIds.size) log(out, '断点续跑：已完成的步骤跳过（' + [...doneIds].join(', ') + '）')

  const binaries = await detectBinaries(env)
  let render = null
  let finalPath = path.join(outDir, 'final.mp4')

  for (const step of spec.steps) {
    const stepStart = Date.now()
    if (step.id === 'review') {
      stepRecords.push({
        id: step.id,
        kind: step.kind,
        status: 'skipped',
        ms: 0,
        tool: step.tool || null,
        op: null,
        facts: null,
        toolCall: { called: false, skipped: true, code: 'POST_DELIVERY_REVIEW' },
        error: '',
      })
      notes.push('review 是交付后的人审（契约 §2），执行器不跑，留在 pending 由平台侧处理')
      log(out, step.id + '：交付后的人审，执行器不跑（契约 §2）')
      continue
    }
    if (doneIds.has(step.id)) {
      stepRecords.push({ id: step.id, kind: step.kind, status: 'done', ms: 0, tool: step.tool || null, op: step.op || null, facts: null, toolCall: null, error: '' })
      log(out, step.id + '：上一次已经完成，跳过')
      continue
    }

    const record = {
      id: step.id,
      kind: step.kind,
      status: 'running',
      ms: 0,
      tool: step.tool || null,
      op: step.op || null,
      facts: null,
      toolCall: null,
      error: '',
    }

    try {
      await api.reportStep({ server, token: token.token, jobId, stepId: step.id, status: 'running' })

      if (step.kind === 'local' && step.op === 'motion.render') {
        const durationSec = Math.max(3, Math.min(MAX_PREVIEW_SEC, Number(options.duration) || Number(spec.intent.targetDurationSec) || MAX_PREVIEW_SEC))
        const ratio = RATIOS.includes(ratios[0]) ? ratios[0] : '9:16'
        const needAudio = Array.isArray(step.assert) && step.assert.includes('has_audio')
        const title = String(options.title || (Array.isArray(spec.intent.keep) && spec.intent.keep[0]) || '复刻预览')
        log(
          out,
          'render：出预览成片 ' + durationSec + 's ' + ratio + '（' + (options.images && options.images.length ? options.images.length + ' 张分镜图' : '纯色底') + '）…',
        )
        render = await renderPreviewMontage({
          outPath: finalPath,
          workDir,
          durationSec,
          ratio,
          images: Array.isArray(options.images) ? options.images : [],
          title,
          audioPath: options.audio || '',
          audio: needAudio ? 'silent' : 'none',
          colors: Array.isArray(spec.brand && spec.brand.colors) ? spec.brand.colors : [],
          binaries,
          env,
        })
        finalPath = render.path
        record.facts = render.facts
        record.ms = Date.now() - stepStart
        log(
          out,
          'render：' + render.durationSec.toFixed(1) + 's · ' + render.width + 'x' + render.height + ' · ' + render.probe.codec + ' · ' +
            (render.bytes / 1024 / 1024).toFixed(2) + ' MB · 首帧亮度 ' + render.luma,
        )
        if (render.titleDrawn) notes.push('标题文字是用 ffmpeg drawtext 画上去的（本机字体）')
        if (render.audio === 'silent') notes.push('这一步的断言要 has_audio，垫了一条静音音轨（没有素材，不假装有声音）')
        if (options.imagesSource) notes.push('分镜图来源：' + String(options.imagesSource))
      } else if (step.kind === 'local') {
        log(out, step.id + '：本地 ' + step.op + '（v1 没有要准备的东西，直接进下一步）')
      } else {
        const args = platformToolArgs(step, spec)
        try {
          const result = await api.callTool({ server, token: token.token, toolId: step.tool, jobId, args })
          record.toolCall = {
            id: step.tool,
            called: true,
            cost: Number(result.cost) || 0,
            spent: Number(result.spent) || 0,
            text: String(result.text || '').slice(0, 300),
          }
          log(out, step.id + '：' + step.tool + ' → 已执行（' + (record.toolCall.cost || 0) + ' 积分，任务累计 ' + (record.toolCall.spent || 0) + '）')
        } catch (error) {
          if (!isToolMissing(error)) throw error
          record.toolCall = { id: step.tool, called: false, skipped: true, code: error.code, message: String(error.message).slice(0, 200) }
          log(out, step.id + '：' + step.tool + ' 还没开（' + error.code + '），本地跳过；这一步不假装跑过')
          notes.push(step.id + '：平台工具 ' + step.tool + ' 返回 ' + error.code + '，v1 未执行该工具')
          if (error.code === 'TOOL_NOT_IN_SPEC') throw error
        }
        if (step.id === 'analyze') {
          const analyzed = analyzeFacts(spec)
          record.facts = analyzed.facts
          if (analyzed.factsSource) notes.push('analyze 的 duration 来自 ' + analyzed.factsSource + '（v1 不重新探测远端来源）')
        } else if (record.facts === null) {
          record.facts = {}
        }
      }

      const check = checkAssertions(step, record.facts || {})
      if (!check.ok) {
        const detail = check.failed.map((item) => item.assert + '（实测 ' + JSON.stringify(item.got) + '）').join('、')
        if (spec.stepsInferred !== true) {
          record.status = 'failed'
          record.error = '断言没过：' + check.failed.map((item) => item.assert).join(', ')
          record.ms = Date.now() - stepStart
          stepRecords.push(record)
          log(out, step.id + '：断言没过 —— ' + detail + '。停在这里，不交片（硬交只会被平台打回）')
          await reportFailed(server, token, jobId, step.id, record.error, out)
          return { ok: false, jobId, reason: 'assert_failed', failed: check.failed, outDir }
        }
        log(out, step.id + '：本地预检不过（' + detail + '），但 steps 是按契约补齐的，交给服务端判')
      }

      const reported = await api.reportStep({ server, token: token.token, jobId, stepId: step.id, status: 'done', facts: record.facts || {} })
      if (reported.job) {
        const state = Array.isArray(reported.job.steps) ? reported.job.steps.find((item) => item.id === step.id) : null
        if (state && state.status === 'done') {
          record.status = 'done'
          record.ms = Date.now() - stepStart
        }
      }
      if (record.status !== 'done') {
        record.status = 'done'
        record.ms = Date.now() - stepStart
      }
      stepRecords.push(record)
      await api.heartbeat({ server, token: token.token, jobId })
    } catch (error) {
      record.ms = Date.now() - stepStart
      if (error instanceof api.ApiError && error.code === 'ASSERT_FAILED') {
        const failed = Array.isArray(error.extra && error.extra.failed) ? error.extra.failed : []
        record.status = 'failed'
        record.error = '断言没过：' + failed.map((item) => item.assert).join(', ')
        stepRecords.push(record)
        log(out, step.id + '：服务端判定断言没过 —— ' + failed.map((item) => item.assert + '（实测 ' + JSON.stringify(item.got) + '）').join('、'))
        log(out, '  已停在这里，没有交片。换一张更亮的首图 / 换个画幅再 claim 一次。')
        return { ok: false, jobId, reason: 'assert_failed', failed, outDir }
      }
      record.status = 'failed'
      record.error = String((error && error.message) || error).slice(0, 200)
      stepRecords.push(record)
      const message = record.error
      log(out, step.id + '：失败 —— ' + message)
      await reportFailed(server, token, jobId, step.id, message, out)
      return { ok: false, jobId, reason: 'step_failed', error, outDir }
    }
  }

  if (!fs.existsSync(finalPath)) {
    return { ok: false, jobId, reason: 'no_final', error: new Error('本机没有成片：' + finalPath + '（重跑一次 render，或重新 claim）'), outDir }
  }

  const finishedAt = Date.now()
  const jobState = await api.getJob({ server, token: token.token, jobId })
  const spent = Number(jobState.job && jobState.job.spent) || 0
  const manifest = buildManifest({
    jobId,
    spec,
    runner: { name: RUNNER_NAME, version: VERSION },
    startedAt,
    finishedAt,
    steps: stepRecords,
    render: render
      ? {
          mode: 'preview-montage',
          durationSec: render.durationSec,
          width: render.width,
          height: render.height,
          ratio: render.ratio,
          fps: 30,
          images: render.images,
          imagesSource: options.imagesSource || 'none',
          titleDrawn: render.titleDrawn,
          audio: render.audio,
          bytes: render.bytes,
          sha256: render.sha256,
          firstFrameLuma: render.luma,
          facts: render.facts,
        }
      : null,
    credits: { spent, budget: Number(spec.budget && spec.budget.credits) || 0 },
    env: {
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      ffmpeg: { version: binaries.ffmpeg.version, source: binaries.ffmpeg.source },
      ffprobe: { version: binaries.ffprobe.version, source: binaries.ffprobe.source },
    },
    notes: notes.concat([
      'v1 只出预览成片：分镜图定帧拼接（renderer=preview-montage / engine=none），不是动效引擎出的片',
    ]),
  })
  const manifestBuffer = manifestBytes(manifest)
  fs.writeFileSync(path.join(outDir, 'manifest.json'), manifestBuffer)

  const files = { 'final.mp4': fs.readFileSync(finalPath), 'manifest.json': manifestBuffer }
  const deliverables = Array.isArray(spec.deliverables) ? spec.deliverables : []
  let cover = null
  if (deliverables.includes('cover.png') && render) {
    try {
      cover = await extractCover(finalPath, path.join(outDir, 'cover.png'), binaries, workDir)
      files['cover.png'] = fs.readFileSync(cover.path)
      log(out, '封面：' + cover.path + '（' + cover.bytes + ' 字节）')
    } catch (error) {
      notes.push('封面没抽出来：' + String((error && error.message) || error).slice(0, 120))
      log(out, '封面没抽出来，只交成片与 manifest：' + String((error && error.message) || error).slice(0, 120))
    }
  }
  if (!options.keep) {
    try {
      fs.rmSync(workDir, { recursive: true, force: true })
    } catch {
      // 中间文件删不掉不影响交付
    }
  }

  try {
    const result = await api.finish({ server, token: token.token, jobId, files })
    const job = result.job || {}
    log(out, '已交片：状态 ' + job.status + '，已花 ' + (job.spent || 0) + ' 积分')
    if (job.finish && Array.isArray(job.finish.checks)) {
      const failed = job.finish.checks.filter((item) => !item.ok)
      log(out, '  成片校验：' + (failed.length ? '不通过 ' + failed.map((item) => item.check).join(', ') : '全部通过'))
    }
    log(out, '  成片：' + finalPath)
    log(out, '  manifest：' + path.join(outDir, 'manifest.json'))
    return { ok: true, jobId, outDir, manifest, files: result.sent || [] }
  } catch (error) {
    if (error instanceof api.ApiError) {
      const extra = error.extra || {}
      log(out, '交片被打回（' + error.code + '）：' + error.message)
      if (Array.isArray(extra.pending) && extra.pending.length) log(out, '  还差这些步骤：' + extra.pending.join(', '))
      if (Array.isArray(extra.checks)) {
        for (const item of extra.checks.filter((entry) => !entry.ok)) log(out, '  ' + item.check + '：' + JSON.stringify(item.got))
      }
      return { ok: false, jobId, reason: 'finish_rejected', error, outDir }
    }
    return { ok: false, jobId, reason: 'finish_error', error, outDir }
  }
}

async function reportFailed(server, token, jobId, stepId, message, out) {
  try {
    await api.reportStep({ server, token: token.token, jobId, stepId, status: 'failed', error: String(message || 'step_failed').slice(0, 200) })
  } catch (error) {
    log(out, '  （上报失败状态也没成：' + String((error && error.message) || error).slice(0, 120) + '；租约到期后平台会回收）')
  }
}

// ── 入口 ──────────────────────────────────────────────────────────────────

function reportError(error, io) {
  if (error instanceof UsageError) {
    io.err.write('用法错误：' + error.message + '\n\n' + USAGE)
    return 2
  }
  if (error instanceof api.ApiError) {
    io.err.write('请求失败（' + error.code + '）：' + error.message + '\n')
    if (error.status === 401) io.err.write('  令牌可能被撤销了：回房间重新拿配对码，再 login 一次\n')
    if (error.status === 403) io.err.write('  这条任务不在你这个令牌手上：先 claim 再来\n')
    if (error.status === 409) io.err.write('  状态不对：可能上一步还没 done，或任务已经被别的执行器领走\n')
    return 1
  }
  if (error instanceof SpecError) {
    io.err.write('spec 有问题（' + error.code + '）：' + error.message + (error.path ? '（' + error.path + '）' : '') + '\n')
    return 1
  }
  if (error && error.name === 'RenderError') {
    io.err.write('渲染失败（' + error.code + '）：' + error.message + '\n')
    return 1
  }
  io.err.write('出错了：' + String((error && error.stack) || error) + '\n')
  return 1
}

export async function main(argv = process.argv.slice(2), io = {}) {
  const streams = {
    out: io.out || process.stdout,
    err: io.err || process.stderr,
    env: io.env || process.env,
    fetchImpl: io.fetchImpl,
  }
  let parsed
  try {
    parsed = parseArgs(argv)
    if (parsed.version || parsed.command === 'version') {
      log(streams.out, VERSION)
      return 0
    }
    if (parsed.help || parsed.command === 'help' || !parsed.command) {
      streams.out.write(USAGE)
      return 0
    }
    switch (parsed.command) {
      case 'login':
        return await cmdLogin(parsed, streams)
      case 'claim':
        return await cmdClaim(parsed, streams)
      case 'run':
        return await cmdRun(parsed, streams)
      case 'status':
        return await cmdStatus(parsed, streams)
      case 'daemon':
        return await cmdDaemon(parsed, streams)
      default:
        throw new UsageError('不认识的命令：' + parsed.command + '（可用：login / claim / run / daemon / status / version）')
    }
  } catch (error) {
    return reportError(error, streams)
  }
}

const invokedDirectly =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))
if (invokedDirectly) {
  main().then((code) => {
    process.exitCode = code
  })
}
