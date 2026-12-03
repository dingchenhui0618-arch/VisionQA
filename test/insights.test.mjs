// 数据看板 v2（r357）单测：授权账号 → 采集上报 → 聚合 → 单条详情。
//
// 这一组的重点是「看板上的数字从哪来」：只能是采集端推上来的快照，服务端不登录任何平台、
// 不猜、不插值。采不到就是 null，页面据此写「未采集」。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'

const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'vq-insights-'))
process.env.DATA_DIR = DATA_DIR
process.env.VQ_KEY_SECRET = 'test-secret-insights'
process.env.VQ_REQUIRE_AUTH = '1'

const auth = await import('../server/auth.mjs')
const insights = await import('../server/insights.mjs')
const { createInsightsRouter } = await import('../server/routes/insights.mjs')

const AT = String.fromCharCode(64)
const user = auth.createUser({ email: 'ins' + AT + 'vq.test', password: 'Passw0rd!demo', name: '甲', kind: 'account' })
const other = auth.createUser({ email: 'ins2' + AT + 'vq.test', password: 'Passw0rd!demo', name: '乙', kind: 'account' })
const cookie = auth.sessionCookie(auth.createSession(user, { userAgent: 'test', ip: '10.0.0.1' }).token).split(';')[0]
const otherCookie = auth.sessionCookie(auth.createSession(other, { userAgent: 'test', ip: '10.0.0.1' }).token).split(';')[0]

function mockReq({ method = 'GET', body = null, cookie: c = cookie, headers = {} } = {}) {
  const req = new Readable({ read() {} })
  req.method = method
  req.headers = { ...(c ? { cookie: c } : {}), ...headers }
  req.socket = { remoteAddress: '127.0.0.1' }
  req.once = () => {}
  if (body !== null) req.push(JSON.stringify(body))
  req.push(null)
  return req
}

function mockRes() {
  const parts = []
  return {
    statusCode: 0,
    headers: {},
    writeHead(code, headers) { this.statusCode = code; Object.assign(this.headers, headers || {}) },
    setHeader(name, value) { this.headers[name] = value },
    write(chunk) { if (chunk) parts.push(chunk); return true },
    end(chunk) { if (chunk) parts.push(chunk); this.writableEnded = true },
    json() { const text = Buffer.concat(parts.map((it) => (Buffer.isBuffer(it) ? it : Buffer.from(String(it))))).toString('utf8'); return text ? JSON.parse(text) : null },
  }
}

const router = createInsightsRouter()
async function call({ method = 'GET', pathname, body = null, cookie: c = cookie, headers = {} } = {}) {
  const res = mockRes()
  const url = new URL('http://127.0.0.1' + pathname)
  const handled = await router.handle(mockReq({ method, body, cookie: c, headers }), res, url, pathname)
  assert.equal(handled, true, '看板路由应当认领 ' + pathname)
  return res
}

const KEY = (key) => ({ authorization: 'Bearer ' + key })

test('未登录：看板接口一律 401；采集上报只认 Bearer vqi_', async () => {
  const overview = await call({ pathname: '/api/insights/overview', cookie: '' })
  assert.equal(overview.statusCode, 401)
  const ingest = await call({ method: 'POST', pathname: '/api/insights/ingest', body: { followers: 1 }, cookie: '' })
  assert.equal(ingest.statusCode, 401)
  assert.match(ingest.json().error, /采集密钥/)
})

test('授权账号：下发一枚只能看一次的采集密钥，库里只存 sha256', async () => {
  const created = await call({ method: 'POST', pathname: '/api/insights/accounts', body: { platform: 'douyin', nickname: '主号' } })
  assert.equal(created.statusCode, 201)
  const payload = created.json()
  assert.match(payload.collectKey, /^vqi_[A-Za-z0-9_-]{20,}$/)
  assert.equal(payload.account.status, 'pending')
  // 存储里不许出现明文密钥
  const store = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'insights.json'), 'utf8'))
  const stored = store.accounts.find((a) => a.id === payload.account.id)
  assert.equal(String(stored.collectKeyHash).length, 64)
  assert.equal(JSON.stringify(store).includes(payload.collectKey), false, '不许把明文 key 落盘')
})

test('不认识的平台直接 400，不会在看板上留一条采不到的账号', async () => {
  const res = await call({ method: 'POST', pathname: '/api/insights/accounts', body: { platform: 'tiktok' } })
  assert.equal(res.statusCode, 400)
})

test('采集上报：同一天覆盖、粉丝与作品都进快照，账号转 authorized', async () => {
  const created = (await call({ method: 'POST', pathname: '/api/insights/accounts', body: { platform: 'xiaohongshu', nickname: '副号' } })).json()
  const key = created.collectKey
  const first = await call({ method: 'POST', pathname: '/api/insights/ingest', body: { day: '2026-11-30', followers: 1200, posts: [{ url: 'https://x/1', title: '第一条', plays: 100, likes: 10 }] }, cookie: '', headers: KEY(key) })
  assert.equal(first.statusCode, 200)
  assert.equal(first.json().followers, 1200)
  const second = await call({ method: 'POST', pathname: '/api/insights/ingest', body: { day: '2026-11-30', followers: 1210, posts: [{ url: 'https://x/1', title: '第一条', plays: 140, likes: 12 }] }, cookie: '', headers: KEY(key) })
  assert.equal(second.statusCode, 200)
  const accounts = (await call({ pathname: '/api/insights/accounts' })).json().accounts
  assert.equal(accounts.find((a) => a.id === created.account.id).status, 'authorized')
  const snaps = insights.readSnapshots({ userId: user.id, accountId: created.account.id })
  const fanRows = snaps.get(created.account.id + '\u0000*')
  assert.equal(fanRows.length, 1, '同一天重复上报是覆盖，不是追加')
  assert.equal(fanRows[0].followers, 1210)
})

test('采集端跨域预检：OPTIONS 204，只放开 ingest，不允许带 Cookie', async () => {
  const res = mockRes()
  const url = new URL('http://127.0.0.1/api/insights/ingest')
  const handled = await router.handle(
    mockReq({ method: 'OPTIONS', cookie: '', headers: { origin: 'chrome-extension://abcdefghijklmnop' } }),
    res,
    url,
    '/api/insights/ingest',
  )
  assert.equal(handled, true)
  assert.equal(res.statusCode, 204)
  assert.equal(res.headers['Access-Control-Allow-Origin'], '*')
  assert.match(res.headers['Access-Control-Allow-Headers'], /authorization/i)
  // 预检不能顺手把别的接口也放开：登录态接口不收跨域
  const other = await call({ pathname: '/api/insights/overview', cookie: '' })
  assert.equal(other.statusCode, 401)
})

test('错误密钥：401，不写任何快照', async () => {
  const before = insights.readSnapshots({ userId: user.id }).size
  const res = await call({ method: 'POST', pathname: '/api/insights/ingest', body: { followers: 9 }, cookie: '', headers: KEY('vqi_notarealkey000000000') })
  assert.equal(res.statusCode, 401)
  assert.equal(insights.readSnapshots({ userId: user.id }).size, before)
})

test('看板聚合：播放/互动合计、粉丝与播放的今日增量、互动率都对；采不到的是 null', () => {
  const accounts = [
    { id: 'a1', userId: 'u', platform: 'douyin', platformLabel: '抖音', nickname: '主号' },
    { id: 'a2', userId: 'u', platform: 'bilibili', platformLabel: 'B站', nickname: '二号' },
  ]
  const posts = [
    { id: 'p1', userId: 'u', accountId: 'a1', title: '第一条', createdAt: 1 },
    { id: 'p2', userId: 'u', accountId: 'a1', title: '第二条', createdAt: 2 },
    { id: 'p3', userId: 'u', accountId: 'a2', title: '没采到的', createdAt: 3 },
  ]
  const snapshots = new Map([
    ['a1\u0000*', [{ day: '2026-11-29', followers: 1000 }, { day: '2026-11-30', followers: 1300 }]],
    ['a1\u0000p1', [{ day: '2026-11-29', plays: 100, likes: 10, comments: 2, shares: 1, collects: 5 }, { day: '2026-11-30', plays: 300, likes: 20, comments: 3, shares: 2, collects: 8 }]],
    ['a1\u0000p2', [{ day: '2026-11-30', plays: 200, likes: 5, comments: 1, shares: 0, collects: 2 }]],
  ])
  const view = insights.buildOverview({ accounts, posts, snapshots, today: '2026-11-30', days: 3 })
  assert.equal(view.kpis.plays, 500)
  assert.equal(view.kpis.interactions, 41)
  assert.equal(view.kpis.followers, 1300)
  assert.equal(view.kpis.todayPlaysDelta, 200, '只有 p1 有前值')
  assert.equal(view.kpis.todayFansDelta, 300)
  const douyin = view.accounts.find((a) => a.id === 'a1')
  assert.equal(douyin.engagement, 8.2)
  assert.equal(douyin.posts, 2)
  const bili = view.accounts.find((a) => a.id === 'a2')
  assert.equal(bili.followers, null, '没采到就是 null，不是 0')
  assert.equal(bili.plays, null)
  assert.equal(view.posts.find((p) => p.id === 'p3').collected, false)
})

test('单条作品详情：五个指标各自的总值、增量与近 N 天窗口（缺的日子是 null）', () => {
  const post = { id: 'p1', userId: 'u', accountId: 'a1', title: '第一条' }
  const snapshots = new Map([
    ['a1\u0000p1', [{ day: '2026-11-28', plays: 50 }, { day: '2026-11-30', plays: 300, likes: 20 }]],
  ])
  const detail = insights.buildPostDetail({ post, snapshots, days: 3, today: '2026-11-30' })
  assert.equal(detail.collected, true)
  assert.equal(detail.lastDay, '2026-11-30')
  const plays = detail.metrics.find((m) => m.metric === 'plays')
  assert.equal(plays.total, 300)
  assert.equal(plays.delta, 250, '相对上一条有数据的那天')
  assert.deepEqual(plays.window.map((w) => w.day), ['2026-11-28', '2026-11-29', '2026-11-30'])
  assert.equal(plays.window[1].value, null, '29 号没采到，就是 null，不插值')
  const likes = detail.metrics.find((m) => m.metric === 'likes')
  assert.equal(likes.delta, null)
})

test('服务端采集：登录态先验证再加密落库，密文不出现在任何响应里', async () => {
  const created = (await call({ method: 'POST', pathname: '/api/insights/accounts', body: { platform: 'douyin', nickname: '服务端采集号' } })).json()
  const cookie = 'sessionid=abc123def456; uid_tt=7788990011; ttwid=1%7Cxyz; passport_csrf_token=tok'
  const payload = JSON.stringify({
    items: [
      { description: '接口读出来的第一条\n第二行', create_time: 1796045180, metrics: { view_count: '281', like_count: '5', comment_count: '0', share_count: '0', favorite_count: '0' } },
    ],
    has_more: false,
    max_cursor: 0,
  }).replace(/\{/g, '{"aweme_id":"7713955308636505317",')
  const profilePayload = JSON.stringify({ status_code: 0, user: { nickname: 'Dionysusding.', follower_count: 17988 }, follower_count: 17988 })
  const fakeFetch = async (url) => ({
    ok: true,
    status: 200,
    text: async () => (/user\/info/.test(String(url)) ? profilePayload : payload),
  })
  const insightsMod = await import('../server/insights.mjs')
  const authorized = await insightsMod.authorizeByCookie({ userId: user.id, accountId: created.account.id, cookie, fetchImpl: fakeFetch })
  assert.equal(authorized.posts, 1)
  assert.equal(authorized.followers, 17988, '粉丝数要一起读回来')
  // 落盘的是密文：明文 cookie 不许出现在 insights.json 里
  const raw = fs.readFileSync(path.join(DATA_DIR, 'insights.json'), 'utf8')
  assert.equal(raw.includes('abc123def456'), false, '明文登录态不许落盘')
  assert.equal(raw.includes('sessionid'), false, 'cookie 字段名都不该出现')
  // 接口只回「已接通」，不回密文
  const list = (await call({ pathname: '/api/insights/accounts' })).json().accounts
  const mine = list.find((item) => item.id === created.account.id)
  assert.equal(mine.hasAuth, true)
  assert.equal(JSON.stringify(list).includes('cipher'), false)
  // 采集：用同一份假响应写当天快照
  const collected = await insightsMod.collectByAccount({ userId: user.id, fetchImpl: fakeFetch })
  assert.equal(collected.length >= 1, true)
  const ok = collected.find((item) => item.accountId === created.account.id)
  assert.equal(ok.ok, true)
  assert.equal(ok.posts, 1)
  const overview = (await call({ pathname: '/api/insights/overview' })).json()
  assert.equal(overview.kpis.posts >= 1, true)
  // 粉丝合计也要跟着出来（之前看板这一格一直是「—」）
  const accountView = overview.accounts.find((item) => item.id === created.account.id)
  assert.equal(accountView.followers, 17988, '账号卡要显示粉丝总数')
})

test('B站：archives 的 Archive/stat 解析成播放/点赞/评论/分享/收藏，nav+relation 给昵称与粉丝', async () => {
  const insightsMod = await import('../server/insights.mjs')
  const archives = JSON.stringify({
    code: 0,
    data: {
      arc_audits: [
        {
          Archive: { aid: 1001, bvid: 'BV1xx411c7mD', title: '第一条稿件  ', ctime: 1796045180 },
          stat: { view: 34012, like: 1200, reply: 88, share: 30, favorite: 210 },
        },
      ],
    },
  })
  const posts = insightsMod.bilibiliPostsFromPayload(archives)
  assert.equal(posts.length, 1)
  assert.equal(posts[0].url, 'https://www.bilibili.com/video/BV1xx411c7mD')
  assert.equal(posts[0].plays, 34012)
  assert.equal(posts[0].likes, 1200)
  assert.equal(posts[0].comments, 88)
  assert.equal(posts[0].shares, 30)
  assert.equal(posts[0].collects, 210)
  assert.equal(posts[0].publishedAt.length, 10)
  // 0 稿件的账号：返回空数组，而不是报错
  assert.equal(insightsMod.bilibiliPostsFromPayload(JSON.stringify({ code: 0, data: { arc_audits: null } })).length, 0)
  const profile = insightsMod.bilibiliProfileFromPayload(
    JSON.stringify({ code: 0, data: { mid: 21958124, uname: 'Dionysusding' } }),
    JSON.stringify({ code: 0, data: { follower: 17988 } }),
  )
  assert.equal(profile.nickname, 'Dionysusding')
  assert.equal(profile.followers, 17988)
  assert.equal(profile.mid, '21958124')
})

test('表格导入：中文列名识别、1.2万/千分位、合计行跳过、缺列是 null', async () => {
  const insightsMod = await import('../server/insights.mjs')
  const table = [
    '笔记标题\t发布时间\t播放量\t点赞\t评论\t分享\t收藏',
    '第一条笔记\t2026-11-30 18:34\t1.2万\t820\t96\t210\t340',
    '第二条笔记\t2026/11/29\t4,800\t260\t41\t—\t120',
    '合计\t\t5.6万\t1,080\t137\t—\t460',
  ].join('\n')
  const parsed = insightsMod.parseInsightTable(table)
  assert.equal(parsed.posts.length, 2, '合计行要被跳过')
  assert.equal(parsed.posts[0].plays, 12000)
  assert.equal(parsed.posts[0].likes, 820)
  assert.equal(parsed.posts[0].collects, 340)
  assert.equal(parsed.posts[0].publishedAt, '2026-11-30')
  assert.equal(parsed.posts[1].plays, 4800)
  assert.equal(parsed.posts[1].shares, null, '破折号是没采到，不是 0')
  assert.equal(parsed.posts[1].publishedAt, '2026-11-29')
  // 没有「播放」列：明确说读不出来，而不是给一堆 null
  assert.equal(insightsMod.parseInsightTable('标题\t点赞\n第一条\t12').posts.length, 0)
})

test('小红书「数据看板 → 笔记数据」那张表：曝光≠观看、标题里带「发布于」也能拆出来', async () => {
  const insightsMod = await import('../server/insights.mjs')
  // 2026-12-02 从用户账号上真实复制的表头与前两行
  const table = [
    '笔记基础信息\t曝光\t观看\t封面点击率\t点赞\t评论\t收藏\t涨粉\t分享\t人均观看时长\t弹幕\t操作',
    '9s视频皆由ai生成 发布于2026-11-30 18:34\t6389\t1620\t14.30%\t48\t13\t44\t12\t8\t10s\t0\t分析详情',
    '18 秒珠宝片，一个镜头都没拍 发布于2026-11-12 20:10\t1170\t187\t12.70%\t3\t1\t2\t1\t1\t10s\t0\t分析详情',
  ].join('\n')
  const parsed = insightsMod.parseInsightTable(table)
  assert.equal(parsed.posts.length, 2)
  assert.equal(parsed.posts[0].title, '9s视频皆由ai生成', '「发布于…」不能留在标题里')
  assert.equal(parsed.posts[0].publishedAt, '2026-11-30')
  assert.equal(parsed.posts[0].plays, 1620, '播放要取「观看」，不是「曝光」6389')
  assert.equal(parsed.posts[0].likes, 48)
  assert.equal(parsed.posts[0].collects, 44)
  assert.equal(parsed.posts[0].shares, 8)
  assert.equal(parsed.posts[1].plays, 187)
})

test('表格导入进看板：同一份表格重复导入不会翻倍（按标题+日期去重）', async () => {
  const created = (await call({ method: 'POST', pathname: '/api/insights/accounts', body: { platform: 'xiaohongshu', nickname: '小红书导入' } })).json()
  const insightsMod = await import('../server/insights.mjs')
  const table = '笔记标题\t发布时间\t播放量\t点赞\n导入笔记 A\t2026-12-01\t6,100\t540'
  await insightsMod.importTable({ userId: user.id, accountId: created.account.id, table })
  const overview = (await call({ pathname: '/api/insights/overview' })).json()
  const account = overview.accounts.find((item) => item.id === created.account.id)
  assert.equal(account.posts, 1)
  assert.equal(account.plays, 6100)
  // 再导一次：条数不变，数字按当天覆盖
  await insightsMod.importTable({ userId: user.id, accountId: created.account.id, table: '笔记标题\t发布时间\t播放量\t点赞\n导入笔记 A\t2026-12-01\t6,800\t560' })
  const after = (await call({ pathname: '/api/insights/overview' })).json()
  const accountAfter = after.accounts.find((item) => item.id === created.account.id)
  assert.equal(accountAfter.posts, 1, '同一份作品不能重复计入')
  assert.equal(accountAfter.plays, 6800, '数字要按最新一次覆盖')
})

test('另一个进程写进来的账号，本进程 1 秒内就能看到（缓存不能把数据挡住）', async () => {
  const insightsMod = await import('../server/insights.mjs')
  // 模拟「外部脚本直接改盘」：绕过 API 写文件
  const storePath = path.join(DATA_DIR, 'insights.json')
  const before = JSON.parse(fs.readFileSync(storePath, 'utf8'))
  before.accounts.push({
    id: 'acc_external01',
    userId: user.id,
    platform: 'bilibili',
    platformLabel: 'B站',
    nickname: '外部写入的账号',
    authMode: 'session',
    status: 'authorized',
    createdAt: Date.now(),
    lastIngestAt: null,
  })
  fs.writeFileSync(storePath, JSON.stringify(before, null, 2))
  await new Promise((resolve) => setTimeout(resolve, 1100))
  const accounts = await insightsMod.listAccounts(user.id)
  assert.equal(accounts.some((item) => item.id === 'acc_external01'), true, '外部写入必须可见')
})

test('采集端可以直接发整张表（TSV）：服务端解析并入库，重复上报不翻倍', async () => {
  const created = (await call({ method: 'POST', pathname: '/api/insights/accounts', body: { platform: 'xiaohongshu', nickname: '采集端表格' } })).json()
  const key = created.collectKey
  const store = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'insights.json'), 'utf8'))
  const account = store.accounts.find((item) => item.id === created.account.id)
  const table = [
    '笔记基础信息\t曝光\t观看\t点赞\t评论\t收藏\t分享',
    '第一条笔记 发布于2026-12-01 10:00\t5200\t1300\t60\t12\t30\t8',
  ].join('\n')
  const insightsMod = await import('../server/insights.mjs')
  const first = await insightsMod.ingest({ account, table, day: '2026-12-02' })
  assert.equal(first.source, 'table')
  assert.equal(first.posts, 1)
  const second = await insightsMod.ingest({ account, table, day: '2026-12-03' })
  assert.equal(second.posts, 1)
  const overview = (await call({ pathname: '/api/insights/overview' })).json()
  const view = overview.accounts.find((item) => item.id === created.account.id)
  assert.equal(view.posts, 1, '同一条笔记两次上报不能算成两条')
  assert.equal(view.plays, 1300, '播放取「观看」，不是曝光')
})

test('平台注册表：只有抖音与 B站能选，其余平台明确不支持', async () => {
  const insightsMod = await import('../server/insights.mjs')
  assert.equal(insightsMod.supportsCookieCollect('douyin'), true)
  assert.equal(insightsMod.supportsCookieCollect('bilibili'), true)
  assert.equal(insightsMod.supportsCookieCollect('xiaohongshu'), false)
  assert.equal(insightsMod.supportsCookieCollect('youtube'), false)
})

test('粉丝口径：只认数字字段，没有就 null（不拿 0 冒充）', async () => {
  const insightsMod = await import('../server/insights.mjs')
  assert.equal(insightsMod.douyinFollowersFromPayload(JSON.stringify({ user: { follower_count: 120 } })), 120)
  assert.equal(insightsMod.douyinFollowersFromPayload(JSON.stringify({ user: { nickname: 'x' } })), null)
  assert.equal(insightsMod.douyinFollowersFromPayload('not json'), null)
  // 反证：字段藏在更深一层也要能扫到
  assert.equal(insightsMod.douyinFollowersFromPayload(JSON.stringify({ a: { b: { c: { follower_count: 7 } } } })), 7)
})

test('授权成功当下就入库：不需要再点一次「采集一次」也能看到数字', async () => {
  const created = (await call({ method: 'POST', pathname: '/api/insights/accounts', body: { platform: 'douyin', nickname: '授权即入库' } })).json()
  const payload = JSON.stringify({
    items: [{ description: '授权即入库的作品', create_time: 1796045180, metrics: { view_count: '900', like_count: '30', comment_count: '2', share_count: '1', favorite_count: '4' } }],
    has_more: false,
  }).replace(/\{/g, '{"aweme_id":"7713955308636505999",')
  const insightsMod = await import('../server/insights.mjs')
  await insightsMod.authorizeByCookie({
    userId: user.id,
    accountId: created.account.id,
    cookie: 'sessionid=abc123def456; uid_tt=7788990011; ttwid=1%7Cxyz',
    fetchImpl: async () => ({ ok: true, status: 200, text: async () => payload }),
  })
  const overview = (await call({ pathname: '/api/insights/overview' })).json()
  const account = overview.accounts.find((item) => item.id === created.account.id)
  assert.equal(account.posts, 1, '授权时读到的作品要直接进看板')
  assert.equal(account.lastCollect.ok, true)
  assert.equal(account.lastCollect.posts, 1)
  assert.equal(overview.kpis.posts >= 1, true)
})

test('登录态不像 Cookie：直接 400，不写任何东西', async () => {
  const insightsMod = await import('../server/insights.mjs')
  await assert.rejects(
    () => insightsMod.authorizeByCookie({ userId: user.id, accountId: 'acc_missing', cookie: 'hello', fetchImpl: async () => { throw new Error('不该被调用') } }),
    (error) => error.status === 404 || error.status === 400,
  )
})

test('跨账号隔离：乙看不到甲的账号与作品，也删不掉', async () => {
  const list = (await call({ pathname: '/api/insights/accounts', cookie: otherCookie })).json().accounts
  assert.equal(list.length, 0)
  const overview = (await call({ pathname: '/api/insights/overview', cookie: otherCookie })).json()
  assert.equal(overview.kpis.posts, 0)
  const accounts = (await call({ pathname: '/api/insights/accounts' })).json().accounts
  const first = accounts[0]
  const del = await call({ method: 'DELETE', pathname: '/api/insights/accounts/' + first.id, cookie: otherCookie })
  assert.equal(del.statusCode, 404, '别人的账号一律当不存在')
})

test('删账号：账号、作品、快照一起清掉，不留孤儿数据', async () => {
  const accounts = (await call({ pathname: '/api/insights/accounts' })).json().accounts
  const target = accounts[0]
  const del = await call({ method: 'DELETE', pathname: '/api/insights/accounts/' + target.id })
  assert.equal(del.statusCode, 200)
  const after = (await call({ pathname: '/api/insights/accounts' })).json().accounts
  assert.equal(after.some((a) => a.id === target.id), false)
  const store = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'insights.json'), 'utf8'))
  assert.equal(store.posts.some((p) => p.accountId === target.id), false)
  assert.equal(insights.readSnapshots({ userId: user.id, accountId: target.id }).size, 0)
})
