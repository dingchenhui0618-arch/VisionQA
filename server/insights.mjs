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
import { sealSecret, openSecret } from './keyvault.mjs'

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
let cacheAt = 0
const CACHE_TTL_MS = 1000
async function load() {
  // 只用 1 秒的短缓存挡住同一请求里的重复读；超过就重新读盘。
  // （r373：之前是无条件缓存，另一个进程写进去的账号要等重启才看得见，B站卡片因此消失过）
  if (cache && Date.now() - cacheAt < CACHE_TTL_MS) return cache
  try {
    const parsed = JSON.parse(await fsp.readFile(storeFile, 'utf8'))
    cache = {
      accounts: Array.isArray(parsed.accounts) ? parsed.accounts : [],
      posts: Array.isArray(parsed.posts) ? parsed.posts : [],
    }
  } catch {
    cache = { accounts: [], posts: [] }
  }
  cacheAt = Date.now()
  return cache
}

async function persist(next) {
  cache = next
  cacheAt = Date.now()
  await fsp.mkdir(config.dataDir, { recursive: true })
  await writeFileAtomic(storeFile, JSON.stringify(next, null, 2), { mode: 0o666 })
}

/** 只给本人的数据：userId 不匹配的一律当不存在（不区分「没有」与「不是你的」）。 */
function own(list, userId, id) {
  return list.find((item) => item.id === id && item.userId === userId) || null
}

/** 表格里的数字口径：1.2万 / 3.4亿 / 1,234 / — / 空；认不出就是 null（不拿 0 冒充） */
export function parseCount(raw) {
  if (raw === null || raw === undefined) return null
  let text = String(raw).trim().replace(/\s+/g, '')
  if (!text) return null
  if (/^(?:—|-|--|–|暂无|未知|N\/A)$/.test(text)) return null
  let scale = 1
  if (/万/.test(text)) scale = 10000
  else if (/亿/.test(text)) scale = 100000000
  text = text.replace(/万|亿|次|播放|点赞|评论|分享|转发|收藏|粉丝/g, '').replace(/[，,]/g, '').replace(/\+$/, '')
  const match = text.match(/-?\d+(?:\.\d+)?/)
  if (!match) return null
  const value = Number(match[0])
  if (!Number.isFinite(value) || value < 0) return null
  return Math.round(value * scale)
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
export async function ingest({ account, day = todayKey(), followers = null, posts = [], table = '', now = Date.now(), reusePostId = '' }) {
  if (!account) throw fail(401, 'INSIGHT_KEY', '采集密钥无效')
  // r375：采集端可以直接把「页面上那张表」的原文发过来（TSV），服务端用 parseInsightTable 解析，
  // 列名规则只维护这一处。导入类的行没有作品链接，用「标题+日期」当去重键。
  if (table && String(table).trim()) {
    const parsed = parseInsightTable(table)
    if (!parsed.posts.length) throw fail(400, 'INSIGHT_TABLE', '表格里没读出作品：至少要有一列标题和一列播放/观看')
    const store = await load()
    const touched = []
    for (const item of parsed.posts) {
      const key = String(item.title) + '|' + String(item.publishedAt || '')
      let post = store.posts.find((candidate) => candidate.userId === account.userId && candidate.accountId === account.id && candidate.importKey === key)
      if (!post) {
        post = {
          id: 'post_' + randomUUID().slice(0, 8),
          userId: account.userId,
          accountId: account.id,
          platform: account.platform,
          platformLabel: account.platformLabel,
          title: item.title,
          url: '',
          cover: '',
          publishedAt: item.publishedAt || '',
          importKey: key,
          imported: true,
          createdAt: now,
        }
        store.posts = [post, ...store.posts]
      }
      touched.push(post.id)
      const db = ensureInsightSchema()
      db.prepare(
        'INSERT INTO insight_snapshots (user_id, account_id, post_id, day, plays, likes, comments, shares, collects, followers)' +
          ' VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)' +
          ' ON CONFLICT(user_id, account_id, post_id, day) DO UPDATE SET' +
          ' plays = excluded.plays, likes = excluded.likes, comments = excluded.comments,' +
          ' shares = excluded.shares, collects = excluded.collects, followers = excluded.followers',
      ).run(account.userId, account.id, post.id, String(day), item.plays, item.likes, item.comments, item.shares, item.collects, null)
    }
    // 整表上报时粉丝是单独传的：这里要写账号级那一行，否则看板粉丝永远是「—」（r380 的坑）
    const fans = num(followers)
    if (fans !== null) {
      ensureInsightSchema().prepare(
        'INSERT INTO insight_snapshots (user_id, account_id, post_id, day, plays, likes, comments, shares, collects, followers)' +
          ' VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)' +
          ' ON CONFLICT(user_id, account_id, post_id, day) DO UPDATE SET followers = excluded.followers',
      ).run(account.userId, account.id, '*', String(day), null, null, null, null, null, fans)
    }
    account.lastIngestAt = now
    account.status = 'authorized'
    account.lastCollect = { at: now, ok: true, posts: touched.length, message: '采集端表格' }
    await persist(store)
    return { ok: true, day: String(day), posts: touched.length, source: 'table' }
  }
  const store = await load()
  const userId = account.userId
  const rows = []
  const fans = num(followers)
  // r377：粉丝读不到时不要写一行 followers=null —— 那会把昨天 17,987 这条覆盖成「未读到」，
  // 看板上粉丝就从数字变成「—」。只在这一项真读到数字时才落库。
  if (fans !== null) {
    rows.push({ postId: '*', plays: null, likes: null, comments: null, shares: null, collects: null, followers: fans })
  }
  const touched = []
  for (const item of Array.isArray(posts) ? posts : []) {
    const link = String(item?.url || '').trim().slice(0, 500)
    const title = String(item?.title || '').trim().slice(0, 120)
    let post = reusePostId ? store.posts.find((p) => p.id === reusePostId) : null
    if (!post) post = link ? store.posts.find((p) => p.userId === userId && p.url === link) : null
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


// ---------- 服务端采集（r367）：照麦田那条路——用户把平台登录态（Cookie）交给平台，服务端抓 ----------
//
// 和扩展那条路的区别：数字不再依赖用户开着浏览器。代价是我们要**保管**用户的平台登录态，
// 所以：① 用 keyvault 的 sealSecret 加密封存（与上游密钥同一套）；② 任何接口都不回明文，
// 只回「有没有接通 / 什么时候验证过」；③ 用户随时可以「清除登录态」，那一刻就把密文删掉。

const DOUYIN_LIST_URL = 'https://creator.douyin.com/janus/douyin/creator/pc/work_list?status=0&count=20&scene=star_atlas'
// 粉丝总数不跟作品列表在一起：这个接口的顶层就有 follower_count（2026-12-02 实测 17988）
const DOUYIN_PROFILE_URL = 'https://creator.douyin.com/aweme/v1/creator/user/info/'

const UA_FALLBACK = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36'

/** 把 Cookie 头里的键值对拆开，至少要有一个像样的登录态域 */
export function looksLikeDouyinCookie(cookie) {
  const text = String(cookie || '').trim()
  if (!text || text.length < 20) return false
  if (/\n/.test(text)) return false
  const needed = ['sessionid', 'sessionid_ss', 'sid_tt', 'passport_csrf_token', 'ttwid', 'uid_tt']
  const names = text.split(';').map((part) => part.split('=')[0].trim()).filter(Boolean)
  return needed.some((name) => names.includes(name))
}

function douyinDay(epochSeconds) {
  const value = Number(epochSeconds)
  if (!Number.isFinite(value) || value <= 0) return ''
  const date = new Date(value * 1000)
  const y = date.getFullYear()
  const m = String(date.getMonth() + 1).padStart(2, '0')
  const d = String(date.getDate()).padStart(2, '0')
  return y + '-' + m + '-' + d
}

/** 从接口原文里取出「精确的 aweme_id」（item_id 是数字，超过 2^53 会被 JS 抹平） */
export function awemeIdsFromText(text) {
  const ids = []
  const pattern = /"aweme_id":"(\d+)"/g
  let match
  while ((match = pattern.exec(String(text || '')))) {
    if (ids[ids.length - 1] !== match[1]) ids.push(match[1])
  }
  return ids
}

/** 纯函数：把 work_list 的响应原文转成 posts（测试直接喂它） */
export function douyinPostsFromPayload(text) {
  let json
  try { json = JSON.parse(text) } catch { return { posts: [], hasMore: false, cursor: 0 } }
  const items = Array.isArray(json.items) ? json.items : []
  const ids = awemeIdsFromText(text)
  const posts = []
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index] || {}
    const metrics = item.metrics || {}
    const id = ids[index] || ''
    const title = String(item.description || '').split('\n')[0].replace(/\s+/g, ' ').trim().slice(0, 100)
    if (!id || !title) continue
    posts.push({
      url: 'https://www.douyin.com/video/' + id,
      title,
      publishedAt: douyinDay(item.create_time),
      plays: num(metrics.view_count),
      likes: num(metrics.like_count),
      comments: num(metrics.comment_count),
      shares: num(metrics.share_count),
      collects: num(metrics.favorite_count),
    })
  }
  return { posts, hasMore: Boolean(json.has_more), cursor: Number(json.max_cursor) || 0 }
}

/** 纯函数：从账号信息响应里取粉丝数（顶层有 follower_count，没有就返回 null，不拿 0 冒充） */
export function douyinFollowersFromPayload(text) {
  let json
  try { json = JSON.parse(text) } catch { return null }
  const scan = (node, depth) => {
    if (!node || typeof node !== 'object' || depth > 4) return null
    for (const key of Object.keys(node)) {
      const value = node[key]
      if (/^(follower_count|fans_count|fans|followers)$/i.test(key) && typeof value === 'number' && value >= 0) return value
      if (value && typeof value === 'object') {
        const hit = scan(value, depth + 1)
        if (hit !== null) return hit
      }
    }
    return null
  }
  return scan(json, 0)
}

/** 用登录态读账号信息（粉丝 / 昵称）；失败只影响这两项，不影响作品采集 */
export async function fetchDouyinProfile({ cookie, userAgent = '', fetchImpl = globalThis.fetch } = {}) {
  if (!cookie) return { followers: null, nickname: '' }
  try {
    const response = await fetchImpl(DOUYIN_PROFILE_URL, {
      headers: {
        cookie,
        'user-agent': userAgent || UA_FALLBACK,
        referer: 'https://creator.douyin.com/creator-micro/data-center/operation',
        accept: 'application/json, text/plain, */*',
      },
    })
    if (!response.ok) return { followers: null, nickname: '' }
    const text = await response.text()
    return { followers: douyinFollowersFromPayload(text), nickname: douyinNicknameFromPayload(text) }
  } catch {
    return { followers: null, nickname: '' }
  }
}

function douyinNicknameFromPayload(text) {
  let json
  try { json = JSON.parse(text) } catch { return '' }
  const scan = (node, depth) => {
    if (!node || typeof node !== 'object' || depth > 4) return ''
    if (typeof node.nickname === 'string' && node.nickname.trim()) return node.nickname.trim().slice(0, 40)
    for (const key of Object.keys(node)) {
      const value = node[key]
      if (value && typeof value === 'object') {
        const hit = scan(value, depth + 1)
        if (hit) return hit
      }
    }
    return ''
  }
  return scan(json, 0)
}

/** 用登录态抓一页（失败抛错，错误里带 HTTP 码，方便上层区分「登录态过期」与「网络问题」） */
export async function fetchDouyinWorkList({ cookie, userAgent = '', maxPages = 4, fetchImpl = globalThis.fetch, now = Date.now() } = {}) {
  if (!cookie) throw fail(401, 'INSIGHT_AUTH', '没有登录态')
  let cursor = 0
  let posts = []
  let pages = 0
  while (pages < maxPages) {
    const response = await fetchImpl(DOUYIN_LIST_URL + '&max_cursor=' + encodeURIComponent(String(cursor)), {
      headers: {
        cookie,
        'user-agent': userAgent || UA_FALLBACK,
        referer: 'https://creator.douyin.com/creator-micro/content/manage',
        accept: 'application/json, text/plain, */*',
      },
    })
    if (!response.ok) throw fail(response.status === 401 || response.status === 403 ? 401 : 502, 'INSIGHT_AUTH', '平台拒绝了这次读取（HTTP ' + response.status + '），登录态可能已经过期')
    const text = await response.text()
    const page = douyinPostsFromPayload(text)
    posts = posts.concat(page.posts)
    pages += 1
    if (!page.hasMore || !page.posts.length) break
    cursor = page.cursor
  }
  // 粉丝与昵称单独一个接口；读不到就是 null，不影响作品
  const profile = await fetchDouyinProfile({ cookie, userAgent, fetchImpl })
  return { posts, pages, fetchedAt: now, followers: profile.followers, nickname: profile.nickname }
}

/** 保存登录态：先真抓一次验证，成功才加密落库（验证失败绝不存） */
// 平台 → 采集器（新增平台只要在这里挂一条，其余流程不动）
export const COOKIE_COLLECTORS = {
  douyin: {
    looksLike: looksLikeDouyinCookie,
    collect: (options) => fetchDouyinWorkList(options),
    probeHint: '这不像一份抖音登录态：请复制请求头里的整段 Cookie（要包含 sessionid 之类的字段）',
  },
  bilibili: {
    looksLike: looksLikeBilibiliCookie,
    collect: (options) => fetchBilibiliWorks(options),
    probeHint: '这不像一份 B站登录态：请复制的 Cookie 里要包含 SESSDATA',
  },
}

/** 这个平台能不能用服务端登录态采集（页面据此只允许选已接通的那些） */
export function supportsCookieCollect(platform) {
  return Object.prototype.hasOwnProperty.call(COOKIE_COLLECTORS, String(platform || ''))
}

export async function authorizeByCookie({ userId, accountId, cookie, userAgent = '', fetchImpl } = {}) {
  const store = await load()
  const account = own(store.accounts, userId, accountId)
  if (!account) throw fail(404, 'INSIGHT_ACCOUNT', '没有这个账号')
  const collector = COOKIE_COLLECTORS[account.platform]
  if (!collector) throw fail(400, 'INSIGHT_PLATFORM', '这个平台还不支持服务端采集（已支持的：抖音、B站）')
  const trimmed = String(cookie || '').trim()
  if (!collector.looksLike(trimmed)) throw fail(400, 'INSIGHT_COOKIE', collector.probeHint)
  const probe = await collector.collect({ cookie: trimmed, userAgent, maxPages: 1, fetchImpl })
  // B站允许 0 稿件（新号常见）：只要接口认这份登录态（nav code=0）就放行，采集时自然会有 0 条
  if (!probe.posts.length && account.platform === 'douyin') {
    throw fail(400, 'INSIGHT_COOKIE', '登录态能读到接口，但一条作品都没解析出来；请确认这是创作者账号、且已发布作品')
  }
  account.auth = {
    mode: 'cookie',
    cipher: sealSecret(trimmed),
    userAgent: String(userAgent || '').slice(0, 200),
    sealedAt: Date.now(),
    checkedAt: Date.now(),
  }
  account.status = 'authorized'
  account.lastIngestAt = Date.now()
  account.lastCollect = { at: Date.now(), ok: true, posts: probe.posts.length, message: '' }
  await persist(store)
  // 验证时读到的这一批直接入库：用户点完「保存并验证」就该看到数字，而不是还要再点一次「采集一次」
  await ingest({ account, day: todayKey(), followers: probe.followers ?? null, posts: probe.posts, now: Date.now() })
  return { ok: true, posts: probe.posts.length, followers: probe.followers ?? null }
}

/** 手动补粉丝（r381）：平台页面/接口都读不到粉丝时，让用户自己填一个，写当天账号级快照 */
export async function setFollowersManual({ userId, accountId, followers, now = Date.now() } = {}) {
  const store = await load()
  const account = own(store.accounts, userId, accountId)
  if (!account) throw fail(404, 'INSIGHT_ACCOUNT', '没有这个账号')
  const value = num(followers)
  if (value === null) throw fail(400, 'INSIGHT_FOLLOWERS', '粉丝数要是非负整数')
  ensureInsightSchema()
    .prepare(
      'INSERT INTO insight_snapshots (user_id, account_id, post_id, day, plays, likes, comments, shares, collects, followers)' +
        ' VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)' +
        ' ON CONFLICT(user_id, account_id, post_id, day) DO UPDATE SET followers = excluded.followers',
    )
    .run(userId, account.id, '*', String(todayKey(new Date(now))), null, null, null, null, null, value)
  account.status = 'authorized'
  await persist(store)
  return { ok: true, followers: value, day: todayKey(new Date(now)) }
}

/** 清掉登录态（用户点「清除」时立刻删密文，不保留任何副本） */
export async function revokeCookie({ userId, accountId } = {}) {
  const store = await load()
  const account = own(store.accounts, userId, accountId)
  if (!account) throw fail(404, 'INSIGHT_ACCOUNT', '没有这个账号')
  delete account.auth
  account.status = 'pending'
  await persist(store)
  return { ok: true }
}


// ---------- B站（r371） ----------
// 2026-12-02 实测（用用户登录态）：
//   https://api.bilibili.com/x/web-interface/nav        → { code:0, data:{ mid, uname } }
//   https://api.bilibili.com/x/relation/stat?vmid=…     → { code:0, data:{ follower, following } }
//   https://member.bilibili.com/x/web/archives?...      → { code:0, data:{ arc_audits:[ { Archive, stat } ] } }
// 用户这个账号当前 0 稿件、0 粉丝，所以「有稿件的形状」是按 B站公开的 Archive/stat 结构写的，
// 解析全程防御式：取不到就是 null，不拿 0 冒充。

const BILI_NAV_URL = 'https://api.bilibili.com/x/web-interface/nav'
const BILI_ARCHIVES_URL = 'https://member.bilibili.com/x/web/archives?status=is_pubing,pubed&pn=1&ps=20&coop=1&interactive=1'

export function looksLikeBilibiliCookie(cookie) {
  const text = String(cookie || '').trim()
  if (!text || text.length < 20 || /\n/.test(text)) return false
  const names = text.split(';').map((part) => part.split('=')[0].trim()).filter(Boolean)
  return names.includes('SESSDATA')
}

/** 纯函数：把 archives 响应转成 posts（有稿件时才有内容） */
export function bilibiliPostsFromPayload(text) {
  let json
  try { json = JSON.parse(text) } catch { return [] }
  const list = (json.data && json.data.arc_audits) || []
  const posts = []
  for (const raw of list) {
    const item = raw.Archive || raw
    const stat = raw.stat || item.stat || {}
    const bvid = String(item.bvid || raw.bvid || '')
    const title = String(item.title || '').replace(/\s+/g, ' ').trim().slice(0, 100)
    if (!bvid || !title) continue
    posts.push({
      url: 'https://www.bilibili.com/video/' + bvid,
      title,
      publishedAt: douyinDay(item.ctime || raw.ctime || raw.ptime || 0),
      plays: num(stat.view),
      likes: num(stat.like),
      comments: num(stat.reply),
      shares: num(stat.share),
      collects: num(stat.favorite),
    })
  }
  return posts
}

/** 纯函数：nav + relation/stat 两个响应 → { nickname, followers } */
export function bilibiliProfileFromPayload(navText, statText) {
  let nav = {}
  let stat = {}
  try { nav = JSON.parse(navText) } catch { nav = {} }
  try { stat = JSON.parse(statText) } catch { stat = {} }
  const data = nav.data || {}
  const relation = stat.data || {}
  return {
    nickname: typeof data.uname === 'string' ? data.uname.slice(0, 40) : '',
    followers: num(relation.follower),
    mid: data.mid ? String(data.mid) : '',
  }
}

export async function fetchBilibiliWorks({ cookie, userAgent = '', fetchImpl = globalThis.fetch, now = Date.now() } = {}) {
  if (!cookie) throw fail(401, 'INSIGHT_AUTH', '没有登录态')
  const headers = {
    cookie,
    'user-agent': userAgent || UA_FALLBACK,
    referer: 'https://member.bilibili.com/platform/upload-manager/article',
    accept: 'application/json, text/plain, */*',
  }
  const navResponse = await fetchImpl(BILI_NAV_URL, { headers })
  if (!navResponse.ok) throw fail(401, 'INSIGHT_AUTH', 'B站拒绝了这次读取（HTTP ' + navResponse.status + '）')
  const navText = await navResponse.text()
  const navJson = (() => { try { return JSON.parse(navText) } catch { return {} } })()
  if (navJson.code !== 0) throw fail(401, 'INSIGHT_AUTH', 'B站说还没登录（code ' + navJson.code + '），请重新复制登录态')
  const mid = navJson.data && navJson.data.mid
  let statText = ''
  if (mid) {
    const statResponse = await fetchImpl('https://api.bilibili.com/x/relation/stat?vmid=' + encodeURIComponent(String(mid)), { headers })
    if (statResponse.ok) statText = await statResponse.text()
  }
  const archivesResponse = await fetchImpl(BILI_ARCHIVES_URL, { headers })
  const archivesText = archivesResponse.ok ? await archivesResponse.text() : ''
  const posts = bilibiliPostsFromPayload(archivesText)
  const profile = bilibiliProfileFromPayload(navText, statText)
  return { posts, followers: profile.followers, nickname: profile.nickname, fetchedAt: now, pages: 1 }
}


// ---------- 表格导入（r372）：平台无关的最后一条路 ----------
// 小红书那类「接口要 x-s 签名」的平台，服务端直连是墙；但它们的后台数据页一定能看、能复制。
// 于是做一个通用入口：用户从数据页全选复制（或导出 CSV 用 Excel 打开再复制），粘进来即可。
// 列名按中文别识别（播放/播放量/观看/阅读…），数字支持 1.2万 / 3.4亿 / 千分位；「合计」行自动跳过。

// 别名按优先级排列：小红书那张表里「曝光」和「观看」同时存在，播放要取「观看」而不是曝光。
const COLUMN_ALIASES = {
  title: ['笔记基础信息', '标题', '笔记标题', '作品名称', '视频标题', '稿件标题', '作品', '笔记', '内容'],
  publishedAt: ['发布时间', '发布日期', '创建时间', '发布日', '时间', '日期'],
  plays: ['观看量', '观看', '播放量', '播放', '浏览量', '阅读量', '阅读', '曝光量', '曝光'],
  likes: ['点赞量', '点赞', '赞', '喜欢'],
  comments: ['评论量', '评论', '留言', '回复'],
  shares: ['分享量', '分享', '转发量', '转发'],
  collects: ['收藏量', '收藏', '搜藏'],
}

function splitTableLine(line, delimiter) {
  const cells = []
  let current = ''
  let quoted = false
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index]
    if (char === '"') {
      if (quoted && line[index + 1] === '"') { current += '"'; index += 1 }
      else quoted = !quoted
      continue
    }
    if (char === delimiter && !quoted) { cells.push(current); current = ''; continue }
    current += char
  }
  cells.push(current)
  return cells.map((cell) => cell.trim())
}

/** 纯函数：把粘贴进来的表格文本解析成 posts（列名认中文别名，缺列就是 null） */
export function parseInsightTable(text) {
  const raw = String(text || '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')
  const lines = raw.split('\n').filter((line) => line.trim())
  if (lines.length < 2) return { posts: [], columns: {}, skipped: lines.length }
  const delimiter = lines[0].includes('\t') ? '\t' : (lines[0].includes(',') ? ',' : '\t')
  const header = splitTableLine(lines[0], delimiter)
  const columns = {}
  for (const [field, aliases] of Object.entries(COLUMN_ALIASES)) {
    // 按别名的优先级挑列：先找优先级最高的那个别名，找不到再降级
    for (const alias of aliases) {
      const index = header.findIndex((cell) => cell.includes(alias))
      if (index >= 0) { columns[field] = index; break }
    }
  }
  if (columns.title === undefined || columns.plays === undefined) return { posts: [], columns, skipped: lines.length }
  const posts = []
  for (const line of lines.slice(1)) {
    if (/^合计|^总计|^全部|^汇总/.test(line.trim())) continue
    const cells = splitTableLine(line, delimiter)
    // 小红书这类表格把「标题 + 发布于 2026-11-30 18:34」塞在同一格：拆成标题与发布日期
    const titleCell = String(cells[columns.title] || '').replace(/\s+/g, ' ').trim()
    const publishedInTitle = titleCell.match(/发布于\s*(\d{4}-\d{1,2}-\d{1,2})/)
    const title = titleCell.replace(/发布于.*$/, '').trim().slice(0, 100)
    if (!title) continue
    const pick = (field) => {
      const index = columns[field]
      if (index === undefined) return null
      return parseCount(cells[index])
    }
    posts.push({
      // 导入的行没有作品链接：用「标题+日期」的稳定键去重，url 留空（页面显示「导入」而不是链接）
      url: '',
      title,
      publishedAt: columns.publishedAt !== undefined
        ? normalizeTableDate(cells[columns.publishedAt])
        : (publishedInTitle ? normalizeTableDate(publishedInTitle[1]) : ''),
      plays: pick('plays'),
      likes: pick('likes'),
      comments: pick('comments'),
      shares: pick('shares'),
      collects: pick('collects'),
    })
  }
  return { posts, columns, skipped: lines.length - posts.length - 1 }
}

function normalizeTableDate(value) {
  const text = String(value || '').trim()
  const full = text.match(/\d{4}[-/.]\d{1,2}[-/.]\d{1,2}/)
  if (full) return full[0].replace(/[/.]/g, '-')
  const short = text.match(/\d{2}[-/.]\d{1,2}[-/.]\d{1,2}/)
  if (short) {
    const [yy, mm, dd] = short[0].split(/[-/.]/)
    return '20' + yy + '-' + String(mm).padStart(2, '0') + '-' + String(dd).padStart(2, '0')
  }
  return ''
}

/** 把粘贴的表格写进看板：按「标题+日期」去重，已有的更新当天数字 */
export async function importTable({ userId, accountId, table, day, now = Date.now() } = {}) {
  const store = await load()
  const account = own(store.accounts, userId, accountId)
  if (!account) throw fail(404, 'INSIGHT_ACCOUNT', '没有这个账号')
  const parsed = parseInsightTable(table)
  if (!parsed.posts.length) throw fail(400, 'INSIGHT_TABLE', '没读出作品：至少要有一列「标题」和一列「播放」，并且带表头')
  const targetDay = String(day || todayKey())
  for (const item of parsed.posts) {
    const key = String(item.title) + '|' + String(item.publishedAt || '')
    let post = store.posts.find((candidate) => candidate.userId === userId && candidate.accountId === account.id && (candidate.importKey === key))
    if (!post) {
      post = {
        id: 'post_' + randomUUID().slice(0, 8),
        userId,
        accountId: account.id,
        platform: account.platform,
        platformLabel: account.platformLabel,
        title: item.title,
        url: '',
        cover: '',
        publishedAt: item.publishedAt || '',
        importKey: key,
        imported: true,
        createdAt: now,
      }
      store.posts = [post, ...store.posts]
    }
    await ingest({ account, day: targetDay, followers: null, posts: [{ ...item, url: post.url }], now, reusePostId: post.id })
  }
  account.status = 'authorized'
  account.lastIngestAt = now
  account.lastCollect = { at: now, ok: true, posts: parsed.posts.length, message: '表格导入' }
  await persist(store)
  return { ok: true, posts: parsed.posts.length, columns: parsed.columns, skipped: parsed.skipped }
}

/** 列出所有接通了登录态的账号所属用户（给定时采集用；只回 userId，不带任何凭据） */
export async function usersWithCookieAuth() {
  const store = await load()
  const ids = []
  for (const account of store.accounts) {
    if (account.auth && account.auth.mode === 'cookie' && !ids.includes(account.userId)) ids.push(account.userId)
  }
  return ids
}

/** 定时采集（r369）：每 6 小时把所有接通登录态的账号抓一遍，失败只在 lastCollect 里记，不打断服务 */
export async function collectAllByCookie({ fetchImpl, now = Date.now() } = {}) {
  const users = await usersWithCookieAuth()
  const summary = []
  for (const userId of users) {
    try {
      const results = await collectByAccount({ userId, fetchImpl, now })
      summary.push({ userId, ok: results.every((item) => item.ok), results })
    } catch (error) {
      summary.push({ userId, ok: false, error: String((error && error.message) || error) })
    }
  }
  return summary
}

/** 服务端采集：对每个已接通登录态的账号抓一次，写当天快照 */
export async function collectByAccount({ userId, fetchImpl, now = Date.now() } = {}) {
  const store = await load()
  const accounts = store.accounts.filter((item) => item.userId === userId && item.auth && item.auth.mode === 'cookie')
  const results = []
  for (const account of accounts) {
    try {
      const cookie = openSecret(account.auth.cipher)
      const collector = COOKIE_COLLECTORS[account.platform]
      if (!collector) throw fail(400, 'INSIGHT_PLATFORM', '这个平台还不支持服务端采集')
      const data = await collector.collect({ cookie, userAgent: account.auth.userAgent, fetchImpl, now, maxPages: 4 })
      await ingest({ account, day: todayKey(new Date(now)), followers: data.followers ?? null, posts: data.posts, now })
      const fresh = await load()
      const target = fresh.accounts.find((item) => item.id === account.id)
      if (target) {
        target.lastCollect = { at: now, ok: true, posts: data.posts.length, message: '' }
        await persist(fresh)
      }
      results.push({ accountId: account.id, ok: true, posts: data.posts.length })
    } catch (error) {
      const message = String((error && error.message) || error)
      if (error && error.status === 401) {
        const latest = await load()
        const target = latest.accounts.find((item) => item.id === account.id)
        if (target) { delete target.auth; target.status = 'pending' }
        await persist(latest)
      }
      const latest = await load()
      const target = latest.accounts.find((item) => item.id === account.id)
      if (target) {
        target.lastCollect = { at: now, ok: false, posts: 0, message }
        await persist(latest)
      }
      results.push({ accountId: account.id, ok: false, message })
    }
  }
  return results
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
