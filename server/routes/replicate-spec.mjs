// 复刻 spec 的「门口检查」（r344）：只回答「这份 spec 合不合法、大概花多少积分」，
// 不开任务、不扣费、不调任何工具、不碰磁盘。执行器与界面都先用它挡住写错的 spec。
//
// 为什么单独一组接口而不是塞进 /api/agent/jobs：
//   执行器还没领到令牌时（或界面在配置参数时）也要能校验；这一组只读，风险最低，
//   校验规则仍然只有一份真源——server/replicate-spec.mjs。
import { randomUUID } from 'node:crypto'
import { readBody, sendJson } from './_shared.mjs'
import { currentUser } from '../auth.mjs'
import {
  ASSERTIONS,
  DELIVERABLES,
  LOCAL_OPS,
  PLATFORM_TOOLS,
  SPEC_VERSION,
  STEP_IDS,
  buildReplicateSpec,
  estimateBudget,
  validateReplicateSpec,
} from '../replicate-spec.mjs'

const PREFIX = '/api/replicate/spec'

function meta() {
  return {
    ok: true,
    specVersion: SPEC_VERSION,
    platformTools: [...PLATFORM_TOOLS],
    localOps: [...LOCAL_OPS],
    assertions: [...ASSERTIONS],
    stepIds: [...STEP_IDS],
    deliverables: [...DELIVERABLES],
    // 界面据此画「这一步会不会花钱」：v1 只有三个平台只读工具真打开
    note: 'v1 只跑 source.inspect / script.fromSource / shots.plan 三个只读工具；media.* 与 review.run 还没打开，写完 spec 也执行不了',
  }
}

export function createReplicateSpecRouter() {
  return {
    prefix: PREFIX,
    async handle(req, res, url, pathname) {
      if (!pathname.startsWith(PREFIX)) return false

      if (pathname === PREFIX + '/meta' && req.method === 'GET') {
        sendJson(res, 200, meta())
        return true
      }

      if (pathname === PREFIX + '/dry-run') {
        if (req.method !== 'POST') {
          res.setHeader?.('Allow', 'POST')
          sendJson(res, 405, { ok: false, code: 'SPEC_METHOD', error: 'dry-run 只接受 POST' })
          return true
        }
        // 登录门由 index.mjs 统一处理；这里再挡一道，免得将来有人把这组路径加进 PUBLIC_API
        if (!currentUser(req)) {
          sendJson(res, 401, { ok: false, code: 'LOGIN_REQUIRED', error: '请先登录' })
          return true
        }
        let body = null
        try {
          body = await readBody(req)
        } catch {
          sendJson(res, 400, { ok: false, code: 'SPEC_BODY', error: '请求体不是合法 JSON' })
          return true
        }
        // 两种用法：给完整 spec（校验它），或只给输入（先按默认值补成 spec 再校验）。
        // jobId 契约上由调用方给：dry-run 没开任务，就给一个 rj_dry_ 前缀的占位，
        // 既让校验通过，也不可能和真实任务号混起来。
        const given = body && typeof body === 'object' && body.spec && typeof body.spec === 'object' ? body.spec : body || {}
        const spec = body && body.spec ? given : buildReplicateSpec({ jobId: 'rj_dry_' + randomUUID().slice(0, 8), ...given })
        const result = validateReplicateSpec(spec)
        if (!result.ok) {
          sendJson(res, 400, { ok: false, specVersion: SPEC_VERSION, errors: result.errors })
          return true
        }
        sendJson(res, 200, {
          ok: true,
          specVersion: SPEC_VERSION,
          spec: result.spec,
          budget: estimateBudget(result.spec),
          steps: result.spec.steps.map((step) => ({ id: step.id, kind: step.kind, tool: step.tool || step.op || '', gate: step.gate || '' })),
        })
        return true
      }

      sendJson(res, 404, { ok: false, code: 'SPEC_PATH', error: '未知的复刻 spec 接口：' + req.method + ' ' + pathname })
      return true
    },
  }
}
