// r345 真实端到端：真服务端 + 真配对码 + 真执行器（本地假上游 0 次调用）。
//
// 干什么：起一个临时实例 → 建账号 / 房间 / 配对码 → 执行器 login → 产品侧开一条复刻任务 →
// 执行器 claim + run（真 ffmpeg 出预览成片）→ 平台侧 finish 校验通过 → 任务变 done。
// 为什么值得单独一条：三段代码（协议 / 创建入口 / 执行器）各自的测试都是「对着假兄弟」验的，
// 只有这条能证明它们真的接得上——也是「一键复刻」这个功能第一次真跑通。
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'vq-r345-e2e-'))
const HOME_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'vq-r345-home-'))
// 执行器的产物（spec-*.json / replicate-<jobId>/）落在临时目录，别糊在仓库根上
const WORK_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'vq-r345-work-'))
const PORT = 8903
const BASE = 'http://127.0.0.1:' + PORT
process.env.DATA_DIR = DATA_DIR
process.env.API_PORT = String(PORT)
process.env.VQ_REQUIRE_AUTH = '1'
process.env.VQ_SECRET = 'e2e-secret-r345'
process.env.VQ_KEY_SECRET = 'e2e-secret-r345'

const results = []
function check(name, ok, detail) {
  results.push({ name, ok: Boolean(ok), detail })
  console.log((ok ? '[PASS] ' : '[FAIL] ') + name + (detail === undefined ? '' : ' :: ' + JSON.stringify(detail)))
  return Boolean(ok)
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitForHealth(tries = 60) {
  for (let i = 0; i < tries; i += 1) {
    try {
      const res = await fetch(BASE + '/api/health')
      if (res.ok) return true
    } catch {
      // 还没起来
    }
    await sleep(250)
  }
  return false
}

const server = spawn(process.execPath, ['--experimental-sqlite', 'server/index.mjs'], {
  cwd: ROOT,
  env: { ...process.env },
  stdio: ['ignore', 'pipe', 'pipe'],
})
let serverLog = ''
server.stdout.on('data', (chunk) => { serverLog += String(chunk) })
server.stderr.on('data', (chunk) => { serverLog += String(chunk) })

let exitCode = 1
try {
  check('服务端起来了', await waitForHealth(), { port: PORT })

  // ── 账号 / 房间 / 配对码（与服务端同一个 DATA_DIR，SQLite WAL 允许两边同时写）──
  const auth = await import('../server/auth.mjs')
  const rooms = await import('../server/rooms.mjs')
  const access = await import('../server/agent-access.mjs')
  const { buildReplicateSpec } = await import('../server/replicate-spec.mjs')

  const AT = String.fromCharCode(64)
  const user = auth.createUser({ email: 'e2e' + AT + 'vq.test', password: 'Passw0rd!demo', name: '端到端', kind: 'account' })
  const room = rooms.createRoom({ userId: user.id, name: '复刻端到端房间' })
  const pair = access.createPairCode({ roomId: room.id, userId: user.id })
  const cookie = auth.sessionCookie(auth.createSession(user, { userAgent: 'e2e', ip: '127.0.0.1' }).token).split(';')[0]
  check('账号 / 房间 / 配对码就绪', Boolean(room?.id && pair?.code), { roomId: room?.id, codeLength: String(pair?.code || '').length })

  // ── 执行器 login（真 CLI，令牌写进临时 HOME）──
  const cliEnv = { ...process.env, USERPROFILE: HOME_DIR, HOME: HOME_DIR }
  const login = spawn(process.execPath, [path.join(ROOT, 'scripts/visionqa-replicate/cli.mjs'), 'login', '--pair', String(pair.code), '--server', BASE], { cwd: WORK_DIR, env: cliEnv })
  let loginOut = ''
  login.stdout.on('data', (c) => { loginOut += String(c) })
  login.stderr.on('data', (c) => { loginOut += String(c) })
  const loginCode = await new Promise((resolve) => login.on('close', resolve))
  const tokenFile = path.join(HOME_DIR, '.visionqa', 'replicate.json')
  check('执行器 login 成功（配对码 → 令牌文件）', loginCode === 0 && fs.existsSync(tokenFile), { exit: loginCode, tail: loginOut.trim().slice(-160) })

  // ── 产品侧开一条任务（登录态）──
  const spec = buildReplicateSpec({
    jobId: 'rj_e2e_' + Date.now().toString(36),
    source: { kind: 'url', url: 'https://www.douyin.com/video/7300000000000000001', platform: 'douyin', durationSec: 68 },
    intent: { mode: 'structure', targetDurationSec: 15, ratios: ['9:16'], keep: ['钩子节奏'], replace: ['品牌'] },
    budget: { credits: 20, maxCalls: {} },
    steps: [
      { id: 'analyze', kind: 'platform', tool: 'source.inspect', assert: ['duration>0'] },
      { id: 'script', kind: 'platform', tool: 'script.fromSource', gate: 'human' },
      { id: 'shots', kind: 'platform', tool: 'shots.plan', gate: 'preRender' },
      { id: 'assets', kind: 'local', op: 'prepare' },
      { id: 'render', kind: 'local', op: 'motion.render', assert: ['mp4', 'ratio=9:16', '首帧非黑'] },
      { id: 'review', kind: 'platform', tool: 'review.run', gate: 'human' },
    ],
  })
  const created = await fetch(BASE + '/api/replicate/jobs', {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie },
    body: JSON.stringify({ roomId: room.id, spec }),
  })
  const createdBody = await created.json()
  const jobId = createdBody?.job?.id || ''
  check('POST /api/replicate/jobs 开出了任务', created.status === 201 && Boolean(jobId), { status: created.status, jobId, code: createdBody?.code })

  // ── 执行器：claim + run（真 ffmpeg 出片）──
  const run = spawn(process.execPath, [path.join(ROOT, 'scripts/visionqa-replicate/cli.mjs'), 'claim', '--wait', '5'], { cwd: WORK_DIR, env: cliEnv })
  let claimOut = ''
  run.stdout.on('data', (c) => { claimOut += String(c) })
  run.stderr.on('data', (c) => { claimOut += String(c) })
  const claimCode = await new Promise((resolve) => run.on('close', resolve))
  const specFile = path.join(WORK_DIR, 'spec-' + jobId + '.json')
  check('执行器 claim 领到了这条任务', claimCode === 0 && fs.existsSync(specFile), { exit: claimCode, tail: claimOut.trim().slice(-160) })

  const worker = spawn(process.execPath, [path.join(ROOT, 'scripts/visionqa-replicate/cli.mjs'), 'run', '--spec', specFile], { cwd: WORK_DIR, env: cliEnv })
  let runOut = ''
  worker.stdout.on('data', (c) => { runOut += String(c) })
  worker.stderr.on('data', (c) => { runOut += String(c) })
  const runCode = await new Promise((resolve) => worker.on('close', resolve))
  check('执行器 run 跑完并交片', runCode === 0, { exit: runCode, tail: runOut.trim().slice(-400) })

  // ── 平台侧结论 ──
  const detail = await fetch(BASE + '/api/replicate/jobs/' + jobId, { headers: { cookie } })
  const detailBody = await detail.json()
  const job = detailBody?.job || null
  check('任务状态变成 done', job?.status === 'done', { status: job?.status, error: job?.error || '' })
  const steps = Array.isArray(job?.steps) ? job.steps : []
  check('前 5 步都是 done、review 仍 pending', steps.filter((s) => s.status === 'done').length >= 5 && (steps.find((s) => s.id === 'review')?.status || 'pending') !== 'done', steps.map((s) => s.id + ':' + s.status))
  const finish = job?.finish || null
  const files = Array.isArray(finish?.files) ? finish.files : []
  const checks = Array.isArray(finish?.checks) ? finish.checks : []
  check(
    'finish 校验通过并留了成片',
    files.length >= 2 && checks.length > 0 && checks.every((c) => c.ok === true),
    finish ? { files, checks: checks.map((c) => c.check + ':' + c.ok) } : null,
  )

  exitCode = results.every((item) => item.ok) ? 0 : 1
} catch (error) {
  console.error('[ERROR] ' + (error?.stack || error))
  exitCode = 1
} finally {
  server.kill()
  await sleep(300)
  if (exitCode !== 0) console.error('--- server log tail ---\n' + serverLog.slice(-1500))
  console.log('--- 结论：' + results.filter((r) => r.ok).length + '/' + results.length + ' 通过 ---')
  process.exit(exitCode)
}
