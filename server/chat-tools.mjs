// 对话即生成（路线 A / P0-4 第二切片）：把 generate_image / generate_video 作为工具交给文本模型。
//
// 设计要点：
//   · 工具只描述「能做什么」，不替用户决定参数：ratio/size 缺了就由模型先问（schema 里标 required: ratio）
//   · 每轮预算：图片一次最多 4 张、视频一次最多 1 条；超出直接报错回给模型，不偷偷截断
//   · 复用现成管线：startChatMedia（限流桶、resolveSelection 校验、扣费、退款、落盘都是同一套）
//   · 参考图：本轮附带的已发送素材按 referenceIds 引用；认不出来就报错让模型改口，不静默忽略
import { startChatMedia } from './chat-media.mjs'

export const MAX_IMAGES_PER_TURN = 4

/**
 * 这一轮要不要把生成工具交给模型（route A 的轻量门）。
 * 只按「用户这句话可能在说生成」来开，避免每轮普通聊天都带一套工具、多花 token、也避免模型多聊两句就顺手出图。
 */
const GENERATION_HINTS = ['生成', '生图', '出图', '画一', '画个', '画张', '图片', '海报', '壁纸', '封面', '视频', '比例', '尺寸', '参考图', '再生成', '重出']
export const MAX_VIDEOS_PER_TURN = 1

export function shouldOfferTools(text) {
  const value = String(text || '')
  if (!value.trim()) return false
  return GENERATION_HINTS.some((hint) => value.includes(hint))
}

export const CHAT_TOOLS = [
  {
    type: 'function',
    function: {
      name: 'generate_image',
      description: '生成图片。用户明确要出图时调用；比例/尺寸不知道就先问用户，不要猜。一次最多 ' + MAX_IMAGES_PER_TURN + ' 张。',
      parameters: {
        type: 'object',
        properties: {
          prompt: { type: 'string', description: '画面描述（不要包含比例、尺寸这类参数词）' },
          ratio: { type: 'string', description: '比例，如 1:1 / 3:4 / 16:9 / 1:1.42；不知道就先问用户' },
          size: { type: 'string', description: '像素尺寸，如 1152x1536；给了就以它优先' },
          n: { type: 'integer', description: '一次出几张，1~' + MAX_IMAGES_PER_TURN, minimum: 1, maximum: MAX_IMAGES_PER_TURN },
          quality: { type: 'string', description: '画质 low / medium / high，可不填' },
          referenceIds: { type: 'array', items: { type: 'string' }, description: '要参考的已发送素材 id' },
        },
        required: ['prompt', 'ratio'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'generate_video',
      description: '生成视频。用户明确要出视频时调用；比例/时长不知道就先问。一次最多 ' + MAX_VIDEOS_PER_TURN + ' 条。',
      parameters: {
        type: 'object',
        properties: {
          prompt: { type: 'string', description: '画面描述' },
          ratio: { type: 'string', description: '比例，如 9:16 / 16:9 / 1:1' },
          duration: { type: 'integer', description: '时长秒数，常见 4 / 8', minimum: 1, maximum: 60 },
          resolution: { type: 'string', description: '清晰度 480p / 720p，可不填' },
          referenceIds: { type: 'array', items: { type: 'string' }, description: '首帧或参考素材 id' },
        },
        required: ['prompt', 'ratio'],
      },
    },
  },
]

function toolFailure(code, message, status = 400) {
  const error = new Error(message)
  error.code = code
  error.status = status
  error.toolError = true
  return error
}

/** 只保留「本轮真的带上来的素材」，认不出来的 id 直接报错（不静默丢） */
export function resolveReferences(raw, available = []) {
  const ids = (Array.isArray(raw) ? raw : []).map((item) => String((item && item.id) || item || '').trim()).filter(Boolean)
  if (!ids.length) return []
  const byId = new Map(available.map((item) => [String(item.id), item]))
  const unknown = ids.filter((id) => !byId.has(id))
  if (unknown.length) throw toolFailure('CHAT_TOOL_REF', '这些参考素材不在本轮上下文里：' + unknown.join('、') + '（让用户重新发一次，或不要引用它们）')
  return ids.map((id) => byId.get(id))
}

/**
 * 执行一次工具调用。返回 { kind, tasks, summary }，回复给模型的 summary 是可以直接读给人看的一段话。
 * deps.start 允许单测注入（默认就是 startChatMedia）。
 */
export async function executeChatTool({ user, name, args = {}, available = [], deps = {} }) {
  const start = deps.start || startChatMedia
  const refs = resolveReferences(args.referenceIds, available)
  const prompt = String(args.prompt || '').trim()
  if (!prompt) throw toolFailure('CHAT_TOOL_PROMPT', '缺 prompt：先把要画/要拍的内容说清楚')
  const ratio = String(args.ratio || '').trim()
  if (!ratio) throw toolFailure('CHAT_TOOL_RATIO', '缺比例：先问用户要什么比例（例如 1:1、3:4、16:9、1:1.42），不要自己猜')

  if (name === 'generate_image') {
    const n = Math.min(Math.max(Number(args.n) || 1, 1), MAX_IMAGES_PER_TURN)
    const tasks = []
    for (let index = 0; index < n; index += 1) {
      // startChatMedia 直接返回 task 本身（publicTask）；也兼容单测里 { task } 的形状
      const started = await start(user, {
        kind: 'image',
        prompt,
        ratio,
        size: String(args.size || ''),
        quality: String(args.quality || ''),
        model: String(args.model || ''),
      }, refs)
      tasks.push(started && started.task ? started.task : started)
    }
    const first = tasks[0] || {}
    return {
      kind: 'image',
      tasks,
      summary: '已开始生成 ' + tasks.length + ' 张图片：' + (first.modelLabel || 'VisionQA通用图片模型') + ' · ' + (first.ratio || ratio) + ' · ' + (first.size || '') + ' · 每张 ' + ((first.credits && first.credits.cost) || '?') + ' 积分',
    }
  }

  if (name === 'generate_video') {
    const started = await start(user, {
      kind: 'video',
      prompt,
      ratio,
      duration: Number(args.duration) || undefined,
      resolution: String(args.resolution || ''),
      model: String(args.model || ''),
    }, refs)
    const task = (started && started.task) ? started.task : (started || {})
    return { kind: 'video', tasks: [task], summary: '已开始生成 1 条视频：' + (task.modelLabel || 'VisionQA通用视频模型') + ' · ' + (task.ratio || ratio) + ' · ' + (task.duration || '') + ' 秒' }
  }

  throw toolFailure('CHAT_TOOL_UNKNOWN', '没有这个工具：' + name)
}
