// 数据看板 v2（r357）：以「授权账号」为单位监控已发布作品的表现。
//
// 为什么推倒 v1 的模型：v1 是「登记链接 → 公开检索 → 人工确认」，它只能看到别人也能看到的那部分，
// 拿不到「我这条今天涨了多少」这种只有账号后台才有的增量。v2 换成平台账号授权：
//
//   1. 用户在平台登录后，由**本机的采集端**（浏览器扩展 / 本地执行器）读取自己账号的数据；
//   2. 采集端拿一枚一次性 collectKey 调 /api/insights/ingest，把数字推上来（服务端不登录任何平台、不存任何平台密码）；
//   3. 服务端只做三件事：存账号与作品、按天存快照、算增量与趋势。
//
// 三条硬规矩（与 v1 一致，测试也按它写）：
//   · 采不到的字段一律 null，不填 0、不估算；
//   · 只有授权账号自己的数据，别人的一条都看不到；
//   · 数字来自采集端上报，服务端不「猜」——没有快照的日子就是没有，不插值。
import fsp from 'node:fs/promises'
import path from 'node:path'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { config } from './config.mjs'
import { openDb } from './auth.mjs'
import { writeFileAtomic } from './atomic-write.mjs'

export const INSIGHT_METRICS = ['plays', 'likes', 'comments', 'shares', 'collects']

export const INSIGHT_PLATFORMS = {
  douyin: { label: '抖音', color: '#111' },
  xiaohongshu: { label: '小红书', color: '#a33838' },
  bilibili: { label: 'B站', color: '#176b43' },
  shipinhao: { label: '视频号', color: '#8a5b08' },
  kuaishou: { label: '快手', color: '#a33838' },
  youtube: { label: 'YouTube', color: '#111' },
  x: { label: 'X', color: '#111' },
  other: { label: '其它', color: '#5d5d5d' },
}

export function platformMeta(value) {
  const key = String(value || '').trim().toLowerCase()
  const meta = INSIGHT_PLATFORMS[key]
  return meta ? { platform: key, ...meta } : { platform: 'other', ...INSIGHT_PLATFORMS.other, unknown: true }
}

const storeFile = path.join(config.dataDir, 'insights.json')
const fail = (status, code, message) => Object.assign(new Error(message), { status, code })

let cache = null
async function load() {
  if (cache) return cache
  try {
    const parsed = JSON.parse(await fsp.readFile(storeFile, 'utf8'))
    cache = {
      accounts: Array.isArray(parsed.accounts) ? parsed.accounts : [],
      posts: Array.isArray(parsed.posts) ? parsed.posts : [],
    }
  } catch {
    cache = { accounts: [], posts: [] }
  }
  return cache
}

async function persist(next) {
  cache = next
  await fsp.mkdir(config.dataDir, { recursive: true })
  await writeFileAtomic(storeFile, JSON.stringify(next, null, 2), { mode: 0o666 })
}

/** 只给本人的数据：userId 不匹配的一律当不存在（不区分「没有」与「不是你的」）。 */
function own(list, userId, id) {
  return list.find((item) => item.id === id && item.userId === userId) || null
}

const num = (value) => {
  if (value === null || value === undefined || value === '') return null
  const n = Number(value)
  return Number.isFinite(n) && n >= 0 ? Math.round(n) : null
}

/** 快照表建在共享 auth.db 里（不新增数据库文件）。post_id = '*' 表示这一行是账号级（粉丝）。 */
export function ensureInsightSchema(database = openDb()) {
  database.exec(`
    CREATE TABLE IF NOT EXISTS insight_snapshots (
      user_id TEXT NOT NULL,
      account_id TEXT NOT NULL,
      post_id TEXT NOT NULL DEFAULT '*',
      day TEXT NOT NULL,
      plays INTEGER,
      likes INTEGER,
      comments INTEGER,
      shares INTEGER,
      collects INTEGER,
      followers INTEGER,
      PRIMARY KEY (user_id, account_id, post_id, day)
    );
    CREATE INDEX IF NOT EXISTS idx_insight_snap_day ON insight_snapshots(user_id, day);
  `)
  return database
}

function snapshotKey(accountId, postId) {
  return accountId + '\u0000' + postId
}

/** 读一段时间的快照，按 (账号, 作品) 分组、按天升序。 */
export function readSnapshots({ userId, accountId = '', from = '', to = '' } = {}) {
  const db = ensureInsightSchema()
  const rows = db
    .prepare(
      'SELECT account_id, post_id, day, plays, likes, comments, shares, collects, followers FROM insight_snapshots WHERE user_id = ?' +
        (accountId ? ' AND account_id = ?' : '') +
        (from ? ' AND day >= ?' : '') +
        (to ? ' AND day <= ?' : '') +
        ' ORDER BY day ASC',
    )
    .all(userId, ...[accountId, from, to].filter(Boolean))
  const map = new Map()
  for (const row of rows) {
    const key = snapshotKey(row.account_id, row.post_id)
    const list = map.get(key) || []
    list.push({
      day: String(row.day),
      plays: row.plays === null ? null : Number(row.plays),
      likes: row.likes === null ? null : Number(row.likes),
      comments: row.comments === null ? null : Number(row.comments),
      shares: row.shares === null ? null : Number(row.shares),
      collects: row.collects === null ? null : Number(row.collects),
      followers: row.followers === null ? null : Number(row.followers),
    })
    map.set(key, list)
  }
  return map
}

/** 某一天的汇总值（null 表示这一项当天没采到）。 */
export function latestOf(series) {
  return series.length ? series[series.length - 1] : null
}

/** 今天相对上一条有数据的那天涨了多少；没有前值就是 null（不拿 0 冒充）。 */
export function deltaOf(series, field) {
  if (series.length < 2) return null
  // 一条快照里可能压根没有这个字段（旧版本只推了播放），undefined 当「没采到」，
  // 不能当成 0 去减：那样会算出 NaN（r357 的单测第一次就这么红的）。
  const last = series[series.length - 1][field]
  const prev = series[series.length - 2][field]
  if (!Number.isFinite(last) || !Number.isFinite(prev)) return null
  return last - prev
}

/** 近 N 天的序列（缺的日子保留 null，不插值）。 */
export function seriesWindow(series, days, today = todayKey()) {
  const out = []
  for (let i = days - 1; i >= 0; i -= 1) {
    const day = shiftDay(today, -i)
    const hit = series.find((item) => item.day === day) || null
    out.push({ day, value: hit })
  }
  return out
}

export function todayKey(now = new Date()) {
  const y = now.getFullYear()
  const m = String(now.getMonth() + 1).padStart(2, '0')
  const d = String(now.getDate()).padStart(2, '0')
  return y + '-' + m + '-' + d
}

export function shiftDay(day, offset) {
  const [y, m, d] = String(day).split('-').map(Number)
  const date = new Date(y, (m || 1) - 1, d || 1)
  date.setDate(date.getDate() + offset)
  const yy = date.getFullYear()
  const mm = String(date.getMonth() + 1).padStart(2, '0')
  const dd = String(date.getDate()).padStart(2, '0')
  return yy + '-' + mm + '-' + dd
}

// ---------- 账号 ----------

export async function listAccounts(userId) {
  const store = await load()
  return store.accounts.filter((item) => item.userId === userId)
}

export async function createAccount({ userId, platform, nickname = '', authMode = 'session', now = Date.now() }) {
  const meta = platformMeta(platform)
  if (meta.unknown) throw fail(400, 'INSIGHT_PLATFORM', '不认识的平台：' + platform)
  const name = String(nickname || '').trim().slice(0, 40)
  const store = await load()
  const account = {
    id: 'acc_' + randomUUID().slice(0, 8),
    userId,
    platform: meta.platform,
    platformLabel: meta.label,
    nickname: name || meta.label + '账号',
    authMode: ['session', 'agent', 'manual'].includes(authMode) ? authMode : 'session',
    status: 'pending',
    createdAt: now,
    lastIngestAt: null,
  }
  // 采集端用这枚 key 上报：只给看一次，服务端只存它的 sha256。
  const collectKey = 'vqi_' + randomBytes(24).toString('base64url')
  account.collectKeyHash = createHash('sha256').update(collectKey).digest('hex')
  store.accounts = [account, ...store.accounts]
  await persist(store)
  const { collectKeyHash, ...safe } = account
  return { account: safe, collectKey }
}

export async function removeAccount({ userId, accountId }) {
  const store = await load()
  const account = own(store.accounts, userId, accountId)
  if (!account) throw fail(404, 'INSIGHT_ACCOUNT', '没有这个账号')
  store.accounts = store.accounts.filter((item) => item.id !== accountId)
  store.posts = store.posts.filter((item) => item.accountId !== accountId)
  await persist(store)
  ensureInsightSchema().prepare('DELETE FROM insight_snapshots WHERE user_id = ? AND account_id = ?').run(userId, accountId)
  return { ok: true }
}

export async function accountByCollectKey(key) {
  const hash = createHash('sha256').update(String(key || '')).digest('hex')
  const store = await load()
  return store.accounts.find((item) => item.collectKeyHash === hash) || null
}

// ---------- 作品 ----------

export async function listPosts(userId, { accountId = '' } = {}) {
  const store = await load()
  return store.posts.filter((item) => item.userId === userId && (!accountId || item.accountId === accountId))
}

export async function createPost({ userId, accountId, title = '', url = '', publishedAt = '', cover = '', now = Date.now() }) {
  const store = await load()
  const account = own(store.accounts, userId, accountId)
  if (!account) throw fail(404, 'INSIGHT_ACCOUNT', '没有这个账号')
  const link = String(url || '').trim().slice(0, 500)
  const existing = link ? store.posts.find((item) => item.userId === userId && item.url === link) : null
  if (existing) return { post: existing, created: false }
  const post = {
    id: 'post_' + randomUUID().slice(0, 8),
    userId,
    accountId: account.id,
    platform: account.platform,
    platformLabel: account.platformLabel,
    title: String(title || '').trim().slice(0, 120) || '未命名作品',
    url: link,
    cover: String(cover || '').slice(0, 500),
    publishedAt: String(publishedAt || '').slice(0, 10),
    createdAt: now,
  }
  store.posts = [post, ...store.posts]
  await persist(store)
  return { post, created: true }
}

// ---------- 采集上报 ----------

/**
 * 采集端一次上报：账号级粉丝 + 若干作品的当日数字。
 * day 缺省为今天；同一天重复上报是覆盖（采集端可以一天推多次，最后一次为准）。
 */
export async function ingest({ account, day = todayKey(), followers = null, posts = [], now = Date.now() }) {
  if (!account) throw fail(401, 'INSIGHT_KEY', '采集密钥无效')
  const store = await load()
  const userId = account.userId
  const rows = []
  const fans = num(followers)
  rows.push({ postId: '*', plays: null, likes: null, comments: null, shares: null, collects: null, followers: fans })
  const touched = []
  for (const item of Array.isArray(posts) ? posts : []) {
    const link = String(item?.url || '').trim().slice(0, 500)
    const title = String(item?.title || '').trim().slice(0, 120)
    let post = link ? store.posts.find((p) => p.userId === userId && p.url === link) : null
    if (!post) {
      post = {
        id: 'post_' + randomUUID().slice(0, 8),
        userId,
        accountId: account.id,
        platform: account.platform,
        platformLabel: account.platformLabel,
        title: title || '未命名作品',
        url: link,
        cover: String(item?.cover || '').slice(0, 500),
        publishedAt: String(item?.publishedAt || '').slice(0, 10),
        createdAt: now,
      }
      store.posts = [post, ...store.posts]
    }
    touched.push(post.id)
    rows.push({
      postId: post.id,
      plays: num(item?.plays),
      likes: num(item?.likes),
      comments: num(item?.comments),
      shares: num(item?.shares),
      collects: num(item?.collects),
      followers: null,
    })
  }
  account.lastIngestAt = now
  account.status = 'authorized'
  await persist(store)

  const db = ensureInsightSchema()
  const upsert = db.prepare(
    'INSERT INTO insight_snapshots (user_id, account_id, post_id, day, plays, likes, comments, shares, collects, followers)' +
      ' VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)' +
      ' ON CONFLICT(user_id, account_id, post_id, day) DO UPDATE SET' +
      ' plays = excluded.plays, likes = excluded.likes, comments = excluded.comments,' +
      ' shares = excluded.shares, collects = excluded.collects, followers = excluded.followers',
  )
  for (const row of rows) {
    upsert.run(userId, account.id, row.postId, String(day), row.plays, row.likes, row.comments, row.shares, row.collects, row.followers)
  }
  return { ok: true, day: String(day), posts: touched.length, followers: fans }
}

// ---------- 汇总 ----------

/**
 * 看板聚合：全部纯函数，输入是账号 / 作品 / 快照，输出是页面直接画的数据。
 * 采不到的字段保留 null，页面据此写「未采集」。
 */
export function buildOverview({ accounts = [], posts = [], snapshots = new Map(), today = todayKey(), days = 7 } = {}) {
  const accountRows = accounts.map((account) => {
    const fanSeries = (snapshots.get(snapshotKey(account.id, '*')) || []).map((row) => ({ day: row.day, followers: row.followers }))
    const latestFans = latestOf(fanSeries)?.followers ?? null
    const fansDelta = deltaOf(fanSeries, 'followers')
    const mine = posts.filter((post) => post.accountId === account.id)
    let plays = null
    let interactions = null
    for (const post of mine) {
      const series = snapshots.get(snapshotKey(account.id, post.id)) || []
      const last = latestOf(series)
      if (!last) continue
      if (last.plays !== null) plays = (plays || 0) + last.plays
      const add = (last.likes || 0) + (last.comments || 0) + (last.shares || 0) + (last.collects || 0)
      interactions = (interactions || 0) + add
    }
    const spark = seriesWindow(fanSeries, days, today).map((item) => item.value?.followers ?? null)
    return {
      ...account,
      followers: latestFans,
      fansDelta,
      posts: mine.length,
      plays,
      interactions,
      engagement: plays && interactions !== null ? Number((interactions / plays * 100).toFixed(1)) : null,
      spark,
    }
  })

  const postRows = posts
    .map((post) => {
      const series = snapshots.get(snapshotKey(post.accountId, post.id)) || []
      const last = latestOf(series)
      const prev = series.length > 1 ? series[series.length - 2] : null
      const deltaFor = (field) =>
        last && prev && Number.isFinite(last[field]) && Number.isFinite(prev[field]) ? last[field] - prev[field] : null
      const interactions = last
        ? (last.likes || 0) + (last.comments || 0) + (last.shares || 0) + (last.collects || 0)
        : null
      return {
        ...post,
        plays: last ? last.plays : null,
        likes: last ? last.likes : null,
        comments: last ? last.comments : null,
        shares: last ? last.shares : null,
        collects: last ? last.collects : null,
        interactions,
        playsDelta: deltaFor('plays'),
        likesDelta: deltaFor('likes'),
        day: last ? last.day : '',
        collected: Boolean(last),
      }
    })
    .sort((a, b) => String(b.day).localeCompare(String(a.day)) || String(b.createdAt || 0).localeCompare(String(a.createdAt || 0)))

  const sum = (values) => {
    const nums = values.filter((v) => typeof v === 'number' && Number.isFinite(v))
    return nums.length ? nums.reduce((a, b) => a + b, 0) : null
  }
  const kpis = {
    plays: sum(postRows.map((p) => p.plays)),
    interactions: sum(postRows.map((p) => p.interactions)),
    followers: sum(accountRows.map((a) => a.followers)),
    posts: postRows.length,
    accounts: accountRows.length,
    collectedPosts: postRows.filter((p) => p.collected).length,
    todayPlaysDelta: sum(postRows.map((p) => p.playsDelta)),
    todayFansDelta: sum(accountRows.map((a) => a.fansDelta)),
  }
  return { accounts: accountRows, posts: postRows, kpis }
}

/** 单条作品详情：五个指标各自的总值、今日增量、近 N 天序列。 */
export function buildPostDetail({ post, account = null, snapshots = new Map(), days = 30, today = todayKey() } = {}) {
  const series = snapshots.get(snapshotKey(post.accountId, post.id)) || []
  const metrics = INSIGHT_METRICS.map((field) => ({
    metric: field,
    total: latestOf(series)?.[field] ?? null,
    delta: deltaOf(series, field),
    window: seriesWindow(series, days, today).map((item) => ({ day: item.day, value: item.value?.[field] ?? null })),
  }))
  return {
    post,
    account,
    metrics,
    days,
    collected: series.length > 0,
    lastDay: latestOf(series)?.day || '',
    series: seriesWindow(series, days, today).map((item) => item.value || { day: item.day, plays: null, likes: null, comments: null, shares: null, collects: null }),
  }
}
