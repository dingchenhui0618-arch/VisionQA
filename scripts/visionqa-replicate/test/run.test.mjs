import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { executeJob } from '../cli.mjs'
import { manifestBytes } from '../manifest.mjs'
import { parseMultipart, replyJson, startFakeServer } from './support/fake-server.mjs'

// 端到端：一条 spec 从「领到手」到「交片」到底做了什么。
// 假服务器只在本机，平台工具按 v1 的真实状态回 403（TOOL_UNKNOWN），
// 这样能同时验到三件事：工具没开时本地跳过、render 出真成片、finish 的 multipart 是合法的。

const TOKEN = 'vqc_e2etoken01'
const imagesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vq-run-'))

function jobState(steps) {
  return {
    ok: true,
    job: {
      id: 'rj_e2e',
      status: 'running',
      attempts: 1,
      spent: 0,
      steps,
      calls: {},
      spec: { specVersion: 'replicate-1', jobId: 'rj_e2e' },
    },
  }
}

function freshSteps() {
  return [
    { id: 'analyze', kind: 'platform', status: 'pending' },
    { id: 'script', kind: 'platform', status: 'pending' },
    { id: 'shots', kind: 'platform', status: 'pending' },
    { id: 'assets', kind: 'local', status: 'pending' },
    { id: 'render', kind: 'local', status: 'pending' },
    { id: 'review', kind: 'platform', status: 'pending' },
  ]
}

function makeSpec() {
  return {
    specVersion: 'replicate-1',
    jobId: 'rj_e2e',
    createdAt: Date.now(),
    source: { kind: 'url', url: 'https://v.douyin.com/x/', platform: 'douyin', durationSec: 68 },
    intent: { mode: 'structure', targetDurationSec: 30, ratios: ['9:16'] },
    budget: { credits: 60, maxCalls: { 'media.image': 8 } },
    steps: [
      { id: 'analyze', kind: 'platform', tool: 'source.inspect', assert: ['duration>0'] },
      { id: 'script', kind: 'platform', tool: 'script.fromSource' },
      { id: 'shots', kind: 'platform', tool: 'shots.plan' },
      { id: 'assets', kind: 'local', op: 'prepare' },
      { id: 'render', kind: 'local', op: 'motion.render', assert: ['mp4', 'ratio=9:16', 'duration<=45', '首帧非黑'] },
      { id: 'review', kind: 'platform', tool: 'review.run' },
    ],
    deliverables: ['final.mp4', 'manifest.json'],
  }
}

function sink() {
  const lines = []
  return { lines, out: { write: (text) => lines.push(String(text)) } }
}

test('run 全链路：平台工具 403 → 本地跳过并标注；render 出真片；finish 交 final.mp4 + manifest.json', async () => {
  const fake = await startFakeServer((call, res) => {
    if (call.method === 'GET') {
      replyJson(res, 200, jobState(freshSteps()))
      return
    }
    if (call.url.endsWith('/step')) {
      const body = call.json || {}
      replyJson(res, 200, jobState(freshSteps().map((step) => (step.id === body.stepId ? { ...step, status: body.status } : step))))
      return
    }
    if (call.url.endsWith('/heartbeat')) {
      replyJson(res, 200, jobState(freshSteps()))
      return
    }
    if (call.url.startsWith('/api/agent/tools/')) {
      replyJson(res, 403, { ok: false, code: 'TOOL_UNKNOWN', error: '没有这个平台工具：source.inspect' })
      return
    }
    if (call.url.endsWith('/finish')) {
      const parts = parseMultipart(call)
      const final = parts.find((part) => part.name === 'final.mp4')
      const manifest = parts.find((part) => part.name === 'manifest.json')
      replyJson(res, 200, {
        ok: true,
        job: { id: 'rj_e2e', status: 'done', spent: 0, finish: { checks: [{ check: 'container', ok: true, got: 'mov,mp4,m4a' }] } },
        received: {
          finalBytes: final ? final.data.length : 0,
          manifest: manifest ? JSON.parse(manifest.data.toString('utf8')) : null,
        },
      })
      return
    }
    replyJson(res, 404, { ok: false, code: 'TEST_NOT_FOUND', error: call.url })
  })

  const outDir = path.join(imagesDir, 'job-e2e')
  const io = sink()
  try {
    const result = await executeJob({
      server: fake.url,
      token: { token: TOKEN, server: fake.url, roomId: 'rm_1', memberId: 'mb_1', name: '测试执行器' },
      spec: makeSpec(),
      jobId: 'rj_e2e',
      options: { images: [], imagesSource: 'none', duration: 3, outDir, keep: true },
      io: { out: io.out, env: process.env },
    })
    assert.equal(result.ok, true, '全链路应该成功：' + io.lines.join(' / '))

    // 成片是真的：文件在、容器 mp4、有 manifest
    const finalPath = path.join(outDir, 'final.mp4')
    assert.equal(fs.existsSync(finalPath), true)
    assert.ok(fs.statSync(finalPath).size > 2048)
    const manifestFile = fs.readFileSync(path.join(outDir, 'manifest.json'), 'utf8')
    const manifest = JSON.parse(manifestFile)
    assert.equal(manifest.jobId, 'rj_e2e')
    assert.equal(manifest.renderer, 'preview-montage')
    assert.equal(manifest.engine, 'none')
    assert.equal(manifest.render.ratio, '9:16')
    assert.ok(manifest.render.firstFrameLuma >= 12)
    assert.ok(manifest.steps.find((step) => step.id === 'render').ms > 0, 'render 的耗时要记下来')
    assert.equal(manifest.steps.find((step) => step.id === 'review').status, 'skipped', 'review 是交付后的人审，不该跑')
    assert.equal(manifest.tools.find((tool) => tool.id === 'source.inspect').skipped, 1, '工具没开要如实记成 skipped')

    // 上报：前 5 步都必须 done，review 不许上报
    const stepCalls = fake.calls.filter((call) => call.url.endsWith('/step')).map((call) => call.json)
    const doneIds = stepCalls.filter((body) => body.status === 'done').map((body) => body.stepId)
    assert.deepEqual(doneIds.sort(), ['analyze', 'assets', 'render', 'script', 'shots'])
    assert.equal(stepCalls.some((body) => body.stepId === 'review'), false)
    const analyzeDone = stepCalls.find((body) => body.stepId === 'analyze' && body.status === 'done')
    assert.equal(analyzeDone.facts.duration, 68, 'analyze 的 facts 来自 spec.source.durationSec')

    // 平台工具调用形状：jobId + args
    const toolCalls = fake.calls.filter((call) => call.url.startsWith('/api/agent/tools/'))
    assert.equal(toolCalls.length, 3)
    assert.equal(toolCalls[0].json.jobId, 'rj_e2e')
    assert.equal(toolCalls[0].json.args.url, 'https://v.douyin.com/x/')

    // 交片：final.mp4 与 manifest.json 都在，且 manifest 可解析
    const finishCall = fake.calls.find((call) => call.url.endsWith('/finish'))
    assert.ok(finishCall, '必须调 finish')
    const parts = parseMultipart(finishCall)
    assert.deepEqual(parts.map((part) => part.name).sort(), ['final.mp4', 'manifest.json'])
    const sentFinal = parts.find((part) => part.name === 'final.mp4')
    assert.deepEqual(sentFinal.data, fs.readFileSync(finalPath), '交上去的字节就是本机成片')
    const sentManifest = JSON.parse(parts.find((part) => part.name === 'manifest.json').data.toString('utf8'))
    assert.deepEqual(Object.keys(sentManifest).sort(), Object.keys(manifest).sort())
    assert.equal(manifestBytes(sentManifest).length > 0, true)
  } finally {
    await fake.close()
  }
})

test('run：服务端说断言没过（409 ASSERT_FAILED）就停，绝不交片', async () => {
  const fake = await startFakeServer((call, res) => {
    if (call.method === 'GET') {
      replyJson(res, 200, jobState(freshSteps()))
      return
    }
    if (call.url.endsWith('/step')) {
      const body = call.json || {}
      if (body.stepId === 'render' && body.status === 'done') {
        replyJson(res, 409, { ok: false, code: 'ASSERT_FAILED', error: '这一步的断言没过：首帧非黑', stepId: 'render', failed: [{ assert: '首帧非黑', got: 2.1 }] })
        return
      }
      replyJson(res, 200, jobState(freshSteps().map((step) => (step.id === body.stepId ? { ...step, status: body.status } : step))))
      return
    }
    if (call.url.endsWith('/heartbeat')) {
      replyJson(res, 200, jobState(freshSteps()))
      return
    }
    if (call.url.startsWith('/api/agent/tools/')) {
      replyJson(res, 403, { ok: false, code: 'TOOL_DISABLED', error: '这个工具还没开' })
      return
    }
    replyJson(res, 500, { ok: false, code: 'UNEXPECTED', error: call.url })
  })

  const outDir = path.join(imagesDir, 'job-assert')
  const io = sink()
  try {
    const result = await executeJob({
      server: fake.url,
      token: { token: TOKEN, server: fake.url },
      spec: makeSpec(),
      jobId: 'rj_e2e',
      options: { images: [], duration: 3, outDir, keep: true },
      io: { out: io.out, env: process.env },
    })
    assert.equal(result.ok, false)
    assert.equal(result.reason, 'assert_failed')
    assert.equal(fake.calls.some((call) => call.url.endsWith('/finish')), false, '断言没过还交片，等于把没验过的片子推给平台')
  } finally {
    await fake.close()
  }
})
