// 数据看板 v2 的请求层（r357）：授权账号、作品、看板聚合、单条详情。
import { request } from './client'

export type InsightPlatform = 'douyin' | 'xiaohongshu' | 'bilibili' | 'shipinhao' | 'kuaishou' | 'youtube' | 'x' | 'other'

export type InsightAccount = {
  id: string
  platform: InsightPlatform
  platformLabel: string
  nickname: string
  authMode: 'session' | 'agent' | 'manual'
  status: 'pending' | 'authorized'
  createdAt: number
  lastIngestAt: number | null
  // r367：服务端采集用的登录态是否已接通（只回布尔与验证时间，永不回密文）
  hasAuth?: boolean
  authCheckedAt?: number | null
  // r368：上一次采集的结果（成功条数 / 失败原因），卡片直接显示
  lastCollect?: { at: number; ok: boolean; posts: number; message: string } | null
  // 聚合字段（来自 overview）
  followers: number | null
  fansDelta: number | null
  posts: number
  plays: number | null
  interactions: number | null
  engagement: number | null
  spark: (number | null)[]
}

export type InsightPost = {
  id: string
  accountId: string
  platform: InsightPlatform
  platformLabel: string
  title: string
  url: string
  cover: string
  publishedAt: string
  createdAt: number
  plays: number | null
  likes: number | null
  comments: number | null
  shares: number | null
  collects: number | null
  interactions: number | null
  playsDelta: number | null
  likesDelta: number | null
  day: string
  collected: boolean
}

export type InsightKpis = {
  plays: number | null
  interactions: number | null
  followers: number | null
  posts: number
  accounts: number
  collectedPosts: number
  todayPlaysDelta: number | null
  todayFansDelta: number | null
}

export type InsightOverview = {
  ok: boolean
  days: number
  accounts: InsightAccount[]
  posts: InsightPost[]
  kpis: InsightKpis
}

export type InsightMetric = {
  metric: 'plays' | 'likes' | 'comments' | 'shares' | 'collects'
  total: number | null
  delta: number | null
  window: { day: string; value: number | null }[]
}

export type InsightPostDetail = {
  ok: boolean
  post: InsightPost
  account: InsightAccount | null
  metrics: InsightMetric[]
  days: number
  collected: boolean
  lastDay: string
  series: { day: string; plays: number | null; likes: number | null; comments: number | null; shares: number | null; collects: number | null }[]
}

export const INSIGHT_METRIC_LABELS: Record<InsightMetric['metric'], string> = {
  plays: '播放',
  likes: '点赞',
  comments: '评论',
  shares: '转发',
  collects: '收藏',
}

export const INSIGHT_PLATFORM_OPTIONS: { value: InsightPlatform; label: string; ready: boolean }[] = [
  // ready 标记的是「服务端登录态采集真的接通了」的平台；其余在界面上禁用并写明暂未接通
  { value: 'douyin', label: '抖音', ready: true },
  { value: 'bilibili', label: 'B站', ready: true },
  { value: 'xiaohongshu', label: '小红书', ready: false },
  { value: 'shipinhao', label: '视频号', ready: false },
  { value: 'kuaishou', label: '快手', ready: false },
  { value: 'youtube', label: 'YouTube', ready: false },
  { value: 'x', label: 'X', ready: false },
  { value: 'other', label: '其它', ready: false },
]

export function getInsightOverview(days = 7): Promise<InsightOverview> {
  return request<InsightOverview>('/api/insights/overview?days=' + days)
}

export function createInsightAccount(payload: { platform: InsightPlatform; nickname?: string }): Promise<{ ok: boolean; account: InsightAccount; collectKey: string }> {
  return request('/api/insights/accounts', { method: 'POST', body: JSON.stringify(payload) })
}

export function deleteInsightAccount(id: string): Promise<{ ok: boolean }> {
  return request('/api/insights/accounts/' + encodeURIComponent(id), { method: 'DELETE' })
}

export function authorizeInsightAccount(id: string, cookie: string): Promise<{ ok: boolean; posts: number }> {
  return request('/api/insights/accounts/' + encodeURIComponent(id) + '/auth', { method: 'POST', body: JSON.stringify({ cookie }) })
}

export function revokeInsightAuth(id: string): Promise<{ ok: boolean }> {
  return request('/api/insights/accounts/' + encodeURIComponent(id) + '/auth', { method: 'DELETE' })
}

export function importInsightTable(id: string, table: string): Promise<{ ok: boolean; posts: number; skipped: number }> {
  return request('/api/insights/accounts/' + encodeURIComponent(id) + '/import', { method: 'POST', body: JSON.stringify({ table }) })
}

export function setInsightFollowers(id: string, followers: number): Promise<{ ok: boolean; followers: number }> {
  return request('/api/insights/accounts/' + encodeURIComponent(id) + '/followers', { method: 'POST', body: JSON.stringify({ followers }) })
}

export function collectInsights(): Promise<{ ok: boolean; results: { accountId: string; ok: boolean; posts?: number; message?: string }[] }> {
  return request('/api/insights/collect', { method: 'POST', body: JSON.stringify({}) })
}

export function getInsightPost(id: string, days = 30): Promise<InsightPostDetail> {
  return request<InsightPostDetail>('/api/insights/posts/' + encodeURIComponent(id) + '?days=' + days)
}
