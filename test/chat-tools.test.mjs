// 对话即生成（P0-4 第二切片）：工具定义、预算（4 张图 / 1 条视频）、参考图解析与失败口径。
import test from 'node:test'
import assert from 'node:assert/strict'
import { CHAT_TOOLS, MAX_IMAGES_PER_TURN, MAX_VIDEOS_PER_TURN, executeChatTool, resolveReferences } from '../server/chat-tools.mjs'

const imageTool = CHAT_TOOLS.find((tool) => tool.function.name === 'generate_image')
const videoTool = CHAT_TOOLS.find((tool) => tool.function.name === 'generate_video')

function fakeStart() {
  const calls = []
  const start = async (user, plan, refs) => {
    calls.push({ plan, refs })
    return { task: { id: 'task-' + calls.length, ratio: plan.ratio, size: plan.size || '', modelLabel: 'VisionQA通用图片模型', credits: { cost: 3 }, duration: plan.duration } }
  }
  return { start, calls }
}

test('工具 schema：图片一次最多 4 张、视频一次最多 1 条，比例是必填', () => {
  assert.equal(MAX_IMAGES_PER_TURN, 4)
  assert.equal(MAX_VIDEOS_PER_TURN, 1)
  assert.deepEqual(imageTool.function.parameters.required, ['prompt', 'ratio'])
  assert.equal(imageTool.function.parameters.properties.n.maximum, 4)
  assert.deepEqual(videoTool.function.parameters.required, ['prompt', 'ratio'])
})

test('出图：n=4 就循环 4 次，每次都走同一条生成管线（扣费/落盘共用）', async () => {
  const { start, calls } = fakeStart()
  const result = await executeChatTool({ user: { id: 'u' }, name: 'generate_image', args: { prompt: '票面', ratio: '1:1.42', n: 4 }, deps: { start } })
  assert.equal(calls.length, 4)
  assert.equal(result.tasks.length, 4)
  assert.equal(calls[0].plan.ratio, '1:1.42')
  assert.match(result.summary, /已开始生成 4 张图片/)
})

test('n 越界被夹到 1..4：0 张也要出 1 张，9 张只出 4 张', async () => {
  const { start, calls } = fakeStart()
  await executeChatTool({ user: { id: 'u' }, name: 'generate_image', args: { prompt: 'x', ratio: '1:1', n: 0 }, deps: { start } })
  await executeChatTool({ user: { id: 'u' }, name: 'generate_image', args: { prompt: 'x', ratio: '1:1', n: 9 }, deps: { start } })
  assert.equal(calls.length, 5, '第一次 1 张 + 第二次 4 张')
})

test('出视频：只出 1 条，时长/清晰度原样带过去', async () => {
  const { start, calls } = fakeStart()
  const result = await executeChatTool({ user: { id: 'u' }, name: 'generate_video', args: { prompt: '海', ratio: '9:16', duration: 8, resolution: '720p' }, deps: { start } })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].plan.duration, 8)
  assert.equal(calls[0].plan.resolution, '720p')
  assert.match(result.summary, /1 条视频/)
})

test('缺比例：明确报错让模型先去问用户，不瞎猜 1:1', async () => {
  const { start } = fakeStart()
  await assert.rejects(
    () => executeChatTool({ user: { id: 'u' }, name: 'generate_image', args: { prompt: '猫' }, deps: { start } }),
    (error) => error.code === 'CHAT_TOOL_RATIO' && /先问用户/.test(error.message),
  )
})

test('参考图：认得出来就带上；认不出来报错，不静默丢掉', () => {
  const available = [{ id: 'asset-1', kind: 'image' }, { id: 'asset-2', kind: 'image' }]
  assert.equal(resolveReferences(['asset-1'], available).length, 1)
  assert.throws(() => resolveReferences(['asset-9'], available), (error) => error.code === 'CHAT_TOOL_REF')
})

test('未知工具：报错而不是静默成功', async () => {
  const { start } = fakeStart()
  await assert.rejects(() => executeChatTool({ user: { id: 'u' }, name: 'generate_podcast', args: { prompt: 'x', ratio: '1:1' }, deps: { start } }), (error) => error.code === 'CHAT_TOOL_UNKNOWN')
})
