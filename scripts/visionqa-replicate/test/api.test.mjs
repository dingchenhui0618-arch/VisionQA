import test from 'node:test'
import assert from 'node:assert/strict'
import { ApiError, callTool, claim, finish, getJob, heartbeat, pair, reportStep } from '../api.mjs'
import { parseMultipart, replyJson, startFakeServer } from './support/fake-server.mjs'

// 执行器跟平台的连接只有这 5 个接口（契约 §2）。这一组钉住：
//   请求形状（路径 / 方法 / 头 / body）、multipart 的字段名与字节、错误码怎么带出来。
// 全部打本机假服务器，0 次真实上游调用。

const TOKEN = 'vqc_testtoken01'

test('claim：POST /api/agent/jobs/claim?wait=3 带 Bearer，回 job', async () => {
  const fake = await startFakeServer((call, res) => {
    replyJson(res, 200, {
      ok: true,
      job: { id: 'rj_1', status: 'running', spec: { specVersion: 'replicate-1', jobId: 'rj_1' }, steps: [], calls: {}, spent: 0 },
      idle: false,
      waitedMs: 12,
      leaseMs: 600000,
    })
  })
  try {
    const data = await claim({ server: fake.url, token: TOKEN, waitSec: 3 })
    assert.equal(data.job.id, 'rj_1')
    assert.equal(data.leaseMs, 600000)
    const call = fake.calls[0]
    assert.equal(call.method, 'POST')
    assert.equal(call.url, '/api/agent/jobs/claim?wait=3')
    assert.equal(call.headers.authorization, 'Bearer ' + TOKEN)
    assert.deepEqual(call.json, {})
  } finally {
    await fake.close()
  }
})

test('claim：wait 被夹在 0–25；没任务时 idle=true', async () => {
  const fake = await startFakeServer((call, res) => replyJson(res, 200, { ok: true, job: null, idle: true, waitedMs: 25000, leaseMs: 600000 }))
  try {
    const data = await claim({ server: fake.url, token: TOKEN, waitSec: 999 })
    assert.equal(data.job, null)
    assert.equal(fake.calls[0].url, '/api/agent/jobs/claim?wait=25')
  } finally {
    await fake.close()
  }
})

test('reportStep / heartbeat / getJob / callTool：路径与 body 一个都不错', async () => {
  const fake = await startFakeServer((call, res) => {
    if (call.url.startsWith('/api/agent/tools/')) {
      replyJson(res, 200, { ok: true, tool: 'source.inspect', text: '68 秒', detail: '', cost: 0, spent: 0, budget: 60, calls: 1 })
      return
    }
    replyJson(res, 200, { ok: true, job: { id: 'rj_9', status: 'running', steps: [], spent: 0 } })
  })
  try {
    await reportStep({ server: fake.url, token: TOKEN, jobId: 'rj_9', stepId: 'analyze', status: 'done', facts: { duration: 68 } })
    const stepCall = fake.calls[0]
    assert.equal(stepCall.url, '/api/agent/jobs/rj_9/step')
    assert.deepEqual(stepCall.json, { stepId: 'analyze', status: 'done', facts: { duration: 68 } })

    await reportStep({ server: fake.url, token: TOKEN, jobId: 'rj_9', stepId: 'render', status: 'failed', error: 'render_failed' })
    assert.deepEqual(fake.calls[1].json, { stepId: 'render', status: 'failed', error: 'render_failed' })

    await heartbeat({ server: fake.url, token: TOKEN, jobId: 'rj_9' })
    assert.equal(fake.calls[2].url, '/api/agent/jobs/rj_9/heartbeat')

    const job = await getJob({ server: fake.url, token: TOKEN, jobId: 'rj_9' })
    assert.equal(job.job.id, 'rj_9')
    assert.equal(fake.calls[3].method, 'GET')

    const tool = await callTool({ server: fake.url, token: TOKEN, toolId: 'source.inspect', jobId: 'rj_9', args: { url: 'https://x.test/1' } })
    assert.equal(tool.cost, 0)
    assert.equal(fake.calls[4].url, '/api/agent/tools/source.inspect')
    assert.deepEqual(fake.calls[4].json, { jobId: 'rj_9', args: { url: 'https://x.test/1' } })
  } finally {
    await fake.close()
  }
})

test('finish：multipart 里就是 final.mp4 + manifest.json，字节一模一样', async () => {
  const fake = await startFakeServer((call, res) => {
    replyJson(res, 200, { ok: true, job: { id: 'rj_5', status: 'done', spent: 0 } })
  })
  const finalBytes = Buffer.from('fake-mp4-bytes-0123456789')
  const manifestBytes = Buffer.from(JSON.stringify({ jobId: 'rj_5', renderer: 'preview-montage' }))
  try {
    const result = await finish({ server: fake.url, token: TOKEN, jobId: 'rj_5', files: { 'final.mp4': finalBytes, 'manifest.json': manifestBytes } })
    assert.equal(result.job.status, 'done')
    assert.equal(fake.calls[0].url, '/api/agent/jobs/rj_5/finish')
    assert.match(String(fake.calls[0].headers['content-type']), /^multipart\/form-data; boundary=/)
    const parts = parseMultipart(fake.calls[0])
    assert.deepEqual(parts.map((part) => part.name).sort(), ['final.mp4', 'manifest.json'])
    const finalPart = parts.find((part) => part.name === 'final.mp4')
    const manifestPart = parts.find((part) => part.name === 'manifest.json')
    assert.deepEqual(finalPart.data, finalBytes)
    assert.deepEqual(manifestPart.data, manifestBytes)
    assert.equal(manifestPart.filename, 'manifest.json')
    assert.deepEqual(result.sent.map((item) => item.name).sort(), ['final.mp4', 'manifest.json'])
  } finally {
    await fake.close()
  }
})

test('finish：什么都没带时本地就拒，不发请求', async () => {
  const fake = await startFakeServer((call, res) => replyJson(res, 200, { ok: true }))
  try {
    await assert.rejects(() => finish({ server: fake.url, token: TOKEN, jobId: 'rj_6', files: {} }), (error) => error.code === 'FINISH_EMPTY')
    assert.equal(fake.calls.length, 0)
  } finally {
    await fake.close()
  }
})

test('平台错误码原样带出来：402 BUDGET_EXCEEDED 不会变成一句「请求失败」', async () => {
  const fake = await startFakeServer((call, res) => {
    if (call.url.startsWith('/api/agent/tools/')) {
      replyJson(res, 402, { ok: false, code: 'BUDGET_EXCEEDED', error: '这条复刻的预算不够了', limit: 'credits', budget: 60, spent: 60, cost: 5 })
      return
    }
    replyJson(res, 422, { ok: false, code: 'FINISH_INVALID', error: '成片校验不过', checks: [{ check: 'ratio=9:16', ok: false, got: '16:9' }] })
  })
  try {
    await assert.rejects(
      () => callTool({ server: fake.url, token: TOKEN, toolId: 'media.image', jobId: 'rj_7', args: {} }),
      (error) => error instanceof ApiError && error.status === 402 && error.code === 'BUDGET_EXCEEDED' && error.extra.budget === 60,
    )
    await assert.rejects(
      () => finish({ server: fake.url, token: TOKEN, jobId: 'rj_7', files: { 'final.mp4': Buffer.from('x'), 'manifest.json': Buffer.from('{}') } }),
      (error) => error.status === 422 && error.code === 'FINISH_INVALID' && error.extra.checks[0].check === 'ratio=9:16',
    )
  } finally {
    await fake.close()
  }
})

test('socket 关了就是 NETWORK：不吞错、也不假装成功', async () => {
  const fake = await startFakeServer((call, res) => replyJson(res, 200, { ok: true }))
  const url = fake.url
  await fake.close()
  await assert.rejects(() => getJob({ server: url, token: TOKEN, jobId: 'rj_8' }), (error) => error instanceof ApiError && error.code === 'NETWORK')
})

test('pair：POST /api/agent/pair 的 body 就是 { code, name, provider, reclaim }', async () => {
  const fake = await startFakeServer((call, res) => {
    replyJson(res, 201, {
      ok: true,
      token: 'vqc_pairtoken01',
      tokenId: 'tk_1',
      member: { id: 'mb_1', name: '我的执行器' },
      room: { id: 'rm_1', name: '复刻房间' },
      reclaim: false,
    })
  })
  try {
    const data = await pair({ server: fake.url, code: ' 7KQ2-LMZ9 ', name: '我的执行器' })
    assert.equal(data.token, 'vqc_pairtoken01')
    assert.equal(fake.calls[0].url, '/api/agent/pair')
    assert.deepEqual(fake.calls[0].json, { code: '7KQ2-LMZ9', name: '我的执行器', provider: 'visionqa-replicate', reclaim: false })
  } finally {
    await fake.close()
  }
})
