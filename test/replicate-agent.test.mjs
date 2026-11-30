// 复刻任务协议 v1（r344，proto-core）：claim → heartbeat → step → tools → finish 全链路 + 租约 / 预算 / 成片校验。
//
// 为什么单独一组：这组接口是执行器唯一能碰的东西。鉴权、租约、预算、成片四道闸都在服务端；
// 任何一道松了，执行器写坏了也只是「本地报错」，平台这边会把别人的任务、超预算的调用、坏成片都当成成功。
//
// 上游调用 0 次：工具注册表是注入的假表；成片用 ffmpeg-static 现场生成（1 秒 9:16 mp4），
// 坏成片用文本 / 纯黑 / 16:9 三种。DATA_DIR 用临时目录，测试结束不删（Windows 上 SQLite 句柄还开着）。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { Readable } from 'node:stream'

const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'vq-replicate-'))
process.env.DATA_DIR = DATA_DIR
process.env.VQ_KEY_SECRET = 'test-secret-replicate'
process.env.VQ_REQUIRE_AUTH = '1'
process.env.VQ_AGENT_TOOLS_DISABLE = ''

const auth = await import('../server/auth.mjs')
const rooms = await import('../server/rooms.mjs')
const access = await import('../server/agent-access.mjs')
const core = await import('../server/replicate-agent.mjs')
const { createReplicateAgentRouter } = await import('../server/routes/replicate-agent.mjs')

const CRLF = String.fromCharCode(13, 10)
const MB = 1024 * 1024
const AT = String.fromCharCode(64)
const mail = (name) => name + AT + 'vq.test'
const PASS = 'Passw0rd!demo'

const alice = auth.createUser({ email: mail('rep-alice'), password: PASS, name: '复刻甲', kind: 'account' })
const bob = auth.createUser({ email: mail('rep-bob'), password: PASS, name: '复刻乙', kind: 'account' })
const carol = auth.createUser({ email: mail('rep-carol'), password: PASS, name: '复刻丙', kind: 'account' })
const owners = [alice, bob, carol]
let ownerCursor = 0
let roomSeq = 0
let agentSeq = 0

// ── 假工具注册表：v1 只开三个只读工具，写工具保持 enabled:false（与生产注册表同一形状）──
const toolCalls = []
const costs = { 'source.inspect': 5, 'script.fromSource': 5, 'shots.plan': 5, 'templates.list': 1, 'media.image': 5, 'media.video': 15, 'review.run': 5 }
const registry = [
  { id: 'source.inspect', label: '读来源', mode: 'read', enabled: true, run: async ({ args, job }) => { toolCalls.push({ id: 'source.inspect', args, jobId: job?.id }); return { text: '来源正常：抖音 68 秒', detail: '68s' } } },
  { id: 'script.fromSource', label: '拆脚本', mode: 'read', enabled: true, run: async ({ args, job }) => { toolCalls.push({ id: 'script.fromSource', args, jobId: job?.id }); return { text: '脚本 6 段', detail: '6' } } },
  { id: 'shots.plan', label: '排镜头', mode: 'read', enabled: true, run: async ({ args, job }) => { toolCalls.push({ id: 'shots.plan', args, jobId: job?.id }); return { text: '镜头 8 个', detail: '8' } } },
  { id: 'templates.list', label: '读模板库', mode: 'read', enabled: true, run: async () => { toolCalls.push({ id: 'templates.list' }); return { text: '模板 3 条' } } },
  { id: 'media.image', label: '生成图片', mode: 'write', enabled: false, run: async () => ({ text: '不该跑到这里' }) },
  { id: 'media.video', label: '生成视频', mode: 'write', enabled: false, run: async () => ({ text: '不该跑到这里' }) },
  { id: 'review.run', label: '跑视觉评审', mode: 'write', enabled: false, run: async () => ({ text: '不该跑到这里' }) },
]

// 租约时间用可拨动的假时钟：租约 10 分钟 / 重领上限这类断言不用真的等。
let clock = Date.now()
const router = createReplicateAgentRouter({ registry, costs, now: () => clock, claimPollMs: 20 })

// ── HTTP 形状：与 server/index.mjs 一样把请求交给路由（真实路由，不 mock 业务）──
function mockReq({ method = 'GET', body = null, raw = null, token = '', headers = {} } = {}) {
  const req = new Readable({ read() {} })
  req.method = method
  const all = { ...headers }
  if (token) all.authorization = 'Bearer ' + token
  req.headers = all
  req.socket = { remoteAddress: '127.0.0.1' }
  if (raw !== null) req.push(raw)
  else if (body !== null) req.push(JSON.stringify(body))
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

async function call({ method = 'GET', target, body = null, raw = null, token = '', headers = {} } = {}) {
  const res = mockRes()
  const url = new URL('http://127.0.0.1' + target)
  const handled = await router.handle(mockReq({ method, body, raw, token, headers }), res, url, url.pathname)
  assert.equal(handled, true, '路由要认领自己的路径：' + target)
  return res
}

// ── 房间 / 令牌：走真实配对流程，每个测试一个独立房间，互不抢任务──
function newAgent(ownerOverride = null) {
  const owner = ownerOverride || owners[ownerCursor++ % owners.length]
  const room = rooms.createRoom({ userId: owner.id, name: '复刻测试房 ' + (++roomSeq) })
  return pairIn(room, owner)
}

function pairIn(room, owner) {
  const code = access.createPairCode({ roomId: room.id, userId: owner.id }).code
  const paired = access.pairWithCode({ code, name: 'agent-' + (++agentSeq), provider: 'codex' })
  return { room, roomId: room.id, owner, token: paired.token, memberId: paired.member.id }
}

function makeSpec() {
  return {
    specVersion: 'replicate-1',
    createdAt: Date.now(),
    source: { kind: 'url', url: 'https://www.douyin.com/video/1234567890', platform: 'douyin', durationSec: 68 },
    intent: { mode: 'structure', targetDurationSec: 30, ratios: ['9:16'], keep: ['钩子节奏'], replace: ['品牌'] },
    brand: { kitId: 'bk_test', colors: ['#0B0B0C'], logoAsset: 'as_logo' },
    assets: { product: ['as_product'], avatar: [] },
    budget: { credits: 60, maxCalls: { 'media.image': 8, 'media.video': 3, 'review.run': 2 } },
    steps: [
      { id: 'analyze', kind: 'platform', tool: 'source.inspect', assert: ['duration>0'] },
      { id: 'script', kind: 'platform', tool: 'script.fromSource', gate: 'human' },
      { id: 'shots', kind: 'platform', tool: 'shots.plan', gate: 'preRender' },
      { id: 'assets', kind: 'local', op: 'prepare' },
      { id: 'render', kind: 'local', op: 'motion.render', assert: ['mp4', 'ratio=9:16', 'duration<=45', '首帧非黑'] },
      { id: 'review', kind: 'platform', tool: 'review.run', gate: 'human' },
    ],
    deliverables: ['final.mp4', 'manifest.json', 'cover.png'],
  }
}

function makeJob(agent, spec = makeSpec()) {
  return core.createReplicateJob({ roomId: agent.roomId, spec })
}

function claim(agent, query = '?wait=0') {
  return call({ method: 'POST', target: '/api/agent/jobs/claim' + query, token: agent.token })
}

function jobGet(agent, jobId) {
  return call({ target: '/api/agent/jobs/' + jobId, token: agent.token })
}

function step(agent, jobId, body) {
  return call({ method: 'POST', target: '/api/agent/jobs/' + jobId + '/step', token: agent.token, body })
}

function heartbeat(agent, jobId) {
  return call({ method: 'POST', target: '/api/agent/jobs/' + jobId + '/heartbeat', token: agent.token, body: {} })
}

function runTool(agent, toolId, jobId, args = {}) {
  return call({ method: 'POST', target: '/api/agent/tools/' + encodeURIComponent(toolId), token: agent.token, body: { jobId, args } })
}

function buildMultipart(parts) {
  const boundary = '----vqreplicate' + Math.random().toString(16).slice(2)
  const chunks = []
  for (const part of parts) {
    chunks.push(Buffer.from('--' + boundary + CRLF))
    chunks.push(Buffer.from('Content-Disposition: form-data; name="' + part.name + '"; filename="' + (part.filename || part.name) + '"' + CRLF))
    chunks.push(Buffer.from('Content-Type: ' + (part.contentType || 'application/octet-stream') + CRLF + CRLF))
    chunks.push(Buffer.isBuffer(part.data) ? part.data : Buffer.from(part.data))
    chunks.push(Buffer.from(CRLF))
  }
  chunks.push(Buffer.from('--' + boundary + '--' + CRLF))
  return { boundary, body: Buffer.concat(chunks) }
}

function finish(agent, jobId, parts) {
  const built = buildMultipart(parts)
  return call({
    method: 'POST',
    target: '/api/agent/jobs/' + jobId + '/finish',
    token: agent.token,
    raw: built.body,
    headers: { 'content-type': 'multipart/form-data; boundary=' + built.boundary },
  })
}

function manifest(jobId) {
  return Buffer.from(JSON.stringify({ jobId, deliverables: ['final.mp4', 'manifest.json'], note: '测试成片' }))
}

// 交片闸要求前 5 步 done；review 留给人审。按顺序上报，断言需要的 facts 一并带上。
async function completeRequiredSteps(agent, jobId) {
  const analyze = await step(agent, jobId, { stepId: 'analyze', status: 'done', facts: { duration: 68 } })
  assert.equal(analyze.statusCode, 200, analyze.body())
  for (const stepId of ['script', 'shots', 'assets']) {
    const res = await step(agent, jobId, { stepId, status: 'done' })
    assert.equal(res.statusCode, 200, res.body())
  }
  const render = await step(agent, jobId, {
    stepId: 'render',
    status: 'done',
    facts: { container: 'mp4', videoCodec: 'h264', duration: 1, width: 360, height: 640, ratio: '9:16', firstFrameLuma: 80 },
  })
  assert.equal(render.statusCode, 200, render.body())
}

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')

// ── 成片：ffmpeg 现场生成 1 秒 9:16 mp4（合法），再生成纯黑 / 16:9 两种反例──
// CI 的 npm ci 不跑 postinstall，ffmpeg-static 只剩空壳路径；server 侧会退到 PATH 上的 ffmpeg。
// 本机两个都探不到，就把依赖 ffmpeg 的用例 skip 掉——宁可在本机真跑，也不在 CI 上假绿。
const bins = core.replicateBinaries()
function canRun(binary) {
  try {
    execFileSync(binary, ['-version'], { stdio: 'ignore' })
    return binary
  } catch {
    return ''
  }
}
const FFMPEG_BIN = canRun(bins.ffmpeg)
const FFPROBE_BIN = canRun(bins.ffprobe)
const VIDEO_SKIP = FFMPEG_BIN && FFPROBE_BIN
  ? false
  : '本机没有可用的 ffmpeg/ffprobe（静态包未下载、PATH 上也没有），成片相关用例跳过'
const FIXTURES = path.join(DATA_DIR, 'fixtures')
fs.mkdirSync(FIXTURES, { recursive: true })

function encode(name, input) {
  const out = path.join(FIXTURES, name)
  if (!FFMPEG_BIN) return Buffer.alloc(0)
  execFileSync(FFMPEG_BIN, [
    '-y', '-v', 'error',
    '-f', 'lavfi', '-i', input,
    '-pix_fmt', 'yuv420p', '-c:v', 'libx264', '-t', '1', out,
  ], { stdio: ['ignore', 'ignore', 'pipe'], maxBuffer: 4 * MB })
  return fs.readFileSync(out)
}

const GOOD_MP4 = encode('good.mp4', 'testsrc=size=360x640:rate=15:duration=1')
const BLACK_MP4 = encode('black.mp4', 'color=c=black:size=360x640:rate=15:duration=1')
const WIDE_MP4 = encode('wide.mp4', 'testsrc=size=640x360:rate=15:duration=1')
const BAD_MP4 = Buffer.from('this is not an mp4 file at all')

// ── 以下 15 条以上用例 ────────────────────────────────────────────────────

test('鉴权：没有令牌 401，伪造令牌 401，路由不认领的路径原样放过', async () => {
  const noToken = await call({ method: 'POST', target: '/api/agent/jobs/claim?wait=0' })
  assert.equal(noToken.statusCode, 401)
  assert.equal(noToken.json().code, 'TOKEN_REQUIRED')

  const bad = await call({ method: 'POST', target: '/api/agent/jobs/claim?wait=0', token: 'vqc_not-a-real-token' })
  assert.equal(bad.statusCode, 401)
  assert.equal(bad.json().code, 'TOKEN_INVALID')

  const foreign = mockRes()
  const handled = await router.handle(mockReq({ method: 'GET' }), foreign, new URL('http://127.0.0.1/api/agent/me'), '/api/agent/me')
  assert.equal(handled, false, '不是 /api/agent/jobs 或 /api/agent/tools 的路径要放过')
})

test('claim：没有任务时立即回 idle（wait=0，不等 25 秒）', async () => {
  const agent = newAgent()
  const res = await claim(agent)
  assert.equal(res.statusCode, 200)
  const body = res.json()
  assert.equal(body.ok, true)
  assert.equal(body.job, null)
  assert.equal(body.idle, true)
  assert.ok(body.waitedMs < 2000, 'wait=0 不该长等，实际 ' + body.waitedMs)
  assert.equal(body.leaseMs, 10 * 60 * 1000)
})

test('claim 没有任务时按 wait 秒轮询，等满再回 idle', async () => {
  const agent = newAgent()
  const started = Date.now()
  const res = await claim(agent, '?wait=0.2')
  const elapsed = Date.now() - started
  assert.equal(res.json().idle, true)
  assert.ok(elapsed >= 150, 'wait=0.2 至少要等一会儿，实际 ' + elapsed)
  assert.ok(elapsed < 2000, 'wait=0.2 不该等到 25 秒，实际 ' + elapsed)
})

test('claim 长轮询：任务在等待中出现就能领到（不是只查一次）', async () => {
  const agent = newAgent()
  const pending = claim(agent, '?wait=1')
  const timer = setTimeout(() => makeJob(agent), 120)
  const res = await pending
  clearTimeout(timer)
  assert.equal(res.statusCode, 200)
  assert.ok(res.json().job, '等待期间开出来的任务要能被领到')
  assert.equal(res.json().job.status, 'running')
})

test('开任务：调用方给的 jobId 原样保留（契约 §1「jobId 由调用方给」）', () => {
  const agent = newAgent()
  const spec = { ...makeSpec(), jobId: 'rj_caller_given_001' }
  const job = core.createReplicateJob({ roomId: agent.roomId, spec })
  assert.equal(job.id, 'rj_caller_given_001')
  assert.equal(job.spec.jobId, 'rj_caller_given_001')
  assert.equal(job.status, 'queued')
})

test('开任务 → claim：租约 10 分钟、attempts 1；GET 返回 spec 摘要 / 步骤 / 已花积分', async () => {
  const agent = newAgent()
  const job = makeJob(agent)
  assert.equal(job.status, 'queued')
  assert.match(job.id, /^rj_/)

  const claimed = await claim(agent)
  assert.equal(claimed.statusCode, 200)
  const got = claimed.json().job
  assert.equal(got.id, job.id)
  assert.equal(got.status, 'running')
  assert.equal(got.attempts, 1)
  assert.equal(got.leaseUntil, clock + 10 * 60 * 1000)
  assert.equal(got.spent, 0)

  const view = await jobGet(agent, job.id)
  assert.equal(view.statusCode, 200)
  const shown = view.json().job
  assert.equal(shown.spec.specVersion, 'replicate-1')
  assert.equal(shown.spec.intent.targetDurationSec, 30)
  assert.deepEqual(shown.spec.intent.ratios, ['9:16'])
  assert.equal(shown.spec.budget.credits, 60)
  assert.deepEqual(shown.steps.map((item) => item.id), ['analyze', 'script', 'shots', 'assets', 'render', 'review'])
  assert.deepEqual(shown.steps.map((item) => item.status), ['pending', 'pending', 'pending', 'pending', 'pending', 'pending'])
  assert.deepEqual(shown.calls, {})
  assert.equal(shown.spent, 0)
})

test('单令牌同时只 1 条：手里有一条时再 claim 回 409 JOB_IN_PROGRESS', async () => {
  const agent = newAgent()
  const first = makeJob(agent)
  makeJob(agent)
  const claimed = await claim(agent)
  assert.equal(claimed.json().job.id, first.id)

  const again = await claim(agent)
  assert.equal(again.statusCode, 409)
  assert.equal(again.json().code, 'JOB_IN_PROGRESS')
  assert.equal(again.json().job.id, first.id, '409 要带上手里那一条，执行器才知道先做谁')
})

test('step：只能按顺序上报；done 缺 facts / 断言不过回 409，且不进下一步', async () => {
  const agent = newAgent()
  const job = makeJob(agent)
  await claim(agent)

  const outOfOrder = await step(agent, job.id, { stepId: 'shots', status: 'running' })
  assert.equal(outOfOrder.statusCode, 409)
  assert.equal(outOfOrder.json().code, 'STEP_ORDER')

  const noFacts = await step(agent, job.id, { stepId: 'analyze', status: 'done' })
  assert.equal(noFacts.statusCode, 409)
  assert.equal(noFacts.json().code, 'ASSERT_FAILED')
  assert.deepEqual(noFacts.json().failed.map((item) => item.assert), ['duration>0'])

  const afterFail = await jobGet(agent, job.id)
  assert.equal(afterFail.json().job.status, 'running')
  assert.notEqual(afterFail.json().job.steps[0].status, 'done', '断言不过不能把这一步记成 done')

  const running = await step(agent, job.id, { stepId: 'analyze', status: 'running' })
  assert.equal(running.statusCode, 200)
  assert.equal(running.json().job.steps[0].status, 'running')

  const done = await step(agent, job.id, { stepId: 'analyze', status: 'done', facts: { duration: 68 } })
  assert.equal(done.statusCode, 200)
  assert.equal(done.json().job.steps[0].status, 'done')
  assert.equal(done.json().job.steps[0].facts.duration, 68)

  const skip = await step(agent, job.id, { stepId: 'review', status: 'running' })
  assert.equal(skip.statusCode, 409)
  assert.equal(skip.json().code, 'STEP_ORDER')

  const scriptDone = await step(agent, job.id, { stepId: 'script', status: 'done' })
  assert.equal(scriptDone.statusCode, 200)
  assert.equal(scriptDone.json().job.steps[1].status, 'done', '没有断言的步骤 done 不必带 facts')
})

test('step failed：任务转 failed，之后的 heartbeat / finish 都不能再动它', async () => {
  const agent = newAgent()
  const job = makeJob(agent)
  await claim(agent)
  const failed = await step(agent, job.id, { stepId: 'analyze', status: 'failed', error: '来源打不开' })
  assert.equal(failed.statusCode, 200)
  assert.equal(failed.json().job.status, 'failed')
  assert.equal(failed.json().job.steps[0].status, 'failed')
  assert.match(failed.json().job.steps[0].error, /来源打不开/)

  const beat = await heartbeat(agent, job.id)
  assert.equal(beat.statusCode, 409)
  assert.equal(beat.json().code, 'JOB_NOT_RUNNING')

  const late = await finish(agent, job.id, [
    { name: 'final.mp4', data: GOOD_MP4, contentType: 'video/mp4' },
    { name: 'manifest.json', data: manifest(job.id), contentType: 'application/json' },
  ])
  assert.equal(late.statusCode, 409)
})

test('heartbeat 续租；别的房间看不到这条任务；同房间别的成员拿不到租约', async () => {
  const agent = newAgent()
  const job = makeJob(agent)
  const claimed = await claim(agent)
  assert.equal(claimed.json().job.leaseUntil, clock + 10 * 60 * 1000)

  clock += 60 * 1000
  const beat = await heartbeat(agent, job.id)
  assert.equal(beat.statusCode, 200)
  assert.equal(beat.json().job.leaseUntil, clock + 10 * 60 * 1000, '每次续 10 分钟')

  const stranger = newAgent()
  const hidden = await jobGet(stranger, job.id)
  assert.equal(hidden.statusCode, 404, '别的房间连存在性都不该知道')

  const second = pairIn(agent.room, agent.owner)
  const peek = await jobGet(second, job.id)
  assert.equal(peek.statusCode, 200, '同房间可以看状态（断线重连口径）')
  const stealBeat = await heartbeat(second, job.id)
  assert.equal(stealBeat.statusCode, 403)
  assert.equal(stealBeat.json().code, 'JOB_LEASE')
  const stealStep = await step(second, job.id, { stepId: 'analyze', status: 'running' })
  assert.equal(stealStep.statusCode, 403)
  const stealTool = await runTool(second, 'source.inspect', job.id)
  assert.equal(stealTool.statusCode, 403)
  const stealFinish = await finish(second, job.id, [
    { name: 'final.mp4', data: GOOD_MP4, contentType: 'video/mp4' },
    { name: 'manifest.json', data: manifest(job.id), contentType: 'application/json' },
  ])
  assert.equal(stealFinish.statusCode, 403)
})

test('tools：服务端执行、扣费、计数；参数原样交给工具', async () => {
  const agent = newAgent()
  const job = makeJob(agent)
  await claim(agent)
  toolCalls.length = 0

  const first = await runTool(agent, 'source.inspect', job.id, { url: 'https://www.douyin.com/video/42' })
  assert.equal(first.statusCode, 200, first.body())
  const body = first.json()
  assert.equal(body.tool, 'source.inspect')
  assert.match(body.text, /来源正常/)
  assert.equal(body.cost, 5)
  assert.equal(body.spent, 5)
  assert.equal(body.calls, 1)
  assert.equal(toolCalls.length, 1)
  assert.equal(toolCalls[0].args.url, 'https://www.douyin.com/video/42')
  assert.equal(toolCalls[0].jobId, job.id)

  const second = await runTool(agent, 'source.inspect', job.id)
  assert.equal(second.statusCode, 200)
  assert.equal(second.json().spent, 10)
  assert.equal(second.json().calls, 2)
  assert.equal(toolCalls.length, 2)

  const view = await jobGet(agent, job.id)
  assert.equal(view.json().job.spent, 10)
  assert.equal(view.json().job.calls['source.inspect'], 2)
})

test('tools 四重校验：没开 403、不在 spec 步里 403、没有这个工具 403', async () => {
  const agent = newAgent()
  const job = makeJob(agent)
  await claim(agent)
  toolCalls.length = 0

  const disabled = await runTool(agent, 'media.image', job.id, { prompt: '猫' })
  assert.equal(disabled.statusCode, 403)
  assert.equal(disabled.json().code, 'TOOL_DISABLED')

  const notInSpec = await runTool(agent, 'templates.list', job.id)
  assert.equal(notInSpec.statusCode, 403)
  assert.equal(notInSpec.json().code, 'TOOL_NOT_IN_SPEC')

  const unknown = await runTool(agent, 'nope.tool', job.id)
  assert.equal(unknown.statusCode, 403)
  assert.equal(unknown.json().code, 'TOOL_UNKNOWN')
  assert.equal(toolCalls.length, 0, '被拒的工具一个都不能真执行')
})

test('超预算 402：花费到顶后不再执行工具，钱与次数都不动', async () => {
  const agent = newAgent()
  const spec = makeSpec()
  spec.budget = { credits: 5, maxCalls: {} }
  const job = makeJob(agent, spec)
  await claim(agent)
  toolCalls.length = 0

  const once = await runTool(agent, 'source.inspect', job.id)
  assert.equal(once.statusCode, 200)
  assert.equal(once.json().spent, 5)

  const over = await runTool(agent, 'source.inspect', job.id)
  assert.equal(over.statusCode, 402)
  assert.equal(over.json().code, 'BUDGET_EXCEEDED')
  assert.equal(over.json().limit, 'credits')
  assert.equal(over.json().spent, 5)
  assert.equal(toolCalls.length, 1, '超预算那一次不能落到工具里')

  const view = await jobGet(agent, job.id)
  assert.equal(view.json().job.spent, 5)
  assert.equal(view.json().job.calls['source.inspect'], 1)
})

test('maxCalls 402：spec 给工具的次数上限用完就拒', async () => {
  const agent = newAgent()
  const spec = makeSpec()
  spec.budget = { credits: 60, maxCalls: { 'source.inspect': 1 } }
  const job = makeJob(agent, spec)
  await claim(agent)

  const once = await runTool(agent, 'source.inspect', job.id)
  assert.equal(once.statusCode, 200)
  const twice = await runTool(agent, 'source.inspect', job.id)
  assert.equal(twice.statusCode, 402)
  assert.equal(twice.json().code, 'BUDGET_EXCEEDED')
  assert.equal(twice.json().limit, 'maxCalls')
  assert.equal(twice.json().maxCalls, 1)
})

test('租约过期：sweepExpiredLeases 把当前步标 failed(lease_expired)、任务回 queued，可重领', async () => {
  const agent = newAgent()
  const job = makeJob(agent)
  await claim(agent)
  await step(agent, job.id, { stepId: 'analyze', status: 'running' })

  const expiredAt = clock + 10 * 60 * 1000 + 1
  const swept = core.sweepExpiredLeases(expiredAt)
  const mine = swept.find((item) => item.id === job.id)
  assert.ok(mine, '过期的租约要被扫到')
  assert.equal(mine.status, 'queued')
  assert.equal(mine.stepId, 'analyze')

  const view = await jobGet(agent, job.id)
  const shown = view.json().job
  assert.equal(shown.status, 'queued')
  assert.equal(shown.leaseUntil, null)
  assert.equal(shown.attempts, 1)
  assert.equal(shown.steps[0].status, 'failed')
  assert.equal(shown.steps[0].error, 'lease_expired')
  assert.equal(shown.error, 'lease_expired')

  const reclaimed = await claim(agent)
  assert.equal(reclaimed.statusCode, 200)
  assert.equal(reclaimed.json().job.id, job.id)
  assert.equal(reclaimed.json().job.attempts, 2)
})

test('重领封顶：首领 + 2 次重领；第 3 次租约过期直接 failed，不再回队列', async () => {
  const agent = newAgent()
  const job = makeJob(agent)
  await claim(agent)
  const expiredAt = clock + 10 * 60 * 1000 + 1

  core.sweepExpiredLeases(expiredAt)
  assert.equal((await claim(agent)).json().job.attempts, 2)
  core.sweepExpiredLeases(expiredAt)
  assert.equal((await claim(agent)).json().job.attempts, 3)

  const finalSweep = core.sweepExpiredLeases(expiredAt).find((item) => item.id === job.id)
  assert.equal(finalSweep.status, 'failed')
  const view = await jobGet(agent, job.id)
  assert.equal(view.json().job.status, 'failed')
  assert.equal(view.json().job.error, 'lease_expired')

  const none = await claim(agent)
  assert.equal(none.statusCode, 200)
  assert.equal(none.json().idle, true, '封顶之后不能被再领出来')
})

test('finish 闸：前 5 步没全 done 回 409 STEPS_INCOMPLETE，带 pending 清单', async () => {
  const agent = newAgent()
  const job = makeJob(agent)
  await claim(agent)
  const res = await finish(agent, job.id, [
    { name: 'final.mp4', data: GOOD_MP4, contentType: 'video/mp4' },
    { name: 'manifest.json', data: manifest(job.id), contentType: 'application/json' },
  ])
  assert.equal(res.statusCode, 409)
  assert.equal(res.json().code, 'STEPS_INCOMPLETE')
  assert.deepEqual(res.json().pending, ['analyze', 'script', 'shots', 'assets', 'render'])
  const view = await jobGet(agent, job.id)
  assert.equal(view.json().job.status, 'running', '状态不齐不该把任务打死，补完还能交')
})

test('finish 闸：5 步齐 + review pending 可以交片；review 留给人审', { skip: VIDEO_SKIP }, async () => {
  const agent = newAgent()
  const job = makeJob(agent)
  await claim(agent)
  const parts = [
    { name: 'final.mp4', data: GOOD_MP4, contentType: 'video/mp4' },
    { name: 'manifest.json', data: manifest(job.id), contentType: 'application/json' },
  ]
  // 先拒一次：同一条用例也钉住闸是开着的（反证去掉闸时这一条必须红）
  const early = await finish(agent, job.id, parts)
  assert.equal(early.statusCode, 409)
  assert.equal(early.json().code, 'STEPS_INCOMPLETE')

  await completeRequiredSteps(agent, job.id)
  const res = await finish(agent, job.id, parts)
  assert.equal(res.statusCode, 200, res.body())
  assert.equal(res.json().job.status, 'done')
  const review = res.json().job.steps.find((item) => item.id === 'review')
  assert.equal(review.status, 'pending', 'review 是交付后人审，交片时允许 pending')
})

test('finish：合法 1 秒 9:16 mp4 → done；落盘、校验清单全绿；不能交第二次', { skip: VIDEO_SKIP }, async () => {
  const agent = newAgent()
  const job = makeJob(agent)
  await claim(agent)
  await completeRequiredSteps(agent, job.id)
  const res = await finish(agent, job.id, [
    { name: 'final.mp4', data: GOOD_MP4, contentType: 'video/mp4' },
    { name: 'manifest.json', data: manifest(job.id), contentType: 'application/json' },
    { name: 'cover.png', data: PNG, contentType: 'image/png' },
  ])
  assert.equal(res.statusCode, 200, res.body())
  const done = res.json().job
  assert.equal(done.status, 'done')
  assert.equal(done.leaseUntil, null)
  assert.ok(done.finish, '交片结果要留在任务上')
  for (const check of done.finish.checks) assert.equal(check.ok, true, check.check + ' 应当通过，got=' + JSON.stringify(check.got))
  assert.ok(done.finish.probe.duration > 0)
  assert.equal(done.finish.probe.videoCodec, 'h264')
  assert.equal(done.finish.probe.ratio, '9:16')

  const dir = core.replicateJobDir(job.id)
  assert.ok(fs.existsSync(path.join(dir, 'final.mp4')), '成片要落在 DATA_DIR/replicate/<jobId>/')
  assert.equal(fs.statSync(path.join(dir, 'final.mp4')).size, GOOD_MP4.length)
  assert.ok(fs.existsSync(path.join(dir, 'manifest.json')))
  assert.ok(fs.existsSync(path.join(dir, 'cover.png')))

  const view = await jobGet(agent, job.id)
  assert.equal(view.json().job.status, 'done')

  const again = await finish(agent, job.id, [
    { name: 'final.mp4', data: GOOD_MP4, contentType: 'video/mp4' },
    { name: 'manifest.json', data: manifest(job.id), contentType: 'application/json' },
  ])
  assert.equal(again.statusCode, 409, '已完成的任务不能覆盖交片')
})

test('finish 坏文件 422：不是一个能解码的 mp4，任务停在 failed', { skip: VIDEO_SKIP }, async () => {
  const agent = newAgent()
  const job = makeJob(agent)
  await claim(agent)
  await completeRequiredSteps(agent, job.id)
  const res = await finish(agent, job.id, [
    { name: 'final.mp4', data: BAD_MP4, contentType: 'video/mp4' },
    { name: 'manifest.json', data: manifest(job.id), contentType: 'application/json' },
  ])
  assert.equal(res.statusCode, 422)
  assert.equal(res.json().code, 'FINISH_INVALID')
  assert.ok(res.json().checks.some((item) => !item.ok))
  const view = await jobGet(agent, job.id)
  assert.equal(view.json().job.status, 'failed')
  assert.equal(view.json().job.error, 'finish_invalid')
})

test('finish 纯黑首帧 422：亮度 < 12 判黑（ffmpeg 抽第 0 帧真算）', { skip: VIDEO_SKIP }, async () => {
  const agent = newAgent()
  const job = makeJob(agent)
  await claim(agent)
  await completeRequiredSteps(agent, job.id)
  const res = await finish(agent, job.id, [
    { name: 'final.mp4', data: BLACK_MP4, contentType: 'video/mp4' },
    { name: 'manifest.json', data: manifest(job.id), contentType: 'application/json' },
  ])
  assert.equal(res.statusCode, 422)
  assert.equal(res.json().code, 'FINISH_INVALID')
  const luma = res.json().checks.find((item) => item.check === '首帧非黑')
  assert.ok(luma, '校验清单里要有首帧亮度这一项')
  assert.equal(luma.ok, false)
  assert.ok(luma.got < 12, '纯黑帧亮度要小于 12，实际 ' + luma.got)
})

test('finish 比例不对 422：16:9 的成片不能交 9:16 的任务', { skip: VIDEO_SKIP }, async () => {
  const agent = newAgent()
  const job = makeJob(agent)
  await claim(agent)
  await completeRequiredSteps(agent, job.id)
  const res = await finish(agent, job.id, [
    { name: 'final.mp4', data: WIDE_MP4, contentType: 'video/mp4' },
    { name: 'manifest.json', data: manifest(job.id), contentType: 'application/json' },
  ])
  assert.equal(res.statusCode, 422)
  const ratio = res.json().checks.find((item) => item.check === 'ratio=9:16')
  assert.ok(ratio)
  assert.equal(ratio.ok, false)
})

test('finish 缺件 / manifest 不是 JSON：422，且任务还在跑（可以补交）', { skip: VIDEO_SKIP }, async () => {
  const agent = newAgent()
  const job = makeJob(agent)
  await claim(agent)
  await completeRequiredSteps(agent, job.id)

  const noManifest = await finish(agent, job.id, [{ name: 'final.mp4', data: GOOD_MP4, contentType: 'video/mp4' }])
  assert.equal(noManifest.statusCode, 422)
  assert.equal(noManifest.json().code, 'FINISH_INVALID')

  const noFinal = await finish(agent, job.id, [{ name: 'manifest.json', data: manifest(job.id), contentType: 'application/json' }])
  assert.equal(noFinal.statusCode, 422)

  const badManifest = await finish(agent, job.id, [
    { name: 'final.mp4', data: GOOD_MP4, contentType: 'video/mp4' },
    { name: 'manifest.json', data: Buffer.from('not json'), contentType: 'application/json' },
  ])
  assert.equal(badManifest.statusCode, 422)

  const view = await jobGet(agent, job.id)
  assert.equal(view.json().job.status, 'running', '请求形状不对不该把任务打死')
})

test('finish 超过 64 MB：本地先拒 413，一个字节都不读', async () => {
  const agent = newAgent()
  const job = makeJob(agent)
  await claim(agent)
  const res = await call({
    method: 'POST',
    target: '/api/agent/jobs/' + job.id + '/finish',
    token: agent.token,
    headers: {
      'content-type': 'multipart/form-data; boundary=x',
      'content-length': String(65 * MB),
    },
  })
  assert.equal(res.statusCode, 413)
  assert.equal(res.json().code, 'FINISH_TOO_LARGE')
})

test('跨房间隔离：claim 只从自己房间取，GET / heartbeat 拿不到别人的任务', async () => {
  const agent = newAgent()
  const job = makeJob(agent)
  const other = newAgent()
  await claim(agent)

  const peek = await jobGet(other, job.id)
  assert.equal(peek.statusCode, 404)
  const beat = await heartbeat(other, job.id)
  assert.equal(beat.statusCode, 404)
  const mine = await claim(other)
  assert.equal(mine.statusCode, 200)
  assert.equal(mine.json().idle, true, '别的房间的任务不能被领走')
})

test('cleanupReplicateDir：只删 24 小时前的任务目录，新目录留着', () => {
  const root = core.replicateRootDir()
  const oldDir = path.join(root, 'rj_cleanup_old')
  const newDir = path.join(root, 'rj_cleanup_new')
  fs.mkdirSync(oldDir, { recursive: true })
  fs.mkdirSync(newDir, { recursive: true })
  fs.writeFileSync(path.join(oldDir, 'final.mp4'), 'old')
  fs.writeFileSync(path.join(newDir, 'final.mp4'), 'new')
  const old = new Date(Date.now() - 25 * 60 * 60 * 1000)
  fs.utimesSync(oldDir, old, old)
  const kept = new Date(Date.now() - 23 * 60 * 60 * 1000)
  fs.utimesSync(newDir, kept, kept)

  const result = core.cleanupReplicateDir(Date.now())
  assert.ok(result.removed >= 1)
  assert.equal(fs.existsSync(oldDir), false, '25 小时前的目录要删掉')
  assert.equal(fs.existsSync(newDir), true, '23 小时前的目录要留着')

  const stop = core.startReplicateMaintenance({ intervalMs: 60000 })
  assert.equal(typeof stop, 'function', '维护入口返回 stop()；import 时不会自己起定时器')
  stop()
})
