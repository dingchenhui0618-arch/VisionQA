// 数据看板 v1 API（契约 §4）：登记链接 / 检索候选 / 确认入库 / 趋势 / 概览。
//
// 采集失败不是 0：接口里采不到的字段一律 null，页面按 null 显示「—」或「未采集」。
import { request } from './client'

export type MetricPlatform = 'douyin' | 'xiaohongshu' | 'shipinhao' | 'kuaishou' | 'bilibili' | 'weibo' | 'other'
export type MetricValue = number | null
export type MetricField = 'plays' | 'likes' | 'comments' | 'shares' | 'collects'

export type MetricStats = {
  plays: MetricValue
  likes: MetricValue
  comments: MetricValue
  shares: MetricValue
  collects: MetricValue
}

/** 一条待确认候选：相似度与作者匹配结果都来自服务端，页面只负责展示。 */
export type MetricCandidate = {
  id: string
  url: string
  title: string
  author: string
  publishedAt: string
  /** 标题相似度 0–1（契约阈值 0.72） */
  similarity: number
  /** null = 登记时没填作者名，用户确认时自己核对 */
  authorMatch: boolean | null
  stats: MetricStats
  missing: boolean
  missingFields: MetricField[]
}

export type PendingCandidates = {
  at: string
  keyword: string
  candidates: MetricCandidate[]
}

export type PostedLink = {
  id: string
  projectId: string
  platform: MetricPlatform
  platformLabel: string
  /** 只有抖音 / 小红书是 true；其它平台标「手动」 */
  auto: boolean
  url: string
  title: string
  author: string
  at: string
  lastSearchAt: string
  lastSearchStatus: '' | 'found' | 'none' | 'error' | 'manual' | 'confirmed'
  lastError: string
  lastCollectedAt: string
  pending: PendingCandidates | null
}

export type MetricSnapshot = MetricStats & {
  projectId: string
  platform: MetricPlatform
  platformLabel: string
  url: string
  at: string
  day: string
  missing: boolean
  missingFields: MetricField[]
}

export type MetricSeriesLink = {
  id: string
  url: string
  title: string
  platform: MetricPlatform
  platformLabel: string
  auto: boolean
  points: MetricSnapshot[]
}

export type MetricSeriesResponse = {
  ok: true
  projectId: string
  collected: boolean
  links: MetricSeriesLink[]
  points: MetricSnapshot[]
}

export type OverviewLink = {
  id: string
  url: string
  title: string
  author: string
  platform: MetricPlatform
  platformLabel: string
  auto: boolean
  lastSearchAt: string
  lastSearchStatus: PostedLink['lastSearchStatus']
  lastError: string
  collected: boolean
  at: string
  plays: MetricValue
  likes: MetricValue
  comments: MetricValue
  shares: MetricValue
  collects: MetricValue
  missing: boolean
  pending: boolean
}

export type OverviewProject = {
  projectId: string
  title: string
  platform: MetricPlatform | 'mixed' | ''
  platforms: MetricPlatform[]
  platformLabels: string[]
  costCredits: MetricValue
  durationMs: MetricValue
  /** 评审结论里的发布风险分（0 可发布 / 1 小修 / 2 必须先解决）；没有评审就是 null */
  reviewScore: MetricValue
  reviewScoreSource: '' | 'judge.publishRisk'
  plays: MetricValue
  /** 这一行的播放量只算了「有播放量」的链接（小红书不返回播放量） */
  playsPartial?: boolean
  costPerTenThousandViews: MetricValue
  links: OverviewLink[]
  totalLinks: number
  collectedLinks: number
  missing: boolean
  missingFields: string[]
  latestAt: string
}

export type PendingRow = {
  projectId: string
  projectTitle: string
  linkId: string
  linkTitle: string
  platform: MetricPlatform
  platformLabel: string
  at: string
  keyword: string
  candidates: MetricCandidate[]
}

export type MetricsTotals = {
  projects: number
  costCredits: MetricValue
  plays: MetricValue
  /** 合计只含「有播放量」的平台（小红书不返回播放量） */
  playsPartial?: boolean
  costPerTenThousandViews: MetricValue
  totalLinks: number
  collectedLinks: number
  missing: boolean
}

export type MetricsOverviewResponse = {
  ok: true
  generatedAt: string
  projects: OverviewProject[]
  pending: PendingRow[]
  totals: MetricsTotals
}

export type CollectSearchResponse = {
  ok: true
  stage: 'search'
  keyword: string
  link: PostedLink
  candidates: MetricCandidate[]
}

export type CollectConfirmResponse = {
  ok: true
  stage: 'confirmed'
  link: PostedLink
  snapshot: MetricSnapshot
}

export function getMetricsOverview(): Promise<MetricsOverviewResponse> {
  return request<MetricsOverviewResponse>('/api/metrics/overview')
}

export function listMetricLinks(projectId?: string): Promise<{ ok: true; links: PostedLink[] }> {
  const query = projectId ? '?projectId=' + encodeURIComponent(projectId) : ''
  return request<{ ok: true; links: PostedLink[] }>('/api/metrics/links' + query)
}

export function addMetricLink(payload: {
  projectId: string
  platform: MetricPlatform
  url: string
  title: string
  author?: string
}): Promise<{ ok: true; link: PostedLink }> {
  return request<{ ok: true; link: PostedLink }>('/api/metrics/links', {
    method: 'POST',
    body: JSON.stringify(payload),
  })
}

export function deleteMetricLink(projectId: string, linkId: string): Promise<{ ok: true; deleted: string }> {
  return request<{ ok: true; deleted: string }>('/api/metrics/links', {
    method: 'DELETE',
    body: JSON.stringify({ projectId, linkId }),
  })
}

/** 只检索、出候选；不写快照。 */
export function searchMetricCandidates(projectId: string, linkId: string): Promise<CollectSearchResponse> {
  return request<CollectSearchResponse>('/api/metrics/collect', {
    method: 'POST',
    body: JSON.stringify({ projectId, linkId }),
  })
}

/** 用户确认后才写当天快照。 */
export function confirmMetricCandidate(projectId: string, linkId: string, candidateId: string): Promise<CollectConfirmResponse> {
  return request<CollectConfirmResponse>('/api/metrics/collect', {
    method: 'POST',
    body: JSON.stringify({ projectId, linkId, candidateId, confirm: true }),
  })
}

export function getMetricSeries(projectId: string): Promise<MetricSeriesResponse> {
  return request<MetricSeriesResponse>('/api/metrics/series?projectId=' + encodeURIComponent(projectId))
}