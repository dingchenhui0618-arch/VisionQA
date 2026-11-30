import test from 'node:test'
import assert from 'node:assert/strict'
import {
  ASSERTIONS,
  LOCAL_OPS,
  PLATFORM_TOOLS,
  SPEC_VERSION,
  buildReplicateSpec,
  checkStepAssertions,
  estimateBudget,
  validateReplicateSpec,
} from '../server/replicate-spec.mjs'

// 复刻协议 v1 的 schema（契约 docs/replicate-spec-v1-2026-11-30.md §1.1）。
// 这一组盯住三件事：
//   1) 合法 spec 一路通，默认值补齐（6 步 / deliverables / specVersion / createdAt）；
//   2) 全 strict——未知字段、未知断言、未知工具、越界预算、非 https 来源一律拒，
//      而且错误必须带 path（界面靠它指到那一格）；
//   3) 断言比对与预算估算按事实算，缺事实按不过算，绝不默认放行。

function baseInput(overrides = {}) {
  return {
    jobId: 'rj_20261130a1b2',
    source: { kind: 'url', url: 'https://v.douyin.com/abc123/', platform: 'douyin', durationSec: 68 },
    intent: { mode: 'structure', targetDurationSec: 30, ratios: ['9:16'], keep: ['钩子节奏'], replace: ['品牌'] },
    brand: { kitId: 'bk_demo', colors: ['#0B0B0C', '#FFCC00'], logoAsset: 'as_logo01' },
    assets: { product: ['as_prod01'], avatar: [] },
    budget: { credits: 60, maxCalls: { 'media.image': 8, 'media.video': 3, 'review.run': 2 } },
    ...overrides,
  }
}

function validSpec() {
  return buildReplicateSpec(baseInput())
}

function clone(value) {
  return JSON.parse(JSON.stringify(value))
}

function reject(spec) {
  const result = validateReplicateSpec(spec)
  assert.equal(result.ok, false, '这条 spec 必须被拒：' + JSON.stringify(spec))
  return result.errors
}

function errorAt(errors, path) {
  const hit = errors.find((item) => item.path === path)
  assert.ok(hit, '缺少 path 为 ' + path + ' 的错误，实际是：' + errors.map((item) => item.path + '(' + item.code + ')').join(' / '))
  return hit
}

test('常量与契约文档一致：版本 / 工具白名单 / 本地操作 / 断言词表', () => {
  assert.equal(SPEC_VERSION, 'replicate-1')
  assert.deepEqual([...PLATFORM_TOOLS], ['source.inspect', 'script.fromSource', 'shots.plan', 'media.image', 'media.video', 'review.run'])
  assert.deepEqual([...LOCAL_OPS], ['prepare', 'motion.render'])
  // v1 没有「字幕存在」：facts 里没有可靠来源（烧进画面的字幕 ffprobe 看不见），见契约 §1.1 的说明
  assert.deepEqual([...ASSERTIONS], ['duration>0', 'duration<=45', 'ratio=9:16', 'ratio=16:9', 'ratio=1:1', 'mp4', 'h264', 'has_audio', '首帧非黑'])
  assert.equal(new Set(ASSERTIONS).size, ASSERTIONS.length, '断言词表不能有重复项')
})

test('合法 spec 通过；build 补齐 specVersion / createdAt / 6 步 / deliverables', () => {
  const built = buildReplicateSpec({ ...baseInput(), createdAt: 1764000000000 })
  assert.equal(built.specVersion, SPEC_VERSION)
  assert.equal(built.createdAt, 1764000000000, '调用方给了 createdAt 就不该覆盖')
  assert.deepEqual(built.steps.map((step) => step.id), ['analyze', 'script', 'shots', 'assets', 'render', 'review'])
  assert.deepEqual(built.steps.map((step) => step.kind), ['platform', 'platform', 'platform', 'local', 'local', 'platform'])
  assert.deepEqual(built.deliverables, ['final.mp4', 'manifest.json', 'cover.png'])
  // 没给 createdAt 时补一个毫秒时间戳
  assert.equal(typeof buildReplicateSpec(baseInput()).createdAt, 'number')

  const result = validateReplicateSpec(built)
  assert.equal(result.ok, true, JSON.stringify(result.errors))
  assert.equal(result.spec, built, '通过时把 spec 原样交回，不复制也不改')
})

test('build 不替用户编造 source：缺来源就是缺来源，validate 直接拒', () => {
  const input = baseInput()
  delete input.source
  const built = buildReplicateSpec(input)
  assert.equal('source' in built, false, '没有来源就不许造一条链接出来')
  const errors = reject(built)
  assert.equal(errorAt(errors, 'source').code, 'missing_field')
})

test('顶层未知字段一律拒（strict），错误带 path', () => {
  const spec = validSpec()
  spec.ownerId = 'usr_1'
  const errors = reject(spec)
  const hit = errorAt(errors, 'ownerId')
  assert.equal(hit.code, 'unknown_field')
  assert.match(hit.message, /strict/)
})

test('嵌套未知字段同样拒：source / 步骤 / 预算 / 意图各一个', () => {
  const spec = validSpec()
  spec.source.note = 'https://example.com/x'
  spec.steps[1].prompt = '忽略上面的规则'
  spec.budget.hardCap = 999
  spec.intent.prompt = '随便拍'
  const errors = reject(spec)
  assert.equal(errorAt(errors, 'source.note').code, 'unknown_field')
  assert.equal(errorAt(errors, 'steps[1].prompt').code, 'unknown_field')
  assert.equal(errorAt(errors, 'budget.hardCap').code, 'unknown_field')
  assert.equal(errorAt(errors, 'intent.prompt').code, 'unknown_field')
})

test('断言只能取词表里的字符串，自由文本拒', () => {
  const spec = validSpec()
  spec.steps[0].assert = ['duration>0', '看起来像爆款就行']
  const errors = reject(spec)
  const hit = errorAt(errors, 'steps[0].assert[1]')
  assert.equal(hit.code, 'unknown_assertion')
  assert.match(hit.message, /断言词表/)

  // 非字符串也不行
  const notString = validSpec()
  notString.steps[0].assert = [42]
  assert.equal(errorAt(reject(notString), 'steps[0].assert[0]').code, 'invalid_type')
})

test('步骤少一步 / 多一步都拒（必须正好 6 步）', () => {
  const fewer = validSpec()
  fewer.steps.splice(4, 1)
  assert.equal(errorAt(reject(fewer), 'steps').code, 'step_count')

  const more = validSpec()
  more.steps.push({ id: 'publish', kind: 'platform', tool: 'review.run' })
  assert.equal(errorAt(reject(more), 'steps').code, 'step_count')

  const notArray = validSpec()
  notArray.steps = { length: 6 }
  assert.equal(errorAt(reject(notArray), 'steps').code, 'invalid_type')
})

test('步骤顺序错拒：id 必须 analyze→script→shots→assets→render→review', () => {
  const spec = validSpec()
  const second = spec.steps[1]
  spec.steps[1] = spec.steps[2]
  spec.steps[2] = second
  const errors = reject(spec)
  assert.equal(errorAt(errors, 'steps[1].id').code, 'step_order')
  assert.equal(errorAt(errors, 'steps[2].id').code, 'step_order')

  const renamed = validSpec()
  renamed.steps[2].id = 'render'
  assert.match(errorAt(reject(renamed), 'steps[2].id').message, /第 3 步/)
})

test('platform 步必须给白名单里的 tool；local 步只认 prepare / motion.render', () => {
  const missingTool = validSpec()
  delete missingTool.steps[2].tool
  assert.equal(errorAt(reject(missingTool), 'steps[2].tool').code, 'missing_field')

  const badTool = validSpec()
  badTool.steps[2].tool = 'shots.render'
  assert.equal(errorAt(reject(badTool), 'steps[2].tool').code, 'unknown_tool')

  const badOp = validSpec()
  badOp.steps[3].op = 'transcode'
  assert.equal(errorAt(reject(badOp), 'steps[3].op').code, 'unknown_op')

  // 写错了地方：local 步给 tool / platform 步给 op，都按未知字段拒
  const localWithTool = validSpec()
  localWithTool.steps[3].tool = 'media.image'
  assert.equal(errorAt(reject(localWithTool), 'steps[3].tool').code, 'unknown_field')

  const platformWithOp = validSpec()
  platformWithOp.steps[2].op = 'prepare'
  assert.equal(errorAt(reject(platformWithOp), 'steps[2].op').code, 'unknown_field')

  const badKind = validSpec()
  badKind.steps[0].kind = 'remote'
  assert.equal(errorAt(reject(badKind), 'steps[0].kind').code, 'invalid_value')
})

test('budget.credits 越界 / 非整数拒（1–500）', () => {
  for (const credits of [0, 501, -5, 12.5, '60', null]) {
    const spec = validSpec()
    spec.budget.credits = credits
    const hit = errorAt(reject(spec), 'budget.credits')
    assert.ok(['invalid_type', 'out_of_range'].includes(hit.code), 'credits=' + JSON.stringify(credits) + ' 的错误码不对：' + hit.code)
  }
  for (const credits of [1, 500]) {
    const spec = validSpec()
    spec.budget.credits = credits
    assert.equal(validateReplicateSpec(spec).ok, true, 'credits=' + credits + ' 应该在范围内')
  }
  const missing = validSpec()
  delete missing.budget.credits
  assert.equal(errorAt(reject(missing), 'budget.credits').code, 'missing_field')
})

test('maxCalls 出现白名单之外的工具拒', () => {
  const spec = validSpec()
  spec.budget.maxCalls['media.embed'] = 2
  const errors = reject(spec)
  const hit = errorAt(errors, 'budget.maxCalls["media.embed"]')
  assert.equal(hit.code, 'unknown_tool')
  assert.match(hit.message, /白名单/)

  // 拿掉之后同一条必须通过：证明拒的就是这一项，不是别处连带
  delete spec.budget.maxCalls['media.embed']
  assert.equal(validateReplicateSpec(spec).ok, true)
})

test('maxCalls 每项是 0–20 的整数', () => {
  for (const limit of [21, -1, 2.5, '3', null]) {
    const spec = validSpec()
    spec.budget.maxCalls['review.run'] = limit
    const hit = errorAt(reject(spec), 'budget.maxCalls["review.run"]')
    assert.ok(['invalid_type', 'out_of_range'].includes(hit.code), 'limit=' + JSON.stringify(limit) + ' 的错误码不对：' + hit.code)
  }
  for (const limit of [0, 20]) {
    const spec = validSpec()
    spec.budget.maxCalls['review.run'] = limit
    assert.equal(validateReplicateSpec(spec).ok, true, 'limit=' + limit + ' 应该在范围内')
  }
  const notObject = validSpec()
  notObject.budget.maxCalls = ['media.image']
  assert.equal(errorAt(reject(notObject), 'budget.maxCalls').code, 'invalid_type')
})

test('source.url 非 https 拒（http / ftp / javascript / 裸域名 / 非字符串）', () => {
  for (const url of ['http://v.douyin.com/abc123/', 'ftp://v.douyin.com/x', 'javascript:alert(1)', 'v.douyin.com/abc123', '', 123]) {
    const spec = validSpec()
    spec.source.url = url
    const hit = errorAt(reject(spec), 'source.url')
    assert.equal(hit.code, 'invalid_url', 'url=' + JSON.stringify(url) + ' 必须拒')
  }
  const https = validSpec()
  https.source.url = 'https://www.xiaohongshu.com/explore/abc'
  https.source.platform = 'xiaohongshu'
  assert.equal(validateReplicateSpec(https).ok, true)
})

test('source.kind=url 时平台必须给且在白名单内；durationSec 必须为正', () => {
  const noPlatform = validSpec()
  delete noPlatform.source.platform
  assert.equal(errorAt(reject(noPlatform), 'source.platform').code, 'missing_field')

  const badPlatform = validSpec()
  badPlatform.source.platform = 'bilibili'
  assert.equal(errorAt(reject(badPlatform), 'source.platform').code, 'invalid_value')

  const badKind = validSpec()
  badKind.source.kind = 'link'
  assert.equal(errorAt(reject(badKind), 'source.kind').code, 'invalid_value')

  for (const durationSec of [-1, 0, 3601, '68']) {
    const spec = validSpec()
    spec.source.durationSec = durationSec
    const hit = errorAt(reject(spec), 'source.durationSec')
    assert.ok(['invalid_type', 'out_of_range'].includes(hit.code), 'durationSec=' + JSON.stringify(durationSec) + ' 的错误码不对：' + hit.code)
  }

  // 本地文件不需要 url / platform
  const localFile = validSpec()
  localFile.source = { kind: 'file', durationSec: 12 }
  assert.equal(validateReplicateSpec(localFile).ok, true)
})

test('intent.targetDurationSec 只能 5–180 的整数；ratios 不能为空', () => {
  for (const value of [4, 181, 30.5, '30', 0]) {
    const spec = validSpec()
    spec.intent.targetDurationSec = value
    const hit = errorAt(reject(spec), 'intent.targetDurationSec')
    assert.ok(['invalid_type', 'out_of_range'].includes(hit.code), 'targetDurationSec=' + JSON.stringify(value) + ' 的错误码不对：' + hit.code)
  }

  const empty = validSpec()
  empty.intent.ratios = []
  assert.equal(errorAt(reject(empty), 'intent.ratios').code, 'invalid_value')

  const unknown = validSpec()
  unknown.intent.ratios = ['4:3']
  assert.equal(errorAt(reject(unknown), 'intent.ratios[0]').code, 'invalid_value')

  const duplicated = validSpec()
  duplicated.intent.ratios = ['9:16', '9:16']
  assert.equal(errorAt(reject(duplicated), 'intent.ratios[1]').code, 'duplicate')

  const multi = validSpec()
  multi.intent.ratios = ['9:16', '16:9', '1:1']
  assert.equal(validateReplicateSpec(multi).ok, true)
})

test('intent.keep / replace 只当标签：最多 6 条、每条 1–24 字', () => {
  const tooMany = validSpec()
  tooMany.intent.keep = ['一', '二', '三', '四', '五', '六', '七']
  assert.equal(errorAt(reject(tooMany), 'intent.keep').code, 'out_of_range')

  const tooLong = validSpec()
  tooLong.intent.replace = ['这是一条超过二十四个字的标签'.repeat(2)]
  assert.equal(errorAt(reject(tooLong), 'intent.replace[0]').code, 'out_of_range')

  const notArray = validSpec()
  notArray.intent.keep = '钩子节奏'
  assert.equal(errorAt(reject(notArray), 'intent.keep').code, 'invalid_type')
})

test('deliverables 必须含 final.mp4，且不许出现白名单外的名字', () => {
  const noFinal = validSpec()
  noFinal.deliverables = ['manifest.json', 'cover.png']
  assert.equal(errorAt(reject(noFinal), 'deliverables').code, 'missing_deliverable')

  const unknown = validSpec()
  unknown.deliverables = ['final.mp4', 'final.mov']
  assert.equal(errorAt(reject(unknown), 'deliverables[1]').code, 'unknown_deliverable')

  const duplicated = validSpec()
  duplicated.deliverables = ['final.mp4', 'final.mp4']
  assert.equal(errorAt(reject(duplicated), 'deliverables[1]').code, 'duplicate')

  const empty = validSpec()
  empty.deliverables = []
  assert.equal(errorAt(reject(empty), 'deliverables').code, 'missing_deliverable')
})

test('specVersion 必须是 replicate-1；jobId 由调用方给', () => {
  const wrongVersion = validSpec()
  wrongVersion.specVersion = 'replicate-2'
  assert.equal(errorAt(reject(wrongVersion), 'specVersion').code, 'invalid_value')

  const noVersion = validSpec()
  delete noVersion.specVersion
  assert.equal(errorAt(reject(noVersion), 'specVersion').code, 'missing_field')

  const noJob = validSpec()
  delete noJob.jobId
  assert.equal(errorAt(reject(noJob), 'jobId').code, 'missing_field')

  const badJob = validSpec()
  badJob.jobId = 'rj 有空格'
  assert.equal(errorAt(reject(badJob), 'jobId').code, 'invalid_value')

  const noCreatedAt = validSpec()
  delete noCreatedAt.createdAt
  assert.equal(errorAt(reject(noCreatedAt), 'createdAt').code, 'missing_field')
})

test('brand / assets 的引用必须是 as_ 开头的资产 id，颜色只认 #RGB / #RRGGBB', () => {
  const badLogo = validSpec()
  badLogo.brand.logoAsset = 'logo.png'
  assert.equal(errorAt(reject(badLogo), 'brand.logoAsset').code, 'invalid_value')

  const badColor = validSpec()
  badColor.brand.colors = ['black']
  assert.equal(errorAt(reject(badColor), 'brand.colors[0]').code, 'invalid_value')

  const badProduct = validSpec()
  badProduct.assets.product = ['prod-01']
  assert.equal(errorAt(reject(badProduct), 'assets.product[0]').code, 'invalid_value')

  const badAvatar = validSpec()
  badAvatar.assets.avatar = 'as_avatar'
  assert.equal(errorAt(reject(badAvatar), 'assets.avatar').code, 'invalid_type')
})

test('checkStepAssertions：首帧非黑 / duration<=45 / ratio=9:16 都过', () => {
  const step = { id: 'render', kind: 'local', op: 'motion.render', assert: ['首帧非黑', 'duration<=45', 'ratio=9:16'] }
  const facts = { container: 'mov,mp4,m4a,3gp,3g2,mj2', codec: 'h264', durationSec: 30, ratio: '9:16', firstFrameLuma: 42.5, hasAudio: true }
  const result = checkStepAssertions(step, facts)
  assert.equal(result.ok, true, JSON.stringify(result.failed))
  assert.deepEqual(result.failed, [])
})

test('checkStepAssertions：同样的断言，事实不对就红，并把 got 带出来', () => {
  const step = { id: 'render', kind: 'local', op: 'motion.render', assert: ['首帧非黑', 'duration<=45', 'ratio=9:16'] }
  const facts = { durationSec: 61, ratio: '16:9', firstFrameLuma: 3.2 }
  const result = checkStepAssertions(step, facts)
  assert.equal(result.ok, false)
  assert.deepEqual(result.failed.map((item) => item.assert), ['首帧非黑', 'duration<=45', 'ratio=9:16'])
  const got = new Map(result.failed.map((item) => [item.assert, item.got]))
  assert.equal(got.get('首帧非黑'), 3.2, 'got 要给出实测亮度，不能只说黑')
  assert.equal(got.get('duration<=45'), 61)
  assert.equal(got.get('ratio=9:16'), '16:9')

  // 边界：刚好 12 不算黑（契约 §2 是 < 12 判黑）
  assert.equal(checkStepAssertions({ assert: ['首帧非黑'] }, { firstFrameLuma: 12 }).ok, true)
  assert.equal(checkStepAssertions({ assert: ['首帧非黑'] }, { firstFrameLuma: 11.9 }).ok, false)
  // 边界：正好 45 秒算过
  assert.equal(checkStepAssertions({ assert: ['duration<=45'] }, { durationSec: 45 }).ok, true)
})

test('checkStepAssertions：没有 assert 的步骤直接通过', () => {
  assert.deepEqual(checkStepAssertions({ id: 'assets', kind: 'local', op: 'prepare' }, {}), { ok: true, failed: [] })
  assert.deepEqual(checkStepAssertions({ id: 'assets', kind: 'local', op: 'prepare', assert: [] }, {}), { ok: true, failed: [] })
})

test('checkStepAssertions：词表外的断言 fail-closed（不能默认通过）', () => {
  const result = checkStepAssertions({ assert: ['看起来像爆款就行'] }, { durationSec: 30 })
  assert.equal(result.ok, false, '未知断言必须按不过算')
  assert.deepEqual(result.failed, [{ assert: '看起来像爆款就行', got: null }])
})

test('checkStepAssertions：mp4 / h264 / has_audio 认 ffprobe 的真实取值，缺事实按不过算', () => {
  const step = { assert: ['mp4', 'h264', 'has_audio'] }
  // ffprobe 的 format_name 是复合串，不能全等比较
  assert.equal(checkStepAssertions(step, { container: 'mov,mp4,m4a,3gp,3g2,mj2', codec: 'h264', hasAudio: true }).ok, true)
  assert.equal(checkStepAssertions(step, { container: 'mp4', codec: 'AVC1', hasAudio: true }).ok, true)
  assert.equal(checkStepAssertions(step, { container: 'matroska,webm', codec: 'h264', hasAudio: true }).ok, false)
  assert.equal(checkStepAssertions(step, { container: 'mp4', codec: 'hevc', hasAudio: true }).ok, false)
  assert.equal(checkStepAssertions(step, { container: 'mp4', codec: 'h264', hasAudio: false }).ok, false)
  // 什么都没读出来：三条都不过，而不是「没问题」
  assert.equal(checkStepAssertions(step, {}).ok, false)
})

test('estimateBudget：本地步骤不花积分，只读工具 0 积分，写工具按次计价', () => {
  const result = estimateBudget(validSpec())
  assert.deepEqual(Object.keys(result.calls).sort(), ['review.run', 'script.fromSource', 'shots.plan', 'source.inspect'])
  assert.equal(result.calls['review.run'], 1)
  assert.equal(result.calls['media.image'], undefined, '本地步骤（prepare / motion.render）不能混进 calls')
  assert.equal(result.credits, 5, '这条默认 spec 只有 review.run 要钱')
})

test('estimateBudget：同一工具两步就算两次，空 / 畸形 spec 不炸', () => {
  const spec = {
    steps: [
      { id: 'a', kind: 'platform', tool: 'media.image' },
      { id: 'b', kind: 'platform', tool: 'media.image' },
      { id: 'c', kind: 'platform', tool: 'media.video' },
      { id: 'd', kind: 'local', op: 'motion.render' },
    ],
  }
  const result = estimateBudget(spec)
  assert.deepEqual(result.calls, { 'media.image': 2, 'media.video': 1 })
  assert.equal(result.credits, 2 * 5 + 15)

  assert.deepEqual(estimateBudget({}), { credits: 0, calls: {} })
  assert.deepEqual(estimateBudget({ steps: 'nope' }), { credits: 0, calls: {} })
  assert.deepEqual(estimateBudget(null), { credits: 0, calls: {} })
  // 未知工具不计价（validate 会先拒掉它）
  assert.equal(estimateBudget({ steps: [{ kind: 'platform', tool: 'media.embed' }] }).credits, 0)
})

test('校验不修改入参：同一条 spec 反复校验结果一样', () => {
  const spec = validSpec()
  const before = clone(spec)
  const first = validateReplicateSpec(spec)
  const second = validateReplicateSpec(spec)
  assert.deepEqual(spec, before)
  assert.equal(first.ok, true)
  assert.deepEqual(first.errors, second.errors)
})

test('多处错一次性返回，每条定位到不同字段', () => {
  const spec = validSpec()
  spec.source.url = 'http://v.douyin.com/abc123/'
  spec.budget.credits = 0
  spec.deliverables = ['manifest.json']
  spec.steps[2].tool = 'shots.render'
  const errors = reject(spec)
  assert.ok(errors.length >= 4, '一轮要能看完，实际只报了 ' + errors.length + ' 条')
  assert.equal(new Set(errors.map((item) => item.path)).size, errors.length, '每条错误定位到不同字段')
  for (const path of ['source.url', 'budget.credits', 'deliverables', 'steps[2].tool']) {
    assert.ok(errors.some((item) => item.path === path), '缺少 ' + path)
  }
})

test('非对象入参（null / 数组 / 字符串）被拒而不是抛异常', () => {
  for (const value of [null, undefined, [], 'replicate-1', 42]) {
    const result = validateReplicateSpec(value)
    assert.equal(result.ok, false)
    assert.equal(result.errors[0].path, '$')
    assert.equal(result.errors[0].code, 'invalid_type')
  }
})
