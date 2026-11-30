import test from 'node:test'
import assert from 'node:assert/strict'
import {
  ASSERTIONS,
  SpecError,
  assertRunnableSpec,
  buildManifest,
  checkAssertions,
  manifestBytes,
  summarizeTools,
} from '../manifest.mjs'

// manifest 是交片时的账本：逐步耗时、工具调用与积分、facts、renderer/engine、本机环境。
// 断言比对与「这条 spec 能不能跑」也在这里——两个都必须是 fail-closed。

function spec(overrides = {}) {
  return {
    specVersion: 'replicate-1',
    jobId: 'rj_manifest1',
    createdAt: 1764000000000,
    source: { kind: 'url', url: 'https://v.douyin.com/x/', platform: 'douyin', durationSec: 68 },
    intent: { mode: 'structure', targetDurationSec: 30, ratios: ['9:16'], keep: ['钩子节奏'], replace: ['品牌'] },
    budget: { credits: 60, maxCalls: { 'media.image': 8 } },
    steps: [
      { id: 'analyze', kind: 'platform', tool: 'source.inspect', assert: ['duration>0'] },
      { id: 'script', kind: 'platform', tool: 'script.fromSource', gate: 'human' },
      { id: 'shots', kind: 'platform', tool: 'shots.plan', gate: 'preRender' },
      { id: 'assets', kind: 'local', op: 'prepare' },
      { id: 'render', kind: 'local', op: 'motion.render', assert: ['mp4', 'ratio=9:16', 'duration<=45', '首帧非黑'] },
      { id: 'review', kind: 'platform', tool: 'review.run', gate: 'human' },
    ],
    deliverables: ['final.mp4', 'manifest.json', 'cover.png'],
    ...overrides,
  }
}

test('断言词表与契约一致：9 条，没有「字幕存在」', () => {
  assert.deepEqual([...ASSERTIONS], ['duration>0', 'duration<=45', 'ratio=9:16', 'ratio=16:9', 'ratio=1:1', 'mp4', 'h264', 'has_audio', '首帧非黑'])
  assert.equal(ASSERTIONS.includes('字幕存在'), false, 'v1 没有字幕断言：facts 里没有可靠来源')
})

test('checkAssertions：全部通过 / 逐条红 / 缺事实按不过算', () => {
  const step = { id: 'render', assert: ['mp4', 'h264', 'ratio=9:16', 'duration<=45', '首帧非黑', 'has_audio', 'duration>0'] }
  const good = { container: 'mov,mp4,m4a,3gp,3g2,mj2', codec: 'h264', durationSec: 30, width: 720, height: 1280, ratio: '9:16', firstFrameLuma: 42.5, hasAudio: true }
  assert.deepEqual(checkAssertions(step, good), { ok: true, failed: [] })

  const bad = checkAssertions(step, { container: 'matroska,webm', codec: 'hevc', durationSec: 61, width: 1280, height: 720, ratio: '16:9', firstFrameLuma: 3, hasAudio: false })
  assert.equal(bad.ok, false)
  assert.deepEqual(bad.failed.map((item) => item.assert).sort(), ['duration<=45', 'h264', 'has_audio', 'mp4', 'ratio=9:16', '首帧非黑'].sort())
  const luma = bad.failed.find((item) => item.assert === '首帧非黑')
  assert.equal(luma.got, 3, 'got 要带实测值，不能只说「黑」')

  const missing = checkAssertions({ assert: ['duration>0', 'mp4', 'h264', 'has_audio', '首帧非黑'] }, {})
  assert.equal(missing.ok, false, '缺事实必须是不过，不是默认通过')
  assert.equal(missing.failed.length, 5)
  assert.equal(missing.failed[0].got, null)
})

test('checkAssertions：服务端那套字段名（duration / videoCodec / format）也认', () => {
  const check = checkAssertions({ assert: ['duration>0', 'mp4', 'h264'] }, { duration: 12, format: 'mov,mp4,m4a', videoCodec: 'h264' })
  assert.equal(check.ok, true)
})

test('assertRunnableSpec：合法 spec 通过', () => {
  assert.equal(assertRunnableSpec(spec()).jobId, 'rj_manifest1')
})

test('assertRunnableSpec：版本 / 步序 / 未知断言 / 缺成片 都拒，且带 path', () => {
  assert.throws(() => assertRunnableSpec(null), (error) => error instanceof SpecError && error.code === 'SPEC_NOT_OBJECT')
  assert.throws(() => assertRunnableSpec(spec({ specVersion: 'replicate-2' })), (error) => error.code === 'SPEC_VERSION' && error.path === 'specVersion')
  assert.throws(() => assertRunnableSpec(spec({ jobId: '' })), (error) => error.code === 'SPEC_JOB_ID')
  assert.throws(() => assertRunnableSpec(spec({ deliverables: ['manifest.json'] })), (error) => error.code === 'SPEC_DELIVERABLE')

  const swapped = spec()
  const second = swapped.steps[1]
  swapped.steps[1] = swapped.steps[2]
  swapped.steps[2] = second
  assert.throws(() => assertRunnableSpec(swapped), (error) => error.code === 'SPEC_STEP_ORDER' && error.path === 'steps[1].id')

  const badAssert = spec()
  badAssert.steps[0].assert = ['看起来像爆款']
  assert.throws(() => assertRunnableSpec(badAssert), (error) => error.code === 'SPEC_STEP_ASSERT' && error.path === 'steps[0].assert[0]')

  const missingTool = spec()
  delete missingTool.steps[2].tool
  assert.throws(() => assertRunnableSpec(missingTool), (error) => error.code === 'SPEC_STEP_TOOL')

  const fiveSteps = spec()
  fiveSteps.steps.pop()
  assert.throws(() => assertRunnableSpec(fiveSteps), (error) => error.code === 'SPEC_STEPS')
})

test('buildManifest：账本该有的字段一个不少，renderer/engine 不冒充', () => {
  const steps = [
    { id: 'analyze', kind: 'platform', status: 'done', ms: 12, tool: 'source.inspect', facts: { duration: 68 }, toolCall: { id: 'source.inspect', called: false, skipped: true, code: 'TOOL_UNKNOWN' } },
    { id: 'render', kind: 'local', status: 'done', ms: 5200, op: 'motion.render', facts: { container: 'mov,mp4,m4a', durationSec: 15 }, toolCall: null },
    { id: 'review', kind: 'platform', status: 'skipped', ms: 0, tool: 'review.run', toolCall: { called: false, skipped: true, code: 'POST_DELIVERY_REVIEW' } },
  ]
  const manifest = buildManifest({
    jobId: 'rj_manifest1',
    spec: spec(),
    runner: { name: 'visionqa-replicate', version: '1.0.0' },
    startedAt: 1000,
    finishedAt: 7400,
    steps,
    render: {
      mode: 'preview-montage',
      durationSec: 15,
      width: 720,
      height: 1280,
      ratio: '9:16',
      fps: 30,
      images: 2,
      imagesSource: 'shots-dir',
      titleDrawn: false,
      audio: 'silent',
      bytes: 2048000,
      sha256: 'a'.repeat(64),
      firstFrameLuma: 42.5,
      facts: { container: 'mov,mp4,m4a', durationSec: 15, ratio: '9:16' },
    },
    credits: { spent: 0, budget: 60 },
    env: {
      node: 'v22.12.0',
      platform: 'win32',
      arch: 'x64',
      ffmpeg: { version: 'ffmpeg version 6.1.1', source: 'static' },
      ffprobe: { version: 'ffprobe version 4.0.2', source: 'static' },
    },
    notes: ['v1 只出预览成片'],
  })
  assert.equal(manifest.manifestVersion, 'replicate-1')
  assert.equal(manifest.jobId, 'rj_manifest1')
  assert.equal(manifest.renderer, 'preview-montage')
  assert.equal(manifest.engine, 'none')
  assert.equal(manifest.render.renderer, 'preview-montage')
  assert.equal(manifest.render.engine, 'none')
  assert.equal(manifest.elapsedMs, 6400)
  assert.equal(manifest.steps.length, 3)
  assert.equal(manifest.steps[1].ms, 5200, '逐步耗时要记下来')
  assert.equal(manifest.tools.find((item) => item.id === 'source.inspect').skipped, 1)
  assert.equal(manifest.credits.budget, 60)
  assert.equal(manifest.env.node, 'v22.12.0')
  assert.equal(manifest.env.ffmpeg.source, 'static')
  assert.equal(manifest.render.firstFrameLuma, 42.5)
  assert.ok(manifest.notes.length >= 1)
  // 不含本机路径：版本号可以交出去，用户的主目录不行
  assert.equal(JSON.stringify(manifest).includes('C:\\\\'), false)
  const bytes = manifestBytes(manifest)
  assert.ok(bytes.length > 200)
  assert.equal(JSON.parse(bytes.toString('utf8')).jobId, 'rj_manifest1')
})

test('buildManifest：没有 render 时也说得清（不编一个假的 renderer 出来）', () => {
  const manifest = buildManifest({ jobId: 'rj_x', spec: spec(), steps: [], render: null, env: {} })
  assert.equal(manifest.render, null)
  assert.equal(manifest.facts, null)
  assert.equal(manifest.renderer, 'preview-montage')
  assert.equal(manifest.engine, 'none')
  assert.equal(manifest.elapsedMs, 0)
})

test('summarizeTools：调用次数与积分按工具聚合', () => {
  const tools = summarizeTools([
    { id: 'analyze', tool: 'media.image', toolCall: { id: 'media.image', called: true, cost: 5 } },
    { id: 'script', tool: 'media.image', toolCall: { id: 'media.image', called: true, cost: 5 } },
    { id: 'shots', tool: 'review.run', toolCall: { id: 'review.run', called: false, skipped: true } },
    { id: 'render', op: 'motion.render' },
  ])
  const image = tools.find((item) => item.id === 'media.image')
  assert.equal(image.calls, 2)
  assert.equal(image.credits, 10)
  assert.equal(tools.find((item) => item.id === 'review.run').skipped, 1)
  assert.equal(tools.some((item) => item.id === 'motion.render'), false, '本地步骤不该出现在工具账上')
})
