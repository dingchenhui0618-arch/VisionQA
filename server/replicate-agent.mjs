// 复刻任务协议（replicate-1）的服务端状态机：任务存储 / 租约 / 预算 / 成片校验。
//
// 契约唯一真源：docs/replicate-spec-v1-2026-11-30.md §2。这里只做协议与执行；
// HTTP 形状在 routes/replicate-agent.mjs，spec 的严格校验由 replicate-spec.mjs（spec-core）负责。
//
// 三条边界是刻意的：
//   1) 表落在共享的 auth.db（openDb），不新开数据库文件——备份、发版、管理台是同一个口径；
//   2) 租约回收与目录清理都是纯函数（sweepExpiredLeases / cleanupReplicateDir），
//      import 时不挂定时器：测试直接调，生产由 index.mjs 显式 startReplicateMaintenance()；
//   3) 工具执行不信任 spec 里的权限：注册表 enabled + spec 步白名单 + maxCalls + budget.credits，
//      四重全过才执行；v1 的 media.* / review.run 在注册表里仍是 enabled:false。
import crypto from 'node:crypto'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import ffmpegPath from 'ffmpeg-static'
import ffprobeStatic from 'ffprobe-static'
import { openDb } from './auth.mjs'
import { config } from './config.mjs'
import { ASSERTIONS, BLACK_LUMA_MIN, STEP_IDS, TOOL_CREDITS } from './replicate-spec.mjs'

const run = promisify(execFile)

/**
 * 静态二进制优先（生产：node_modules 里那两个），找不到就退到 PATH 上的 ffmpeg / ffprobe。
 * 为什么要退：CI 的 `npm ci` 不跑 postinstall（供应链安全），静态包只剩一个空壳路径，
 * 直接 exec 就是 ENOENT——而 GitHub 的 ubuntu runner 自带 ffmpeg/ffprobe，退到 PATH 就能真跑。
 */
function resolveBinary(candidate, fallback) {
  try {
    if (candidate && fs.existsSync(candidate)) return candidate
  } catch {
    // 路径探不了就当没有，别让一次 stat 失败把服务起不来
  }
  return fallback
}

const FFMPEG = resolveBinary(ffmpegPath, 'ffmpeg')
const FFPROBE = resolveBinary(ffprobeStatic && ffprobeStatic.path, 'ffprobe')

/** 给测试与运维看的：这两个二进制实际解析成了什么，以及是不是静态包那份。 */
export function replicateBinaries() {
  return { ffmpeg: FFMPEG, ffprobe: FFPROBE, static: FFMPEG === ffmpegPath, fallback: FFMPEG !== ffmpegPath }
}

const MB = 1024 * 1024
const LF = String.fromCharCode(10)
const CRLF = String.fromCharCode(13) + LF

/** 协议里所有写死的数字只在这里出现一次；路由测试与执行器都读它。 */
export const REPLICATE_AGENT = Object.freeze({
  version: 'replicate-1',
  // 租约 10 分钟；没任务时最长等 25 秒（与收件箱同一套）
  leaseMs: 10 * 60 * 1000,
  maxWaitMs: 25000,
  claimPollMs: 250,
  // 首领 + 2 次重领；第 3 次租约过期直接 failed（契约 §2 租约回收）
  maxClaims: 3,
  maxFinishBytes: 64 * MB,
  dirQuotaBytes: 2 * 1024 * MB,
  keepDirMs: 24 * 60 * 60 * 1000,
  blackLuma: BLACK_LUMA_MIN,
  frameMaxBytes: 200 * 1024,
  ratioTolerance: 0.02,
})

// 6 步顺序与断言词表的权威在 replicate-spec.mjs：这里只转手，不另抄一份。
export const REPLICATE_STEP_IDS = STEP_IDS

export const REPLICATE_RATIOS = Object.freeze({ '9:16': 9 / 16, '16:9': 16 / 9, '1:1': 1 })

export const REPLICATE_ASSERTIONS = ASSERTIONS

// 平台工具的积分价以注册表（replicate-spec.mjs 的 TOOL_CREDITS）为准：只在本任务预算里记账，不动账号余额。
export const DEFAULT_TOOL_COSTS = TOOL_CREDITS

const JOB_STATUS = Object.freeze({ queued: 'queued', running: 'running', done: 'done', failed: 'failed' })
const STEP_STATUS = Object.freeze({ pending: 'pending', running: 'running', done: 'done', failed: 'failed' })

let schemaReady = false

function db() {
  const handle = openDb()
  if (!schemaReady) {
    ensureSchema(handle)
    schemaReady = true
  }
  return handle
}

function ensureSchema(handle) {
  handle.exec(`
    CREATE TABLE IF NOT EXISTS replicate_agent_jobs (
      id TEXT PRIMARY KEY,
      room_id TEXT NOT NULL,
      member_id TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'queued',
      lease_until INTEGER,
      attempts INTEGER NOT NULL DEFAULT 0,
      spec_json TEXT NOT NULL,
      steps_json TEXT NOT NULL,
      spent INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_replicate_agent_room ON replicate_agent_jobs(room_id, status);
    CREATE INDEX IF NOT EXISTS idx_replicate_agent_member ON replicate_agent_jobs(member_id, status);
    CREATE INDEX IF NOT EXISTS idx_replicate_agent_lease ON replicate_agent_jobs(status, lease_until);
  `)
}

function replicateError(status, code, message, extra) {
  return Object.assign(new Error(message), { status, code }, extra ? { extra } : {})
}

function parseJson(text, fallback) {
  try {
    const value = JSON.parse(text)
    return value && typeof value === 'object' ? value : fallback
  } catch {
    return fallback
  }
}

function clipped(value, max) {
  return String(value ?? '').split(CRLF).join(LF).trim().slice(0, max)
}

function newJobId() {
  return 'rj_' + crypto.randomUUID().replace(/-/g, '').slice(0, 16)
}

const SAFE_JOB_ID = /^[A-Za-z0-9_-]{1,80}$/

/** 成片目录：DATA_DIR/replicate/<jobId>/，24 小时清理（契约 §0）。 */
export function replicateRootDir() {
  return path.join(config.dataDir, 'replicate')
}

export function replicateJobDir(jobId) {
  const id = String(jobId || '')
  if (!SAFE_JOB_ID.test(id)) throw replicateError(400, 'JOB_ID', '任务 id 形状不对')
  return path.join(replicateRootDir(), id)
}

// ── spec 里协议真正需要的字段 ────────────────────────────────────────────
// 严格 schema（未知字段、断言词表、步数……）的权威在 spec-core 的 validateReplicateSpec；
// 这里只校验状态机与预算会读到的部分，避免两个模块对同一份 spec 各说各话。
function normalizeSpec(spec) {
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
    throw replicateError(400, 'INVALID_SPEC', 'spec 必须是一个对象')
  }
  if (spec.specVersion !== REPLICATE_AGENT.version) {
    throw replicateError(400, 'INVALID_SPEC', 'specVersion 必须是 ' + REPLICATE_AGENT.version)
  }
  const intent = spec.intent && typeof spec.intent === 'object' ? spec.intent : {}
  const targetDurationSec = Number(intent.targetDurationSec)
  if (!Number.isInteger(targetDurationSec) || targetDurationSec < 5 || targetDurationSec > 180) {
    throw replicateError(400, 'INVALID_SPEC', 'intent.targetDurationSec 必须是 5–180 的整数')
  }
  const ratios = Array.isArray(intent.ratios) ? intent.ratios.filter((item) => typeof item === 'string') : []
  if (!ratios.length || ratios.some((item) => !Object.hasOwn(REPLICATE_RATIOS, item))) {
    throw replicateError(400, 'INVALID_SPEC', 'intent.ratios 必须是 9:16 / 16:9 / 1:1 的非空子集')
  }
  const budget = spec.budget && typeof spec.budget === 'object' ? spec.budget : {}
  const credits = Number(budget.credits)
  if (!Number.isInteger(credits) || credits < 1 || credits > 500) {
    throw replicateError(400, 'INVALID_SPEC', 'budget.credits 必须是 1–500 的整数')
  }
  const maxCalls = budget.maxCalls && typeof budget.maxCalls === 'object' ? budget.maxCalls : {}
  for (const [tool, value] of Object.entries(maxCalls)) {
    const calls = Number(value)
    if (!tool.trim() || !Number.isInteger(calls) || calls < 0 || calls > 20) {
      throw replicateError(400, 'INVALID_SPEC', 'budget.maxCalls 的值必须是 0–20 的整数')
    }
  }
  const steps = Array.isArray(spec.steps) ? spec.steps : []
  if (steps.length !== REPLICATE_STEP_IDS.length) {
    throw replicateError(400, 'INVALID_SPEC', 'steps 必须正好 6 步')
  }
  steps.forEach((step, index) => {
    if (!step || typeof step !== 'object' || step.id !== REPLICATE_STEP_IDS[index]) {
      throw replicateError(400, 'INVALID_SPEC', 'steps 的 id 必须依次是 ' + REPLICATE_STEP_IDS.join(', '))
    }
    if (step.kind !== 'platform' && step.kind !== 'local') {
      throw replicateError(400, 'INVALID_SPEC', step.id + ' 的 kind 只能是 platform / local')
    }
    if (step.kind === 'platform' && !String(step.tool || '').trim()) {
      throw replicateError(400, 'INVALID_SPEC', step.id + ' 是 platform 步，必须给 tool')
    }
    if (step.kind === 'local' && step.op !== 'prepare' && step.op !== 'motion.render') {
      throw replicateError(400, 'INVALID_SPEC', step.id + ' 是 local 步，op 只能是 prepare / motion.render')
    }
    if (step.assert !== undefined) {
      if (!Array.isArray(step.assert) || step.assert.some((item) => !REPLICATE_ASSERTIONS.includes(item))) {
        throw replicateError(400, 'INVALID_SPEC', step.id + ' 的 assert 只能取断言词表里的字符串')
      }
    }
  })
  const deliverables = spec.deliverables
  if (!Array.isArray(deliverables) || !deliverables.length) {
    throw replicateError(400, 'INVALID_SPEC', 'deliverables 不能为空')
  }
  for (const item of deliverables) {
    if (item !== 'final.mp4' && item !== 'manifest.json' && item !== 'cover.png') {
      throw replicateError(400, 'INVALID_SPEC', 'deliverables 只能取 final.mp4 / manifest.json / cover.png')
    }
  }
  if (!deliverables.includes('final.mp4')) {
    throw replicateError(400, 'INVALID_SPEC', 'deliverables 必须含 final.mp4')
  }
  return spec
}

function initialState(spec) {
  return {
    steps: spec.steps.map((step) => ({
      id: step.id,
      kind: step.kind,
      status: STEP_STATUS.pending,
      startedAt: 0,
      finishedAt: 0,
      facts: null,
      error: '',
    })),
    calls: {},
    code: '',
    error: '',
    finish: null,
  }
}

function readState(row) {
  const state = parseJson(row.steps_json, null)
  if (!state || !Array.isArray(state.steps)) {
    return { steps: [], calls: {}, code: '', error: '', finish: null }
  }
  if (!state.calls || typeof state.calls !== 'object' || Array.isArray(state.calls)) state.calls = {}
  if (typeof state.code !== 'string') state.code = ''
  if (typeof state.error !== 'string') state.error = ''
  return state
}

function readSpec(row) {
  return parseJson(row.spec_json, {})
}

/** 对外形状：spec 摘要 + 步骤状态 + 已花积分（断线重连用，契约 §2 GET）。 */
export function publicReplicateJob(row) {
  const spec = readSpec(row)
  const state = readState(row)
  const intent = spec.intent && typeof spec.intent === 'object' ? spec.intent : {}
  const budget = spec.budget && typeof spec.budget === 'object' ? spec.budget : {}
  return {
    id: row.id,
    status: row.status,
    attempts: Number(row.attempts || 0),
    spent: Number(row.spent || 0),
    leaseUntil: row.lease_until === null || row.lease_until === undefined ? null : Number(row.lease_until),
    createdAt: Number(row.created_at || 0),
    updatedAt: Number(row.updated_at || 0),
    error: state.code || '',
    errorMessage: state.error || '',
    spec: {
      specVersion: spec.specVersion,
      jobId: spec.jobId,
      source: spec.source || null,
      intent,
      budget,
      deliverables: spec.deliverables || [],
    },
    steps: state.steps,
    calls: state.calls,
    finish: state.finish || null,
  }
}

function jobRow(id, roomId) {
  return (
    db()
      .prepare('SELECT * FROM replicate_agent_jobs WHERE id = ? AND room_id = ?')
      .get(String(id), String(roomId)) || null
  )
}

function requireJobRow(id, roomId) {
  const row = jobRow(id, roomId)
  if (!row) throw replicateError(404, 'REPLICATE_JOB_NOT_FOUND', '没有这条复刻任务（或者它不在你的房间）')
  return row
}

/** 领任务 / 续租 / 上报 / 交片 / 工具都要求「这个房间里的这条任务」。 */
export function getReplicateJob({ jobId, roomId }) {
  return publicReplicateJob(requireJobRow(jobId, roomId))
}

// ── 创建任务 ──────────────────────────────────────────────────────────────

/**
 * 开一条复刻任务。创建入口不在契约的 5 个接口里：由平台侧（用户点「开始复刻」）调用，
 * 传房间和 spec；令牌只能领，不能凭空创建。
 */
export function createReplicateJob({ roomId, spec, memberId = '', id = '', now = Date.now() }) {
  const room = String(roomId || '').trim()
  if (!room) throw replicateError(400, 'ROOM_REQUIRED', '任务必须属于一个房间')
  const cleanSpec = normalizeSpec(spec)
  const jobId = String(id || cleanSpec.jobId || '').trim() || newJobId()
  if (!SAFE_JOB_ID.test(jobId)) throw replicateError(400, 'JOB_ID', '任务 id 形状不对')
  const at = Number(now) || Date.now()
  const createdAt = Number.isFinite(Number(cleanSpec.createdAt)) && Number(cleanSpec.createdAt) > 0 ? Number(cleanSpec.createdAt) : at
  const specForJob = { ...cleanSpec, specVersion: REPLICATE_AGENT.version, jobId, createdAt }
  const handle = db()
  handle
    .prepare(
      `INSERT INTO replicate_agent_jobs
        (id, room_id, member_id, status, lease_until, attempts, spec_json, steps_json, spent, created_at, updated_at)
       VALUES (?, ?, ?, ?, NULL, 0, ?, ?, 0, ?, ?)`,
    )
    .run(
      jobId,
      room,
      String(memberId || ''),
      JOB_STATUS.queued,
      JSON.stringify(specForJob),
      JSON.stringify(initialState(specForJob)),
      createdAt,
      at,
    )
  return publicReplicateJob(jobRow(jobId, room))
}

// ── 租约 ──────────────────────────────────────────────────────────────────

function applyLeaseExpiry(row, now) {
  const state = readState(row)
  const step = state.steps.find((item) => item.status !== STEP_STATUS.done) || null
  if (step) {
    step.status = STEP_STATUS.failed
    step.error = 'lease_expired'
    step.finishedAt = now
  }
  const attempts = Number(row.attempts || 0)
  // 首领 + 2 次重领；第 3 次（attempts 已到上限）直接 failed，不再回队列
  const terminal = attempts >= REPLICATE_AGENT.maxClaims
  state.code = 'lease_expired'
  state.error = terminal ? '租约过期，重领次数已用完' : '租约过期，任务已回到队列'
  if (terminal) state.finish = null
  const status = terminal ? JOB_STATUS.failed : JOB_STATUS.queued
  db()
    .prepare(
      `UPDATE replicate_agent_jobs
       SET status = ?, member_id = ?, lease_until = NULL, steps_json = ?, updated_at = ?
       WHERE id = ?`,
    )
    .run(status, terminal ? String(row.member_id || '') : '', JSON.stringify(state), now, row.id)
  return { id: row.id, status, attempts, stepId: step ? step.id : '' }
}

function recoverExpired(row, now) {
  const leaseUntil = row.lease_until === null || row.lease_until === undefined ? null : Number(row.lease_until)
  if (row.status !== JOB_STATUS.running || leaseUntil === null || leaseUntil > now) return null
  return applyLeaseExpiry(row, now)
}

/**
 * 回收过期租约：把当前步标 failed(lease_expired)，任务回 queued；同一任务重领到上限则 failed。
 * 纯函数（接收 now），import 时不挂定时器——测试直接调它。
 */
export function sweepExpiredLeases(now = Date.now()) {
  const at = Number(now) || Date.now()
  const rows = db()
    .prepare("SELECT * FROM replicate_agent_jobs WHERE status = 'running' AND lease_until IS NOT NULL AND lease_until <= ?")
    .all(at)
  const recovered = []
  for (const row of rows) recovered.push(applyLeaseExpiry(row, at))
  return recovered
}

/** 领一条任务。没有就回 null；同一个令牌已经有在跑的任务 → 409。 */
export function claimReplicateJob({ roomId, memberId, now = Date.now() }) {
  const room = String(roomId || '')
  const member = String(memberId || '')
  const at = Number(now) || Date.now()
  // 先把过期租约收回来，否则「上一台机器死掉」会把房间堵死 10 分钟
  sweepExpiredLeases(at)
  const running = db()
    .prepare("SELECT * FROM replicate_agent_jobs WHERE room_id = ? AND member_id = ? AND status = 'running' LIMIT 1")
    .get(room, member)
  if (running) {
    throw replicateError(409, 'JOB_IN_PROGRESS', '这个令牌已经有一条在跑的任务了，先做完它', {
      job: publicReplicateJob(running),
    })
  }
  const row = db()
    .prepare(
      "SELECT * FROM replicate_agent_jobs WHERE room_id = ? AND status = 'queued' AND attempts < ? ORDER BY created_at ASC, rowid ASC LIMIT 1",
    )
    .get(room, REPLICATE_AGENT.maxClaims)
  if (!row) return null
  const leaseUntil = at + REPLICATE_AGENT.leaseMs
  const result = db()
    .prepare(
      `UPDATE replicate_agent_jobs
       SET status = 'running', member_id = ?, lease_until = ?, attempts = attempts + 1, updated_at = ?
       WHERE id = ? AND status = 'queued'`,
    )
    .run(member, leaseUntil, at, row.id)
  if (Number(result.changes || 0) === 0) return null
  const fresh = jobRow(row.id, room)
  const state = readState(fresh)
  if (state.code || state.error) {
    // 重领是新一轮：上一轮的 lease_expired 说明不该继续挂在 running 的任务上
    state.code = ''
    state.error = ''
    db()
      .prepare('UPDATE replicate_agent_jobs SET steps_json = ?, updated_at = ? WHERE id = ?')
      .run(JSON.stringify(state), at, row.id)
  }
  return publicReplicateJob(jobRow(row.id, room))
}

function liveJobRow({ jobId, roomId, memberId, now }) {
  let row = requireJobRow(jobId, roomId)
  recoverExpired(row, now)
  row = requireJobRow(jobId, roomId)
  if (row.status !== JOB_STATUS.running) {
    throw replicateError(409, 'JOB_NOT_RUNNING', '任务已结束或已过期回到队列，先 GET 看状态', {
      job: publicReplicateJob(row),
    })
  }
  if (String(row.member_id) !== String(memberId)) {
    throw replicateError(403, 'JOB_LEASE', '这条任务的租约不在你手上')
  }
  return row
}

export function heartbeatReplicateJob({ jobId, roomId, memberId, now = Date.now() }) {
  const at = Number(now) || Date.now()
  const row = liveJobRow({ jobId, roomId, memberId, now: at })
  const leaseUntil = at + REPLICATE_AGENT.leaseMs
  db()
    .prepare('UPDATE replicate_agent_jobs SET lease_until = ?, updated_at = ? WHERE id = ?')
    .run(leaseUntil, at, row.id)
  return publicReplicateJob(jobRow(row.id, roomId))
}

// ── 断言 ──────────────────────────────────────────────────────────────────

function factValue(assertion, facts) {
  switch (assertion) {
    case 'duration>0':
    case 'duration<=45':
      return facts.duration
    case 'ratio=9:16':
    case 'ratio=16:9':
    case 'ratio=1:1':
      return facts.ratio !== undefined ? facts.ratio : facts.width && facts.height ? facts.width + 'x' + facts.height : undefined
    case 'mp4':
      return facts.container !== undefined ? facts.container : facts.format
    case 'h264':
      return facts.videoCodec !== undefined ? facts.videoCodec : facts.codec
    case 'has_audio':
      return facts.hasAudio
    case '首帧非黑':
      return facts.firstFrameLuma !== undefined ? facts.firstFrameLuma : facts.firstFrameBlack
    case '字幕存在':
      return facts.subtitles !== undefined ? facts.subtitles : facts.subtitleCount
    default:
      return undefined
  }
}

function ratioMatches(facts, target) {
  const actual = facts.width && facts.height ? Number(facts.width) / Number(facts.height) : 0
  return actual > 0 && Math.abs(actual - target) <= target * REPLICATE_AGENT.ratioTolerance
}

/**
 * 步骤断言：facts 由执行器在 done 时带上（来自 ffprobe / manifest）。
 * 只认契约 §1.1 的断言词表；缺 fact 一律算不过，不猜。
 */
export function checkReplicateAssertions(step, facts = {}) {
  const list = Array.isArray(step && step.assert) ? step.assert : []
  const data = facts && typeof facts === 'object' && !Array.isArray(facts) ? facts : {}
  const failed = []
  for (const assertion of list) {
    const got = factValue(assertion, data)
    let ok = false
    switch (assertion) {
      case 'duration>0':
        ok = Number(data.duration) > 0
        break
      case 'duration<=45':
        ok = Number(data.duration) > 0 && Number(data.duration) <= 45
        break
      case 'ratio=9:16':
      case 'ratio=16:9':
      case 'ratio=1:1': {
        const target = REPLICATE_RATIOS[assertion.slice(6)]
        ok = data.ratio === assertion.slice(6) || ratioMatches(data, target)
        break
      }
      case 'mp4':
        ok = /mp4/i.test(String(data.container || data.format || ''))
        break
      case 'h264':
        ok = String(data.videoCodec || data.codec || '') === 'h264'
        break
      case 'has_audio':
        ok = data.hasAudio === true
        break
      case '首帧非黑':
        ok = Number(data.firstFrameLuma) >= REPLICATE_AGENT.blackLuma || data.firstFrameBlack === false
        break
      case '字幕存在':
        ok = data.subtitles === true || Number(data.subtitleCount) > 0
        break
      default:
        ok = false
    }
    if (!ok) failed.push({ assert: assertion, got: got === undefined ? null : got })
  }
  return { ok: failed.length === 0, failed }
}

// ── 步骤上报 ──────────────────────────────────────────────────────────────

export function recordReplicateStep({ jobId, roomId, memberId, stepId, status, facts = null, error = '', now = Date.now() }) {
  const at = Number(now) || Date.now()
  const row = liveJobRow({ jobId, roomId, memberId, now: at })
  const spec = readSpec(row)
  const state = readState(row)
  const index = state.steps.findIndex((item) => item.id === String(stepId || ''))
  if (index < 0) throw replicateError(400, 'STEP_UNKNOWN', '没有这一步：' + String(stepId || '').slice(0, 40))
  const current = state.steps.findIndex((item) => item.status !== STEP_STATUS.done)
  if (current < 0) throw replicateError(409, 'STEP_DONE', '所有步骤都做完了，直接交片（finish）')
  if (index !== current) {
    throw replicateError(409, 'STEP_ORDER', '只能上报当前这一步：现在轮到 ' + state.steps[current].id)
  }
  const step = state.steps[index]
  const allowed = status === 'running' || status === 'done' || status === 'failed'
  if (!allowed) throw replicateError(400, 'STEP_STATUS', "status 只能是 'running' / 'done' / 'failed'")

  if (status === 'running') {
    step.status = STEP_STATUS.running
    step.startedAt = step.startedAt || at
    step.error = ''
  } else if (status === 'done') {
    const specStep = Array.isArray(spec.steps) ? spec.steps[index] : null
    const check = checkReplicateAssertions(specStep, facts)
    if (!check.ok) {
      // 断言不过：不落新状态、不进下一步；执行器可以补 facts 再报一次
      throw replicateError(409, 'ASSERT_FAILED', '这一步的断言没过：' + check.failed.map((item) => item.assert).join(', '), {
        stepId: step.id,
        failed: check.failed,
      })
    }
    step.status = STEP_STATUS.done
    step.facts = facts && typeof facts === 'object' && !Array.isArray(facts) ? facts : {}
    step.finishedAt = at
    step.error = ''
  } else {
    step.status = STEP_STATUS.failed
    step.finishedAt = at
    step.error = clipped(error, 200) || 'step_failed'
    state.code = 'step_failed'
    state.error = step.error === 'step_failed' ? step.id + ' 这一步失败了' : step.id + '：' + step.error
  }

  const failedJob = status === 'failed'
  db()
    .prepare('UPDATE replicate_agent_jobs SET status = ?, steps_json = ?, lease_until = ?, updated_at = ? WHERE id = ?')
    .run(failedJob ? JOB_STATUS.failed : JOB_STATUS.running, JSON.stringify(state), failedJob ? null : row.lease_until, at, row.id)
  return publicReplicateJob(jobRow(row.id, roomId))
}

// ── 平台工具 ──────────────────────────────────────────────────────────────

function disabledTools() {
  return new Set(
    String(process.env.VQ_AGENT_TOOLS_DISABLE || '')
      .split(/[,s]+/)
      .map((item) => item.trim())
      .filter(Boolean),
  )
}

function toolCostOf(toolId, costs, tool) {
  const fromDeps = costs && Object.hasOwn(costs, toolId) ? costs[toolId] : undefined
  const raw = fromDeps !== undefined ? fromDeps : tool && tool.credits !== undefined ? tool.credits : DEFAULT_TOOL_COSTS[toolId]
  const cost = Number(raw)
  return Number.isFinite(cost) && cost > 0 ? Math.round(cost) : 0
}

/**
 * 执行一次性平台工具：注册表没开 → 403；不在 spec 步里 → 403；超过 maxCalls / 预算 → 402。
 * 失败不扣费、不计数；成功才把积分记到这条任务上（不动账号余额）。
 */
export async function runReplicateTool({
  jobId,
  roomId,
  memberId,
  toolId,
  args = {},
  registry = [],
  costs = null,
  now = Date.now(),
}) {
  const at = Number(now) || Date.now()
  const row = liveJobRow({ jobId, roomId, memberId, now: at })
  const id = String(toolId || '').trim()
  const tools = Array.isArray(registry) ? registry : []
  const tool = tools.find((item) => item && item.id === id)
  if (!tool) throw replicateError(403, 'TOOL_UNKNOWN', '没有这个平台工具：' + id.slice(0, 60))
  const off = disabledTools()
  if (tool.enabled !== true || typeof tool.run !== 'function' || off.has(id)) {
    throw replicateError(403, 'TOOL_DISABLED', '这个工具还没开：' + (tool.label || id))
  }
  const spec = readSpec(row)
  const specTools = new Set(
    (Array.isArray(spec.steps) ? spec.steps : [])
      .filter((step) => step && step.kind === 'platform')
      .map((step) => String(step.tool || '')),
  )
  if (!specTools.has(id)) {
    throw replicateError(403, 'TOOL_NOT_IN_SPEC', 'spec 的步骤里没有这个工具：' + id)
  }
  const state = readState(row)
  const calls = Number(state.calls[id] || 0)
  const maxCalls = spec.budget && spec.budget.maxCalls ? spec.budget.maxCalls[id] : undefined
  if (maxCalls !== undefined && calls >= Number(maxCalls)) {
    throw replicateError(402, 'BUDGET_EXCEEDED', 'spec 给 ' + id + ' 的调用上限是 ' + Number(maxCalls) + ' 次，已经用完了', {
      limit: 'maxCalls',
      tool: id,
      maxCalls: Number(maxCalls),
      calls,
    })
  }
  const cost = toolCostOf(id, costs, tool)
  const budget = Number(spec.budget && spec.budget.credits)
  const spent = Number(row.spent || 0)
  if (spent + cost > budget) {
    throw replicateError(402, 'BUDGET_EXCEEDED', '这条复刻的预算不够了：已有 ' + spent + ' / ' + budget + ' 积分，这次要 ' + cost, {
      limit: 'credits',
      tool: id,
      budget,
      spent,
      cost,
    })
  }
  let result
  try {
    result = await tool.run({ args: args && typeof args === 'object' ? args : {}, user: null, job: publicReplicateJob(row), roomId })
  } catch (runError) {
    throw replicateError(502, 'TOOL_FAILED', '工具执行失败：' + String(runError && runError.message ? runError.message : runError).slice(0, 200))
  }
  state.calls[id] = calls + 1
  db()
    .prepare('UPDATE replicate_agent_jobs SET spent = ?, steps_json = ?, updated_at = ? WHERE id = ?')
    .run(spent + cost, JSON.stringify(state), at, row.id)
  return {
    tool: id,
    text: String(result && result.text !== undefined ? result.text : ''),
    detail: String(result && result.detail !== undefined ? result.detail : ''),
    cost,
    spent: spent + cost,
    budget,
    calls: calls + 1,
    job: publicReplicateJob(jobRow(row.id, roomId)),
  }
}

// ── 成片校验 ──────────────────────────────────────────────────────────────

function ratioLabel(width, height) {
  if (!width || !height) return ''
  const actual = width / height
  for (const [label, target] of Object.entries(REPLICATE_RATIOS)) {
    if (Math.abs(actual - target) <= target * REPLICATE_AGENT.ratioTolerance) return label
  }
  return ''
}

/** 单次 ffprobe：容器 / 编码 / 时长 / 尺寸（契约 §0：校验只许单次 ffprobe）。 */
export async function probeReplicateFinal(file) {
  const { stdout } = await run(
    FFPROBE,
    ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file],
    { maxBuffer: 8 * MB },
  )
  const info = JSON.parse(String(stdout))
  const video = (info.streams || []).find((item) => item && item.codec_type === 'video') || null
  const audio = (info.streams || []).find((item) => item && item.codec_type === 'audio') || null
  const duration = Number((info.format && info.format.duration) || (video && video.duration) || 0)
  const width = Number((video && video.width) || 0)
  const height = Number((video && video.height) || 0)
  return {
    container: String((info.format && info.format.format_name) || ''),
    duration: Number.isFinite(duration) ? duration : 0,
    width,
    height,
    ratio: ratioLabel(width, height),
    videoCodec: String((video && video.codec_name) || ''),
    hasAudio: Boolean(audio),
  }
}

/**
 * 第 0 帧 1 张小 JPEG（≤ 200 KB）的平均亮度。
 * 抽帧用 ffmpeg-static，读亮度再把这张 JPEG 解成 gray 原始像素——不引图片解码依赖，也不转码。
 */
export async function extractFirstFrameLuma(file, dir) {
  const out = path.join(dir, 'first-frame.jpg')
  await run(
    FFMPEG,
    ['-y', '-hide_banner', '-loglevel', 'error', '-i', file, '-frames:v', '1', '-vf', 'scale=320:-2', '-q:v', '4', out],
    { maxBuffer: 4 * MB },
  )
  const stat = await fsp.stat(out)
  if (stat.size > REPLICATE_AGENT.frameMaxBytes) {
    throw replicateError(422, 'FINISH_INVALID', '首帧图超过 200 KB，没法按契约做亮度校验', { bytes: stat.size })
  }
  const { stdout } = await run(FFMPEG, ['-v', 'error', '-i', out, '-vf', 'format=gray', '-f', 'rawvideo', '-'], {
    encoding: 'buffer',
    maxBuffer: 4 * MB,
  })
  const buffer = Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout || '')
  if (!buffer.length) return { file: out, bytes: stat.size, luma: 0 }
  let sum = 0
  for (const value of buffer) sum += value
  return { file: out, bytes: stat.size, luma: Math.round((sum / buffer.length) * 100) / 100 }
}

function directoryBytes(dir) {
  let total = 0
  let entries = []
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return 0
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name)
    try {
      if (entry.isDirectory()) total += directoryBytes(full)
      else total += fs.statSync(full).size
    } catch {
      // 并发清理删掉的条目不算
    }
  }
  return total
}

/** 删 24 小时前的任务目录（按目录 mtime；写完成片会刷新它）。不自动起定时器。 */
export function cleanupReplicateDir(now = Date.now()) {
  const at = Number(now) || Date.now()
  const root = replicateRootDir()
  let names = []
  try {
    names = fs.readdirSync(root)
  } catch {
    return { removed: 0, freedBytes: 0 }
  }
  let removed = 0
  let freedBytes = 0
  for (const name of names) {
    const dir = path.join(root, name)
    let stat
    try {
      stat = fs.statSync(dir)
    } catch {
      continue
    }
    if (!stat.isDirectory()) continue
    if (at - stat.mtimeMs <= REPLICATE_AGENT.keepDirMs) continue
    const bytes = directoryBytes(dir)
    try {
      fs.rmSync(dir, { recursive: true, force: true })
      removed += 1
      freedBytes += bytes
    } catch {
      // 删不掉就下一轮再试，不影响别的目录
    }
  }
  return { removed, freedBytes }
}

/** 生产由 index.mjs 显式启动；测试不调它，所以 import 时不会有任何定时器。 */
export function startReplicateMaintenance({ intervalMs = 60 * 1000 } = {}) {
  const timer = setInterval(() => {
    try {
      sweepExpiredLeases(Date.now())
    } catch {
      /* 下一轮再来 */
    }
    try {
      cleanupReplicateDir(Date.now())
    } catch {
      // 同上
    }
  }, Math.max(1000, Number(intervalMs) || 60000))
  timer.unref?.()
  return () => clearInterval(timer)
}

/**
 * 交片：把 final.mp4 / manifest.json（+ cover.png）落到 DATA_DIR/replicate/<jobId>/，
 * 再用 ffprobe + 第 0 帧亮度校验。不过就 422、任务停在 failed（不退款也不完成）。
 * files: { 'final.mp4': Buffer, 'manifest.json': Buffer, 'cover.png'?: Buffer }
 */
export async function finishReplicateJob({ jobId, roomId, memberId, files = {}, now = Date.now() }) {
  const at = Number(now) || Date.now()
  const row = liveJobRow({ jobId, roomId, memberId, now: at })
  const spec = readSpec(row)
  // 交片闸：前 5 步必须都是 done；review 是交付后的人审，允许 pending。
  // 放在读文件 / ffprobe 之前——状态不齐就别花钱验片，也别往磁盘写。
  const state = readState(row)
  const pendingSteps = state.steps
    .filter((item) => item.id !== 'review' && item.status !== STEP_STATUS.done)
    .map((item) => item.id)
  if (pendingSteps.length) {
    throw replicateError(409, 'STEPS_INCOMPLETE', '交片前前 5 步必须都是 done：还差 ' + pendingSteps.join(', '), {
      pending: pendingSteps,
      job: publicReplicateJob(row),
    })
  }
  const final = files && files['final.mp4']
  const manifest = files && files['manifest.json']
  const cover = files && files['cover.png']
  const checks = []
  if (!final || !final.length) {
    throw replicateError(422, 'FINISH_INVALID', '缺 final.mp4', { checks: [{ check: 'final.mp4', ok: false, got: 'missing' }] })
  }
  if (!manifest || !manifest.length) {
    throw replicateError(422, 'FINISH_INVALID', '缺 manifest.json', { checks: [{ check: 'manifest.json', ok: false, got: 'missing' }] })
  }
  let manifestJson = null
  try {
    manifestJson = JSON.parse(String(manifest))
  } catch {
    manifestJson = null
  }
  if (!manifestJson || typeof manifestJson !== 'object' || Array.isArray(manifestJson)) {
    throw replicateError(422, 'FINISH_INVALID', 'manifest.json 不是合法 JSON 对象', {
      checks: [{ check: 'manifest.json', ok: false, got: 'invalid_json' }],
    })
  }
  const totalBytes = [final, manifest, cover].filter(Boolean).reduce((sum, buffer) => sum + buffer.length, 0)
  if (totalBytes > REPLICATE_AGENT.maxFinishBytes) {
    throw replicateError(413, 'FINISH_TOO_LARGE', '成片 + manifest 超过 64 MB')
  }

  // 磁盘只有 9 G：先清过期目录，再看总配额
  cleanupReplicateDir(at)
  const used = directoryBytes(replicateRootDir())
  if (used + totalBytes > REPLICATE_AGENT.dirQuotaBytes) {
    throw replicateError(507, 'REPLICATE_STORAGE_FULL', '复刻成片的临时目录满了（2 GB），等 24 小时清理后再交')
  }
  const dir = replicateJobDir(row.id)
  await fsp.mkdir(dir, { recursive: true })
  const finalPath = path.join(dir, 'final.mp4')
  await fsp.writeFile(finalPath, final)
  await fsp.writeFile(path.join(dir, 'manifest.json'), manifest)
  if (cover && cover.length) await fsp.writeFile(path.join(dir, 'cover.png'), cover)

  const intent = spec.intent && typeof spec.intent === 'object' ? spec.intent : {}
  const targetDurationSec = Number(intent.targetDurationSec) || 0
  const targetRatio = Array.isArray(intent.ratios) && intent.ratios.length ? intent.ratios[0] : ''
  let probe = null
  try {
    probe = await probeReplicateFinal(finalPath)
  } catch {
    checks.push({ check: 'probe', ok: false, got: 'unreadable' })
  }
  if (probe) {
    checks.push({ check: 'container', ok: /mp4/i.test(probe.container), got: probe.container })
    checks.push({ check: 'h264', ok: probe.videoCodec === 'h264', got: probe.videoCodec })
    checks.push({ check: 'duration>0', ok: probe.duration > 0, got: probe.duration })
    checks.push({
      check: 'duration<=target+5',
      ok: probe.duration > 0 && probe.duration <= targetDurationSec + 5,
      got: probe.duration,
    })
    const target = REPLICATE_RATIOS[targetRatio] || 0
    const actual = probe.width > 0 && probe.height > 0 ? probe.width / probe.height : 0
    checks.push({
      check: 'ratio=' + targetRatio,
      ok: Boolean(target) && actual > 0 && Math.abs(actual - target) <= target * REPLICATE_AGENT.ratioTolerance,
      got: probe.ratio || probe.width + 'x' + probe.height,
    })
  }
  const videoOk = checks.every((item) => item.ok)
  if (videoOk) {
    let frame = null
    try {
      frame = await extractFirstFrameLuma(finalPath, dir)
    } catch {
      checks.push({ check: '首帧非黑', ok: false, got: 'no_frame' })
    }
    if (frame) {
      checks.push({ check: '首帧非黑', ok: frame.luma >= REPLICATE_AGENT.blackLuma, got: frame.luma })
    }
  }

  const failedChecks = checks.filter((item) => !item.ok)
  const summary = {
    files: Object.entries(files)
      .filter(([, value]) => value && value.length)
      .map(([name, value]) => ({ name, bytes: value.length })),
    savedAt: at,
    probe,
    checks,
    firstFrameLuma: checks.find((item) => item.check === '首帧非黑')?.got ?? null,
    manifest: {
      keys: Object.keys(manifestJson),
      jobId: manifestJson.jobId || '',
    },
  }
  state.finish = summary
  if (failedChecks.length) {
    state.code = 'finish_invalid'
    state.error = '成片校验不过：' + failedChecks.map((item) => item.check).join(', ')
    db()
      .prepare("UPDATE replicate_agent_jobs SET status = 'failed', lease_until = NULL, steps_json = ?, updated_at = ? WHERE id = ?")
      .run(JSON.stringify(state), at, row.id)
    throw replicateError(422, 'FINISH_INVALID', '成片校验不过：' + failedChecks.map((item) => item.check).join(', '), {
      checks,
      job: publicReplicateJob(jobRow(row.id, roomId)),
    })
  }
  state.code = ''
  state.error = ''
  db()
    .prepare("UPDATE replicate_agent_jobs SET status = 'done', lease_until = NULL, steps_json = ?, updated_at = ? WHERE id = ?")
    .run(JSON.stringify(state), at, row.id)
  return publicReplicateJob(jobRow(row.id, roomId))
}

// ── multipart（finish 专用，不引新依赖）──────────────────────────────────

function headerMap(raw) {
  const map = {}
  for (const line of String(raw).split(CRLF)) {
    const at = line.indexOf(':')
    if (at <= 0) continue
    map[line.slice(0, at).trim().toLowerCase()] = line.slice(at + 1).trim()
  }
  return map
}

function dispositionParam(disposition, key) {
  for (const part of String(disposition).split(';')) {
    const at = part.indexOf('=')
    if (at < 0) continue
    if (part.slice(0, at).trim().toLowerCase() !== key) continue
    return part.slice(at + 1).trim().split('"').join('')
  }
  return ''
}

/** 只解析 finish 这一种 multipart/form-data（≤ 64 MB 的 2–3 个小段）。 */
export function parseMultipartBody(buffer, contentType) {
  const matched = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(String(contentType || ''))
  if (!matched) throw replicateError(400, 'FINISH_CONTENT_TYPE', 'finish 必须是 multipart/form-data')
  const boundary = '--' + (matched[1] || matched[2] || '').trim()
  const parts = []
  let position = buffer.indexOf(boundary)
  if (position < 0) throw replicateError(400, 'FINISH_BODY', 'multipart 里找不到 boundary')
  for (;;) {
    let cursor = position + boundary.length
    const marker = buffer.slice(cursor, cursor + 2).toString('latin1')
    if (marker === '--') break
    if (marker === CRLF) cursor += 2
    const headerEnd = buffer.indexOf(CRLF + CRLF, cursor)
    if (headerEnd < 0) throw replicateError(400, 'FINISH_BODY', 'multipart 段头不完整')
    const headers = headerMap(buffer.slice(cursor, headerEnd).toString('utf8'))
    const bodyStart = headerEnd + 4
    const next = buffer.indexOf(CRLF + boundary, bodyStart)
    if (next < 0) throw replicateError(400, 'FINISH_BODY', 'multipart 段没有结束')
    const disposition = headers['content-disposition'] || ''
    parts.push({
      name: dispositionParam(disposition, 'name'),
      filename: dispositionParam(disposition, 'filename'),
      contentType: headers['content-type'] || '',
      data: buffer.slice(bodyStart, next),
    })
    position = next + 2
  }
  return parts
}
