// r345：复刻流水线的三个只读工具（source.inspect / script.fromSource / shots.plan）。
//
// 为什么单独一组：执行器按 spec 调这三个工具，它们一出问题整条复刻就「假成功」——
// 要么假装读到了来源，要么把草稿说成拆解。这里钉的就是「没有数据就明说草稿」。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'vq-replicate-tools-'))
process.env.DATA_DIR = DATA_DIR
process.env.VQ_SECRET = 'test-secret-replicate-tools'

const auth = await import('../server/auth.mjs')
const templates = await import('../server/templates.mjs')
const { AGENT_TOOL_REGISTRY, enabledTools } = await import('../server/agent-tools.mjs')
const { TOOL_CREDITS } = await import('../server/replicate-spec.mjs')

const AT = String.fromCharCode(64)
const user = auth.createUser({ email: 'tools' + AT + 'vq.test', password: 'Passw0rd!demo', name: '甲', kind: 'account' })
const tool = (id) => AGENT_TOOL_REGISTRY.find((item) => item.id === id)
const URL = 'https://www.douyin.com/video/7300000000000000001'

test('三个复刻工具已登记：只读、开着、有实现、0 积分', () => {
  for (const id of ['source.inspect', 'script.fromSource', 'shots.plan']) {
    const entry = tool(id)
    assert.ok(entry, '注册表里缺 ' + id)
    assert.equal(entry.enabled, true, id + ' 应当是开着的')
    assert.equal(entry.mode, 'read', id + ' 必须是只读')
    assert.equal(typeof entry.run, 'function', id + ' 要有实现')
    assert.equal(TOOL_CREDITS[id], 0, id + ' 不该花积分')
  }
  const ids = enabledTools().map((item) => item.id)
  for (const id of ['source.inspect', 'script.fromSource', 'shots.plan']) assert.ok(ids.includes(id))
})

test('source.inspect：没给地址 / 平台里没有这条，都如实说没有', async () => {
  const empty = await tool('source.inspect').run({ args: {}, user })
  assert.match(empty.text, /没给来源地址/)
  const missing = await tool('source.inspect').run({ args: { url: 'https://example.com/x' }, user })
  assert.match(missing.text, /没有这条来源的公开数据/)
  assert.equal(missing.detail, 'not-found')
})

test('source.inspect：平台里有这条就报它的公开数据', async () => {
  await templates.saveTemplateFromItem({
    user,
    item: { id: 'aweme_1', title: '手冲咖啡入门', url: URL, platform: 'douyin', platformLabel: '抖音', author: '陈也', durationSec: 68, stats: { plays: 182000 } },
  })
  const found = await tool('source.inspect').run({ args: { url: URL }, user })
  assert.match(found.text, /来源已读到/)
  assert.match(found.text, /手冲咖啡入门/)
  assert.match(found.text, /68 秒/)
  assert.match(found.text, /播放 182000/)
})

test('script.fromSource：平台里没有拆解就给草稿并标明，不假装拆过', async () => {
  const draft = await tool('script.fromSource').run({ args: { url: 'https://example.com/none', targetDurationSec: 30, keep: ['钩子节奏'], replace: ['品牌'] }, user })
  assert.match(draft.text, /草稿脚本/)
  assert.match(draft.text, /不是逐镜拆解/)
  assert.match(draft.text, /钩子/)
  assert.match(draft.detail, /草稿/)
})

test('script.fromSource：给了 url 但平台里没有拆解，仍然只给草稿（不冒充已拆解）', async () => {
  // 「有真拆解」那条路径要一条 structure 非空的模板，而模板的 structure 只能由拆解流水线写入
  // （updateTemplate 不管 structure 字段）。这里只钉「没有就是草稿」，拆解本身另有测试覆盖。
  const draft = await tool('script.fromSource').run({ args: { url: URL, targetDurationSec: 40 }, user })
  assert.match(draft.text, /草稿脚本/)
  assert.doesNotMatch(draft.text, /按平台里这条的拆解/)
  assert.match(draft.detail, /草稿/)
})

test('shots.plan：镜头数在 3–8，合计时长贴着目标时长（±1 镜）', async () => {
  const plan = await tool('shots.plan').run({ args: { targetDurationSec: 30 } })
  assert.match(plan.text, /草稿镜头表/)
  const count = Number((plan.detail.match(/^(\d+)/) || [])[1])
  assert.ok(count >= 3 && count <= 8, '镜头数越界：' + count)
  const total = Number((plan.text.match(/合计约 (\d+)s/) || [])[1])
  assert.ok(total >= 24 && total <= 36, '合计时长离 30s 太远：' + total)
})
