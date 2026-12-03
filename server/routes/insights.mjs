// 数据看板 v2 的 HTTP 入口（r357）：授权账号、作品、采集上报、看板聚合。
//
// 两条鉴权线：
//   · 用户自己：登录态（vq_session），只能看自己账号与作品；
//   · 采集端：Authorization: Bearer vqi_…（账号创建时下发一次），只能往这个账号上报。
// 服务端不登录任何平台、不存平台密码——数字是采集端推上来的。
import { readBody, sendJson } from './_shared.mjs'
import { currentUser } from '../auth.mjs'
import {
  accountByCollectKey,
  buildOverview,
  buildPostDetail,
  createAccount,
  createPost,
  ingest,
  listAccounts,
  listPosts,
  platformMeta,
  readSnapshots,
  todayKey,
} from '../insights.mjs'

const PREFIX = '/api/insights'

// 采集端是浏览器扩展（Origin 是 chrome-extension://…），POST 带 Authorization 会先发 OPTIONS 预检。
// 这里只对 /api/insights/ingest 放开跨域，而且**不允许带 Cookie**（不带 credentials 才放行）：
// 鉴权只认 Bearer vqi_，不认浏览器登录态，所以放开 CORS 不等于放开别人的账号。
const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'authorization, content-type',
  'Access-Control-Max-Age': '600',
}

function fail(res, error) {
  const status = Number(error?.status) || 500
  if (status >= 500) console.error('[insights] ' + String(error?.stack || error))
  sendJson(res, status, { ok: false, code: error?.code || 'INSIGHT_ERROR', error: status >= 500 ? '看板服务出了点问题，稍后再试' : String(error?.message || '请求没成功') })
}

function collectKey(req) {
  const header = String(req.headers?.authorization || '')
  const match = /^Bearer\s+(vqi_[A-Za-z0-9_-]{10,})$/.exec(header)
  return match ? match[1] : ''
}

export function createInsightsRouter() {
  return {
    prefix: PREFIX,
    async handle(req, res, url, pathname) {
      if (!pathname.startsWith(PREFIX)) return false
      const rest = pathname.slice(PREFIX.length).replace(/^\/+/, '').replace(/\/+$/, '')
      const segments = rest ? rest.split('/') : ['']
      try {
        // 采集上报：只认 collectKey，不认登录态（采集端可能跑在用户浏览器扩展里）
        if (segments[0] === 'ingest') {
          for (const [name, value] of Object.entries(CORS_HEADERS)) res.setHeader?.(name, value)
          if (req.method === 'OPTIONS') {
            res.writeHead(204, CORS_HEADERS)
            res.end()
            return true
          }
          if (req.method !== 'POST') {
            res.setHeader?.('Allow', 'POST')
            sendJson(res, 405, { ok: false, code: 'INSIGHT_METHOD', error: '上报只接受 POST' })
            return true
          }
          const account = await accountByCollectKey(collectKey(req))
          if (!account) {
            sendJson(res, 401, { ok: false, code: 'INSIGHT_KEY', error: '采集密钥无效或已轮换，请在「数据看板」重新授权账号' })
            return true
          }
          const body = await readBody(req)
          const result = await ingest({
            account,
            day: String(body?.day || todayKey()),
            followers: body?.followers,
            posts: body?.posts,
            // r376：采集端可以直接发整张表（TSV），服务端用同一套列名解析
            table: body?.table,
          })
          for (const [name, value] of Object.entries(CORS_HEADERS)) res.setHeader?.(name, value)
          sendJson(res, 200, { ok: true, ...result })
          return true
        }

        const user = currentUser(req)
        if (!user) {
          sendJson(res, 401, { ok: false, code: 'LOGIN_REQUIRED', error: '请先登录' })
          return true
        }

        if (segments[0] === 'overview' && req.method === 'GET') {
          const days = Math.min(30, Math.max(3, Number(url.searchParams.get('days')) || 7))
          const accounts = (await listAccounts(user.id)).map((item) => {
            const { auth, collectKeyHash, ...safe } = item
            return { ...safe, hasAuth: Boolean(auth && auth.mode === 'cookie'), authCheckedAt: auth?.checkedAt || null }
          })
          const posts = await listPosts(user.id)
          const snapshots = readSnapshots({ userId: user.id })
          sendJson(res, 200, { ok: true, days, ...buildOverview({ accounts, posts, snapshots, days }) })
          return true
        }

        if (segments[0] === 'accounts') {
          if (segments.length === 1 && req.method === 'POST') {
            const body = await readBody(req)
            const created = await createAccount({ userId: user.id, platform: body?.platform, nickname: body?.nickname, authMode: body?.authMode })
            sendJson(res, 201, { ok: true, account: created.account, collectKey: created.collectKey })
            return true
          }
          if (segments.length === 1 && req.method === 'GET') {
            // 只回「有没有接通 / 什么时候验过」，密文永远不出现在响应里
            const accounts = (await listAccounts(user.id)).map((item) => {
              const { auth, collectKeyHash, ...safe } = item
              return { ...safe, hasAuth: Boolean(auth && auth.mode === 'cookie'), authCheckedAt: auth?.checkedAt || null }
            })
            sendJson(res, 200, { ok: true, accounts })
            return true
          }
          if (segments.length === 2 && req.method === 'DELETE') {
            const { removeAccount } = await import('../insights.mjs')
            sendJson(res, 200, await removeAccount({ userId: user.id, accountId: segments[1] }))
            return true
          }
          // 服务端采集（r367）：保存「登录态」；验证通过才存，明文不回传
          if (segments.length === 3 && segments[2] === 'auth' && req.method === 'POST') {
            const body = await readBody(req)
            const { authorizeByCookie } = await import('../insights.mjs')
            const result = await authorizeByCookie({
              userId: user.id,
              accountId: segments[1],
              cookie: body?.cookie,
              userAgent: req.headers?.['user-agent'] || '',
            })
            sendJson(res, 200, result)
            return true
          }
          // 手动补粉丝（r381）：平台读不到粉丝时用户自己填
          if (segments.length === 3 && segments[2] === 'followers' && req.method === 'POST') {
            const body = await readBody(req)
            const { setFollowersManual } = await import('../insights.mjs')
            sendJson(res, 200, await setFollowersManual({ userId: user.id, accountId: segments[1], followers: body?.followers }))
            return true
          }
          // 表格导入（r372）：服务端登录态读不了的平台，用「复制后台表格 → 粘贴」这条路
          if (segments.length === 3 && segments[2] === 'import' && req.method === 'POST') {
            const body = await readBody(req)
            const { importTable } = await import('../insights.mjs')
            sendJson(res, 200, await importTable({ userId: user.id, accountId: segments[1], table: body?.table, day: body?.day }))
            return true
          }
          // 清除登录态（用户随时可撤）
          if (segments.length === 3 && segments[2] === 'auth' && req.method === 'DELETE') {
            const { revokeCookie } = await import('../insights.mjs')
            sendJson(res, 200, await revokeCookie({ userId: user.id, accountId: segments[1] }))
            return true
          }
        }

        if (segments[0] === 'posts') {
          if (segments.length === 1 && req.method === 'POST') {
            const body = await readBody(req)
            const created = await createPost({
              userId: user.id,
              accountId: String(body?.accountId || ''),
              title: body?.title,
              url: body?.url,
              publishedAt: body?.publishedAt,
              cover: body?.cover,
            })
            sendJson(res, created.created ? 201 : 200, { ok: true, post: created.post, created: created.created })
            return true
          }
          if (segments.length === 1 && req.method === 'GET') {
            const accountId = url.searchParams.get('accountId') || ''
            sendJson(res, 200, { ok: true, posts: await listPosts(user.id, { accountId }) })
            return true
          }
          if (segments.length === 2 && req.method === 'GET') {
            const posts = await listPosts(user.id)
            const post = posts.find((item) => item.id === segments[1])
            if (!post) {
              sendJson(res, 404, { ok: false, code: 'INSIGHT_POST', error: '没有这条作品' })
              return true
            }
            const accounts = await listAccounts(user.id)
            const account = accounts.find((item) => item.id === post.accountId) || null
            const snapshots = readSnapshots({ userId: user.id, accountId: post.accountId })
            const days = Math.min(60, Math.max(7, Number(url.searchParams.get('days')) || 30))
            sendJson(res, 200, { ok: true, ...buildPostDetail({ post, account, snapshots, days }) })
            return true
          }
        }

        // 立刻采集一次（服务端抓取，不依赖用户开浏览器）
        if (segments[0] === 'collect' && req.method === 'POST') {
          const { collectByAccount } = await import('../insights.mjs')
          const results = await collectByAccount({ userId: user.id })
          sendJson(res, 200, { ok: true, results })
          return true
        }

        if (segments[0] === 'platforms' && req.method === 'GET') {
          const mod = await import('../insights.mjs')
          sendJson(res, 200, {
            ok: true,
            platforms: Object.entries(mod.INSIGHT_PLATFORMS).map(([key]) => ({
              platform: key,
              ...platformMeta(key),
              // r371：只有真接了服务端采集器的平台才能选，别让人选了再在验证那步被拒
              collectible: mod.supportsCookieCollect(key),
            })),
          })
          return true
        }

        sendJson(res, 404, { ok: false, code: 'INSIGHT_PATH', error: '未知的看板接口：' + req.method + ' ' + pathname })
        return true
      } catch (error) {
        fail(res, error)
        return true
      }
    },
  }
}
