// 发布合规评审（r384）：判定「这条内容能不能发」，不是评画面好不好看。
//
// 三条设计原则：
//   1. 结论只给三档：可发布 / 需修改 / 不可发布；**发不发由用户决定**，这里只判定并写清依据。
//   2. 每条命中都要有依据（平台规范 / 广告法条款），不说「建议优化」这种没法执行的话。
//   3. 规则是数据：平台差异写在 PLATFORM_PROFILES 与 PLATFORM_REDLINES 里，加平台只加数据。
//
// 判定级别：block = 平台会拒审/限流（不可发布）；fix = 会被限流或降权（需修改）；pass = 通过。

export type CompliancePlatform = 'douyin' | 'xiaohongshu' | 'shipinhao' | 'kuaishou' | 'bilibili' | 'youtube'
export type ComplianceContent = 'video' | 'image' | 'text'
export type FindingLevel = 'block' | 'fix' | 'pass'

export interface ComplianceInput {
  platform: CompliancePlatform
  content: ComplianceContent
  title: string
  script: string
  durationSec: number | null
  aspect: string
  hasAiLabel: boolean
  hasOriginalClaim: boolean
  coverTextRatio: number | null
}

export interface Finding {
  id: string
  level: FindingLevel
  title: string
  detail: string
  basis: string
  fix?: string
}

export interface ComplianceReport {
  platform: CompliancePlatform
  verdict: 'pass' | 'fix' | 'block'
  findings: Finding[]
  checkedAt: number
}

export const PLATFORM_PROFILES: Record<CompliancePlatform, {
  label: string
  duration: [number, number] | null
  aspects: string[]
  titleMax: number
  aiLabelRequired: boolean
  originalClaimRequired: boolean
}> = {
  douyin: { label: '抖音', duration: [6, 180], aspects: ['9:16', '1:1', '16:9'], titleMax: 55, aiLabelRequired: true, originalClaimRequired: false },
  xiaohongshu: { label: '小红书', duration: [6, 300], aspects: ['9:16', '3:4', '1:1'], titleMax: 20, aiLabelRequired: true, originalClaimRequired: false },
  shipinhao: { label: '视频号', duration: [6, 1800], aspects: ['9:16', '16:9', '1:1'], titleMax: 30, aiLabelRequired: true, originalClaimRequired: false },
  kuaishou: { label: '快手', duration: [6, 180], aspects: ['9:16', '16:9'], titleMax: 40, aiLabelRequired: true, originalClaimRequired: false },
  bilibili: { label: 'B站', duration: [6, 3600], aspects: ['16:9', '9:16'], titleMax: 80, aiLabelRequired: false, originalClaimRequired: true },
  youtube: { label: 'YouTube', duration: [1, 43200], aspects: ['16:9', '9:16', '1:1'], titleMax: 100, aiLabelRequired: false, originalClaimRequired: false },
}

// 平台红线词：这些词在各平台被明确限流或拒审（法务口径，可增删）
export const PLATFORM_REDLINES: Record<CompliancePlatform, { words: string[]; why: string }> = {
  douyin: {
    words: ['同款', '平替', '必买', '秒杀', '全网最低', '最便宜', '国家一级', '官方指定'],
    why: '抖音对「同款 / 平替 / 全网最低」这类品牌与价格指向词做限流处理（商业内容规范 4.2）',
  },
  xiaohongshu: {
    words: ['平替', '保姆级', '绝了', '无敌', '祛斑', '美白', '根治', '包治'],
    why: '小红书把「平替 / 保姆级 / 绝了」列为营销限流词；医疗与美妆功效宣称需资质（社区规范 3.1 / 3.4）',
  },
  shipinhao: {
    words: ['分享给好友', '点赞领', '转发抽奖', '关注领', '公众号', '扫码加'],
    why: '视频号禁止诱导分享/关注与站外导流（运营规范 2.3 / 2.5）',
  },
  kuaishou: {
    words: ['同款', '全网最低', '秒杀', '必买', '点击下方链接'],
    why: '快手对价格诱导与站外导流做限流（社区管理规定 5.2）',
  },
  bilibili: {
    words: ['点赞过万', '三连抽奖', '点击下方', '加微信'],
    why: 'B站禁止诱导互动与站外导流；商业内容需标注「广告」（社区规则 4.1）',
  },
  youtube: {
    words: ['click here', 'free money', 'guaranteed income', 'subscribe to win'],
    why: 'YouTube 禁止误导性标题与诱导性导流（Spam & Deceptive Practices）',
  },
}

// 通用违禁：广告法极限词、医疗功效承诺、金融收益承诺、赌博与迷信
export const COMMON_RULES = [
  { id: 'absolute-words', words: ['最', '第一', '顶级', '唯一', '国家级', '极致', '100%'], why: '《广告法》第九条禁止使用「国家级 / 最高级 / 最佳」等绝对化用语', level: 'block' as FindingLevel },
  { id: 'medical-claim', words: ['治疗', '根治', '药到病除', '无副作用', '包治'], why: '医疗与保健功效宣称需资质，否则属虚假宣传（《广告法》第十七条）', level: 'block' as FindingLevel },
  { id: 'finance-claim', words: ['稳定收益', '保本', '躺赚', '稳赚', '日入过万'], why: '金融类收益承诺属违规（《广告法》第二十五条）', level: 'block' as FindingLevel },
  { id: 'gambling', words: ['博彩', '赌球', '下注', '返水'], why: '赌博相关内容平台一律不通过', level: 'block' as FindingLevel },
]

const CONTACT_PATTERNS: { id: string; re: RegExp; why: string }[] = [
  { id: 'phone', re: /1[3-9]\d{9}/, why: '正文出现手机号属于站外引流（平台运营规范禁止）' },
  { id: 'wechat', re: /(微信|加V|vx|V信|企微)[^\n]{0,6}([a-zA-Z0-9_-]{5,}|扫码)/i, why: '引导加微信/私域导流，多数平台限流' },
  { id: 'link', re: /(https?:\/\/|www\.)\S+/, why: '正文放外部链接，属站外导流' },
  { id: 'qrcode', re: /(二维码|扫码)[^\n]{0,6}(关注|添加|进群|领取)/, why: '诱导扫码，属违规导流' },
]

function hits(text: string, words: string[]): string[] {
  const source = String(text || '')
  return words.filter((word) => source.includes(word))
}

const levelRank: Record<FindingLevel, number> = { pass: 0, fix: 1, block: 2 }

/** 跑一次合规检查：纯函数，页面与服务端都能用 */
export function checkCompliance(input: ComplianceInput): ComplianceReport {
  const profile = PLATFORM_PROFILES[input.platform]
  const findings: Finding[] = []
  const title = String(input.title || '')
  const script = String(input.script || '')
  const allText = title + '\n' + script

  // 1) 平台红线词
  for (const [platform, rule] of Object.entries(PLATFORM_REDLINES) as [CompliancePlatform, { words: string[]; why: string }][]) {
    if (platform !== input.platform) continue
    const found = hits(allText, rule.words)
    if (found.length) {
      findings.push({
        id: 'platform-redline',
        level: 'block',
        title: '命中平台红线词：' + found.join(' / '),
        detail: '这些词会被平台限流或拒审，务必改掉。',
        basis: rule.why,
        fix: '换成不指向品牌、不做价格比较的说法（例如「同类风格」代替「平替」）。',
      })
    }
  }

  // 2) 通用违禁（极限词 / 医疗 / 金融 / 赌博）
  for (const rule of COMMON_RULES) {
    const found = hits(allText, rule.words)
    if (found.length) {
      findings.push({
        id: rule.id,
        level: rule.level,
        title: '命中违禁表述：' + found.join(' / '),
        detail: '这类表述属于法规明确禁止的范围。',
        basis: rule.why,
        fix: '删掉或改成可举证的客观描述（有第三方检测就说「经 XX 检测」）。',
      })
    }
  }

  // 3) 站外导流
  for (const pattern of CONTACT_PATTERNS) {
    const match = allText.match(pattern.re)
    if (match) {
      findings.push({
        id: 'offsite-' + pattern.id,
        level: 'block',
        title: '出现站外导流：' + match[0].slice(0, 24),
        detail: '正文里出现了联系方式或外部地址。',
        basis: pattern.why,
        fix: '删掉联系方式；需要承接就放在平台内的主页或店铺。',
      })
    }
  }

  // 4) AI 生成标识（国内平台硬要求）
  if (profile.aiLabelRequired && input.content !== 'text' && !input.hasAiLabel) {
    findings.push({
      id: 'ai-label',
      level: 'fix',
      title: '没有标注 AI 生成',
      detail: '画面或文案由 AI 生成时必须标注，否则会被判为「未标识合成内容」。',
      basis: '抖音/小红书/视频号/快手 2025 年起要求对 AI 生成内容做显著标识',
      fix: '在封面或片头加「AI 生成」角标，并在发布设置里勾选「包含 AI 生成内容」。',
    })
  }

  // 5) 时长与比例
  if (profile.duration && input.content === 'video' && input.durationSec !== null) {
    const [min, max] = profile.duration
    if (input.durationSec < min || input.durationSec > max) {
      findings.push({
        id: 'duration',
        level: 'fix',
        title: '时长 ' + input.durationSec + 's 不在 ' + min + '–' + max + 's',
        detail: '超出平台推荐的时长区间，完播率与推荐权重都会掉。',
        basis: profile.label + ' 发布规范：建议 ' + min + '–' + max + ' 秒',
        fix: '剪到 ' + min + '–' + Math.min(max, 180) + ' 秒，或改成系列分条发。',
      })
    }
  }
  if (input.aspect && !profile.aspects.includes(input.aspect)) {
    findings.push({
      id: 'aspect',
      level: 'fix',
      title: '比例 ' + input.aspect + ' 不是该平台主用比例',
      detail: '不是主用比例的素材会被裁切或加黑边。',
      basis: profile.label + ' 主用比例：' + profile.aspects.join(' / '),
      fix: '按 ' + profile.aspects[0] + ' 重导出。',
    })
  }

  // 6) 标题长度
  if (title.length > profile.titleMax) {
    findings.push({
      id: 'title-length',
      level: 'fix',
      title: '标题 ' + title.length + ' 字，超过 ' + profile.titleMax + ' 字',
      detail: '超长标题在列表页会被截断，关键信息看不到。',
      basis: profile.label + ' 标题展示上限约 ' + profile.titleMax + ' 字',
      fix: '把前 ' + profile.titleMax + ' 字当成唯一能看到的标题去写。',
    })
  }

  // 7) 封面文字占比
  if (input.content !== 'text' && input.coverTextRatio !== null && input.coverTextRatio > 20) {
    findings.push({
      id: 'cover-text',
      level: 'fix',
      title: '封面文字占比 ' + input.coverTextRatio + '%（建议 ≤20%）',
      detail: '文字压图的封面在信息流里更容易被判低质。',
      basis: '各平台封面规范：文字面积不超过封面的 1/5',
      fix: '把卖点压成 4–6 个字，或改成纯画面封面。',
    })
  }

  // 8) 原创 / 搬运声明
  if (profile.originalClaimRequired && input.content === 'video' && !input.hasOriginalClaim) {
    findings.push({
      id: 'original',
      level: 'fix',
      title: '没有声明原创或搬运',
      detail: '转载别人的素材需要授权与声明，否则会被判搬运。',
      basis: profile.label + ' 原创与转载规范',
      fix: '在简介里写明素材来源与授权，或只用自己的素材。',
    })
  }

  const worst = findings.reduce<FindingLevel>((acc, item) => (levelRank[item.level] > levelRank[acc] ? item.level : acc), 'pass')
  const verdict = worst === 'block' ? 'block' : worst === 'fix' ? 'fix' : 'pass'

  return {
    platform: input.platform,
    verdict,
    findings,
    checkedAt: Date.now(),
  }
}

export const VERDICT_META: Record<ComplianceReport['verdict'], { label: string; tone: 'pass' | 'warn' | 'fail'; line: string }> = {
  pass: { label: '可发布', tone: 'pass', line: '没发现问题。发不发由你决定。' },
  fix: { label: '需修改', tone: 'warn', line: '有几项会被限流或降权，改完再发更稳。' },
  block: { label: '不可发布', tone: 'fail', line: '命中平台红线或法规禁止项，发出去大概率被拒审。' },
}
