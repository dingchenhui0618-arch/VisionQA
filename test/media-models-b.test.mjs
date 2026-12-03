// r388：三个 GPT-Image 展开成可选模型（用户选 B）——自动档兜底、固定档不偷换。
import test from 'node:test'
import assert from 'node:assert/strict'
import { listMediaModels, chainFor, defaultModelFor, findModel, DISPLAY_CHAINS, IMAGE_DISPLAYS } from '../server/media-models.mjs'

test('图片下拉一共四项：自动 + 2.6 + 2.5 + 2', () => {
  const image = listMediaModels().image
  assert.equal(image.length, 4)
  assert.deepEqual(image.map((item) => item.id), IMAGE_DISPLAYS)
  assert.equal(image[0].id, 'visionqa-image')
})

test('自动档是三条通道兜底，固定档只有它自己', () => {
  assert.deepEqual(DISPLAY_CHAINS['visionqa-image'], ['gpt-image-2.6', 'gpt-image-2.5', 'gpt-image-2'])
  for (const display of ['gpt-image-2.6', 'gpt-image-2.5', 'gpt-image-2']) {
    assert.deepEqual(DISPLAY_CHAINS[display], [display], display + ' 只能走自己')
    assert.equal(chainFor('image', display).length, 1, display + ' 的链只有一条')
  }
})

test('每项的价钱与验过标记都写清楚：2 是已验证的，2.6 最便宜', () => {
  const image = listMediaModels().image
  const byId = Object.fromEntries(image.map((item) => [item.id, item]))
  assert.equal(byId['gpt-image-2'].verified, true)
  assert.equal(byId['gpt-image-2.6'].verified, false)
  assert.ok(byId['gpt-image-2.6'].credits > 0 && byId['gpt-image-2'].credits > 0, '要有价钱')
  assert.ok(byId['gpt-image-2.6'].credits < byId['gpt-image-2'].credits, '2.6 应该更便宜')
})

test('默认仍是自动档；按固定档 id 也找得到同一个显示模型', () => {
  assert.equal(defaultModelFor('image'), 'visionqa-image')
  assert.equal(findModel('image', 'gpt-image-2.6').id, 'gpt-image-2.6')
  assert.equal(findModel('image', 'visionqa-image').id, 'gpt-image-2.6', '自动档第一条是 2.6')
})

test('视频没有被这轮改动带跑：还是一组一个显示模型', () => {
  const video = listMediaModels().video
  assert.equal(video.length, 1)
  assert.equal(video[0].id, 'visionqa-video')
})
