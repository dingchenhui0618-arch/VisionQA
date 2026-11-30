// 复刻任务协议的 HTTP 入口（replicate-1，契约 §2）：claim / heartbeat / step / tools / finish / 状态。
//
// 挂载由 lead 在 server/index.mjs 做：这组路径必须排在 server/routes/agent.mjs 之前，
// 因为 agent 路由认领整个 /api/agent 前缀、未知路径会回 404。本文件不 import 进 index.mjs。
//
// 边界：只认 Bearer vqc_ 令牌（authenticate），令牌只能看/领自己房间的任务；不认 vq_session。
import { readBinaryBody, readJsonBody } from '../body-reader.mjs'
import { sendJson } from './_shared.mjs'
import { authenticate, tokenFromRequest } from '../agent-access.mjs'
import { AGENT_TOOL_REGISTRY } from '../agent-tools.mjs'
import {
  REPLICATE_AGENT,
  claimReplicateJob,
  finishReplicateJob,
  getReplicateJob,
  heartbeatReplicateJob,
  parseMultipartBody,
  recordReplicateStep,
  runReplicateTool,
} from '../replicate-agent.mjs'

const PREFIX = '/api/agent/jobs'
const TOOLS_PREFIX = '/api/agent/tools'

function ownsPrefix(pathname, prefix) {
  return pathname === prefix || pathname.startsWith(prefix + '/')
}

function fail(res, error) {
  const status = Number(error && error.status) || 500
  const code = (error && error.code) || 'REPLICATE_ERROR'
  if (!error || !error.status) console.error('[replicate-agent] ' + String((error && error.stack) || error))
  const extra = error && error.extra && typeof error.extra === 'object' ? error.extra : {}
  sendJson(res, status, {
    ok: false,
    code,
    error: status >= 500 ? '复刻任务服务出了点问题，稍后再试' : String((error && error.message) || '请求没成功'),
    ...extra,
  })
}

function unauthorized(res) {
  res.setHeader?.('WWW-Authenticate', 'Bearer realm="visionchat"')
  sendJson(res, 401, {
    ok: false,
    code: 'TOKEN_REQUIRED',
    error: '需要一个 vqc_ 开头的智能体令牌：Authorization: Bearer vqc_...',
  })
}

function methodNotAllowed(res, allow) {
  res.setHeader?.('Allow', allow)
  sendJson(res, 405, { ok: false, code: 'REPLICATE_METHOD', error: '只接受 ' + allow })
}

function claimWaitMs(url, body) {
  const rawQuery = url.searchParams.get('wait')
  if (rawQuery !== null && rawQuery !== '') {
    const seconds = Number(rawQuery)
    if (Number.isFinite(seconds)) return Math.max(0, Math.min(REPLICATE_AGENT.maxWaitMs, Math.round(seconds * 1000)))
  }
  const rawBody = Number(body && body.waitMs)
  if (Number.isFinite(rawBody) && rawBody >= 0) return Math.min(REPLICATE_AGENT.maxWaitMs, Math.round(rawBody))
  return REPLICATE_AGENT.maxWaitMs
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export function createReplicateAgentRouter(deps = {}) {
  const registry = Array.isArray(deps.registry) ? deps.registry : AGENT_TOOL_REGISTRY
  const costs = deps.costs && typeof deps.costs === 'object' ? deps.costs : null
  const clock = typeof deps.now === 'function' ? deps.now : () => Date.now()
  const pollMs = Math.max(50, Number(deps.claimPollMs) || REPLICATE_AGENT.claimPollMs)

  return {
    prefix: PREFIX,
    extraPrefixes: [TOOLS_PREFIX],
    async handle(req, res, url, pathname) {
      const isJobs = ownsPrefix(pathname, PREFIX)
      const isTools = ownsPrefix(pathname, TOOLS_PREFIX)
      if (!isJobs && !isTools) return false

      try {
        const raw = tokenFromRequest(req)
        if (!raw) {
          unauthorized(res)
          return true
        }
        let auth
        try {
          auth = authenticate(raw)
        } catch (error) {
          fail(res, error)
          return true
        }
        const roomId = auth.room.id
        const memberId = auth.member.id

        if (isTools) {
          if (req.method !== 'POST') {
            methodNotAllowed(res, 'POST')
            return true
          }
          let toolId = ''
          try {
            toolId = decodeURIComponent(pathname.slice(TOOLS_PREFIX.length).replace(/^\/+/, '')).trim()
          } catch {
            toolId = ''
          }
          if (!toolId) {
            sendJson(res, 404, { ok: false, code: 'REPLICATE_TOOL_NOT_FOUND', error: '没有这个工具' })
            return true
          }
          const body = await readJsonBody(req)
          const jobId = String((body && body.jobId) || '').trim()
          if (!jobId) {
            sendJson(res, 400, { ok: false, code: 'JOB_REQUIRED', error: '调工具要带 jobId：{ "jobId": "rj_…", "args": {…} }' })
            return true
          }
          const result = await runReplicateTool({
            jobId,
            roomId,
            memberId,
            toolId,
            args: body && body.args,
            registry,
            costs,
            now: clock(),
          })
          sendJson(res, 200, { ok: true, ...result })
          return true
        }

        const rest = pathname.slice(PREFIX.length).replace(/^\/+/, '')

        // 领任务：没有就最多等 25 秒（两段：先查一次，再按间隔轮询）
        if (rest === 'claim') {
          if (req.method !== 'POST') {
            methodNotAllowed(res, 'POST')
            return true
          }
          let body = {}
          try {
            body = await readJsonBody(req)
          } catch (error) {
            if (error && error.status === 413) {
              fail(res, error)
              return true
            }
            throw error
          }
          const waitMs = claimWaitMs(url, body)
          const started = Date.now()
          let job = claimReplicateJob({ roomId, memberId, now: clock() })
          while (!job && Date.now() - started < waitMs) {
            const left = waitMs - (Date.now() - started)
            await sleep(Math.min(pollMs, Math.max(1, left)))
            job = claimReplicateJob({ roomId, memberId, now: clock() })
          }
          sendJson(res, 200, {
            ok: true,
            job,
            idle: !job,
            waitedMs: Date.now() - started,
            leaseMs: REPLICATE_AGENT.leaseMs,
          })
          return true
        }

        const matched = /^([^/]+)(?:\/(heartbeat|step|finish))?$/.exec(rest)
        if (!matched) {
          sendJson(res, 404, { ok: false, code: 'REPLICATE_NOT_FOUND', error: '没有这个接口' })
          return true
        }
        const jobId = decodeURIComponent(matched[1])
        const action = matched[2] || ''

        if (!action && req.method === 'GET') {
          sendJson(res, 200, { ok: true, job: getReplicateJob({ jobId, roomId }) })
          return true
        }

        if (action === 'heartbeat') {
          if (req.method !== 'POST') {
            methodNotAllowed(res, 'POST')
            return true
          }
          await readJsonBody(req)
          sendJson(res, 200, {
            ok: true,
            job: heartbeatReplicateJob({ jobId, roomId, memberId, now: clock() }),
            leaseMs: REPLICATE_AGENT.leaseMs,
          })
          return true
        }

        if (action === 'step') {
          if (req.method !== 'POST') {
            methodNotAllowed(res, 'POST')
            return true
          }
          const body = await readJsonBody(req)
          const job = recordReplicateStep({
            jobId,
            roomId,
            memberId,
            stepId: body && body.stepId,
            status: body && body.status,
            facts: body && body.facts,
            error: body && body.error,
            now: clock(),
          })
          sendJson(res, 200, { ok: true, job })
          return true
        }

        if (action === 'finish') {
          if (req.method !== 'POST') {
            methodNotAllowed(res, 'POST')
            return true
          }
          const contentType = String(req.headers?.['content-type'] || '')
          if (!/multipart\/form-data/i.test(contentType)) {
            sendJson(res, 400, {
              ok: false,
              code: 'FINISH_CONTENT_TYPE',
              error: 'finish 必须是 multipart/form-data：final.mp4 + manifest.json（+ cover.png）',
            })
            return true
          }
          let rawBody
          try {
            rawBody = await readBinaryBody(req, { maxBytes: REPLICATE_AGENT.maxFinishBytes })
          } catch (error) {
            if (error && error.status === 413) {
              fail(res, { ...error, status: 413, code: 'FINISH_TOO_LARGE', message: '成片超过 64 MB，本地先拒' })
              return true
            }
            throw error
          }
          const parts = parseMultipartBody(rawBody, contentType)
          const files = {}
          for (const part of parts) {
            const name = part.name
            if (name !== 'final.mp4' && name !== 'manifest.json' && name !== 'cover.png') {
              sendJson(res, 400, {
                ok: false,
                code: 'FINISH_FIELD',
                error: 'finish 只收 final.mp4 / manifest.json / cover.png，多出来的字段：' + String(name || part.filename || '').slice(0, 60),
              })
              return true
            }
            files[name] = part.data
          }
          const job = await finishReplicateJob({ jobId, roomId, memberId, files, now: clock() })
          sendJson(res, 200, { ok: true, job })
          return true
        }

        sendJson(res, 405, { ok: false, code: 'REPLICATE_METHOD', error: '只接受 GET 查状态，或 POST heartbeat / step / finish' })
        return true
      } catch (error) {
        fail(res, error)
        return true
      }
    },
  }
}
