// 复刻任务的产品侧入口（r345）：登录态开任务 / 列任务 / 看单条。
//
// 这组钉住的是「谁能开、能开几条、能看到谁的任务」：
//   - 不是自己房间的一律 404（和房间不存在同一个响应），不泄露房间是否存在；
//   - 同一房间 + 同一 source.url + 同一 intent.mode 10 分钟内只出一条（服务端时间）；
//   - vqc_ 令牌没有会话，调不到这组接口（执行器只能走 /api/agent/jobs/*）。
// 0 次真实上游调用：只写 SQLite，不碰工具、不碰 ffmpeg。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'

const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'vq-replicate-jobs-'))
process.env.DATA_DIR = DATA_DIR
process.env.VQ_KEY_SECRET = 'test-secret-replicate-jobs'
process.env.VQ_REQUIRE_AUTH = '1'

const auth = await import('../server/auth.mjs')
const rooms = await import('../server/rooms.mjs')
const access = await import('../server/agent-access.mjs')
const specModule = await import('../server/replicate-spec.mjs')
const { createReplicateJobsRouter } = await import('../server/routes/replicate-jobs.mjs')

const AT = String.fromCharCode(64)
const mail = (name) => name + AT + 'vq.test'
const PASS = 'Passw0rd!demo'

const alice = auth.createUser({ email: mail('repljobs-alice'), password: PASS, name: '复刻甲', kind: 'account' })
const bob = auth.createUser({ email: mail('repljobs-bob'), password: PASS, name: '复刻乙', kind: 'account' })
const cookieOf = (user) => auth.sessionCookie(auth.createSession(user, { userAgent: 'test', ip: '10.0.0.9' }).token).split(';')[0]
const aliceCookie = cookieOf(alice)
const bobCookie = cookieOf(bob)

let clock = Date.now()
const router = createReplicateJobsRouter({ now: () => clock })

let roomSeq = 0
function roomOf(user) {
  return rooms.createRoom({ userId: user.id, name: '复刻任务房 ' + (++roomSeq) })
}

let specSeq = 0
let urlSeq = 0
function makeSpec({ url = 'https://www.douyin.com/video/' + (++urlSeq), mode = 'structure', jobId = 'rj_test_' + (++specSeq) } = {}) {
  return specModule.buildReplicateSpec({
    jobId,
    source: { kind: 'url', url, platform: 'douyin', durationSec: 68 },
    intent: { mode, targetDurationSec: 30, ratios: ['9:16'], keep: ['钩子节奏'], replace: ['品牌'] },
    brand: { kitId: 'bk_test', colors: ['#0B0B0C'], logoAsset: 'as_logo' },
    assets: { product: ['as_product'], avatar: [] },
    budget: { credits: 60, maxCalls: { 'media.image': 8, 'media.video': 3, 'review.run': 2 } },
    deliverables: ['final.mp4', 'manifest.json', 'cover.png'],
  })
}

function mockReq({ method = 'GET', body = null, cookie = '', headers = {} } = {}) {
  const req = new Readable({ read() {} })
  req.method = method
  const all = { ...headers }
  if (cookie) all.cookie = cookie
  req.headers = all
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

async function call({ method = 'GET', target, body = null, cookie = '', headers = {} } = {}) {
  const res = mockRes()
  const url = new URL('http://127.0.0.1' + target)
  const handled = await router.handle(mockReq({ method, body, cookie, headers }), res, url, url.pathname)
  assert.equal(handled, true, '路由要认领自己的路径：' + target)
  return res
}

function createJob({ cookie = aliceCookie, room, spec }) {
  return call({ method: 'POST', target: '/api/replicate/jobs', cookie, body: { roomId: room.id, spec } })
}

function listJobs({ cookie = aliceCookie, room }) {
  return call({ target: '/api/replicate/jobs?roomId=' + encodeURIComponent(room.id), cookie })
}

function jobCount(room) {
  return Number(auth.openDb().prepare('SELECT COUNT(*) AS n FROM replicate_agent_jobs WHERE room_id = ?').get(room.id).n || 0)
}

// ── 用例开始 ──────────────────────────────────────────────────────────────

test('未登录：创建 / 列表 / 单条一律 401', async () => {
  const room = roomOf(alice)
  const spec = makeSpec()
  const create = await call({ method: 'POST', target: '/api/replicate/jobs', body: { roomId: room.id, spec } })
  assert.equal(create.statusCode, 401)
  assert.equal(create.json().code, 'LOGIN_REQUIRED')
  const list = await call({ target: '/api/replicate/jobs?roomId=' + room.id })
  assert.equal(list.statusCode, 401)
  const one = await call({ target: '/api/replicate/jobs/rj_whatever' })
  assert.equal(one.statusCode, 401)
})

test('vqc_ 令牌没有会话：调产品侧接口也是 401', async () => {
  const room = roomOf(alice)
  const code = access.createPairCode({ roomId: room.id, userId: alice.id }).code
  const paired = access.pairWithCode({ code, name: '执行器', provider: 'codex' })
  const res = await call({
    method: 'POST',
    target: '/api/replicate/jobs',
    body: { roomId: room.id, spec: makeSpec() },
    headers: { authorization: 'Bearer ' + paired.token },
  })
  assert.equal(res.statusCode, 401)
  assert.equal(res.json().code, 'LOGIN_REQUIRED')
})

test('合法 spec：201 建任务，job.id 用调用方给的 jobId，列表能领到', async () => {
  const room = roomOf(alice)
  const spec = makeSpec()
  const res = await createJob({ room, spec })
  assert.equal(res.statusCode, 201, res.body())
  const body = res.json()
  assert.equal(body.ok, true)
  assert.equal(body.duplicated, false)
  assert.equal(body.job.id, spec.jobId)
  assert.equal(body.job.status, 'queued')
  assert.equal(body.job.spent, 0)
  assert.equal(body.job.createdAt, clock)
  assert.equal(body.job.spec.source.url, spec.source.url)
  assert.equal(body.job.spec.intent.mode, 'structure')
  assert.equal(body.job.spec.budget.credits, 60)
  assert.deepEqual(body.job.steps.map((item) => item.id), ['analyze', 'script', 'shots', 'assets', 'render', 'review'])
  assert.deepEqual(body.job.pending, ['analyze', 'script', 'shots', 'assets', 'render', 'review'])

  const list = await listJobs({ room })
  assert.equal(list.statusCode, 200)
  const items = list.json().items
  assert.equal(items.length, 1)
  assert.equal(items[0].id, spec.jobId)
  for (const key of ['id', 'status', 'spec', 'steps', 'spent', 'createdAt', 'updatedAt']) {
    assert.ok(Object.hasOwn(items[0], key), '列表项缺字段 ' + key)
  }
})

test('spec 不合法：400 SPEC_INVALID，errors 原样带 path', async () => {
  const room = roomOf(alice)
  const bad = makeSpec()
  delete bad.specVersion
  bad.source.url = 'http://not-https.example/x'
  bad.nope = 1
  const res = await createJob({ room, spec: bad })
  assert.equal(res.statusCode, 400)
  const body = res.json()
  assert.equal(body.code, 'SPEC_INVALID')
  assert.ok(Array.isArray(body.errors))
  assert.ok(body.errors.some((item) => item.path === 'specVersion'), '缺 specVersion 要指到那一段')
  assert.ok(body.errors.some((item) => item.path === 'source.url' && item.code === 'invalid_url'), '非 https 链接要带 path')
  assert.ok(body.errors.some((item) => item.code === 'unknown_field'), 'strict 未知字段要拒')
  assert.equal(jobCount(room), 0, '校验不过不能落任务')
})

test('别人的房间：404，且和「房间不存在」响应完全一样（不泄露存在性）', async () => {
  const bobRoom = roomOf(bob)
  const spec = makeSpec()
  const foreign = await createJob({ room: bobRoom, spec })
  assert.equal(foreign.statusCode, 404)
  assert.equal(foreign.json().code, 'ROOM_NOT_FOUND')

  const missing = await call({
    method: 'POST',
    target: '/api/replicate/jobs',
    cookie: aliceCookie,
    body: { roomId: 'rm_not_a_real_room', spec },
  })
  assert.equal(missing.statusCode, 404)
  assert.deepEqual(foreign.json(), missing.json(), '两种 404 必须长得一模一样')
  assert.equal(jobCount(bobRoom), 0, '越权提交不能真的开任务')
})

test('列表只回自己房间：别人的 roomId 是 404，自己房间只列自己的', async () => {
  const aliceRoom = roomOf(alice)
  const bobRoom = roomOf(bob)
  await createJob({ room: aliceRoom, spec: makeSpec() })
  await createJob({ cookie: bobCookie, room: bobRoom, spec: makeSpec() })

  const mine = await listJobs({ room: aliceRoom })
  assert.equal(mine.statusCode, 200)
  assert.equal(mine.json().items.length, 1)
  const denied = await listJobs({ room: bobRoom })
  assert.equal(denied.statusCode, 404)
  assert.equal(denied.json().code, 'ROOM_NOT_FOUND')

  const bobList = await listJobs({ cookie: bobCookie, room: bobRoom })
  assert.equal(bobList.statusCode, 200)
  assert.equal(bobList.json().items.length, 1)
})

test('单条：自己房间能看（含 steps / pending），别人的任务 404', async () => {
  const aliceRoom = roomOf(alice)
  const bobRoom = roomOf(bob)
  const mine = (await createJob({ room: aliceRoom, spec: makeSpec() })).json().job
  const bobs = (await createJob({ cookie: bobCookie, room: bobRoom, spec: makeSpec() })).json().job

  const own = await call({ target: '/api/replicate/jobs/' + mine.id, cookie: aliceCookie })
  assert.equal(own.statusCode, 200)
  assert.equal(own.json().job.id, mine.id)
  assert.equal(own.json().job.steps.length, 6)
  assert.deepEqual(own.json().job.pending, ['analyze', 'script', 'shots', 'assets', 'render', 'review'])

  const foreign = await call({ target: '/api/replicate/jobs/' + bobs.id, cookie: aliceCookie })
  assert.equal(foreign.statusCode, 404)
  const missing = await call({ target: '/api/replicate/jobs/rj_missing_000', cookie: aliceCookie })
  assert.equal(missing.statusCode, 404)
  assert.deepEqual(foreign.json(), missing.json(), '别人的任务与不存在的任务要同一个 404')
})

test('幂等：同房间同 url+mode，10 分钟内重复提交返回同一条（200 duplicated:true）', async () => {
  const room = roomOf(alice)
  const first = (await createJob({ room, spec: makeSpec({ url: 'https://www.douyin.com/video/idem-1' }) })).json().job
  const again = await createJob({ room, spec: makeSpec({ url: 'https://www.douyin.com/video/idem-1' }) })
  assert.equal(again.statusCode, 200, again.body())
  const body = again.json()
  assert.equal(body.duplicated, true)
  assert.equal(body.job.id, first.id, '要返回原来那条任务')
  assert.equal(jobCount(room), 1, '不能开两条')
})

test('幂等不跨房间：同一 url+mode 在另一个房间是新任务', async () => {
  const aliceRoom = roomOf(alice)
  const bobRoom = roomOf(bob)
  const url = 'https://www.douyin.com/video/idem-room'
  const mine = (await createJob({ room: aliceRoom, spec: makeSpec({ url }) })).json().job
  const bobs = await createJob({ cookie: bobCookie, room: bobRoom, spec: makeSpec({ url }) })
  assert.equal(bobs.statusCode, 201)
  assert.equal(bobs.json().duplicated, false)
  assert.notEqual(bobs.json().job.id, mine.id)
})

test('10 分钟窗口：刚好 10 分钟算重复，超过 1 毫秒就能再开一条', async () => {
  const room = roomOf(alice)
  const url = 'https://www.douyin.com/video/idem-window'
  const first = (await createJob({ room, spec: makeSpec({ url }) })).json().job

  clock += 10 * 60 * 1000
  const boundary = await createJob({ room, spec: makeSpec({ url }) })
  assert.equal(boundary.statusCode, 200, boundary.body())
  assert.equal(boundary.json().duplicated, true)
  assert.equal(boundary.json().job.id, first.id)

  clock += 1
  const later = await createJob({ room, spec: makeSpec({ url }) })
  assert.equal(later.statusCode, 201, later.body())
  assert.equal(later.json().duplicated, false)
  assert.notEqual(later.json().job.id, first.id)
  assert.equal(jobCount(room), 2)
})

test('列表按 createdAt 倒序，最多 20 条（新的在前）', async () => {
  const room = roomOf(alice)
  const ids = []
  for (let i = 0; i < 21; i += 1) {
    const job = (await createJob({ room, spec: makeSpec() })).json().job
    ids.push(job.id)
  }
  const list = await listJobs({ room })
  assert.equal(list.statusCode, 200)
  const items = list.json().items
  assert.equal(items.length, 20, '最多 20 条')
  assert.equal(items[0].id, ids[ids.length - 1], '最新的排最前')
  assert.equal(items.some((item) => item.id === ids[0]), false, '最早那条被挤出去了')
  for (const item of items) {
    assert.equal(item.status, 'queued')
    assert.equal(item.spent, 0)
    assert.equal(item.steps.length, 6)
  }
})

test('房间参数缺失：400 ROOM_REQUIRED（列表与创建都一样）', async () => {
  const create = await call({ method: 'POST', target: '/api/replicate/jobs', cookie: aliceCookie, body: { spec: makeSpec() } })
  assert.equal(create.statusCode, 400)
  assert.equal(create.json().code, 'ROOM_REQUIRED')
  const list = await call({ target: '/api/replicate/jobs', cookie: aliceCookie })
  assert.equal(list.statusCode, 400)
  assert.equal(list.json().code, 'ROOM_REQUIRED')
})

test('方法不对：集合与单条分别回 405（带 Allow）', async () => {
  const room = roomOf(alice)
  const job = (await createJob({ room, spec: makeSpec() })).json().job
  const collection = await call({ method: 'PUT', target: '/api/replicate/jobs', cookie: aliceCookie })
  assert.equal(collection.statusCode, 405)
  assert.equal(collection.headers.Allow, 'GET, POST')
  const single = await call({ method: 'DELETE', target: '/api/replicate/jobs/' + job.id, cookie: aliceCookie })
  assert.equal(single.statusCode, 405)
  assert.equal(single.headers.Allow, 'GET')
})

test('路由不认领 /api/replicate/spec（和 spec 门口检查各管各的）', async () => {
  const res = mockRes()
  const handled = await router.handle(
    mockReq({ method: 'GET', cookie: aliceCookie }),
    res,
    new URL('http://127.0.0.1/api/replicate/spec/meta'),
    '/api/replicate/spec/meta',
  )
  assert.equal(handled, false)
  assert.equal(res.statusCode, 0)
})
