// manifest 与断言（visionqa-replicate v1）。
//
// 这里放三件执行器自己要说清楚的事：
//   1) 这条 spec 能不能跑（浅校验：够跑就行，严格 schema 的权威在服务端 replicate-spec.mjs）；
//   2) 每一步的断言过没过（与服务端同一套词表，缺事实按不过算——fail-closed）；
//   3) 交片时那份 manifest 长什么样（逐步耗时、工具调用与积分、facts、renderer/engine、本机环境）。
//
// manifest 的意义：片子能不能用是评审的事，但「这条片子是谁、用什么、多久、花了多少做出来的」
// 必须可追溯——尤其是 v1 只出预览成片这件事，要写在文件里，不能只写在帮助文本里。
import { RENDERER, ENGINE } from './render.mjs'

export const MANIFEST_VERSION = 'replicate-1'
export const STEP_IDS = Object.freeze(['analyze', 'script', 'shots', 'assets', 'render', 'review'])
export const ASSERTIONS = Object.freeze([
  'duration>0',
  'duration<=45',
  'ratio=9:16',
  'ratio=16:9',
  'ratio=1:1',
  'mp4',
  'h264',
  'has_audio',
  '首帧非黑',
])
export const RATIOS = Object.freeze(['9:16', '16:9', '1:1'])
export const RATIO_VALUES = Object.freeze({ '9:16': 9 / 16, '16:9': 16 / 9, '1:1': 1 })
export const RATIO_TOLERANCE = 0.02
export const BLACK_LUMA_MIN = 12
export const RENDER_ASSERTIONS = Object.freeze(['mp4', 'h264', 'ratio=9:16', 'duration<=45', '首帧非黑'])

export class SpecError extends Error {
  constructor(code, message, path = '') {
    super(message)
    this.name = 'SpecError'
    this.code = String(code || 'SPEC_INVALID')
    this.path = String(path || '')
  }
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isInteger(value) {
  return typeof value === 'number' && Number.isInteger(value)
}

function factOf(facts, ...keys) {
  for (const key of keys) {
    if (facts[key] !== undefined && facts[key] !== null) return facts[key]
  }
  return undefined
}

function ratioMatches(facts) {
  const width = Number(facts.width)
  const height = Number(facts.height)
  if (!(width > 0 && height > 0)) return 0
  return width / height
}

/**
 * 按断言词表比对 facts。与服务端 checkReplicateAssertions 同一套判定，区别只在字段名兼容：
 * 服务端读 duration / videoCodec，本地探测产物读 durationSec / codec，两边都认。
 */
export function checkAssertions(step, facts = {}) {
  const list = isObject(step) && Array.isArray(step.assert) ? step.assert : []
  const data = isObject(facts) ? facts : {}
  const failed = []
  for (const assertion of list) {
    let ok = false
    let got = null
    switch (assertion) {
      case 'duration>0': {
        const seconds = Number(factOf(data, 'duration', 'durationSec'))
        got = Number.isFinite(seconds) ? seconds : null
        ok = Number.isFinite(seconds) && seconds > 0
        break
      }
      case 'duration<=45': {
        const seconds = Number(factOf(data, 'duration', 'durationSec'))
        got = Number.isFinite(seconds) ? seconds : null
        ok = Number.isFinite(seconds) && seconds > 0 && seconds <= 45
        break
      }
      case 'ratio=9:16':
      case 'ratio=16:9':
      case 'ratio=1:1': {
        const label = factOf(data, 'ratio')
        got = label !== undefined ? label : ratioMatches(data) || null
        const target = RATIO_VALUES[assertion.slice(6)]
        const actual = ratioMatches(data)
        ok = label === assertion.slice(6) || (actual > 0 && Math.abs(actual - target) <= target * RATIO_TOLERANCE)
        break
      }
      case 'mp4': {
        const container = String(factOf(data, 'container', 'format') || '')
        got = container || null
        ok = /mp4/i.test(container)
        break
      }
      case 'h264': {
        const codec = String(factOf(data, 'videoCodec', 'codec') || '')
        got = codec || null
        ok = codec === 'h264'
        break
      }
      case 'has_audio': {
        got = data.hasAudio === undefined ? null : data.hasAudio
        ok = got === true
        break
      }
      case '首帧非黑': {
        const luma = Number(factOf(data, 'firstFrameLuma'))
        got = Number.isFinite(luma) ? luma : null
        ok = Number.isFinite(luma) && luma >= BLACK_LUMA_MIN
        break
      }
      default:
        ok = false
        got = null
    }
    if (!ok) failed.push({ assert: assertion, got })
  }
  return { ok: failed.length === 0, failed }
}

/**
 * 「这条 spec 能不能跑」的浅校验。严格 schema（未知字段一律拒）在服务端做，
 * 执行器只拦那几种「跑起来才发现白费一趟」的错，并给一条能照着改的话。
 */
export function assertRunnableSpec(spec) {
  if (!isObject(spec)) throw new SpecError('SPEC_NOT_OBJECT', 'spec 必须是一个 JSON 对象')
  if (spec.specVersion !== MANIFEST_VERSION) {
    throw new SpecError('SPEC_VERSION', 'specVersion 必须是 ' + MANIFEST_VERSION + '，收到 ' + JSON.stringify(spec.specVersion), 'specVersion')
  }
  if (typeof spec.jobId !== 'string' || !spec.jobId.trim()) {
    throw new SpecError('SPEC_JOB_ID', 'spec 里没有 jobId：领任务时拿到的，别手写', 'jobId')
  }
  const intent = isObject(spec.intent) ? spec.intent : {}
  if (!isInteger(Number(intent.targetDurationSec)) || Number(intent.targetDurationSec) < 5 || Number(intent.targetDurationSec) > 180) {
    throw new SpecError('SPEC_DURATION', 'intent.targetDurationSec 必须是 5–180 的整数秒', 'intent.targetDurationSec')
  }
  const ratios = Array.isArray(intent.ratios) ? intent.ratios : []
  if (!ratios.length || ratios.some((item) => !RATIOS.includes(item))) {
    throw new SpecError('SPEC_RATIO', 'intent.ratios 必须是 9:16 / 16:9 / 1:1 的非空子集', 'intent.ratios')
  }
  const budget = isObject(spec.budget) ? spec.budget : {}
  if (!isInteger(Number(budget.credits)) || Number(budget.credits) < 1 || Number(budget.credits) > 500) {
    throw new SpecError('SPEC_BUDGET', 'budget.credits 必须是 1–500 的整数', 'budget.credits')
  }
  const steps = Array.isArray(spec.steps) ? spec.steps : []
  if (steps.length !== STEP_IDS.length) {
    throw new SpecError('SPEC_STEPS', 'steps 必须正好 ' + STEP_IDS.length + ' 步（' + STEP_IDS.join(' → ') + '），收到 ' + steps.length + ' 步', 'steps')
  }
  steps.forEach((step, index) => {
    if (!isObject(step) || step.id !== STEP_IDS[index]) {
      throw new SpecError('SPEC_STEP_ORDER', '第 ' + (index + 1) + ' 步的 id 必须是 ' + STEP_IDS[index], 'steps[' + index + '].id')
    }
    if (step.kind !== 'platform' && step.kind !== 'local') {
      throw new SpecError('SPEC_STEP_KIND', step.id + ' 的 kind 只能是 platform / local', 'steps[' + index + '].kind')
    }
    if (step.kind === 'platform' && !String(step.tool || '').trim()) {
      throw new SpecError('SPEC_STEP_TOOL', step.id + ' 是 platform 步，必须给 tool', 'steps[' + index + '].tool')
    }
    if (step.kind === 'local' && step.op !== 'prepare' && step.op !== 'motion.render') {
      throw new SpecError('SPEC_STEP_OP', step.id + ' 的 op 只能是 prepare / motion.render', 'steps[' + index + '].op')
    }
    if (step.assert !== undefined) {
      const list = Array.isArray(step.assert) ? step.assert : null
      if (!list) throw new SpecError('SPEC_STEP_ASSERT', step.id + ' 的 assert 必须是数组', 'steps[' + index + '].assert')
      list.forEach((item, at) => {
        if (!ASSERTIONS.includes(item)) {
          throw new SpecError('SPEC_STEP_ASSERT', 'steps[' + index + '].assert[' + at + '] 不在断言词表：' + JSON.stringify(item), 'steps[' + index + '].assert[' + at + ']')
        }
      })
    }
  })
  const deliverables = Array.isArray(spec.deliverables) ? spec.deliverables : []
  if (!deliverables.includes('final.mp4')) {
    throw new SpecError('SPEC_DELIVERABLE', 'deliverables 必须含 final.mp4', 'deliverables')
  }
  return spec
}

/** 聚合工具调用次数与积分：manifest 里要能一眼看出钱花在哪个工具上。 */
export function summarizeTools(steps = []) {
  const byTool = new Map()
  for (const step of steps) {
    const tool = step && (step.tool || (step.toolCall && step.toolCall.id))
    if (!tool) continue
    const current = byTool.get(tool) || { id: tool, calls: 0, credits: 0, skipped: 0 }
    if (step.toolCall && step.toolCall.called) {
      current.calls += 1
      current.credits += Number(step.toolCall.cost) || 0
    } else if (step.toolCall && step.toolCall.skipped) {
      current.skipped += 1
    }
    byTool.set(tool, current)
  }
  return [...byTool.values()]
}

/**
 * 交片用的 manifest。字段是给平台和用户看的账本，不是内部调试 dump：
 * 逐步耗时、工具调用与积分、facts、renderer/engine、本机环境（版本，不含本机路径）。
 */
export function buildManifest({
  jobId,
  spec = {},
  runner = {},
  startedAt = 0,
  finishedAt = 0,
  steps = [],
  render = null,
  credits = null,
  env = {},
  notes = [],
} = {}) {
  const intent = isObject(spec.intent) ? spec.intent : {}
  const source = isObject(spec.source) ? spec.source : null
  const budget = isObject(spec.budget) ? spec.budget : {}
  return {
    manifestVersion: MANIFEST_VERSION,
    jobId: String(jobId || ''),
    specVersion: String(spec.specVersion || MANIFEST_VERSION),
    runner: { name: String(runner.name || 'visionqa-replicate'), version: String(runner.version || '') },
    renderer: RENDERER,
    engine: ENGINE,
    startedAt: Number(startedAt) || 0,
    finishedAt: Number(finishedAt) || 0,
    elapsedMs: Math.max(0, Number(finishedAt) - Number(startedAt) || 0),
    source: source
      ? { kind: String(source.kind || ''), platform: String(source.platform || ''), durationSec: Number(source.durationSec) || 0 }
      : null,
    intent: {
      mode: String(intent.mode || ''),
      targetDurationSec: Number(intent.targetDurationSec) || 0,
      ratios: Array.isArray(intent.ratios) ? [...intent.ratios] : [],
    },
    steps: Array.isArray(steps)
      ? steps.map((step) => ({
          id: String(step.id || ''),
          kind: String(step.kind || ''),
          status: String(step.status || ''),
          ms: Math.max(0, Number(step.ms) || 0),
          tool: step.tool ? String(step.tool) : null,
          op: step.op ? String(step.op) : null,
          facts: isObject(step.facts) ? step.facts : null,
          toolCall: step.toolCall ? { ...step.toolCall } : null,
          error: step.error ? String(step.error) : '',
        }))
      : [],
    tools: summarizeTools(steps),
    credits: {
      spent: Number(credits && credits.spent) || 0,
      budget: Number(credits && credits.budget) || Number(budget.credits) || 0,
    },
    render: render
      ? {
          renderer: RENDERER,
          engine: ENGINE,
          mode: String(render.mode || RENDERER),
          durationSec: Number(render.durationSec) || 0,
          width: Number(render.width) || 0,
          height: Number(render.height) || 0,
          ratio: String(render.ratio || ''),
          fps: Number(render.fps) || 0,
          images: Number(render.images) || 0,
          imagesSource: String(render.imagesSource || ''),
          titleDrawn: render.titleDrawn === true,
          audio: String(render.audio || 'none'),
          bytes: Number(render.bytes) || 0,
          sha256: String(render.sha256 || ''),
          firstFrameLuma: render.firstFrameLuma === undefined ? null : render.firstFrameLuma,
        }
      : null,
    facts: render && render.facts && typeof render.facts === 'object' ? render.facts : null,
    env: {
      node: String(env.node || ''),
      platform: String(env.platform || ''),
      arch: String(env.arch || ''),
      ffmpeg: env.ffmpeg ? { version: String(env.ffmpeg.version || ''), source: String(env.ffmpeg.source || '') } : null,
      ffprobe: env.ffprobe ? { version: String(env.ffprobe.version || ''), source: String(env.ffprobe.source || '') } : null,
    },
    notes: Array.isArray(notes) ? notes.map((item) => String(item).slice(0, 300)) : [],
  }
}

export function manifestBytes(manifest) {
  return Buffer.from(JSON.stringify(manifest, null, 2) + '\n', 'utf8')
}
