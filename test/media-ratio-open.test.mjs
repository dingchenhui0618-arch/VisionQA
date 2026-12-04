// 比例与参考图放开（arch/r392）：任意 a:b（含小数比）、显式像素尺寸、按上游规格的参考图上限。
import test from 'node:test'
import assert from 'node:assert/strict'
import { IMAGE_SIZES, IMAGE_REF_MAX, ASSET_REF_CAP, normalizeRatio, sizeFromRatio, resolveSelection, listMediaModels } from '../server/media-models.mjs'

test('小数比能解析：1:1.42 / 1.42:1 / 全角与空格都认', () => {
  assert.equal(normalizeRatio('1:1.42'), '1:1.42')
  assert.equal(normalizeRatio('1.42 : 1'), '1.42:1')
  assert.equal(normalizeRatio('３：４'), '3:4')
  assert.equal(normalizeRatio('1:1.40'), '1:1.4', '小数尾部多余的 0 要去掉')
  assert.equal(normalizeRatio('随便写'), '')
})

test('小数比能算出像素尺寸：长边 1536、按 8 对齐', () => {
  const size = sizeFromRatio('1:1.42')
  assert.match(size, /^(\d+)x(\d+)$/)
  const [w, h] = size.split('x').map(Number)
  assert.equal(Math.max(w, h), 1536)
  assert.equal(w % 8, 0)
  assert.equal(h % 8, 0)
  assert.ok(Math.abs(w / h - 1 / 1.42) < 0.02, '宽高比要贴近 1:1.42')
})

test('1:1.42 不再被悄悄落成 1:1：resolveSelection 给出真尺寸并按写死提交', () => {
  const selection = resolveSelection({ kind: 'image', prompt: '复古票面', ratio: '1:1.42' })
  assert.equal(selection.ratio, '1:1.42')
  assert.notEqual(selection.size, IMAGE_SIZES['1:1'])
  assert.match(selection.size, /x/)
  assert.equal(selection.locked.ratio, true, '写死的比例要原样提交')
})

test('显式像素尺寸优先：1152x1536 原样提交', () => {
  const selection = resolveSelection({ kind: 'image', prompt: '票面', size: '1152x1536' })
  assert.equal(selection.size, '1152x1536')
  assert.equal(selection.locked.size, true)
})

test('参考图上限按上游规格：图片最多 16 张，多参考模式允许 2 张以上', () => {
  assert.equal(IMAGE_REF_MAX, 16)
  assert.equal(ASSET_REF_CAP, 16)
  const image = listMediaModels().image[0]
  const multi = image.modes.find((mode) => mode.id === 'multi')
  assert.ok(multi, '图片要有「多参考」模式')
  assert.equal(multi.maxRefs, 16)
  assert.ok(multi.minRefs >= 2)
})

test('超过上限才拒绝，13 张参考图不再被提前拦下', () => {
  const assets = Array.from({ length: 13 }, (_, index) => 'asset-' + index)
  const selection = resolveSelection({ kind: 'image', prompt: '多参考', mode: 'multi', assets })
  assert.equal(selection.assetIds.length, 13)
  assert.throws(() => resolveSelection({ kind: 'image', prompt: 'x', mode: 'multi', assets: Array.from({ length: 17 }, (_, i) => 'a' + i) }), (error) => error.code === 'MEDIA_ASSETS' || error.code === 'MEDIA_ASSETS_TOO_MANY')
})
