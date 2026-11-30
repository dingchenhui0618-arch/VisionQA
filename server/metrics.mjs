// 数据看板 v1（契约 docs/replicate-spec-v1-2026-11-30.md §4）：
// 登记上线链接 → 检索候选 → 用户确认 → 按天写公开指标快照 → 看板。
//
// 三条硬规矩（测试与页面都按它写）：
//   1. 采不到的字段一律 null，不填 0、不估算；快照带 missing / missingFields。
//   2. 检索结果只是候选：标题相似度 ≥ 0.72 且作者名匹配才进「待确认」；
//      用户确认之前绝不写快照（防看板上出现别人的数据）。
//   3. 链接按 projectId 索引，落 DATA_DIR/metrics-links.json，只有登记人看得见、采得到。
//
// 生产事实：Node 22.12 + node:sqlite（不引新依赖）；上游检索走注入的 searchMedia，
// 默认 server/redfox.mjs —— 本模块自己不发任何网络请求，测试用假上游即可做到 0 次真实调用。
import fsp from 'node:fs/promises'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { config } from './config.mjs'
import { openDb } from './auth.mjs'
import { writeFileAtomic } from './atomic-write.mjs'

/** 标题相似度阈值：契约 §4 写死 0.72；改它必须先改文档。 */
export const SIMILARITY_THRESHOLD = 0.72

/** 一条作品最多登记 6 条链接（契约 §4：postedLinks 最多 6 条）。 */
export const MAX_LINKS_PER_PROJECT = 6

/** 快照的五个指标列，顺序与建表、响应完全一致。 */
export const METRIC_FIELDS = ['plays', 'likes', 'comments', 'shares', 'collects']

/**
 * 平台白名单：只有抖音 / 小红书走自动检索，其余平台标「手动」。
 * 未知平台一律拒绝登记，免得看板上冒出一条谁也采不到的链接。
 */
export const PLATFORMS = {
  douyin: { label: '抖音', auto: true },
  xiaohongshu: { label: '小红书', auto: true },
  shipinhao: { label: '视频号', auto: false },
  kuaishou: { label: '快手', auto: false },
  bilibili: { label: 'B站', auto: false },
  weibo: { label: '微博', auto: false },
  other: { label: '其它平台', auto: false },
}

export function platformOf(value) {
  const key = String(value ?? '').trim().toLowerCase()
  const meta = PLATFORMS[key]
  if (!meta) return { platform: key || 'other', label: '未知平台', auto: false, known: false }
  return { platform: key, label: meta.label, auto: meta.auto, known: true }
}

const linksFile = path.join(config.dataDir, 'metrics-links.json')

const fail = (status, code, message) => Object.assign(new Error(message), { status, code })

// ---------- 文本相似度 ----------
// 中文标题没有空格：按「字符 2-gram 集合」做 Dice 系数（2*交集 / 两边大小和）。
// 比编辑距离稳：少一个字只少两个 gram，不会因为插一句话整段判 0。
export function normalizeTitle(value) {
  return String(value ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s\u3000]+/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, '')
}

function bigrams(text) {
  const chars = Array.from(text)
  const grams = new Set()
  if (!chars.length) return grams
  if (chars.length === 1) {
    grams.add(chars[0])
    return grams
  }
  for (let index = 0; index < chars.length - 1; index += 1) grams.add(chars[index] + chars[index + 1])
  return grams
}

/** 标题相似度 0–1。空标题返回 0：宁可判不相似，也不能让空串命中所有候选。 */
export function titleSimilarity(left, right) {
  const a = bigrams(normalizeTitle(left))
  const b = bigrams(normalizeTitle(right))
  if (!a.size || !b.size) return 0
  let shared = 0
  for (const gram of a) if (b.has(gram)) shared += 1
  return (2 * shared) / (a.size + b.size)
}

function normalizeAuthor(value) {
  return String(value ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s\u3000]+/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, '')
}

/** 作者名匹配：规范化后完全一致才算（宁严勿松，认错作品比少一条候选更糟）。 */
export function authorMatches(expected, actual) {
  const left = normalizeAuthor(expected)
  const right = normalizeAuthor(actual)
  if (!left || !right) return false
  return left === right
}

/**
 * 一条检索结果算不算候选：标题相似度 ≥ 0.72，且作者名匹配。
 * 链接没登记作者名时 authorMatch 为 null —— 这条规矩要求作者名匹配，但没登记就无从核对，
 * 所以只交给用户确认，不自动入库（页面会标「作者未核对」）。
 */
export function matchCandidate({ title, author = '', item = {}, similarityOf = titleSimilarity }) {
  const similarity = Number(similarityOf(title, item?.title))
  const authorMatch = author ? authorMatches(author, item?.author) : null
  return {
    ok: similarity >= SIMILARITY_THRESHOLD && authorMatch !== false,
    similarity,
    authorMatch,
  }
}

// ---------- 存储：链接 ----------
let storeCache = null
let readError = null
let writeChain = Promise.resolve()

function emptyStore() {
  return { version: 1, projects: {} }
}

function normalizeStore(raw) {
  const out = emptyStore()
  const projects = raw && typeof raw.projects === 'object' && raw.projects ? raw.projects : {}
  for (const [projectId, list] of Object.entries(projects)) {
    if (!Array.isArray(list)) continue
    out.projects[projectId] = list
      .filter((item) => item && item.id && item.userId && item.url)
      .map((item) => ({
        id: String(item.id),
        userId: String(item.userId),
        projectId: String(item.projectId || projectId),
        platform: String(item.platform || 'other'),
        url: String(item.url),
        title: String(item.title || ''),
        author: String(item.author || ''),
        at: String(item.at || ''),
        lastSearchAt: String(item.lastSearchAt || ''),
        lastSearchStatus: String(item.lastSearchStatus || ''),
        lastError: String(item.lastError || ''),
        lastCollectedAt: String(item.lastCollectedAt || ''),
        pending: item.pending && Array.isArray(item.pending.candidates)
          ? {
              at: String(item.pending.at || ''),
              keyword: String(item.pending.keyword || ''),
              candidates: item.pending.candidates,
            }
          : null,
      }))
  }
  return out
}

async function loadStore() {
  if (storeCache) return storeCache
  try {
    const text = await fsp.readFile(linksFile, 'utf8')
    storeCache = normalizeStore(JSON.parse(text))
    readError = null
  } catch (error) {
    if (error?.code === 'ENOENT') {
      storeCache = emptyStore()
      readError = null
    } else {
      // 读不出来的旧文件绝不能被一次新登记覆盖：停手，让调用方看到错误。
      readError = error
      throw error
    }
  }
  return storeCache
}

async function persist(next) {
  if (readError) throw readError
  storeCache = next
  await enqueueWrite(async () => {
    await fsp.mkdir(config.dataDir, { recursive: true })
    await writeFileAtomic(linksFile, JSON.stringify(next, null, 2), { mode: 0o666 })
  })
}

function enqueueWrite(task) {
  const running = writeChain.then(task, task)
  writeChain = running.catch(() => {})
  return running
}

function viewOf(link) {
  const meta = platformOf(link.platform)
  return {
    id: link.id,
    projectId: link.projectId,
    platform: link.platform,
    platformLabel: meta.label,
    auto: meta.auto,
    url: link.url,
    title: link.title,
    author: link.author,
    at: link.at,
    lastSearchAt: link.lastSearchAt,
    lastSearchStatus: link.lastSearchStatus,
    lastError: link.lastError,
    lastCollectedAt: link.lastCollectedAt,
    pending: link.pending
      ? {
          at: link.pending.at,
          keyword: link.pending.keyword,
          candidates: link.pending.candidates.map(candidateView),
        }
      : null,
  }
}

function candidateView(candidate) {
  const missingFields = METRIC_FIELDS.filter((field) => candidate?.stats?.[field] === null || candidate?.stats?.[field] === undefined)
  return {
    id: String(candidate?.id || ''),
    url: String(candidate?.url || ''),
    title: String(candidate?.title || ''),
    author: String(candidate?.author || ''),
    publishedAt: String(candidate?.publishedAt || ''),
    similarity: Number(candidate?.similarity) || 0,
    authorMatch: candidate?.authorMatch === true ? true : candidate?.authorMatch === false ? false : null,
    stats: {
      plays: candidate?.stats?.plays ?? null,
      likes: candidate?.stats?.likes ?? null,
      comments: candidate?.stats?.comments ?? null,
      shares: candidate?.stats?.shares ?? null,
      collects: candidate?.stats?.collects ?? null,
    },
    missing: missingFields.length > 0,
    missingFields,
  }
}

function linksOfUser(store, userId) {
  const out = []
  for (const list of Object.values(store.projects)) {
    for (const link of list) if (link.userId === userId) out.push(link)
  }
  out.sort((a, b) => String(b.at).localeCompare(String(a.at)))
  return out
}

/** 当前账号的链接；给了 projectId 就只看那条作品。 */
export async function listLinks({ userId, projectId = '' } = {}) {
  const store = await loadStore()
  const scope = String(projectId || '')
  const links = linksOfUser(store, String(userId))
    .filter((link) => !scope || link.projectId === scope)
    .map(viewOf)
  return links
}

function assertProjectId(value) {
  const projectId = String(value ?? '').trim()
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(projectId)) throw fail(400, 'BAD_PROJECT', '缺少有效的 projectId')
  return projectId
}

function assertUrl(value) {
  const url = String(value ?? '').trim()
  if (!url || url.length > 500) throw fail(400, 'BAD_URL', '链接不能为空，且不超过 500 个字符')
  let parsed
  try {
    parsed = new URL(url)
  } catch {
    throw fail(400, 'BAD_URL', '链接不是合法 URL')
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw fail(400, 'BAD_URL', '只支持 http / https 链接')
  if (!parsed.hostname) throw fail(400, 'BAD_URL', '链接缺少域名')
  return url
}

function assertTitle(value) {
  const title = String(value ?? '').replace(/\s+/g, ' ').trim()
  if (!title) throw fail(400, 'BAD_TITLE', '标题不能为空：自动采集靠标题检索')
  return title.slice(0, 120)
}

function assertPlatform(value) {
  const meta = platformOf(value)
  if (!meta.known) throw fail(400, 'BAD_PLATFORM', '暂不支持这个平台；可选：' + Object.keys(PLATFORMS).join(' / '))
  return meta.platform
}

/** 登记一条上线链接。同一条作品下 URL 不能重复；最多 6 条。 */
export async function addLink({ userId, projectId, platform, url, title, author = '', at = new Date().toISOString() } = {}) {
  if (!userId) throw fail(401, 'NO_USER', '未登录')
  const scope = assertProjectId(projectId)
  const targetUrl = assertUrl(url)
  const store = await loadStore()
  const bucket = store.projects[scope] || (store.projects[scope] = [])
  const mine = bucket.filter((link) => link.userId === String(userId))
  // 先报重复、再报上限：已经登记过的链接，用户该看到的是「这条登记过了」
  if (mine.some((link) => link.url === targetUrl)) {
    throw fail(409, 'LINK_EXISTS', '这条链接已经登记过了')
  }
  if (mine.length >= MAX_LINKS_PER_PROJECT) {
    throw fail(409, 'LINK_LIMIT', '一条作品最多登记 ' + MAX_LINKS_PER_PROJECT + ' 条链接')
  }
  const link = {
    id: 'ml_' + randomUUID().replace(/-/g, '').slice(0, 12),
    userId: String(userId),
    projectId: scope,
    platform: assertPlatform(platform),
    url: targetUrl,
    title: assertTitle(title),
    author: String(author ?? '').replace(/\s+/g, ' ').trim().slice(0, 60),
    at: String(at),
    lastSearchAt: '',
    lastSearchStatus: '',
    lastError: '',
    lastCollectedAt: '',
    pending: null,
  }
  bucket.push(link)
  await persist(store)
  return viewOf(link)
}

/** 删除登记：链接与它的快照一起删（用户删了作品链接，不该还留着它的指标）。 */
export async function deleteLink({ userId, projectId, linkId } = {}) {
  const scope = String(projectId ?? '').trim()
  const id = String(linkId ?? '').trim()
  const store = await loadStore()
  const bucket = store.projects[scope] || []
  const index = bucket.findIndex((link) => link.id === id && link.userId === String(userId))
  if (index < 0) throw fail(404, 'LINK_NOT_FOUND', '这条链接不存在，或不属于当前账号')
  const [removed] = bucket.splice(index, 1)
  if (!bucket.length) delete store.projects[scope]
  await persist(store)
  const db = ensureMetricsSchema()
  db.prepare('DELETE FROM metric_snapshots WHERE user_id = ? AND project_id = ? AND url = ?')
    .run(String(userId), scope, removed.url)
  return viewOf(removed)
}

// ---------- 存储：快照 ----------
/** metric_snapshots 建在已有的 auth.db 里（复用 openDb()，不新增数据库文件）。 */
export function ensureMetricsSchema(database = openDb()) {
  database.exec(`
    CREATE TABLE IF NOT EXISTS metric_snapshots (
      user_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      platform TEXT NOT NULL,
      url TEXT NOT NULL,
      at TEXT NOT NULL,
      plays INTEGER,
      likes INTEGER,
      comments INTEGER,
      shares INTEGER,
      collects INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_metric_snapshots_project ON metric_snapshots(user_id, project_id, at);
  `)
  return database
}

function metricValue(value, platform, field) {
  // 小红书没有播放量：检索结果里它是 0 占位，必须记成 null（未采集），不能写成 0。
  if (platform === 'xiaohongshu' && field === 'plays') return null
  if (typeof value === 'number') return Number.isFinite(value) && value >= 0 ? Math.round(value) : null
  if (typeof value === 'string' && value.trim()) {
    const parsed = Number(value.replace(/,/g, ''))
    return Number.isFinite(parsed) && parsed >= 0 ? Math.round(parsed) : null
  }
  return null
}

/** 一条快照的对外形状：缺失字段为 null，并带 missing / missingFields。 */
export function snapshotView(row = {}) {
  const metrics = {}
  for (const field of METRIC_FIELDS) {
    const value = row?.[field]
    metrics[field] = typeof value === 'number' && Number.isFinite(value) ? value : null
  }
  const missingFields = METRIC_FIELDS.filter((field) => metrics[field] === null)
  const at = String(row?.at || '')
  return {
    projectId: String(row?.project_id ?? row?.projectId ?? ''),
    platform: String(row?.platform || ''),
    platformLabel: platformOf(row?.platform).label,
    url: String(row?.url || ''),
    at,
    day: at.slice(0, 10),
    ...metrics,
    missing: missingFields.length > 0,
    missingFields,
  }
}

/**
 * 写当天快照：同一天同链接只留一条（重复采集覆盖当天），跨天各留一条。
 * 日粒度是契约 §4 的口径；date 取 at 的 UTC 前缀，与全站 ISO 时间一致。
 */
export function writeSnapshot({ userId, projectId, platform, url, at, stats = {} } = {}) {
  const db = ensureMetricsSchema()
  const day = String(at).slice(0, 10)
  const values = METRIC_FIELDS.map((field) => stats?.[field] ?? null)
  db.exec('BEGIN IMMEDIATE')
  try {
    db.prepare('DELETE FROM metric_snapshots WHERE user_id = ? AND project_id = ? AND url = ? AND substr(at, 1, 10) = ?')
      .run(String(userId), String(projectId), String(url), day)
    db.prepare(`INSERT INTO metric_snapshots (user_id, project_id, platform, url, at, plays, likes, comments, shares, collects)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(String(userId), String(projectId), String(platform), String(url), String(at), ...values)
    db.exec('COMMIT')
  } catch (error) {
    try { db.exec('ROLLBACK') } catch { /* 回滚失败也把原始错误抛出去 */ }
    throw error
  }
  return snapshotView({
    project_id: projectId,
    platform,
    url,
    at,
    plays: values[0],
    likes: values[1],
    comments: values[2],
    shares: values[3],
    collects: values[4],
  })
}

function snapshotRows({ userId, projectId = '' } = {}) {
  const db = ensureMetricsSchema()
  const rows = projectId
    ? db.prepare('SELECT * FROM metric_snapshots WHERE user_id = ? AND project_id = ? ORDER BY at ASC, url ASC').all(String(userId), String(projectId))
    : db.prepare('SELECT * FROM metric_snapshots WHERE user_id = ? ORDER BY at ASC, url ASC').all(String(userId))
  return rows
}

// ---------- 采集：检索 → 候选 ----------
function keywordOf(title) {
  return String(title || '').replace(/\s+/g, ' ').trim().slice(0, 20)
}

function candidateStats(platform, stats) {
  const out = {}
  for (const field of METRIC_FIELDS) out[field] = metricValue(stats?.[field], platform, field)
  return out
}

function findOwnedLink(store, { userId, projectId, linkId }) {
  const bucket = store.projects[String(projectId)] || []
  const link = bucket.find((item) => item.id === String(linkId) && item.userId === String(userId))
  if (!link) throw fail(404, 'LINK_NOT_FOUND', '这条链接不存在，或不属于当前账号')
  return link
}

/**
 * 检索一次，只产生候选、不写快照。
 * 调用方给的 searchMedia 与生产同形：({ platform, keyword }) → { items }。
 */
export async function searchCandidates({ userId, projectId, linkId, searchMedia, at = new Date().toISOString() } = {}) {
  if (typeof searchMedia !== 'function') throw fail(500, 'NO_SEARCH', '采集通道没有配置')
  const store = await loadStore()
  const link = findOwnedLink(store, { userId, projectId, linkId })
  const meta = platformOf(link.platform)
  if (!meta.auto) {
    link.lastSearchAt = String(at)
    link.lastSearchStatus = 'manual'
    await persist(store)
    throw fail(400, 'PLATFORM_MANUAL', '「' + meta.label + '」不自动采集：目前只有抖音 / 小红书支持，其它平台标记为手动')
  }
  const keyword = keywordOf(link.title)
  let result
  try {
    result = await searchMedia({ platform: link.platform, keyword })
  } catch (error) {
    link.lastSearchAt = String(at)
    link.lastSearchStatus = 'error'
    link.lastError = String(error?.message || '检索失败').slice(0, 200)
    await persist(store)
    throw fail(502, error?.code || 'SEARCH_FAILED', link.lastError)
  }
  const items = Array.isArray(result) ? result : Array.isArray(result?.items) ? result.items : []
  const candidates = []
  for (const item of items) {
    if (!item || typeof item !== 'object') continue
    const match = matchCandidate({ title: link.title, author: link.author, item })
    if (!match.ok) continue
    const stats = candidateStats(link.platform, item.stats)
    const digest = createHash('sha1').update([link.platform, item.url || '', item.title || ''].join('|')).digest('hex').slice(0, 12)
    const missingFields = METRIC_FIELDS.filter((field) => stats[field] === null)
    candidates.push({
      id: 'mc_' + digest,
      url: String(item.url || '').slice(0, 500),
      title: String(item.title || '').slice(0, 120),
      author: String(item.author || '').slice(0, 60),
      publishedAt: String(item.publishedAt || ''),
      similarity: Math.round(match.similarity * 1000) / 1000,
      authorMatch: match.authorMatch,
      stats,
      missing: missingFields.length > 0,
      missingFields,
    })
  }
  candidates.sort((a, b) => b.similarity - a.similarity)
  const kept = candidates.slice(0, 8)
  link.pending = kept.length ? { at: String(at), keyword, candidates: kept } : null
  link.lastSearchAt = String(at)
  link.lastSearchStatus = kept.length ? 'found' : 'none'
  link.lastError = ''
  await persist(store)
  return { link: viewOf(link), keyword, candidates: kept.map(candidateView) }
}

/** 用户确认一条候选后才写快照；同一天重复确认覆盖当天，不新增行。 */
export async function confirmCandidate({ userId, projectId, linkId, candidateId = '', at = new Date().toISOString() } = {}) {
  const store = await loadStore()
  const link = findOwnedLink(store, { userId, projectId, linkId })
  const pending = link.pending
  if (!pending || !pending.candidates.length) {
    throw fail(409, 'NO_PENDING', '这条链接还没有待确认的候选：先检索一次')
  }
  let candidate
  if (candidateId) {
    candidate = pending.candidates.find((item) => item.id === String(candidateId))
    if (!candidate) throw fail(409, 'CANDIDATE_NOT_FOUND', '这条候选已经过期，重新检索一次')
  } else if (pending.candidates.length === 1) {
    candidate = pending.candidates[0]
  } else {
    throw fail(400, 'NEED_CANDIDATE', '有多条候选，请指定要确认的那一条')
  }
  const snapshot = writeSnapshot({
    userId,
    projectId: link.projectId,
    platform: link.platform,
    url: link.url,
    at: String(at),
    stats: candidate.stats,
  })
  link.pending = null
  link.lastCollectedAt = String(at)
  link.lastSearchStatus = 'confirmed'
  // 第一次确认时把作者名学下来：以后同一链接的检索就有得比对了。
  if (!link.author && candidate.author) link.author = candidate.author
  await persist(store)
  return { link: viewOf(link), snapshot }
}

// ---------- 展示：趋势 / 概览 ----------
export async function projectSeries({ userId, projectId } = {}) {
  const scope = String(projectId || '')
  const store = await loadStore()
  const links = linksOfUser(store, String(userId)).filter((link) => link.projectId === scope)
  const rows = snapshotRows({ userId, projectId: scope }).map(snapshotView)
  const points = rows.map((row) => ({ ...row }))
  return {
    projectId: scope,
    collected: points.length > 0,
    links: links.map((link) => {
      const meta = platformOf(link.platform)
      return {
        id: link.id,
        url: link.url,
        title: link.title,
        platform: link.platform,
        platformLabel: meta.label,
        auto: meta.auto,
        points: points.filter((row) => row.url === link.url),
      }
    }),
    points,
  }
}

/**
 * 每万播放成本 = 成本 / 播放 × 10000。
 * 播放缺失或为 0 一律返回 null：这里不返回 Infinity，也不拿 0 当「免费」。
 */
export function costPerTenThousandViews(costCredits, plays) {
  if (costCredits === null || costCredits === undefined) return null
  if (plays === null || plays === undefined) return null
  const cost = Number(costCredits)
  const views = Number(plays)
  if (!Number.isFinite(cost) || cost < 0) return null
  if (!Number.isFinite(views) || views <= 0) return null
  return Math.round((cost * 10000 / views) * 100) / 100
}

function numberOrNull(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

/**
 * 看板概览：每条作品一行 + 顶部合计 + 待确认候选。
 * 播放要所有链接都采到才算完整，否则为 null（partial coverage 写在 collectedLinks/totalLinks）；
 * 成本 / 耗时 / 评审分来自传入的 facts，读不到就是 null，绝不补 0。
 */
export function buildOverview({ links = [], snapshots = [], projects = [], facts = {} } = {}) {
  const projectMap = new Map((Array.isArray(projects) ? projects : []).map((project) => [String(project?.id ?? project?.projectId ?? ''), project]))
  const grouped = new Map()
  for (const link of Array.isArray(links) ? links : []) {
    if (!link || !link.projectId) continue
    const key = String(link.projectId)
    if (!grouped.has(key)) grouped.set(key, [])
    grouped.get(key).push(link)
  }
  const latest = new Map()
  for (const row of Array.isArray(snapshots) ? snapshots : []) {
    const key = String(row?.projectId || '') + '\u0000' + String(row?.url || '')
    const previous = latest.get(key)
    if (!previous || String(row.at) >= String(previous.at)) latest.set(key, row)
  }
  const rows = []
  const pending = []
  for (const [projectId, projectLinks] of grouped) {
    const info = projectMap.get(projectId)
    const title = String(info?.title || '')
    const linkRows = projectLinks.map((link) => {
      const meta = platformOf(link.platform)
      const snap = latest.get(projectId + '\u0000' + String(link.url)) || null
      return {
        id: String(link.id || ''),
        url: String(link.url || ''),
        title: String(link.title || ''),
        author: String(link.author || ''),
        platform: meta.platform,
        platformLabel: meta.label,
        auto: meta.auto,
        lastSearchAt: String(link.lastSearchAt || ''),
        lastSearchStatus: String(link.lastSearchStatus || ''),
        lastError: String(link.lastError || ''),
        collected: Boolean(snap),
        at: snap ? String(snap.at) : '',
        plays: snap ? snap.plays : null,
        likes: snap ? snap.likes : null,
        comments: snap ? snap.comments : null,
        shares: snap ? snap.shares : null,
        collects: snap ? snap.collects : null,
        missing: snap ? Boolean(snap.missing) : true,
        pending: Boolean(link.pending && Array.isArray(link.pending.candidates) && link.pending.candidates.length),
      }
    })
    for (const link of projectLinks) {
      if (!link.pending || !Array.isArray(link.pending.candidates) || !link.pending.candidates.length) continue
      pending.push({
        projectId,
        projectTitle: title,
        linkId: String(link.id || ''),
        linkTitle: String(link.title || ''),
        platform: platformOf(link.platform).platform,
        platformLabel: platformOf(link.platform).label,
        at: String(link.pending.at || ''),
        keyword: String(link.pending.keyword || ''),
        candidates: link.pending.candidates.map(candidateView),
      })
    }
    const collected = linkRows.filter((link) => link.collected)
    // 播放量按「已采到的部分」求和：小红书接口不返回播放量，一条小红书链接不该把整行/整页的数字拖成「—」。
    // 有部分链接没有播放量时标 playsPartial，界面据此写「只算已采集的部分」——求和不是估算，装作完整才是。
    const playValues = linkRows.map((link) => link.plays).filter((value) => typeof value === 'number' && Number.isFinite(value))
    const plays = playValues.length ? playValues.reduce((sum, value) => sum + value, 0) : null
    const playsPartial = plays !== null && playValues.length < linkRows.length
    const fact = (facts && facts[projectId]) || {}
    const costCredits = numberOrNull(fact.costCredits)
    const durationMs = numberOrNull(fact.durationMs)
    const reviewScore = numberOrNull(fact.reviewScore)
    const platforms = [...new Set(linkRows.map((link) => link.platform))]
    const missingFields = []
    if (plays === null) missingFields.push('plays')
    if (costCredits === null) missingFields.push('costCredits')
    if (durationMs === null) missingFields.push('durationMs')
    rows.push({
      projectId,
      title,
      platforms,
      platform: platforms.length === 1 ? platforms[0] : platforms.length ? 'mixed' : '',
      platformLabels: platforms.map((platform) => platformOf(platform).label),
      costCredits,
      durationMs,
      reviewScore,
      reviewScoreSource: reviewScore === null ? '' : 'judge.publishRisk',
      plays,
      playsPartial,
      costPerTenThousandViews: costPerTenThousandViews(costCredits, plays),
      links: linkRows,
      totalLinks: linkRows.length,
      collectedLinks: collected.length,
      missing: missingFields.length > 0,
      missingFields,
      latestAt: collected.reduce((max, link) => (link.at > max ? link.at : max), ''),
    })
  }
  rows.sort((a, b) => String(b.latestAt).localeCompare(String(a.latestAt)) || String(a.title).localeCompare(String(b.title)))
  const allCosts = rows.map((row) => row.costCredits)
  const allPlays = rows.map((row) => row.plays).filter((value) => typeof value === 'number' && Number.isFinite(value))
  const costCredits = rows.length === 0 ? 0 : allCosts.every((value) => typeof value === 'number') ? allCosts.reduce((sum, value) => sum + value, 0) : null
  // 合计同样只加「有播放量」的那些行；一条都没有就是 null（显示 —），部分就标 partial。
  const plays = allPlays.length ? allPlays.reduce((sum, value) => sum + value, 0) : null
  // 合计 partial 有两种来源：有的作品整行没有播放量，或者某一行本身只是部分求和（小红书那条）
  const playsPartial = plays !== null && (allPlays.length < rows.length || rows.some((row) => row.playsPartial === true))
  return {
    projects: rows,
    pending,
    totals: {
      projects: rows.length,
      costCredits,
      plays,
      playsPartial,
      costPerTenThousandViews: costPerTenThousandViews(costCredits, plays),
      totalLinks: rows.reduce((sum, row) => sum + row.totalLinks, 0),
      collectedLinks: rows.reduce((sum, row) => sum + row.collectedLinks, 0),
      missing: plays === null,
    },
  }
}

/** 服务端一次读全：链接 + 快照 + 作品行 + facts。 */
export async function projectOverview({ userId, projects = [], facts = {} } = {}) {
  const store = await loadStore()
  const known = new Set((Array.isArray(projects) ? projects : []).map((project) => String(project?.id || '')))
  // 作品被删之后，它名下的链接与快照不再进看板：概览只答「还存在的作品」。
  // 数据本身留在库里，等以后有人做清理任务时再处理。
  const links = linksOfUser(store, String(userId)).filter((link) => known.has(link.projectId))
  const snapshots = snapshotRows({ userId }).map(snapshotView)
  return buildOverview({ links, snapshots, projects, facts })
}
