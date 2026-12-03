// 发布合规评审（r384）单测：规则是数据，判定是纯函数。
import test from 'node:test'
import assert from 'node:assert/strict'
import { checkCompliance, PLATFORM_PROFILES, PLATFORM_REDLINES, VERDICT_META } from '../src/domain/compliance.ts'

const base = {
  platform: 'douyin',
  content: 'video',
  title: '9 秒复刻 · 坚果短片',
  script: '用的是自己的素材，拍了三遍',
  durationSec: 15,
  aspect: '9:16',
  hasAiLabel: true,
  hasOriginalClaim: true,
  coverTextRatio: 10,
}

test('干净的稿子：可发布，0 命中', () => {
  const report = checkCompliance(base)
  assert.equal(report.verdict, 'pass')
  assert.equal(report.findings.length, 0)
  assert.equal(VERDICT_META[report.verdict].label, '可发布')
})

test('平台红线：抖音的「同款 / 平替」直接不可发布，依据写清楚', () => {
  const report = checkCompliance({ ...base, title: '大牌同款平替，全网最低' })
  assert.equal(report.verdict, 'block')
  const hit = report.findings.find((item) => item.id === 'platform-redline')
  assert.ok(hit, '要命中平台红线')
  assert.match(hit.title, /同款|平替|全网最低/)
  assert.match(hit.basis, /抖音/)
})

test('平台差异：同一句话在小红书与 B站结论不同', () => {
  const text = '这个平替真的绝了'
  const xhs = checkCompliance({ ...base, platform: 'xiaohongshu', title: text })
  const bili = checkCompliance({ ...base, platform: 'bilibili', title: text })
  assert.equal(xhs.verdict, 'block', '小红书把「平替 / 绝了」列为限流词')
  assert.equal(PLATFORM_REDLINES.bilibili.words.includes('平替'), false)
  // B站红线不含这两个词 → 只有标题超长之类的 fix，不会是 block
  assert.notEqual(bili.verdict, 'block')
})

test('站外导流：手机号 / 微信 / 链接一律不可发布', () => {
  const phone = checkCompliance({ ...base, script: '想合作打 13800138000' })
  assert.equal(phone.verdict, 'block')
  assert.ok(phone.findings.some((item) => item.id === 'offsite-phone'))
  const wechat = checkCompliance({ ...base, script: '加微信 dx12345 领取' })
  assert.ok(wechat.findings.some((item) => item.id.startsWith('offsite-')))
  const link = checkCompliance({ ...base, script: '详情见 https://example.com/x' })
  assert.equal(link.verdict, 'block')
})

test('AI 标识与时长：缺标识是「需修改」，不给「不可发布」', () => {
  const noLabel = checkCompliance({ ...base, hasAiLabel: false })
  assert.equal(noLabel.verdict, 'fix')
  assert.ok(noLabel.findings.some((item) => item.id === 'ai-label'))
  const tooLong = checkCompliance({ ...base, durationSec: 600 })
  assert.ok(tooLong.findings.some((item) => item.id === 'duration'))
  // 小红书标题上限 20 字：超了就是 fix
  const longTitle = checkCompliance({ ...base, platform: 'xiaohongshu', title: '一'.repeat(30) })
  assert.ok(longTitle.findings.some((item) => item.id === 'title-length'))
})

test('反证：把红线词表清空，同一句话不再命中平台红线', () => {
  const report = checkCompliance({ ...base, title: '平替' })
  assert.equal(report.verdict, 'block')
  const patched = PLATFORM_REDLINES.douyin.words.slice()
  PLATFORM_REDLINES.douyin.words.length = 0
  const after = checkCompliance({ ...base, title: '平替' })
  assert.notEqual(after.verdict, 'block', '红线词清空后不该再判 block')
  PLATFORM_REDLINES.douyin.words.push(...patched)
})

test('每个平台都有档位与红线词，缺一个就是配置漏了', () => {
  for (const [platform, profile] of Object.entries(PLATFORM_PROFILES)) {
    assert.ok(profile.label, platform + ' 缺 label')
    assert.ok(profile.aspects.length >= 2, platform + ' 至少两种比例')
    assert.ok(profile.titleMax > 0)
    assert.ok(PLATFORM_REDLINES[platform].words.length >= 4, platform + ' 红线词太少')
    assert.ok(PLATFORM_REDLINES[platform].why.length > 10, platform + ' 缺依据')
  }
})
