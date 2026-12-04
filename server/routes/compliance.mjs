// 合规判定记录接口（arch/P0-3）：写一条判定、读自己/某个作品的判定、改自己的选择。
import { readBody, sendJson } from './_shared.mjs'
import { currentUser } from '../auth.mjs'
import { listComplianceRecords, saveComplianceRecord, setComplianceDecision } from '../compliance.mjs'

const PREFIX = '/api/compliance'

export function createComplianceRouter() {
  return {
    prefix: PREFIX,
    async handle(req, res, url, pathname) {
      // 去掉查询串再分段：真实服务器传的是 url.pathname，但单测/代理可能把 ?query 一起递进来
      const pathOnly = String(pathname || '').split('?')[0]
      if (!pathOnly.startsWith(PREFIX)) return false
      const rest = pathOnly.slice(PREFIX.length).replace(/^\/+/, '').replace(/\/+$/, '')
      const segments = rest ? rest.split('/') : ['']
      try {
        const user = currentUser(req)
        if (!user) {
          sendJson(res, 401, { ok: false, code: 'LOGIN_REQUIRED', error: '请先登录' })
          return true
        }

        if (segments[0] === 'records' && req.method === 'GET') {
          const records = await listComplianceRecords({
            user,
            projectId: url.searchParams.get('projectId') || '',
            limit: url.searchParams.get('limit') || 20,
          })
          sendJson(res, 200, { ok: true, records })
          return true
        }

        // 建记录只认「/api/compliance/records」这一条路径；带子路径的交给下面的分支
        if (segments.length === 1 && segments[0] === 'records' && req.method === 'POST') {
          const body = await readBody(req)
          const record = await saveComplianceRecord({
            user,
            projectId: body?.projectId,
            platform: body?.platform,
            verdict: body?.verdict,
            findings: body?.findings,
            decision: body?.decision === undefined ? null : body.decision,
          })
          sendJson(res, 201, { ok: true, record })
          return true
        }

        if (segments.length === 3 && segments[0] === 'records' && segments[2] === 'decision' && req.method === 'POST') {
          const body = await readBody(req)
          const record = await setComplianceDecision({ user, id: segments[1], decision: body?.decision })
          sendJson(res, 200, { ok: true, record })
          return true
        }

        sendJson(res, 404, { ok: false, code: 'COMPLIANCE_PATH', error: '未知的合规接口：' + req.method + ' ' + pathname })
        return true
      } catch (error) {
        const status = Number(error?.status) || 500
        if (status >= 500) console.error('[compliance] ' + String((error && error.stack) || error))
        sendJson(res, status, { ok: false, code: error?.code || 'COMPLIANCE_ERROR', error: status >= 500 ? '合规记录服务出了点问题' : String(error?.message || '请求没成功') })
        return true
      }
    },
  }
}
