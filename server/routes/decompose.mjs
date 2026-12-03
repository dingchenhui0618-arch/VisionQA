// 拆解任务接口（r387）：雷达条目 → 建任务 → 存素材 → 跑拆解 → 看状态。
import { readBody, sendJson } from './_shared.mjs'
import { currentUser } from '../auth.mjs'
import { createJob, deleteJob, getJob, listJobs, runJob, saveMaterials } from '../decompose.mjs'

const PREFIX = '/api/decompose'

export function createDecomposeRouter() {
  return {
    prefix: PREFIX,
    async handle(req, res, url, pathname) {
      if (!pathname.startsWith(PREFIX)) return false
      const rest = pathname.slice(PREFIX.length).replace(/^\/+/, '').replace(/\/+$/, '')
      const segments = rest ? rest.split('/') : ['']
      try {
        const user = currentUser(req)
        if (!user) {
          sendJson(res, 401, { ok: false, code: 'LOGIN_REQUIRED', error: '请先登录' })
          return true
        }

        if (segments[0] === '' && req.method === 'GET') {
          sendJson(res, 200, { ok: true, jobs: await listJobs({ user }) })
          return true
        }

        if (segments[0] === '' && req.method === 'POST') {
          const body = await readBody(req)
          const job = await createJob({ user, item: body?.item || body || {} })
          sendJson(res, 201, { ok: true, job })
          return true
        }

        // /api/decompose/<id> → segments[0] 就是 id（前缀剥掉后不再有空的第 0 段）
        if (segments.length === 1 && req.method === 'GET') {
          sendJson(res, 200, { ok: true, job: await getJob({ user, id: segments[0] }) })
          return true
        }

        if (segments.length === 1 && req.method === 'DELETE') {
          sendJson(res, 200, await deleteJob({ user, id: segments[0] }))
          return true
        }

        if (segments.length === 2 && segments[1] === 'materials' && req.method === 'POST') {
          const body = await readBody(req)
          const job = await saveMaterials({ user, id: segments[0], transcript: body?.transcript, shotList: body?.shotList })
          sendJson(res, 200, { ok: true, job })
          return true
        }

        if (segments.length === 2 && segments[1] === 'run' && req.method === 'POST') {
          const job = await runJob({ user, id: segments[0] })
          sendJson(res, 200, { ok: true, job })
          return true
        }

        sendJson(res, 404, { ok: false, code: 'DECOMPOSE_PATH', error: '未知的拆解接口：' + req.method + ' ' + pathname })
        return true
      } catch (error) {
        const status = Number(error?.status) || 500
        if (status >= 500) console.error('[decompose] ' + String(error && error.stack || error))
        sendJson(res, status, { ok: false, code: error?.code || 'DECOMPOSE_ERROR', error: status >= 500 ? '拆解服务出了点问题' : String(error?.message || '请求没成功') })
        return true
      }
    },
  }
}
