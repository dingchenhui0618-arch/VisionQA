// 数据看板 v1（契约 §4）：登记 / 删除 / 候选 / 确认 / 快照 / 趋势 / 概览。
//
// 全程假上游（注入 searchMedia），0 次真实检索调用；数据库落在临时 DATA_DIR。
// 这一组钉住的是「看板上的数字是不是真的」：
//   - 候选必须用户确认才入库，作者名对不上直接拒；
//   - 相似度 < 0.72 拒、>= 0.72 过；
//   - 同一天重复采集覆盖当天，不新增行；
//   - 采不到的字段是 null 且 missing:true，不是 0；
//   - 0 播放的每万播放成本是 null，不是 Infinity；
//   - 别人看不到、也删不掉我的链接。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'

const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'vq-metrics-'))
process.env.DATA_DIR = DATA_DIR
process.env.VQ_KEY_SECRET = 'test-secret-metrics'

const auth = await import('../server/auth.mjs')
const metrics = await import('../server/metrics.mjs')
const { createMetricsRouter } = await import('../server/routes/metrics.mjs')

const PASS = 'Passw0rd!demo'
const AT = String.fromCharCode(64)
const mail = (name) => name + AT + 'vq.test'
const alice = auth.createUser({ email: mail('metricsalice'), password: PASS, name: '阿甲' })
const bob = auth.createUser({ email: mail('metricsbob'), password: PASS, name: '阿乙' })
const carol = auth.createUser({ email: mail('metricscarol'), password: PASS, name: '阿丙' })
const dave = auth.createUser({ email: mail('metricsdave'), password: PASS, name: '阿丁' })
const erin = auth.createUser({ email: mail('metricserin'), password: PASS, name: '阿戊' })
const frank = auth.createUser({ email: mail('metricsfrank'), password: PASS, name: '阿己' })
const grace = auth.createUser({ email: mail('metricsgrace'), password: PASS, name: '阿庚' })
const cookieOf = (user) => auth.sessionCookie(auth.createSession(user, { userAgent: 'test', ip: '10.0.0.7' }).token).split(';')[0]
const aliceCookie = cookieOf(alice)
const bobCookie = cookieOf(bob)
const carolCookie = cookieOf(carol)
const daveCookie = cookieOf(dave)
const erinCookie = cookieOf(erin)
const frankCookie = cookieOf(frank)
const graceCookie = cookieOf(grace)

const BASE_TITLE = '凌晨四点的早餐店，老板一个人干了三件事'
let clock = '2026-11-30T09:00:00.000Z'
let searchItems = []
let searchError = null
let searchCalls = 0
const projectRegistry = new Map()
const factsTable = {}

const router = createMetricsRouter({
  now: () => clock,
  searchMedia: async ({ platform, keyword }) => {
    searchCalls += 1
    assert.equal(typeof keyword, 'string')
    assert.equal(typeof platform, 'string')
    if (searchError) throw searchError
    return { items: searchItems, total: searchItems.length }
  },
  getProject: async (id, user) => {
    const project = projectRegistry.get(String(id))
    return project && project.ownerId === user.id ? project : null
  },
  listProjects: async (user) => [...projectRegistry.values()].filter((project) => project.ownerId === user.id),
  loadFacts: async (user, projects) => {
    const out = {}
    for (const project of projects) if (factsTable[project.id]) out[project.id] = factsTable[project.id]
    return out
  },
})

function addProject(id, user) {
  const project = { id, ownerId: user.id, title: '作品 ' + id, flowId: '', versions: [] }
  projectRegistry.set(id, project)
  return project
}

function mockReq({ method = 'GET', body = null, cookie = '' } = {}) {
  const req = new Readable({ read() {} })
  req.method = method
  const headers = {}
  if (cookie) headers.cookie = cookie
  req.headers = headers
  req.socket = { remoteAddress: '127.0.0.1' }
  if (body !== null) req.push(JSON.stringify(body))
  req.push(null)
  return req
}

function mockRes() {
  const parts = []
  return {
    statusCode: 0,
    headers: {},
    writableEnded: false,
    writeHead(code, headers) {
      this.statusCode = code
      Object.assign(this.headers, headers || {})
    },
    setHeader(name, value) {
      this.headers[name] = value
    },
    write(chunk) {
      if (chunk) parts.push(chunk)
      return true
    },
    end(chunk) {
      if (chunk) parts.push(chunk)
      this.writableEnded = true
    },
    body() {
      return Buffer.concat(parts.map((item) => (Buffer.isBuffer(item) ? item : Buffer.from(String(item))))).toString('utf8')
    },
    json() {
      const text = this.body()
      return text ? JSON.parse(text) : null
    },
  }
}

async function call(method, urlPath, { cookie = aliceCookie, body = null } = {}) {
  const req = mockReq({ method, body, cookie })
  const res = mockRes()
  const url = new URL(urlPath, 'http://127.0.0.1')
  const handled = await router.handle(req, res, url, url.pathname)
  assert.equal(handled, true, '路由应该接住 ' + urlPath)
  return { status: res.statusCode, body: res.json() }
}

function linkBody(projectId, patch = {}) {
  return {
    projectId,
    platform: 'douyin',
    url: 'https://www.douyin.com/video/7300000000000000001',
    title: BASE_TITLE,
    author: '阿甲早餐',
    ...patch,
  }
}

async function register(projectId, patch = {}, cookie = aliceCookie) {
  return call('POST', '/api/metrics/links', { cookie, body: linkBody(projectId, patch) })
}

function douyinItem(patch = {}) {
  return {
    platform: 'douyin',
    url: 'https://www.douyin.com/video/7300000000000000001',
    title: BASE_TITLE,
    author: '阿甲早餐',
    publishedAt: '2026-11-20',
    stats: { plays: 12000, likes: 800, comments: 40, shares: 12, collects: 90 },
    ...patch,
  }
}

function snapshotCount(userId, projectId) {
  const db = metrics.ensureMetricsSchema()
  return db.prepare('SELECT COUNT(*) AS n FROM metric_snapshots WHERE user_id = ? AND project_id = ?').get(userId, projectId).n
}

test('登记 / 读取 / 删除链接', async () => {
  const project = addProject('p_links', alice)
  const created = await register(project.id)
  assert.equal(created.status, 201)
  assert.equal(created.body.ok, true)
  assert.equal(created.body.link.platform, 'douyin')
  assert.equal(created.body.link.platformLabel, '抖音')
  assert.equal(created.body.link.auto, true)
  assert.equal(created.body.link.title, BASE_TITLE)
  assert.equal(created.body.link.author, '阿甲早餐')

  const byProject = await call('GET', '/api/metrics/links?projectId=' + project.id)
  assert.equal(byProject.status, 200)
  assert.equal(byProject.body.links.length, 1)
  assert.equal(byProject.body.links[0].id, created.body.link.id)

  const all = await call('GET', '/api/metrics/links')
  assert.equal(all.status, 200)
  assert.ok(all.body.links.some((link) => link.id === created.body.link.id))

  const removed = await call('DELETE', '/api/metrics/links', { body: { projectId: project.id, linkId: created.body.link.id } })
  assert.equal(removed.status, 200)
  assert.equal(removed.body.deleted, created.body.link.id)
  const after = await call('GET', '/api/metrics/links?projectId=' + project.id)
  assert.equal(after.body.links.length, 0)
})

test('一条作品最多登记 6 条链接，重复链接冲突', async () => {
  const project = addProject('p_limit', alice)
  for (let index = 0; index < 6; index += 1) {
    const created = await register(project.id, { url: 'https://www.douyin.com/video/limit' + index })
    assert.equal(created.status, 201)
  }
  const overflow = await register(project.id, { url: 'https://www.douyin.com/video/limit6' })
  assert.equal(overflow.status, 409)
  assert.equal(overflow.body.code, 'LINK_LIMIT')

  const duplicate = await register(project.id, { url: 'https://www.douyin.com/video/limit0' })
  assert.equal(duplicate.status, 409)
  assert.equal(duplicate.body.code, 'LINK_EXISTS')

  const missingProject = await register('p_missing', { url: 'https://www.douyin.com/video/x' })
  assert.equal(missingProject.status, 404)
  assert.equal(missingProject.body.code, 'PROJECT_NOT_FOUND')
})

test('相似度阈值：0.71 拒、0.73 过', () => {
  const rejected = metrics.matchCandidate({
    title: BASE_TITLE,
    author: '阿甲早餐',
    item: { title: BASE_TITLE, author: '阿甲早餐' },
    similarityOf: () => 0.71,
  })
  assert.equal(rejected.ok, false)
  assert.equal(rejected.similarity, 0.71)

  const accepted = metrics.matchCandidate({
    title: BASE_TITLE,
    author: '阿甲早餐',
    item: { title: BASE_TITLE, author: '阿甲早餐' },
    similarityOf: () => 0.73,
  })
  assert.equal(accepted.ok, true)

  const boundary = metrics.matchCandidate({
    title: BASE_TITLE,
    author: '阿甲早餐',
    item: { title: BASE_TITLE, author: '阿甲早餐' },
    similarityOf: () => metrics.SIMILARITY_THRESHOLD,
  })
  assert.equal(boundary.ok, true, '阈值是 >=：正好 0.72 应该过')

  assert.equal(metrics.SIMILARITY_THRESHOLD, 0.72)
})

test('真实标题：小幅改动 0.706 拒、0.727 过', () => {
  const rejectTitle = '乙某替换字早餐店，老板一个人干了三件事'
  const passTitle = '甲乙四点的早甲乙，老板一个人干了三件事'
  const rejectScore = metrics.titleSimilarity(BASE_TITLE, rejectTitle)
  const passScore = metrics.titleSimilarity(BASE_TITLE, passTitle)
  assert.ok(rejectScore < 0.72, '0.706 应该拒，实际 ' + rejectScore)
  assert.ok(passScore >= 0.72, '0.727 应该过，实际 ' + passScore)
})

test('作者不匹配：标题一样也拒，不产生候选', async () => {
  const project = addProject('p_author', alice)
  const created = await register(project.id)
  assert.equal(created.status, 201)
  searchItems = [douyinItem({ author: '别人家的店' })]
  const searched = await call('POST', '/api/metrics/collect', { body: { projectId: project.id, linkId: created.body.link.id } })
  assert.equal(searched.status, 200)
  assert.equal(searched.body.stage, 'search')
  assert.equal(searched.body.candidates.length, 0)
  assert.equal(searched.body.link.pending, null)
  assert.equal(searched.body.link.lastSearchStatus, 'none')
})

test('候选必须用户确认才入库', async () => {
  const project = addProject('p_confirm', alice)
  const created = await register(project.id)
  searchItems = [douyinItem()]
  const searched = await call('POST', '/api/metrics/collect', { body: { projectId: project.id, linkId: created.body.link.id } })
  assert.equal(searched.status, 200)
  assert.equal(searched.body.candidates.length, 1)
  const candidate = searched.body.candidates[0]
  assert.equal(candidate.similarity, 1)
  assert.equal(candidate.authorMatch, true)
  assert.equal(candidate.stats.plays, 12000)

  // 只检索不确认：库里一条快照都没有
  assert.equal(snapshotCount(alice.id, project.id), 0)
  const before = await call('GET', '/api/metrics/series?projectId=' + project.id)
  assert.equal(before.body.collected, false)
  assert.equal(before.body.points.length, 0)

  const confirmed = await call('POST', '/api/metrics/collect', {
    body: { projectId: project.id, linkId: created.body.link.id, candidateId: candidate.id, confirm: true },
  })
  assert.equal(confirmed.status, 200)
  assert.equal(confirmed.body.stage, 'confirmed')
  assert.equal(confirmed.body.snapshot.plays, 12000)
  assert.equal(confirmed.body.snapshot.missing, false)
  assert.equal(snapshotCount(alice.id, project.id), 1)

  const after = await call('GET', '/api/metrics/series?projectId=' + project.id)
  assert.equal(after.body.collected, true)
  assert.equal(after.body.points.length, 1)
  assert.equal(after.body.points[0].plays, 12000)
  assert.equal(after.body.links.length, 1)
  assert.equal(after.body.links[0].points.length, 1)
})

test('同一天重复采集覆盖当天，不新增行', async () => {
  const project = projectRegistry.get('p_confirm')
  const link = (await call('GET', '/api/metrics/links?projectId=' + project.id)).body.links[0]
  searchItems = [douyinItem({ stats: { plays: 15000, likes: 900, comments: 41, shares: 13, collects: 91 } })]
  const searched = await call('POST', '/api/metrics/collect', { body: { projectId: project.id, linkId: link.id } })
  const confirmed = await call('POST', '/api/metrics/collect', {
    body: { projectId: project.id, linkId: link.id, candidateId: searched.body.candidates[0].id, confirm: true },
  })
  assert.equal(confirmed.status, 200)
  assert.equal(confirmed.body.snapshot.plays, 15000)
  assert.equal(snapshotCount(alice.id, project.id), 1, '同一天同一链接只留一条')
  const series = await call('GET', '/api/metrics/series?projectId=' + project.id)
  assert.equal(series.body.points.length, 1)
  assert.equal(series.body.points[0].plays, 15000, '覆盖后是今天的值')
})

test('采不到的字段是 null 且 missing:true，不是 0', async () => {
  const project = addProject('p_missing', alice)
  const created = await register(project.id, { url: 'https://www.douyin.com/video/missing' })
  searchItems = [douyinItem({
    url: 'https://www.douyin.com/video/missing',
    stats: { plays: 9000, likes: 12, comments: undefined, shares: null, collects: 3 },
  })]
  const searched = await call('POST', '/api/metrics/collect', { body: { projectId: project.id, linkId: created.body.link.id } })
  assert.equal(searched.body.candidates[0].missing, true)
  assert.deepEqual(searched.body.candidates[0].missingFields.sort(), ['comments', 'shares'])
  const confirmed = await call('POST', '/api/metrics/collect', {
    body: { projectId: project.id, linkId: created.body.link.id, candidateId: searched.body.candidates[0].id },
  })
  const snapshot = confirmed.body.snapshot
  assert.equal(snapshot.comments, null)
  assert.equal(snapshot.shares, null)
  assert.notEqual(snapshot.comments, 0)
  assert.equal(snapshot.missing, true)
  assert.ok(snapshot.missingFields.includes('comments'))
  assert.ok(snapshot.missingFields.includes('shares'))
  assert.equal(snapshot.plays, 9000)
})

test('小红书没有播放量：记 null，不把检索里的 0 占位写成 0', async () => {
  const project = addProject('p_xhs', alice)
  const created = await register(project.id, {
    platform: 'xiaohongshu',
    url: 'https://www.xiaohongshu.com/explore/abc123',
    title: '一岁半宝宝的早餐，五分钟搞定',
    author: '阿甲早餐',
  })
  assert.equal(created.status, 201)
  assert.equal(created.body.link.platformLabel, '小红书')
  searchItems = [{
    platform: 'xiaohongshu',
    url: 'https://www.xiaohongshu.com/explore/abc123',
    title: '一岁半宝宝的早餐，五分钟搞定',
    author: '阿甲早餐',
    stats: { plays: 0, likes: 30, comments: 2, shares: 1, collects: 8 },
  }]
  const searched = await call('POST', '/api/metrics/collect', { body: { projectId: project.id, linkId: created.body.link.id } })
  const confirmed = await call('POST', '/api/metrics/collect', {
    body: { projectId: project.id, linkId: created.body.link.id, candidateId: searched.body.candidates[0].id },
  })
  assert.equal(confirmed.body.snapshot.plays, null)
  assert.notEqual(confirmed.body.snapshot.plays, 0)
  assert.equal(confirmed.body.snapshot.likes, 30)
  assert.equal(confirmed.body.snapshot.missing, true)
  assert.deepEqual(confirmed.body.snapshot.missingFields, ['plays'])
})

test('每万播放成本：0 播放返回 null，不返回 Infinity', () => {
  assert.equal(metrics.costPerTenThousandViews(60, 12000), 50)
  assert.equal(metrics.costPerTenThousandViews(60, 0), null)
  assert.equal(metrics.costPerTenThousandViews(60, null), null)
  assert.equal(metrics.costPerTenThousandViews(60, undefined), null)
  assert.equal(metrics.costPerTenThousandViews(null, 5000), null)
  assert.equal(metrics.costPerTenThousandViews(0, 5000), 0)
  assert.equal(metrics.costPerTenThousandViews(1, 30000), 0.33)
  assert.notEqual(String(metrics.costPerTenThousandViews(60, 0)), 'Infinity')
})

test('概览：平台 / 成本 / 耗时 / 评审分 / 播放 / 每万播放成本', async () => {
  const project = addProject('p_overview', carol)
  const created = await register(project.id, {}, carolCookie)
  searchItems = [douyinItem()]
  const searched = await call('POST', '/api/metrics/collect', { cookie: carolCookie, body: { projectId: project.id, linkId: created.body.link.id } })
  await call('POST', '/api/metrics/collect', {
    cookie: carolCookie,
    body: { projectId: project.id, linkId: created.body.link.id, candidateId: searched.body.candidates[0].id, confirm: true },
  })
  factsTable[project.id] = { costCredits: 60, durationMs: 125000, reviewScore: 1 }

  const overview = await call('GET', '/api/metrics/overview', { cookie: carolCookie })
  assert.equal(overview.status, 200)
  assert.equal(overview.body.projects.length, 1)
  const row = overview.body.projects[0]
  assert.equal(row.projectId, project.id)
  assert.equal(row.title, project.title)
  assert.equal(row.platform, 'douyin')
  assert.deepEqual(row.platformLabels, ['抖音'])
  assert.equal(row.costCredits, 60)
  assert.equal(row.durationMs, 125000)
  assert.equal(row.reviewScore, 1)
  assert.equal(row.plays, 12000)
  assert.equal(row.costPerTenThousandViews, 50)
  assert.equal(row.collectedLinks, 1)
  assert.equal(row.totalLinks, 1)
  assert.equal(row.missing, false)

  assert.equal(overview.body.totals.projects, 1)
  assert.equal(overview.body.totals.costCredits, 60)
  assert.equal(overview.body.totals.plays, 12000)
  assert.equal(overview.body.totals.costPerTenThousandViews, 50)
  assert.equal(overview.body.totals.missing, false)
})

test('概览：有链接未采集 → 播放 null / missing，不填 0', async () => {
  const project = addProject('p_uncollected', dave)
  const created = await register(project.id, { url: 'https://www.douyin.com/video/uncollected' }, daveCookie)
  assert.equal(created.status, 201)

  const overview = await call('GET', '/api/metrics/overview', { cookie: daveCookie })
  const row = overview.body.projects[0]
  assert.equal(row.plays, null)
  assert.notEqual(row.plays, 0)
  assert.equal(row.missing, true)
  assert.ok(row.missingFields.includes('plays'))
  assert.equal(row.costPerTenThousandViews, null)
  assert.equal(row.collectedLinks, 0)
  assert.equal(row.totalLinks, 1)
  assert.equal(overview.body.totals.plays, null)
  assert.equal(overview.body.totals.costPerTenThousandViews, null)
  assert.equal(overview.body.totals.missing, true)
})

test('单条作品趋势按天升序，概览取最新一天', async () => {
  const project = addProject('p_series', erin)
  const created = await register(project.id, { url: 'https://www.douyin.com/video/series' }, erinCookie)
  const linkId = created.body.link.id

  clock = '2026-11-29T09:00:00.000Z'
  searchItems = [douyinItem({ url: 'https://www.douyin.com/video/series', stats: { plays: 10000, likes: 100, comments: 5, shares: 2, collects: 9 } })]
  let searched = await call('POST', '/api/metrics/collect', { cookie: erinCookie, body: { projectId: project.id, linkId } })
  await call('POST', '/api/metrics/collect', { cookie: erinCookie, body: { projectId: project.id, linkId, candidateId: searched.body.candidates[0].id } })

  clock = '2026-11-30T09:00:00.000Z'
  searchItems = [douyinItem({ url: 'https://www.douyin.com/video/series', stats: { plays: 20000, likes: 200, comments: 6, shares: 3, collects: 10 } })]
  searched = await call('POST', '/api/metrics/collect', { cookie: erinCookie, body: { projectId: project.id, linkId } })
  await call('POST', '/api/metrics/collect', { cookie: erinCookie, body: { projectId: project.id, linkId, candidateId: searched.body.candidates[0].id } })

  const series = await call('GET', '/api/metrics/series?projectId=' + project.id, { cookie: erinCookie })
  assert.equal(series.body.points.length, 2)
  assert.deepEqual(series.body.points.map((point) => point.day), ['2026-11-29', '2026-11-30'])
  assert.deepEqual(series.body.points.map((point) => point.plays), [10000, 20000])

  const overview = await call('GET', '/api/metrics/overview', { cookie: erinCookie })
  assert.equal(overview.body.projects[0].plays, 20000, '概览取最新一天，不把两天的播放相加')
})

test('别人看不到我的链接，也删不掉、采不到', async () => {
  const project = addProject('p_isolate', alice)
  const created = await register(project.id, { url: 'https://www.douyin.com/video/isolate' })
  assert.equal(created.status, 201)

  const bobAll = await call('GET', '/api/metrics/links', { cookie: bobCookie })
  assert.equal(bobAll.status, 200)
  assert.equal(bobAll.body.links.length, 0)

  const bobScoped = await call('GET', '/api/metrics/links?projectId=' + project.id, { cookie: bobCookie })
  assert.equal(bobScoped.status, 404)

  const bobDelete = await call('DELETE', '/api/metrics/links', {
    cookie: bobCookie,
    body: { projectId: project.id, linkId: created.body.link.id },
  })
  assert.equal(bobDelete.status, 404)

  const bobCollect = await call('POST', '/api/metrics/collect', {
    cookie: bobCookie,
    body: { projectId: project.id, linkId: created.body.link.id },
  })
  assert.equal(bobCollect.status, 404)

  const bobOverview = await call('GET', '/api/metrics/overview', { cookie: bobCookie })
  assert.equal(bobOverview.body.projects.length, 0)
})

test('未登录：四个入口一律 401 且带 loginRequired', async () => {
  for (const [method, urlPath] of [
    ['GET', '/api/metrics/links'],
    ['GET', '/api/metrics/series?projectId=p_x'],
    ['GET', '/api/metrics/overview'],
    ['POST', '/api/metrics/collect'],
  ]) {
    const res = await call(method, urlPath, { cookie: '' })
    assert.equal(res.status, 401, method + ' ' + urlPath)
    assert.equal(res.body.loginRequired, true)
  }
})

test('非抖音 / 小红书平台标手动，不自动采集', async () => {
  const project = addProject('p_manual', frank)
  const created = await register(project.id, {
    platform: 'bilibili',
    url: 'https://www.bilibili.com/video/BV1xx411c7mD',
    title: '同样的早餐店，换个平台发一次',
  }, frankCookie)
  assert.equal(created.status, 201)
  assert.equal(created.body.link.platformLabel, 'B站')
  assert.equal(created.body.link.auto, false)
  const callsBefore = searchCalls
  const searched = await call('POST', '/api/metrics/collect', { cookie: frankCookie, body: { projectId: project.id, linkId: created.body.link.id } })
  assert.equal(searched.status, 400)
  assert.equal(searched.body.code, 'PLATFORM_MANUAL')
  assert.equal(searchCalls, callsBefore, '手动平台不该打检索接口')
})

test('检索失败：502，不写快照、不伪造数字', async () => {
  const project = addProject('p_search_error', grace)
  const created = await register(project.id, { url: 'https://www.douyin.com/video/error' }, graceCookie)
  searchError = new Error('连不上检索服务（网络或上游暂时不可用）')
  const searched = await call('POST', '/api/metrics/collect', { cookie: graceCookie, body: { projectId: project.id, linkId: created.body.link.id } })
  assert.equal(searched.status, 502)
  assert.equal(searched.body.code, 'SEARCH_FAILED')
  searchError = null
  assert.equal(snapshotCount(grace.id, project.id), 0)
  const links = await call('GET', '/api/metrics/links?projectId=' + project.id, { cookie: graceCookie })
  assert.equal(links.body.links[0].lastSearchStatus, 'error')
  assert.ok(links.body.links[0].lastError.includes('检索'))
})

test('删除链接会一起删掉它的快照', async () => {
  const project = addProject('p_delete', alice)
  const created = await register(project.id, { url: 'https://www.douyin.com/video/delete' })
  searchItems = [douyinItem({ url: 'https://www.douyin.com/video/delete' })]
  const searched = await call('POST', '/api/metrics/collect', { body: { projectId: project.id, linkId: created.body.link.id } })
  await call('POST', '/api/metrics/collect', {
    body: { projectId: project.id, linkId: created.body.link.id, candidateId: searched.body.candidates[0].id },
  })
  assert.equal(snapshotCount(alice.id, project.id), 1)
  const removed = await call('DELETE', '/api/metrics/links', { body: { projectId: project.id, linkId: created.body.link.id } })
  assert.equal(removed.status, 200)
  assert.equal(snapshotCount(alice.id, project.id), 0)
  const series = await call('GET', '/api/metrics/series?projectId=' + project.id)
  assert.equal(series.body.points.length, 0)
})
