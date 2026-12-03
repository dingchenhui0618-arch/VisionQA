// 拆解任务（r387）单测：状态机只前进、缺素材不许假装成功、产物带来源与依据。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'

const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'vq-decompose-'))
process.env.DATA_DIR = DATA_DIR
process.env.VQ_KEY_SECRET = 'decompose-test'
process.env.VQ_REQUIRE_AUTH = '1'

const auth = await import('../server/auth.mjs')
const templates = await import('../server/templates.mjs')
const mod = await import('../server/decompose.mjs')
const { createDecomposeRouter } = await import('../server/routes/decompose.mjs')

const AT = String.fromCharCode(64)
const user = auth.createUser({ email: 'dec' + AT + 'vq.test', password: 'Passw0rd!demo', name: '甲', kind: 'account' })
const other = auth.createUser({ email: 'dec2' + AT + 'vq.test', password: 'Passw0rd!demo', name: '乙', kind: 'account' })
const cookie = auth.sessionCookie(auth.createSession(user, { userAgent: 'test', ip: '10.0.0.1' }).token).split(';')[0]
const otherCookie = auth.sessionCookie(auth.createSession(other, { userAgent: 'test', ip: '10.0.0.1' }).token).split(';')[0]

function mockReq({ method = 'GET', body = null, cookie: c = cookie } = {}) {
  const req = new Readable({ read() {} })
  req.method = method
  req.headers = c ? { cookie: c } : {}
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
    writeHead(code, headers) { this.statusCode = code; Object.assign(this.headers, headers || {}) },
    setHeader(k, v) { this.headers[k] = v },
    write(c) { if (c) parts.push(c); return true },
    end(c) { if (c) parts.push(c); this.writableEnded = true },
    json() { const t = Buffer.concat(parts.map((x) => (Buffer.isBuffer(x) ? x : Buffer.from(String(x))))).toString('utf8'); return t ? JSON.parse(t) : null },
  }
}

const router = createDecomposeRouter()
async function call({ method = 'GET', pathname, body = null, cookie: c = cookie } = {}) {
  const res = mockRes()
  await router.handle(mockReq({ method, body, cookie: c }), res, new URL('http://x' + pathname), pathname)
  return res
}

test('解析素材：分镜表拆成镜号/时长/台词，口播成稿并识别钩子类型', () => {
  const parsed = mod.parseMaterials({ shotList: '1|开场特写|3s|你有没有发现|近景\n2|产品转|2s|它其实很轻|全景' })
  assert.equal(parsed.shots.length, 2)
  assert.equal(parsed.shots[0].shot, '开场特写')
  assert.equal(parsed.shots[0].line, '你有没有发现')
  assert.equal(parsed.hookType, '提问/警示')
  const voice = mod.parseMaterials({ transcript: '别再买那种会漏的杯子了\n第二句' })
  assert.equal(voice.hook, '别再买那种会漏的杯子了')
})

test('没有素材：解析直接抛错，不许产出空模板', () => {
  assert.throws(() => mod.parseMaterials({}), (error) => error.status === 400 && /没有素材/.test(error.message))
})

test('任务全流程：pending → parsing → ready，产出带来源与依据的模板', async () => {
  const created = await mod.createJob({ user, item: { id: 'radar-1', title: '爆款咖啡店探店', url: 'https://www.douyin.com/video/1', platform: 'douyin', platformLabel: '抖音' } })
  assert.equal(created.status, 'pending')
  await mod.saveMaterials({ user, id: created.id, transcript: '别再买那种会漏的杯子了\n第二句', shotList: '1 | 开场特写 | 3s | 别再买会漏的杯子了 | 近景\n2 | 产品转 | 2s | 它其实很轻 | 全景' })
  const done = await mod.runJob({ user, id: created.id })
  assert.equal(done.status, 'ready')
  assert.ok(done.templateId.startsWith('tpl_'))
  assert.equal(done.history.map((h) => h.status).join('→'), 'pending→parsing→ready')
  const list = await templates.listTemplates({ user })
  const template = (Array.isArray(list) ? list : list.items || []).find((item) => item.id === done.templateId)
  assert.ok(template, '模板要真的进库')
  assert.equal(template.kind, 'decomposed')
  assert.equal(template.sourceId, 'radar-1')
  assert.equal(template.decomposeJobId, done.id)
  assert.ok(template.hook.includes('别再买'))
  assert.ok(template.evidence.length >= 2, '依据要写口播与任务')
  // 模板库按 structure.length / storyboard.length 渲染，缺一个就是白屏（r387 实测）
  assert.ok(Array.isArray(template.structure) && template.structure.length >= 1, '要有脚本分段')
  assert.equal(template.storyboard.length, 2, '分镜要原样带过去')
  assert.ok(Array.isArray(template.frames), 'frames 必须是数组')
  assert.ok(Array.isArray(template.projects), 'projects 必须是数组')
  assert.ok(template.analysis && Array.isArray(template.analysis.reusableRules), 'analysis 要能被模板库读到')
})

test('缺素材就跑：failed 且写清原因，重试仍可继续（attempt 递增）', async () => {
  const created = await mod.createJob({ user, item: { id: 'radar-2', title: '没有素材的一条' } })
  await assert.rejects(() => mod.runJob({ user, id: created.id }), (error) => error.status === 400)
  const job = await mod.getJob({ user, id: created.id })
  assert.equal(job.status, 'failed')
  assert.match(job.error, /没有素材/)
  assert.equal(job.attempts, 1)
  await mod.saveMaterials({ user, id: created.id, shotList: '1|开场|3s|第一镜|近景' })
  const ok = await mod.runJob({ user, id: created.id })
  assert.equal(ok.status, 'ready')
  assert.equal(ok.attempts, 2)
})

test('跨账号隔离：乙看不到也跑不了甲的任务', async () => {
  const mine = await mod.createJob({ user, item: { id: 'radar-3', title: '甲的任务' } })
  const list = (await call({ pathname: '/api/decompose', cookie: otherCookie })).json().jobs
  assert.equal(list.some((job) => job.id === mine.id), false)
  const run = await call({ method: 'POST', pathname: '/api/decompose/' + mine.id + '/run', cookie: otherCookie })
  assert.equal(run.statusCode, 404)
})

test('接口层：建任务、存素材、跑拆解、再跑要 409', async () => {
  const created = (await call({ method: 'POST', pathname: '/api/decompose', body: { item: { id: 'radar-4', title: '接口跑一条' } } })).json().job
  const materials = await call({ method: 'POST', pathname: '/api/decompose/' + created.id + '/materials', body: { transcript: '你知道吗 这条片子三秒就抓人' } })
  assert.equal(materials.statusCode, 200)
  const run = await call({ method: 'POST', pathname: '/api/decompose/' + created.id + '/run' })
  assert.equal(run.statusCode, 200)
  assert.equal(run.json().job.status, 'ready')
  const again = await call({ method: 'POST', pathname: '/api/decompose/' + created.id + '/run' })
  assert.equal(again.statusCode, 409)
})
