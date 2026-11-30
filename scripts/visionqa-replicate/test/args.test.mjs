import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { UsageError, VERSION, contractSteps, discoverShots, parseArgs, specFromClaim } from '../cli.mjs'

// 执行器是发给用户的东西：参数打错一个字就照跑，等于替用户白花一次时间。
// 这一组钉住「参数解析只有一种理解」「--help/--version 真能跑」「领到的 spec 能补齐成能跑的 6 步」。

const run = promisify(execFile)
const HERE = path.dirname(fileURLToPath(import.meta.url))
const CLI = path.join(HERE, '..', 'cli.mjs')
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vq-cli-args-'))

test('parseArgs：每个命令与选项都认得', () => {
  const login = parseArgs(['login', '--pair', '7KQ2-LMZ9', '--server', 'https://visionqa.test'])
  assert.equal(login.command, 'login')
  assert.equal(login.pair, '7KQ2-LMZ9')
  assert.equal(login.server, 'https://visionqa.test')

  const claim = parseArgs(['claim', '--wait', '5'])
  assert.equal(claim.command, 'claim')
  assert.equal(claim.wait, 5)

  const options = parseArgs([
    'run', '--spec', 'spec-rj_1.json', '--images', 'a.png,b.png', '--images', 'c.png',
    '--audio', 'bgm.mp3', '--title=预览标题', '--duration', '12', '--keep', '--out', 'out-dir',
  ])
  assert.equal(options.command, 'run')
  assert.equal(options.spec, 'spec-rj_1.json')
  assert.deepEqual(options.images, ['a.png', 'b.png', 'c.png'])
  assert.equal(options.audio, 'bgm.mp3')
  assert.equal(options.title, '预览标题')
  assert.equal(options.duration, 12)
  assert.equal(options.keep, true)
  assert.equal(options.out, 'out-dir')

  assert.equal(parseArgs(['status', '--job=rj_abc']).job, 'rj_abc')
  assert.equal(parseArgs(['--help']).help, true)
  assert.equal(parseArgs(['--version']).version, true)
})

test('parseArgs：打错就拒，绝不「差不多就跑」', () => {
  assert.throws(() => parseArgs(['claim', '--wt', '5']), UsageError)
  assert.throws(() => parseArgs(['claim', 'positional']), UsageError)
  assert.throws(() => parseArgs(['claim', '--wait']), UsageError)
  assert.throws(() => parseArgs(['claim', '--wait', 'abc']), UsageError)
  assert.throws(() => parseArgs(['run', '--images']), UsageError)
})

test('cli --help 能跑：退出码 0，六个命令与「预览成片」都在里面', async () => {
  const { stdout } = await run(process.execPath, [CLI, '--help'], { encoding: 'utf8' })
  for (const word of ['login', 'claim', 'run', 'daemon', 'status', '--pair', '--images', '预览成片']) {
    assert.ok(stdout.includes(word), '帮助里缺 ' + word)
  }
  assert.ok(stdout.includes(VERSION), '帮助里要带版本号')
})

test('cli --version 打印的就是 package.json 里的版本', async () => {
  const { stdout } = await run(process.execPath, [CLI, '--version'], { encoding: 'utf8' })
  assert.equal(stdout.trim(), VERSION)
  const pkg = JSON.parse(fs.readFileSync(path.join(HERE, '..', 'package.json'), 'utf8'))
  assert.equal(VERSION, pkg.version)
})

test('cli 没说命令时打印帮助（exit 0），乱敲命令 exit 2', async () => {
  const empty = await run(process.execPath, [CLI], { encoding: 'utf8' })
  assert.ok(empty.stdout.includes('用法'))
  const bad = await run(process.execPath, [CLI, 'publish'], { encoding: 'utf8' }).catch((error) => error)
  assert.equal(bad.code, 2, '不认识命令要退出码 2')
  assert.ok(String(bad.stderr).includes('不认识的命令'))
})

test('contractSteps：6 步固定顺序，render 的画幅跟着任务走', () => {
  const steps = contractSteps(['16:9'])
  assert.deepEqual(steps.map((step) => step.id), ['analyze', 'script', 'shots', 'assets', 'render', 'review'])
  assert.deepEqual(steps.map((step) => step.kind), ['platform', 'platform', 'platform', 'local', 'local', 'platform'])
  assert.deepEqual(steps[4].assert, ['mp4', 'ratio=16:9', 'duration<=45', '首帧非黑'])
  assert.equal(steps[3].op, 'prepare')
  assert.equal(steps[5].tool, 'review.run')
  // 画幅不认识就退 9:16，而不是拼一个 ratio=undefined 出来
  assert.ok(contractSteps(['4:3'])[4].assert.includes('ratio=9:16'))
})

test('specFromClaim：把服务端摘要补成能跑的 spec，并标明 steps 是补齐的', () => {
  const spec = specFromClaim({
    id: 'rj_claim1',
    createdAt: 1764000000000,
    status: 'running',
    spec: {
      specVersion: 'replicate-1',
      jobId: 'rj_claim1',
      source: { kind: 'url', url: 'https://v.douyin.com/x/', platform: 'douyin', durationSec: 68 },
      intent: { mode: 'structure', targetDurationSec: 30, ratios: ['1:1'] },
      budget: { credits: 60, maxCalls: { 'media.image': 8 } },
      deliverables: ['final.mp4', 'manifest.json'],
    },
  })
  assert.equal(spec.jobId, 'rj_claim1')
  assert.equal(spec.steps.length, 6)
  assert.equal(spec.stepsInferred, true)
  assert.ok(spec.steps[4].assert.includes('ratio=1:1'), 'render 的断言要跟着任务画幅')
  assert.deepEqual(spec.deliverables, ['final.mp4', 'manifest.json'])
  assert.equal(spec.createdAt, 1764000000000)
})

test('discoverShots：spec 旁边的 shots/ 里只收图片，按名字排序', () => {
  const specPath = path.join(dir, 'spec-rj_shots.json')
  fs.writeFileSync(specPath, '{}')
  assert.deepEqual(discoverShots(specPath), [], '没有 shots/ 就是空，不报错')
  fs.mkdirSync(path.join(dir, 'shots'))
  for (const name of ['b.png', 'a.jpg', 'notes.txt', 'C.webp']) fs.writeFileSync(path.join(dir, 'shots', name), 'x')
  const found = discoverShots(specPath).map((item) => path.basename(item))
  assert.deepEqual(found, ['C.webp', 'a.jpg', 'b.png'])
})
