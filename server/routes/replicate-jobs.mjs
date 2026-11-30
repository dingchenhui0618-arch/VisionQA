// 复刻任务的产品侧入口（r345）：登录态下开任务 / 列任务 / 看单条。
//
// 与 server/routes/replicate-agent.mjs 的分工：
//   - 这里只认浏览器会话（vq_session）：人点「开始复刻」、看任务列表；
//   - 执行器那条链只认 vqc_ 令牌（/api/agent/jobs/*），令牌没有会话，调不到这里。
//
// 两条边界是刻意的：
//   1) 任务归属靠房间：房间不是自己的一律 404（和「房间不存在」同一个响应），不泄露房间是否存在；
//   2) 幂等以服务端时间戳为准：同一房间 + 同一 source.url + 同一 intent.mode 在 10 分钟内重复提交，
//      返回同一条任务（200 duplicated:true）。created_at 用服务端 now 落库，客户端改 createdAt 绕不过窗口。
import { currentUser, openDb } from '../auth.mjs'
import { requireRoom } from '../rooms.mjs'
import { readBody, sendJson } from './_shared.mjs'
import { validateReplicateSpec } from '../replicate-spec.mjs'
import { createReplicateJob, publicReplicateJob, sweepExpiredLeases } from '../replicate-agent.mjs'

const PREFIX = '/api/replicate/jobs'
const IDEMPOTENCY_MS = 10 * 60 * 1000
const PAGE_SIZE = 20

function methodNotAllowed(res, allow) {
  res.setHeader?.('Allow', allow)
  sendJson(res, 405, { ok: false, code: 'REPLICATE_JOBS_METHOD', error: '只接受 ' + allow })
}

function loginRequired(res) {
  sendJson(res, 401, { ok: false, code: 'LOGIN_REQUIRED', error: '请先登录' })
}

// 房间不是自己的 / 房间不存在 / 房间已解散都回同一个 404：界面只需要知道「进不去」。
function roomNotFound(res) {
  sendJson(res, 404, { ok: false, code: 'ROOM_NOT_FOUND', error: '这个房间不在了' })
}

function roomFor(user, roomId) {
  try {
    return requireRoom(String(roomId || ''), String(user.id))
  } catch {
    return null
  }
}

// 表由 replicate-agent 懒建：本路由直接查它之前，先调一次它的入口函数把 schema 建出来。
// 传 -1 是「扫一条都不可能过期」的 now，只做初始化，不改任何任务状态。
let jobsTableReady = false
function jobsDb() {
  if (!jobsTableReady) {
    sweepExpiredLeases(-1)
    jobsTableReady = true
  }
  return openDb()
}

function parseStoredSpec(text) {
  try {
    const value = JSON.parse(String(text || ''))
    return value && typeof value === 'object' ? value : null
  } catch {
    return null
  }
}

/**
 * 同一房间 + 同一来源链接 + 同一创作模式，10 分钟内只许有一条任务。
 * 只认 created_at（服务端时间），不认 spec 里的 createdAt：客户端时间不可信。
 */
function findRecentDuplicate(roomId, spec, now) {
  const source = spec && spec.source && typeof spec.source === 'object' ? spec.source : {}
  const intent = spec && spec.intent && typeof spec.intent === 'object' ? spec.intent : {}
  const url = typeof source.url === 'string' ? source.url : ''
  const mode = typeof intent.mode === 'string' ? intent.mode : ''
  if (!url) return null
  const since = Number(now) - IDEMPOTENCY_MS
  const rows = jobsDb()
    .prepare('SELECT * FROM replicate_agent_jobs WHERE room_id = ? AND created_at >= ? ORDER BY created_at DESC, rowid DESC LIMIT 50')
    .all(String(roomId), since)
  for (const row of rows) {
    const stored = parseStoredSpec(row.spec_json)
    if (!stored) continue
    const storedSource = stored.source && typeof stored.source === 'object' ? stored.source : {}
    const storedIntent = stored.intent && typeof stored.intent === 'object' ? stored.intent : {}
    if (storedSource.url === url && storedIntent.mode === mode) return row
  }
  return null
}

/** 列表 / 单条共用的形状：任务 id、状态、spec 摘要、步骤、花费、时间。 */
function jobView(job) {
  return {
    id: job.id,
    status: job.status,
    spec: job.spec,
    steps: job.steps,
    pending: job.steps.filter((item) => item.status !== 'done').map((item) => item.id),
    spent: job.spent,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
    error: job.error,
  }
}

function singleJobView(job) {
  return {
    ...jobView(job),
    attempts: job.attempts,
    leaseUntil: job.leaseUntil,
    errorMessage: job.errorMessage,
    finish: job.finish,
  }
}

export function createReplicateJobsRouter(deps = {}) {
  const clock = typeof deps.now === 'function' ? deps.now : () => Date.now()

  return {
    prefix: PREFIX,
    async handle(req, res, url, pathname) {
      if (pathname !== PREFIX && !pathname.startsWith(PREFIX + '/')) return false

      const user = currentUser(req)
      if (!user) {
        loginRequired(res)
        return true
      }

      if (pathname === PREFIX) {
        if (req.method === 'GET') {
          const roomId = String(url.searchParams.get('roomId') || '').trim()
          if (!roomId) {
            sendJson(res, 400, { ok: false, code: 'ROOM_REQUIRED', error: '要看哪个房间的任务？带 roomId' })
            return true
          }
          if (!roomFor(user, roomId)) {
            roomNotFound(res)
            return true
          }
          const rows = jobsDb()
            .prepare('SELECT * FROM replicate_agent_jobs WHERE room_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?')
            .all(roomId, PAGE_SIZE)
          sendJson(res, 200, { ok: true, items: rows.map((row) => jobView(publicReplicateJob(row))) })
          return true
        }

        if (req.method !== 'POST') {
          methodNotAllowed(res, 'GET, POST')
          return true
        }

        let body = null
        try {
          body = await readBody(req)
        } catch (error) {
          if (error && error.status === 413) {
            sendJson(res, 413, { ok: false, code: 'BODY_TOO_LARGE', error: '请求体太大：spec 不该超过 8 MB' })
            return true
          }
          throw error
        }

        const roomId = String((body && body.roomId) || '').trim()
        if (!roomId) {
          sendJson(res, 400, { ok: false, code: 'ROOM_REQUIRED', error: '开局任务要带 roomId' })
          return true
        }

        // 严格校验：错误原样透出（每条带 path），界面能直接指到那一格
        const checked = validateReplicateSpec(body && body.spec)
        if (!checked.ok) {
          sendJson(res, 400, { ok: false, code: 'SPEC_INVALID', errors: checked.errors })
          return true
        }

        if (!roomFor(user, roomId)) {
          roomNotFound(res)
          return true
        }

        const now = Number(clock()) || Date.now()
        const duplicate = findRecentDuplicate(roomId, checked.spec, now)
        if (duplicate) {
          sendJson(res, 200, { ok: true, duplicated: true, job: singleJobView(publicReplicateJob(duplicate)) })
          return true
        }

        let job = null
        try {
          // createdAt 用服务端时间落库：幂等窗口与列表排序都不能被客户端时间牵着走
          job = createReplicateJob({
            roomId,
            spec: { ...checked.spec, createdAt: now },
            memberId: '',
            now,
          })
        } catch (error) {
          if (error && error.status) {
            sendJson(res, error.status, {
              ok: false,
              code: error.code || 'SPEC_INVALID',
              error: String(error.message || '开任务失败'),
              ...(error.extra && typeof error.extra === 'object' ? error.extra : {}),
            })
            return true
          }
          if (/UNIQUE constraint failed/.test(String(error && error.message))) {
            sendJson(res, 409, { ok: false, code: 'JOB_ID_EXISTS', error: '这个 jobId 已经用过了：换一个 spec.jobId 再提交' })
            return true
          }
          console.error('[replicate-jobs] ' + String((error && error.stack) || error))
          sendJson(res, 500, { ok: false, code: 'REPLICATE_JOB_CREATE', error: '开任务失败了，稍后重试' })
          return true
        }

        sendJson(res, 201, { ok: true, duplicated: false, job: singleJobView(job) })
        return true
      }

      // 单条：/api/replicate/jobs/<id>
      const rest = pathname.slice(PREFIX.length + 1)
      let jobId = ''
      try {
        jobId = decodeURIComponent(rest)
      } catch {
        jobId = ''
      }
      if (!jobId || jobId.includes('/')) {
        sendJson(res, 404, { ok: false, code: 'REPLICATE_JOB_NOT_FOUND', error: '没有这条复刻任务' })
        return true
      }
      if (req.method !== 'GET') {
        methodNotAllowed(res, 'GET')
        return true
      }
      const row = jobsDb().prepare('SELECT * FROM replicate_agent_jobs WHERE id = ?').get(jobId)
      // 不存在与不是自己房间的回同一个 404：不告诉调用方「这条任务存在」
      if (!row || !roomFor(user, row.room_id)) {
        sendJson(res, 404, { ok: false, code: 'REPLICATE_JOB_NOT_FOUND', error: '没有这条复刻任务' })
        return true
      }
      sendJson(res, 200, { ok: true, job: singleJobView(publicReplicateJob(row)) })
      return true
    },
  }
}
