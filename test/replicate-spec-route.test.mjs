// 复刻 spec 的门口检查接口（r344）：元信息、dry-run、错误路径。
// 这一组只读：不许开任务、不许扣费、不许落盘——所以断言里专门盯「没有副作用」。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'

const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'vq-replicate-spec-'))
process.env.DATA_DIR = DATA_DIR
process.env.VQ_KEY_SECRET = 'test-secret-replicate-spec'
process.env.VQ_REQUIRE_AUTH = '1'

const auth = await import('../server/auth.mjs')
const { createReplicateSpecRouter } = await import('../server/routes/replicate-spec.mjs')
const { buildReplicateSpec } = await import('../server/replicate-spec.mjs')

const AT = String.fromCharCode(64)
const user = auth.createUser({ email: 'spec' + AT + 'vq.test', password: 'Passw0rd!demo', name: '甲', kind: 'account' })
const cookie = auth.sessionCookie(auth.createSession(user, { userAgent: 'test', ip: '10.0.0.1' }).token).split(';')[0]

function mockReq({ method = 'GET', body = null, withCookie = true } = {}) {
  const req = new Readable({ read() {} })
  req.method = method
  req.headers = withCookie ? { cookie } : {}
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
    json() {
      const text = Buffer.concat(parts.map((item) => (Buffer.isBuffer(item) ? item : Buffer.from(String(item))))).toString('utf8')
      return text ? JSON.parse(text) : null
    },
  }
}

const router = createReplicateSpecRouter()
async function call({ method = 'GET', pathname, body = null, withCookie = true } = {}) {
  const res = mockRes()
  const url = new URL('http://127.0.0.1' + pathname)
  const handled = await router.handle(mockReq({ method, body, withCookie }), res, url, pathname)
  assert.equal(handled, true, '这组路径应当被认领：' + pathname)
  return res
}

const MINIMAL = {
  source: { kind: 'url', url: 'https://www.douyin.com/video/123', platform: 'douyin', durationSec: 68 },
  intent: { mode: 'structure', targetDurationSec: 30, ratios: ['9:16'], keep: ['钩子节奏'], replace: ['品牌'] },
  budget: { credits: 60, maxCalls: {} },
}

test('meta：白名单与断言词表就是契约里那几项（执行器和界面都读它）', async () => {
  const res = await call({ pathname: '/api/replicate/spec/meta', withCookie: false })
  assert.equal(res.statusCode, 200)
  const body = res.json()
  assert.equal(body.specVersion, 'replicate-1')
  assert.deepEqual(body.platformTools, ['source.inspect', 'script.fromSource', 'shots.plan', 'media.image', 'media.video', 'review.run'])
  assert.deepEqual(body.localOps, ['prepare', 'motion.render'])
  assert.ok(body.assertions.includes('首帧非黑'), '断言词表要带上首帧非黑')
  assert.deepEqual(body.stepIds, ['analyze', 'script', 'shots', 'assets', 'render', 'review'])
})

test('dry-run：只给输入就补成 6 步 spec，返回预算，且不落盘、不扣费', async () => {
  const before = fs.readdirSync(DATA_DIR).length
  const res = await call({ method: 'POST', pathname: '/api/replicate/spec/dry-run', body: MINIMAL })
  assert.equal(res.statusCode, 200)
  const body = res.json()
  assert.equal(body.ok, true)
  assert.equal(body.spec.specVersion, 'replicate-1')
  assert.equal(body.spec.steps.length, 6)
  assert.deepEqual(body.spec.steps.map((step) => step.id), ['analyze', 'script', 'shots', 'assets', 'render', 'review'])
  // 预算按价目表如实算：三个只读工具 0 积分，默认 6 步里的 review.run 记 5；
  // 「估多少钱」和「能不能跑」是两件事——review.run 还没打开，meta 里会说明。
  assert.equal(body.budget.calls['source.inspect'], 1)
  assert.equal(body.budget.calls['media.image'], undefined, '默认 spec 不该凭空带上写工具')
  assert.equal(body.budget.credits, 5, '只有 review.run 这一档按 5 积分估')
  assert.equal(fs.readdirSync(DATA_DIR).length, before, 'dry-run 不许写数据目录')
})

test('dry-run：完整 spec 也能校验（带 jobId / createdAt 的形态）', async () => {
  const built = buildReplicateSpec({ ...MINIMAL, jobId: 'rj_test_1', createdAt: 1764000000000 })
  const res = await call({ method: 'POST', pathname: '/api/replicate/spec/dry-run', body: { spec: built } })
  assert.equal(res.statusCode, 200)
  assert.equal(res.json().spec.jobId, 'rj_test_1')
})

test('dry-run：写错的 spec 回 400，错误带 path，能指到具体那一格', async () => {
  const bad = JSON.parse(JSON.stringify(MINIMAL))
  bad.steps = [{ id: 'analyze', kind: 'platform', tool: 'media.image' }]
  bad.intent.ratios = []
  const res = await call({ method: 'POST', pathname: '/api/replicate/spec/dry-run', body: { spec: bad } })
  assert.equal(res.statusCode, 400)
  const body = res.json()
  assert.equal(body.ok, false)
  assert.ok(Array.isArray(body.errors) && body.errors.length >= 2, '至少两条错误，收到：' + JSON.stringify(body.errors))
  for (const error of body.errors) {
    assert.ok(error.path && error.code && error.message, '每条错误都要有 path / code / message')
  }
  assert.ok(body.errors.some((error) => /ratios/.test(error.path)))
})

test('dry-run：未登录 401、GET 405、未知路径 404', async () => {
  const anon = await call({ method: 'POST', pathname: '/api/replicate/spec/dry-run', body: MINIMAL, withCookie: false })
  assert.equal(anon.statusCode, 401)
  const wrongMethod = await call({ pathname: '/api/replicate/spec/dry-run' })
  assert.equal(wrongMethod.statusCode, 405)
  assert.equal(wrongMethod.headers.Allow, 'POST')
  const unknown = await call({ pathname: '/api/replicate/spec/nope' })
  assert.equal(unknown.statusCode, 404)
})
