import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import {
  RenderError,
  backgroundHex,
  detectBinaries,
  factsFromProbe,
  firstFrameLuma,
  pickFont,
  probeVideo,
  ratioLabel,
  renderPreviewMontage,
} from '../render.mjs'

// v1 的渲染是「分镜图 → 预览成片」：必须真 ffmpeg 出真 mp4，缺什么就报错，绝不写空文件糊弄。
// 这一组在本机跑真 ffmpeg（不联网、不调上游），没有 ffmpeg 的机器会明确 skip，不是假绿。

const run = promisify(execFile)
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vq-render-'))
const bins = await detectBinaries().catch(() => null)
const skip = bins ? false : '本机没有 ffmpeg / ffprobe，渲染用例跳过（不假装通过）'

async function makeImage(file, color) {
  await run(bins.ffmpeg.path, ['-y', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=' + color + ':s=720x1280:d=1', '-frames:v', '1', file])
}

test('detectBinaries：解析出的 ffmpeg / ffprobe 能跑出版本号', { skip }, async () => {
  assert.ok(bins.ffmpeg.version.length > 0)
  assert.ok(bins.ffprobe.version.length > 0)
  assert.ok(['static', 'path', 'env'].includes(bins.ffmpeg.source))
})

test('renderPreviewMontage：2 张分镜图 → 真 mp4（h264 / 9:16 / 时长对 / 首帧不黑）', { skip }, async () => {
  const images = [path.join(dir, 'a.png'), path.join(dir, 'b.png')]
  await makeImage(images[0], '0x2a2a33')
  await makeImage(images[1], '0x8899aa')
  const outPath = path.join(dir, 'out', 'final.mp4')
  const result = await renderPreviewMontage({
    outPath,
    workDir: path.join(dir, 'work-montage'),
    durationSec: 2,
    images,
    binaries: bins,
  })
  assert.equal(fs.existsSync(result.path), true)
  assert.ok(result.bytes > 2048, '成片至少要有几 KB：' + result.bytes)
  assert.equal(result.probe.codec, 'h264')
  assert.match(result.probe.container, /mp4/)
  assert.equal(result.ratio, '9:16')
  assert.equal(result.width, 720)
  assert.equal(result.height, 1280)
  assert.ok(Math.abs(result.durationSec - 2) < 1.2, '时长要贴着 2 秒：' + result.durationSec)
  assert.ok(result.luma >= 12, '首帧亮度必须 ≥ 12：' + result.luma)
  assert.equal(result.images, 2)
  assert.equal(result.audio, 'none')
  // facts 要同时喂饱服务端（duration/videoCodec/format）与本地断言（durationSec/codec/ratio）
  assert.equal(result.facts.videoCodec, 'h264')
  assert.equal(result.facts.codec, 'h264')
  assert.equal(result.facts.duration, result.facts.durationSec)
  assert.match(result.facts.container, /mp4/)
  // 真成片能被 ffprobe 再读一遍
  const again = await probeVideo(outPath, bins.ffprobe.path)
  assert.equal(again.codec, 'h264')
})

test('纯色底 + 标题：品牌色是近黑也要提到能过「首帧非黑」', { skip }, async () => {
  const outPath = path.join(dir, 'plain', 'final.mp4')
  const result = await renderPreviewMontage({
    outPath,
    workDir: path.join(dir, 'work-plain'),
    durationSec: 2,
    title: '一键复刻 · 预览样片',
    colors: ['#0B0B0C'],
    binaries: bins,
  })
  assert.equal(result.images, 0)
  assert.ok(result.luma >= 12, '近黑品牌色必须提亮，实际亮度：' + result.luma)
  if (pickFont()) {
    assert.equal(result.titleDrawn, true, '有字体时标题要真的画上去')
  }
})

test('要 has_audio 时垫一条静音轨（不假装有声音）', { skip }, async () => {
  const result = await renderPreviewMontage({
    outPath: path.join(dir, 'audio', 'final.mp4'),
    workDir: path.join(dir, 'work-audio'),
    durationSec: 2,
    audio: 'silent',
    binaries: bins,
  })
  assert.equal(result.probe.hasAudio, true)
  assert.equal(result.audio, 'silent')
})

test('渲染失败就抛错、不产出文件：缺图', { skip }, async () => {
  const outPath = path.join(dir, 'missing', 'final.mp4')
  await assert.rejects(
    () =>
      renderPreviewMontage({
        outPath,
        workDir: path.join(dir, 'work-missing'),
        durationSec: 2,
        images: [path.join(dir, 'not-here.png')],
        binaries: bins,
      }),
    (error) => error instanceof RenderError && error.code === 'IMAGE_MISSING',
  )
  assert.equal(fs.existsSync(outPath), false, '失败时不能留下一个空成片')
})

test('渲染失败就抛错、不产出文件：ffmpeg 二进制是错的', { skip }, async () => {
  const outPath = path.join(dir, 'badbin', 'final.mp4')
  await assert.rejects(
    () =>
      renderPreviewMontage({
        outPath,
        workDir: path.join(dir, 'work-badbin'),
        durationSec: 2,
        binaries: { ffmpeg: { path: 'definitely-not-a-binary', source: 'test' }, ffprobe: bins.ffprobe },
      }),
    (error) => error instanceof RenderError && error.code === 'FFMPEG_FAILED',
  )
  assert.equal(fs.existsSync(outPath), false)
})

test('backgroundHex / ratioLabel / firstFrameLuma：三个纯函数的口径', () => {
  assert.equal(backgroundHex(['#8899AA']), '#8899aa')
  const lifted = backgroundHex(['#0B0B0C'])
  assert.notEqual(lifted, '#0b0b0c', '近黑要提亮')
  assert.match(lifted, /^#[0-9a-f]{6}$/)
  assert.equal(backgroundHex([], '#2B3242'), '#2B3242')
  assert.equal(ratioLabel(720, 1280), '9:16')
  assert.equal(ratioLabel(1280, 720), '16:9')
  assert.equal(ratioLabel(720, 720), '1:1')
  assert.equal(ratioLabel(100, 300), '')
})

test('factsFromProbe：字段名两套都在（服务端读一套，本地断言读一套）', () => {
  const facts = factsFromProbe({ container: 'mov,mp4,m4a', codec: 'h264', durationSec: 3.456, width: 720, height: 1280, ratio: '9:16', hasAudio: true }, 42.5)
  assert.equal(facts.duration, 3.456)
  assert.equal(facts.durationSec, 3.456)
  assert.equal(facts.videoCodec, 'h264')
  assert.equal(facts.format, 'mov,mp4,m4a')
  assert.equal(facts.firstFrameLuma, 42.5)
  assert.equal(facts.hasAudio, true)
  assert.equal(factsFromProbe({ container: '', codec: '', durationSec: 0, width: 0, height: 0, ratio: '', hasAudio: false }, null).firstFrameLuma, null)
})

test('firstFrameLuma：真成片读得出亮度，读不出来返回 null 而不是 0', { skip }, async () => {
  const images = [path.join(dir, 'luma.png')]
  await makeImage(images[0], '0xffffff')
  const rendered = await renderPreviewMontage({
    outPath: path.join(dir, 'luma', 'final.mp4'),
    workDir: path.join(dir, 'work-luma'),
    durationSec: 1,
    images,
    binaries: bins,
  })
  const luma = await firstFrameLuma(rendered.path, bins.ffmpeg.path, path.join(dir, 'work-luma'))
  assert.ok(luma > 200, '白底首帧亮度应该很高：' + luma)
})
