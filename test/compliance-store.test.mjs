// 合规判定记录（arch/P0-3）：判定要有权威存储，且只属于做判定的人。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'

const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'vq-compliance-'))
process.env.DATA_DIR = DATA_DIR
process.env.VQ_KEY_SECRET = 'compliance-test'

const auth = await import('../server/auth.mjs')
const store = await import('../server/compliance.mjs')
const { createComplianceRouter } = await import('../server/routes/compliance.mjs')

const AT = String.fromCharCode(64)
const alice = auth.createUser({ email: 'cmp-a' + AT + 'vq.test', password: 'Passw0rd!demo', name: '甲', kind: 'user' })
const bob = auth.createUser({ email: 'cmp-b' + AT + 'vq.test', password: 'Passw0rd!demo', name: '乙', kind: 'user' })
const cookie = (user) => auth.sessionCookie(auth.createSession(user, { userAgent: 't', ip: '127.0.0.1' }).token).split(';')[0]

function mockReq({ method = 'GET', body = null, cookie: c = '' } = {}) {
  const req = new Readable({ read() {} })
  req.method = method
  req.headers = c ? { cookie: c } : {}
  if (body !== null) req.push(JSON.stringify(body))
  req.push(null)
  return req
}
function mockRes() {
  const parts = []
  return {
    statusCode: 0,
    writeHead(code) { this.statusCode = code },
    setHeader() {},
    write(c) { if (c) parts.push(c); return true },
    end(c) { if (c) parts.push(c); this.writableEnded = true },
    json() { const t = Buffer.concat(parts.map((x) => (Buffer.isBuffer(x) ? x : Buffer.from(String(x))))).toString('utf8'); return t ? JSON.parse(t) : null },
  }
}
const router = createComplianceRouter()
async function call({ method = 'GET', pathname, body = null, cookie: c = cookie(alice) } = {}) {
  const res = mockRes()
  await router.handle(mockReq({ method, body, cookie: c }), res, new URL('http://x' + pathname), pathname)
  return res
}

const finding = { id: 'platform-redline', level: 'block', title: '命中平台红线词：平替', basis: '抖音商业内容规范 4.2' }

test('写一条判定：只留可复核字段，整段提示词不进库', async () => {
  const record = await store.saveComplianceRecord({
    user: alice,
    platform: 'douyin',
    verdict: 'block',
    findings: [finding, { ...finding, id: 'ai-label', level: 'fix', title: '没有标注 AI 生成' }],
  })
  assert.equal(record.verdict, 'block')
  assert.equal(record.decision, null)
  assert.equal(record.findings.length, 2)
  assert.deepEqual(Object.keys(record.findings[0]).sort(), ['basis', 'id', 'level', 'title'])
})

test('参数校验：verdict 只认三档、decision 只认两档、平台必填', async () => {
  await assert.rejects(() => store.saveComplianceRecord({ user: alice, platform: 'douyin', verdict: 'nope' }), (error) => error.status === 400)
  await assert.rejects(() => store.saveComplianceRecord({ user: alice, platform: 'douyin', verdict: 'fix', decision: 'whatever' }), (error) => error.status === 400)
  await assert.rejects(() => store.saveComplianceRecord({ user: alice, platform: '  ', verdict: 'fix' }), (error) => error.status === 400)
})

test('跨账号隔离：乙读不到甲的判定，也改不了', async () => {
  const mine = await store.saveComplianceRecord({ user: alice, platform: 'xiaohongshu', verdict: 'fix' })
  const list = (await call({ pathname: '/api/compliance/records', cookie: cookie(bob) })).json().records
  assert.equal(list.some((row) => row.id === mine.id), false)
  const patch = await call({ method: 'POST', pathname: '/api/compliance/records/' + mine.id + '/decision', body: { decision: 'publish' }, cookie: cookie(bob) })
  assert.equal(patch.statusCode, 404)
})

test('按作品过滤：只回这个 projectId 的判定', async () => {
  await store.saveComplianceRecord({ user: alice, platform: 'douyin', verdict: 'pass', projectId: 'prj_1' })
  await store.saveComplianceRecord({ user: alice, platform: 'douyin', verdict: 'block', projectId: 'prj_2' })
  const rows = await store.listComplianceRecords({ user: alice, projectId: 'prj_1' })
  assert.equal(rows.length, 1)
  assert.equal(rows[0].projectId, 'prj_1')
})

test('用户选择：hold / publish 都能记，且只有本人能改', async () => {
  const record = await store.saveComplianceRecord({ user: alice, platform: 'shipinhao', verdict: 'block' })
  const held = await store.setComplianceDecision({ user: alice, id: record.id, decision: 'hold' })
  assert.equal(held.decision, 'hold')
  const published = await store.setComplianceDecision({ user: alice, id: record.id, decision: 'publish' })
  assert.equal(published.decision, 'publish')
  await assert.rejects(() => store.setComplianceDecision({ user: alice, id: record.id, decision: 'nope' }), (error) => error.status === 400)
})

test('接口层：POST 落库 → GET 读回 → 再改选择', async () => {
  const created = (await call({ method: 'POST', pathname: '/api/compliance/records', body: { platform: 'bilibili', verdict: 'fix', findings: [finding], projectId: 'prj_9' } })).json().record
  assert.equal(created.platform, 'bilibili')
  const list = (await call({ pathname: '/api/compliance/records?projectId=prj_9' })).json().records
  assert.equal(list.length, 1)
  const patched = (await call({ method: 'POST', pathname: '/api/compliance/records/' + created.id + '/decision', body: { decision: 'hold' } })).json().record
  assert.equal(patched.decision, 'hold')
})

test('未登录一律 401，不落任何数据', async () => {
  const res = await call({ method: 'POST', pathname: '/api/compliance/records', body: { platform: 'douyin', verdict: 'pass' }, cookie: '' })
  assert.equal(res.statusCode, 401)
})
