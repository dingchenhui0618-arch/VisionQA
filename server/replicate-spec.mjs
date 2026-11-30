// 复刻任务协议 v1 的 schema 与严格校验（r344）。
// 契约：docs/replicate-spec-v1-2026-11-30.md §1 / §1.1 / §1.2——一份文档就是唯一真源，
// 字段、白名单、断言词表、错误码都从那里照抄，不在这里另立一套。
//
// 三条设计原则（改之前先想清楚）：
//   1) 全 strict：每一层只认契约里写死的键，多一个就拒。未知字段 = 未知语义 = 未知花费，
//      带着它一路跑到执行器里，比在门口拒掉贵得多。
//   2) 只补有默认值的字段：specVersion / createdAt / steps / deliverables。source 绝不编造——
//      没有来源就没有复刻，替用户造一条链接等于造一个假任务。
//   3) 错误带定位：每条都是 { path, code, message }，path 形如 steps[2].tool /
//      budget.maxCalls["media.image"] / source.url，界面能直接指到那一格。
//
// 错误码（v1 就这几个，界面按码做提示，别随手加）：
//   unknown_field       多出来的字段（strict）
//   missing_field       必填字段没给
//   invalid_type        类型不对
//   invalid_value       枚举 / 格式不对
//   invalid_url         不能当来源链接用（必须 https 且带主机名）
//   out_of_range        数字或长度越界
//   unknown_tool        platform 步的 tool、maxCalls 的键不在平台工具白名单
//   unknown_op          local 步的 op 不在本地操作白名单
//   unknown_assertion   assert 不在断言词表
//   step_count          不是正好 6 步
//   step_order          步骤 id 顺序不对
//   unknown_deliverable 交付物不在白名单
//   missing_deliverable 交付物里缺 final.mp4
//   duplicate           同一项出现了两次

export const SPEC_VERSION = 'replicate-1'

/** 平台工具白名单（契约 §1.1；v1 只有只读三件工具真打开，白名单不等于可用）。 */
export const PLATFORM_TOOLS = Object.freeze([
  'source.inspect',
  'script.fromSource',
  'shots.plan',
  'media.image',
  'media.video',
  'review.run',
])

/** 本地步骤（本机 ffmpeg 跑，不花积分）。 */
export const LOCAL_OPS = Object.freeze(['prepare', 'motion.render'])

/** 断言词表（v1 写死）。新增断言 = 先改契约文档 + 加实现 + 加测试，三件一起。 */
export const ASSERTIONS = Object.freeze([
  'duration>0',
  'duration<=45',
  'ratio=9:16',
  'ratio=16:9',
  'ratio=1:1',
  'mp4',
  'h264',
  'has_audio',
  '首帧非黑',
  // v1 没有「字幕存在」：facts 里没有可靠来源（烧进画面的字幕 ffprobe 看不见）。
  // 要加先改契约 + 加检测器 + 加测试，三件一起。
])

/** 固定的 6 步与顺序：顺序变了 = 换了一条流水线，必须改契约。 */
export const STEP_IDS = Object.freeze(['analyze', 'script', 'shots', 'assets', 'render', 'review'])

export const SOURCE_KINDS = Object.freeze(['url', 'file', 'asset'])
export const PLATFORMS = Object.freeze(['douyin', 'xiaohongshu', 'upload'])
export const INTENT_MODES = Object.freeze(['structure', 'shot', 'full'])
export const RATIOS = Object.freeze(['9:16', '16:9', '1:1'])
export const STEP_KINDS = Object.freeze(['platform', 'local'])
export const GATES = Object.freeze(['human', 'preRender'])
export const DELIVERABLES = Object.freeze(['final.mp4', 'manifest.json', 'cover.png'])

/**
 * 每个平台工具的单价（积分/次）。只读工具 0，写工具沿用 server/agent-tools.mjs 里登记的价：
 * media.image 每张 5、media.video 每条 15、review.run 每轮 5（失败由平台退回，这里只按次估）。
 * 契约只规定 estimateBudget 的返回形状、没给价目表，价格以注册表为准；改价请同时改两处。
 */
export const TOOL_CREDITS = Object.freeze({
  'source.inspect': 0,
  'script.fromSource': 0,
  'shots.plan': 0,
  'media.image': 5,
  'media.video': 15,
  'review.run': 5,
})

/** 首帧平均亮度低于这个值判「黑」（与契约 §2 的 finish 校验同一个数）。 */
export const BLACK_LUMA_MIN = 12

const TOP_KEYS = Object.freeze([
  'specVersion',
  'jobId',
  'createdAt',
  'source',
  'intent',
  'brand',
  'assets',
  'budget',
  'steps',
  'deliverables',
])

const DEFAULT_DELIVERABLES = Object.freeze(['final.mp4', 'manifest.json', 'cover.png'])

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isInteger(value) {
  return typeof value === 'number' && Number.isInteger(value)
}

function describeType(value) {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'array'
  return typeof value
}

/** 只认 https：http 明文、javascript:、缺协议的裸域名一律不算来源。 */
function isHttpsUrl(value) {
  if (typeof value !== 'string') return false
  const text = value.trim()
  if (!/^https:\/\//i.test(text)) return false
  try {
    const url = new URL(text)
    return url.protocol === 'https:' && url.hostname !== ''
  } catch {
    return false
  }
}

/** 中文按字算，emoji 也只算 1 个。 */
function textLength(value) {
  return [...value].length
}

/** 对象里的键拼路径；键自身带点（如 media.image）就用方括号，避免 budget.maxCalls.media.image 这种歧义。 */
function pathOf(base, key) {
  if (base === '' || base === '$') return key
  if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key)) return base + '.' + key
  return base + '["' + key + '"]'
}

function itemPath(base, index) {
  return base + '[' + index + ']'
}

function numberOrNull(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function ratioText(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null
}

/** ffprobe 的 format_name 常是 mov,mp4,m4a,3gp,3g2,mj2 这种复合串，按项比而不是全等。 */
function hasContainer(container, want) {
  return container
    .split(/[,\s|]+/)
    .map((item) => item.trim().toLowerCase())
    .includes(want)
}

/**
 * 默认 6 步（契约 §1 的原样照抄）。buildReplicateSpec 只在调用方没给 steps 时用它。
 * 返回新对象：调用方改了也不影响下一条 spec。
 */
export function defaultReplicateSteps() {
  return [
    { id: 'analyze', kind: 'platform', tool: 'source.inspect', assert: ['duration>0'] },
    { id: 'script', kind: 'platform', tool: 'script.fromSource', gate: 'human' },
    { id: 'shots', kind: 'platform', tool: 'shots.plan', gate: 'preRender' },
    { id: 'assets', kind: 'local', op: 'prepare' },
    { id: 'render', kind: 'local', op: 'motion.render', assert: ['mp4', 'ratio=9:16', 'duration<=45', '首帧非黑'] },
    { id: 'review', kind: 'platform', tool: 'review.run', gate: 'human' },
  ]
}

/**
 * 生成完整 spec：补 specVersion / createdAt / 默认 steps / deliverables。
 * jobId 由调用方给，source 由调用方给——这两样都不补，缺了就交给 validate 拒。
 * 其余字段原样透传（连未知字段一起透传：宁可让 validate 拒，也不悄悄丢字段）。
 */
export function buildReplicateSpec(input) {
  const given = isPlainObject(input) ? input : {}
  const spec = { ...given }
  spec.specVersion = SPEC_VERSION
  if (spec.createdAt === undefined) spec.createdAt = Date.now()
  if (spec.steps === undefined) spec.steps = defaultReplicateSteps()
  if (spec.deliverables === undefined) spec.deliverables = [...DEFAULT_DELIVERABLES]
  return spec
}

function checkKeys(value, allowed, base, add) {
  for (const key of Object.keys(value)) {
    if (allowed.includes(key)) continue
    const path = pathOf(base, key)
    add(path, 'unknown_field', 'strict 模式不认这个字段：' + path + '（v1 只允许 ' + allowed.join(' / ') + '）')
  }
}

function validateSource(source, base, add) {
  if (!isPlainObject(source)) {
    add(base, 'invalid_type', base + ' 必须是对象，收到的是 ' + describeType(source))
    return
  }
  checkKeys(source, ['kind', 'url', 'platform', 'durationSec'], base, add)

  const kindPath = pathOf(base, 'kind')
  const kind = source.kind
  if (kind === undefined) {
    add(kindPath, 'missing_field', '缺字段：' + kindPath + '（' + SOURCE_KINDS.join(' / ') + '）')
  } else if (!SOURCE_KINDS.includes(kind)) {
    add(kindPath, 'invalid_value', kindPath + ' 只能是 ' + SOURCE_KINDS.join(' / ') + '，收到 ' + JSON.stringify(kind))
  }

  const urlPath = pathOf(base, 'url')
  const byLink = kind === 'url'
  if (source.url === undefined) {
    if (byLink) add(urlPath, 'missing_field', '缺字段：' + urlPath + '（kind=url 必须有来源链接）')
  } else if (!isHttpsUrl(source.url)) {
    add(urlPath, 'invalid_url', urlPath + ' 必须是 https 链接（带主机名），收到 ' + JSON.stringify(source.url))
  }

  const platformPath = pathOf(base, 'platform')
  if (byLink && source.platform === undefined) {
    add(platformPath, 'missing_field', '缺字段：' + platformPath + '（' + PLATFORMS.join(' / ') + '）')
  } else if (source.platform !== undefined && !PLATFORMS.includes(source.platform)) {
    add(platformPath, 'invalid_value', platformPath + ' 只能是 ' + PLATFORMS.join(' / ') + '，收到 ' + JSON.stringify(source.platform))
  }

  const durationPath = pathOf(base, 'durationSec')
  if (source.durationSec !== undefined) {
    if (typeof source.durationSec !== 'number' || !Number.isFinite(source.durationSec)) {
      add(durationPath, 'invalid_type', durationPath + ' 必须是秒数（数字），收到 ' + JSON.stringify(source.durationSec))
    } else if (source.durationSec <= 0 || source.durationSec > 3600) {
      add(durationPath, 'out_of_range', durationPath + ' 必须在 0–3600 秒之间，收到 ' + source.durationSec)
    }
  }
}

function validateLabels(container, key, base, add) {
  const value = container[key]
  if (value === undefined) return
  const path = pathOf(base, key)
  if (!Array.isArray(value)) {
    add(path, 'invalid_type', path + ' 必须是字符串数组')
    return
  }
  if (value.length > 6) add(path, 'out_of_range', path + ' 最多 6 条，收到 ' + value.length + ' 条')
  value.forEach((item, index) => {
    const itemAt = itemPath(path, index)
    if (typeof item !== 'string') {
      add(itemAt, 'invalid_type', itemAt + ' 必须是字符串')
      return
    }
    const length = textLength(item)
    if (length < 1 || length > 24) add(itemAt, 'out_of_range', itemAt + ' 每条 1–24 字，收到 ' + length + ' 字')
  })
}

function validateIntent(intent, base, add) {
  if (!isPlainObject(intent)) {
    add(base, 'invalid_type', base + ' 必须是对象，收到的是 ' + describeType(intent))
    return
  }
  checkKeys(intent, ['mode', 'targetDurationSec', 'ratios', 'keep', 'replace'], base, add)

  const modePath = pathOf(base, 'mode')
  if (intent.mode === undefined) add(modePath, 'missing_field', '缺字段：' + modePath + '（' + INTENT_MODES.join(' / ') + '）')
  else if (!INTENT_MODES.includes(intent.mode)) add(modePath, 'invalid_value', modePath + ' 只能是 ' + INTENT_MODES.join(' / ') + '，收到 ' + JSON.stringify(intent.mode))

  const durationPath = pathOf(base, 'targetDurationSec')
  if (intent.targetDurationSec === undefined) {
    add(durationPath, 'missing_field', '缺字段：' + durationPath + '（5–180 的整数秒）')
  } else if (!isInteger(intent.targetDurationSec)) {
    add(durationPath, 'invalid_type', durationPath + ' 必须是整数秒，收到 ' + JSON.stringify(intent.targetDurationSec))
  } else if (intent.targetDurationSec < 5 || intent.targetDurationSec > 180) {
    add(durationPath, 'out_of_range', durationPath + ' 必须在 5–180 秒之间，收到 ' + intent.targetDurationSec)
  }

  const ratiosPath = pathOf(base, 'ratios')
  const ratios = intent.ratios
  if (ratios === undefined) {
    add(ratiosPath, 'missing_field', '缺字段：' + ratiosPath + '（至少一个画幅）')
  } else if (!Array.isArray(ratios)) {
    add(ratiosPath, 'invalid_type', ratiosPath + ' 必须是数组')
  } else if (ratios.length === 0) {
    add(ratiosPath, 'invalid_value', ratiosPath + ' 不能为空：至少要一个画幅（' + RATIOS.join(' / ') + '）')
  } else {
    const seen = new Set()
    ratios.forEach((item, index) => {
      const itemAt = itemPath(ratiosPath, index)
      if (typeof item !== 'string' || !RATIOS.includes(item)) {
        add(itemAt, 'invalid_value', itemAt + ' 只能是 ' + RATIOS.join(' / ') + '，收到 ' + JSON.stringify(item))
        return
      }
      if (seen.has(item)) add(itemAt, 'duplicate', itemAt + ' 重复出现：' + item)
      seen.add(item)
    })
  }

  validateLabels(intent, 'keep', base, add)
  validateLabels(intent, 'replace', base, add)
}

function validateAssetId(value, path, add) {
  if (typeof value !== 'string' || !/^as_[A-Za-z0-9_-]+$/.test(value)) {
    add(path, 'invalid_value', path + ' 必须是资产引用（as_ 开头），收到 ' + JSON.stringify(value))
  }
}

function validateBrand(brand, base, add) {
  if (!isPlainObject(brand)) {
    add(base, 'invalid_type', base + ' 必须是对象，收到的是 ' + describeType(brand))
    return
  }
  checkKeys(brand, ['kitId', 'colors', 'logoAsset'], base, add)

  const kitPath = pathOf(base, 'kitId')
  if (brand.kitId !== undefined && (typeof brand.kitId !== 'string' || brand.kitId.trim() === '')) {
    add(kitPath, 'invalid_value', kitPath + ' 必须是非空字符串（品牌包 id）')
  }
  if (brand.logoAsset !== undefined) validateAssetId(brand.logoAsset, pathOf(base, 'logoAsset'), add)

  if (brand.colors !== undefined) {
    const colorsPath = pathOf(base, 'colors')
    if (!Array.isArray(brand.colors)) {
      add(colorsPath, 'invalid_type', colorsPath + ' 必须是 #RRGGBB 字符串数组')
    } else {
      brand.colors.forEach((item, index) => {
        const itemAt = itemPath(colorsPath, index)
        if (typeof item !== 'string' || !/^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.test(item)) {
          add(itemAt, 'invalid_value', itemAt + ' 必须是 #RGB 或 #RRGGBB，收到 ' + JSON.stringify(item))
        }
      })
    }
  }
}

function validateAssets(assets, base, add) {
  if (!isPlainObject(assets)) {
    add(base, 'invalid_type', base + ' 必须是对象，收到的是 ' + describeType(assets))
    return
  }
  checkKeys(assets, ['product', 'avatar'], base, add)
  for (const key of ['product', 'avatar']) {
    const value = assets[key]
    if (value === undefined) continue
    const path = pathOf(base, key)
    if (!Array.isArray(value)) {
      add(path, 'invalid_type', path + ' 必须是资产引用数组')
      continue
    }
    value.forEach((item, index) => validateAssetId(item, itemPath(path, index), add))
  }
}

function validateBudget(budget, base, add) {
  if (!isPlainObject(budget)) {
    add(base, 'invalid_type', base + ' 必须是对象，收到的是 ' + describeType(budget))
    return
  }
  checkKeys(budget, ['credits', 'maxCalls'], base, add)

  const creditsPath = pathOf(base, 'credits')
  if (budget.credits === undefined) {
    add(creditsPath, 'missing_field', '缺字段：' + creditsPath + '（1–500 的整数）')
  } else if (!isInteger(budget.credits)) {
    add(creditsPath, 'invalid_type', creditsPath + ' 必须是整数，收到 ' + JSON.stringify(budget.credits))
  } else if (budget.credits < 1 || budget.credits > 500) {
    add(creditsPath, 'out_of_range', creditsPath + ' 必须在 1–500 之间，收到 ' + budget.credits)
  }

  const callsPath = pathOf(base, 'maxCalls')
  const maxCalls = budget.maxCalls
  if (maxCalls === undefined) {
    add(callsPath, 'missing_field', '缺字段：' + callsPath + '（没有调用上限就不该发任务）')
    return
  }
  if (!isPlainObject(maxCalls)) {
    add(callsPath, 'invalid_type', callsPath + ' 必须是对象（工具 → 次数）')
    return
  }
  for (const [tool, limit] of Object.entries(maxCalls)) {
    const toolPath = pathOf(callsPath, tool)
    if (!PLATFORM_TOOLS.includes(tool)) {
      add(toolPath, 'unknown_tool', toolPath + ' 不在平台工具白名单（' + PLATFORM_TOOLS.join(' / ') + '）')
      continue
    }
    if (!isInteger(limit)) {
      add(toolPath, 'invalid_type', toolPath + ' 必须是整数，收到 ' + JSON.stringify(limit))
      continue
    }
    if (limit < 0 || limit > 20) add(toolPath, 'out_of_range', toolPath + ' 必须在 0–20 之间，收到 ' + limit)
  }
}

function validateAssertList(step, base, add) {
  const value = step.assert
  if (value === undefined) return
  const path = pathOf(base, 'assert')
  if (!Array.isArray(value)) {
    add(path, 'invalid_type', path + ' 必须是字符串数组（不许自由文本）')
    return
  }
  value.forEach((item, index) => {
    const itemAt = itemPath(path, index)
    if (typeof item !== 'string') {
      add(itemAt, 'invalid_type', itemAt + ' 必须是字符串')
      return
    }
    if (!ASSERTIONS.includes(item)) {
      add(itemAt, 'unknown_assertion', itemAt + ' 不在断言词表（' + ASSERTIONS.join(' / ') + '）：新增断言要先改契约文档')
    }
  })
}

function validateStep(step, base, expectedId, index, add) {
  if (!isPlainObject(step)) {
    add(base, 'invalid_type', base + ' 必须是对象，收到的是 ' + describeType(step))
    return
  }
  const kindPath = pathOf(base, 'kind')
  const kind = step.kind
  if (kind === undefined) add(kindPath, 'missing_field', '缺字段：' + kindPath + '（' + STEP_KINDS.join(' / ') + '）')
  else if (!STEP_KINDS.includes(kind)) add(kindPath, 'invalid_value', kindPath + ' 只能是 ' + STEP_KINDS.join(' / ') + '，收到 ' + JSON.stringify(kind))

  // 按 kind 分两套键：platform 步给 op、local 步给 tool 都是写错了地方，按未知字段拒。
  if (kind === 'local') checkKeys(step, ['id', 'kind', 'op', 'assert'], base, add)
  else if (kind === 'platform') checkKeys(step, ['id', 'kind', 'tool', 'gate', 'assert'], base, add)
  else checkKeys(step, ['id', 'kind', 'tool', 'op', 'gate', 'assert'], base, add)

  const idPath = pathOf(base, 'id')
  if (step.id === undefined) {
    add(idPath, 'missing_field', '缺字段：' + idPath)
  } else if (typeof step.id !== 'string') {
    add(idPath, 'invalid_type', idPath + ' 必须是字符串')
  } else if (expectedId !== undefined && step.id !== expectedId) {
    add(idPath, 'step_order', '第 ' + (index + 1) + ' 步的 id 必须是 ' + expectedId + '，收到 ' + step.id)
  }

  if (kind === 'local') {
    const opPath = pathOf(base, 'op')
    if (step.op === undefined) add(opPath, 'missing_field', 'local 步必须有 op（' + LOCAL_OPS.join(' / ') + '）')
    else if (!LOCAL_OPS.includes(step.op)) add(opPath, 'unknown_op', opPath + ' 不在本地操作白名单（' + LOCAL_OPS.join(' / ') + '）')
  } else if (kind === 'platform') {
    const toolPath = pathOf(base, 'tool')
    if (step.tool === undefined) add(toolPath, 'missing_field', 'platform 步必须有 tool（' + PLATFORM_TOOLS.join(' / ') + '）')
    else if (!PLATFORM_TOOLS.includes(step.tool)) add(toolPath, 'unknown_tool', toolPath + ' 不在平台工具白名单（' + PLATFORM_TOOLS.join(' / ') + '）')
    if (step.gate !== undefined && !GATES.includes(step.gate)) add(pathOf(base, 'gate'), 'invalid_value', pathOf(base, 'gate') + ' 只能是 ' + GATES.join(' / ') + '，收到 ' + JSON.stringify(step.gate))
  }

  validateAssertList(step, base, add)
}

function validateSteps(steps, base, add) {
  if (!Array.isArray(steps)) {
    add(base, 'invalid_type', base + ' 必须是数组')
    return
  }
  if (steps.length !== STEP_IDS.length) {
    add(base, 'step_count', base + ' 必须正好 ' + STEP_IDS.length + ' 步（' + STEP_IDS.join(' → ') + '），收到 ' + steps.length + ' 步')
  }
  steps.forEach((step, index) => validateStep(step, itemPath(base, index), STEP_IDS[index], index, add))
}

function validateDeliverables(deliverables, base, add) {
  if (!Array.isArray(deliverables)) {
    add(base, 'invalid_type', base + ' 必须是数组')
    return
  }
  const seen = new Set()
  deliverables.forEach((item, index) => {
    const itemAt = itemPath(base, index)
    if (typeof item !== 'string' || !DELIVERABLES.includes(item)) {
      add(itemAt, 'unknown_deliverable', itemAt + ' 只能是 ' + DELIVERABLES.join(' / ') + '，收到 ' + JSON.stringify(item))
      return
    }
    if (seen.has(item)) add(itemAt, 'duplicate', itemAt + ' 重复出现：' + item)
    seen.add(item)
  })
  if (!deliverables.includes('final.mp4')) {
    add(base, 'missing_deliverable', base + ' 必须含 final.mp4（没有成片就不算交付）')
  }
}

function validateJobId(spec, add) {
  const value = spec.jobId
  if (value === undefined) {
    add('jobId', 'missing_field', '缺字段：jobId（由调用方给，形如 rj_xxx，schema 不自己生成）')
    return
  }
  if (typeof value !== 'string' || value.length > 128 || !/^[A-Za-z0-9_-]+$/.test(value)) {
    add('jobId', 'invalid_value', 'jobId 只能由字母、数字、下划线、短横线组成（≤128），收到 ' + JSON.stringify(value))
  }
}

function validateCreatedAt(spec, add) {
  const value = spec.createdAt
  if (value === undefined) {
    add('createdAt', 'missing_field', '缺字段：createdAt（毫秒时间戳，buildReplicateSpec 会补）')
    return
  }
  if (!isInteger(value)) {
    add('createdAt', 'invalid_type', 'createdAt 必须是整数毫秒时间戳，收到 ' + JSON.stringify(value))
    return
  }
  if (value < 0) add('createdAt', 'out_of_range', 'createdAt 不能是负数')
}

/**
 * 严格校验一条 spec。多错一次性返回：界面把 path 标红，用户一轮改完。
 * @returns {{ ok: true, spec: object } | { ok: false, errors: Array<{ path: string, code: string, message: string }> }}
 */
export function validateReplicateSpec(spec) {
  const errors = []
  const add = (path, code, message) => {
    errors.push({ path, code, message })
  }
  if (!isPlainObject(spec)) {
    add('$', 'invalid_type', 'spec 必须是对象，收到的是 ' + describeType(spec))
    return { ok: false, errors }
  }

  checkKeys(spec, TOP_KEYS, '$', add)

  if (spec.specVersion === undefined) {
    add('specVersion', 'missing_field', '缺字段：specVersion 必须是 ' + SPEC_VERSION)
  } else if (spec.specVersion !== SPEC_VERSION) {
    add('specVersion', 'invalid_value', 'specVersion 必须是 ' + SPEC_VERSION + '，收到 ' + JSON.stringify(spec.specVersion))
  }

  validateJobId(spec, add)
  validateCreatedAt(spec, add)

  if (spec.source === undefined) add('source', 'missing_field', '缺字段：source（复刻必须有来源，schema 不替你编一条）')
  else validateSource(spec.source, 'source', add)

  if (spec.intent === undefined) add('intent', 'missing_field', '缺字段：intent')
  else validateIntent(spec.intent, 'intent', add)

  if (spec.brand !== undefined) validateBrand(spec.brand, 'brand', add)
  if (spec.assets !== undefined) validateAssets(spec.assets, 'assets', add)

  if (spec.budget === undefined) add('budget', 'missing_field', '缺字段：budget')
  else validateBudget(spec.budget, 'budget', add)

  if (spec.steps === undefined) add('steps', 'missing_field', '缺字段：steps')
  else validateSteps(spec.steps, 'steps', add)

  if (spec.deliverables === undefined) add('deliverables', 'missing_field', '缺字段：deliverables')
  else validateDeliverables(spec.deliverables, 'deliverables', add)

  return errors.length ? { ok: false, errors } : { ok: true, spec }
}

/**
 * 这条 spec 大概要花多少：本地步骤不花积分，只读工具 0 积分，写工具按 TOOL_CREDITS 计。
 * calls 是「按步骤数实际会发起的调用次数」（同一工具出现两步就算两次），
 * 不是 budget.maxCalls 那个上限——上限是用户的闸门，超没超由调用方自己比。
 * @returns {{ credits: number, calls: Record<string, number> }}
 */
export function estimateBudget(spec) {
  const calls = {}
  const steps = spec && Array.isArray(spec.steps) ? spec.steps : []
  for (const step of steps) {
    if (!isPlainObject(step) || step.kind !== 'platform') continue
    if (typeof step.tool !== 'string' || step.tool === '') continue
    calls[step.tool] = (calls[step.tool] || 0) + 1
  }
  let credits = 0
  for (const tool of Object.keys(calls)) credits += (TOOL_CREDITS[tool] || 0) * calls[tool]
  return { credits, calls }
}

function checkOneAssertion(assertion, facts) {
  switch (assertion) {
    case 'duration>0': {
      const got = numberOrNull(facts.durationSec)
      return { pass: got !== null && got > 0, got }
    }
    case 'duration<=45': {
      const got = numberOrNull(facts.durationSec)
      return { pass: got !== null && got <= 45, got }
    }
    case 'ratio=9:16':
    case 'ratio=16:9':
    case 'ratio=1:1': {
      const got = ratioText(facts.ratio)
      return { pass: got === assertion.slice('ratio='.length), got }
    }
    case 'mp4': {
      const got = typeof facts.container === 'string' ? facts.container : null
      return { pass: got !== null && hasContainer(got, 'mp4'), got }
    }
    case 'h264': {
      const got = typeof facts.codec === 'string' ? facts.codec.trim().toLowerCase() : null
      // ffprobe 的 codec_name 是 h264；部分封装/转封装工具报 avc1，同一个东西。
      return { pass: got === 'h264' || got === 'avc1', got }
    }
    case 'has_audio': {
      const got = facts.hasAudio === undefined ? null : facts.hasAudio
      return { pass: got === true, got }
    }
    case '首帧非黑': {
      const got = numberOrNull(facts.firstFrameLuma)
      return { pass: got !== null && got >= BLACK_LUMA_MIN, got }
    }
    case '字幕存在': {
      const got = facts.hasSubtitles === undefined ? (facts.subtitles === undefined ? null : facts.subtitles) : facts.hasSubtitles
      return { pass: got === true, got }
    }
    default:
      // 词表外的断言：fail-closed。宁可拦下一条本来能过的片子，也不放过没校验的东西。
      return { pass: false, got: null }
  }
}

/**
 * 按断言词表比对事实（facts 来自 ffprobe / 成片 manifest）：
 * { container, codec, durationSec, ratio, firstFrameLuma, hasAudio, hasSubtitles }
 * 缺哪个事实，对应断言就按不过算——「没读出来」不等于「没问题」。
 * @returns {{ ok: boolean, failed: Array<{ assert: string, got: unknown }> }}
 */
export function checkStepAssertions(step, facts) {
  const assertions = isPlainObject(step) && Array.isArray(step.assert) ? step.assert : []
  const source = isPlainObject(facts) ? facts : {}
  const failed = []
  for (const assertion of assertions) {
    const result = checkOneAssertion(assertion, source)
    if (!result.pass) failed.push({ assert: typeof assertion === 'string' ? assertion : String(assertion), got: result.got })
  }
  return { ok: failed.length === 0, failed }
}
