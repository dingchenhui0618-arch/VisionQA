// 数据看板 v1（契约 §4）：一屏看完「总播放 / 总成本 / 每万播放成本 → 作品表 → 待确认候选 / 未采集」。
//
// 三条界面规矩：
//   1. 采不到就是「—」或「未采集」，不写 0、不估算；每万播放成本在播放为 0 或缺失时显示「—」。
//   2. 检索只出候选，确认按钮才写快照；作者名没登记时候选会标「作者未核对」。
//   3. 不弹彩虹、不用 emoji；间距只走 4/8pt 栅格，数字用等宽字体。
import { useCallback, useEffect, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import { AlertCircle, ChevronDown, ChevronUp, ExternalLink, RefreshCw, Search, Trash2 } from 'lucide-react'
import PageHead from '../components/PageHead'
import { Tag } from '../components/ui'
import { listProjects } from '../api/projects'
import {
  addMetricLink,
  confirmMetricCandidate,
  deleteMetricLink,
  getMetricSeries,
  getMetricsOverview,
  searchMetricCandidates,
  type CollectConfirmResponse,
  type MetricCandidate,
  type MetricPlatform,
  type MetricSeriesResponse,
  type MetricSnapshot,
  type MetricValue,
  type MetricsOverviewResponse,
  type OverviewLink,
  type OverviewProject,
} from '../api/metrics'
import { scrollToSoft } from '../domain/motion'
import type { ToastFn } from '../domain/toast'
import '../styles/metrics.css'

const DASH = '—'

const PLATFORM_OPTIONS: { value: MetricPlatform; label: string; auto: boolean }[] = [
  { value: 'douyin', label: '抖音', auto: true },
  { value: 'xiaohongshu', label: '小红书', auto: true },
  { value: 'shipinhao', label: '视频号', auto: false },
  { value: 'kuaishou', label: '快手', auto: false },
  { value: 'bilibili', label: 'B站', auto: false },
  { value: 'weibo', label: '微博', auto: false },
  { value: 'other', label: '其它平台', auto: false },
]

/** 播放 / 点赞这类大数：过万折成「1.2 万」，但不四舍五入到看不出差别。 */
function formatCount(value: MetricValue): string {
  if (value === null || value === undefined) return DASH
  if (value >= 100000000) return trimZero((value / 100000000).toFixed(1)) + ' 亿'
  if (value >= 10000) return trimZero((value / 10000).toFixed(1)) + ' 万'
  return value.toLocaleString('zh-CN')
}

function trimZero(text: string): string {
  return text.replace(/\.0$/, '')
}

function formatCredits(value: MetricValue): string {
  if (value === null || value === undefined) return DASH
  return String(Math.round(value * 100) / 100)
}

function formatDuration(value: MetricValue): string {
  if (value === null || value === undefined) return DASH
  if (value <= 0) return '0 秒'
  if (value < 60000) return Math.round(value / 1000) + ' 秒'
  const minutes = Math.floor(value / 60000)
  const seconds = Math.round((value % 60000) / 1000)
  return minutes + ' 分' + (seconds ? ' ' + seconds + ' 秒' : '')
}

function formatSimilarity(value: number): string {
  return Math.round(value * 100) + '%'
}

/** 评审结论里的 publishRisk：0 可发布 / 1 小修 / 2 必须先解决；没有评审就是 —。 */
function publishRiskText(score: MetricValue): string {
  if (score === null || score === undefined) return DASH
  if (score === 0) return '可发布'
  if (score === 1) return '小修'
  if (score === 2) return '必须解决'
  return String(score)
}

function linkStatusText(link: OverviewLink): string {
  if (link.pending) return '候选待确认'
  if (link.collected) return '已采集'
  if (!link.auto) return '手动'
  if (link.lastSearchStatus === 'error') return '上次检索失败'
  return '未采集'
}

function MetricCard({ label, value, note }: { label: string; value: string; note: string }) {
  return (
    <div className="vq-metric-card">
      <span className="vq-metric-card-label">{label}</span>
      <strong className="vq-metric-card-value">{value}</strong>
      <span className="vq-metric-card-note">{note}</span>
    </div>
  )
}

function Sparkline({ points }: { points: MetricSnapshot[] }) {
  const values = points.map((point) => point.plays).filter((value): value is number => typeof value === 'number')
  if (values.length < 2) return <p className="vq-metric-trend-empty">至少两天的播放数据才能画趋势。</p>
  const max = Math.max(...values)
  const min = Math.min(...values)
  const span = max - min || 1
  const width = 360
  const height = 64
  const pad = 4
  const coords = values.map((value, index) => {
    const x = pad + (index * (width - pad * 2)) / (values.length - 1)
    const y = height - pad - ((value - min) / span) * (height - pad * 2)
    return x.toFixed(1) + ',' + y.toFixed(1)
  })
  return (
    <svg className="vq-metric-spark" viewBox={'0 0 ' + width + ' ' + height} role="img" aria-label="播放趋势">
      <polyline points={coords.join(' ')} vectorEffect="non-scaling-stroke" />
    </svg>
  )
}

function TrendPanel({ data, loading }: { data?: MetricSeriesResponse; loading: boolean }) {
  if (loading) return <p className="vq-metric-trend-empty">读取趋势…</p>
  if (!data || !data.links.length) return <p className="vq-metric-trend-empty">这条作品还没有登记链接。</p>
  return (
    <div className="vq-metric-trend">
      {data.links.map((link) => (
        <div className="vq-metric-trend-link" key={link.id}>
          <div className="vq-metric-trend-head">
            <Tag>{link.platformLabel}</Tag>
            <strong>{link.title}</strong>
            <span className="vq-mono">{link.points.length ? '最新 ' + link.points[link.points.length - 1].day : '未采集'}</span>
          </div>
          <Sparkline points={link.points} />
          {link.points.length ? (
            <table className="vq-metric-trend-table">
              <thead>
                <tr>
                  <th scope="col">日期</th>
                  <th scope="col">播放</th>
                  <th scope="col">点赞</th>
                  <th scope="col">评论</th>
                  <th scope="col">转发</th>
                  <th scope="col">收藏</th>
                </tr>
              </thead>
              <tbody>
                {link.points.map((point) => (
                  <tr key={point.at}>
                    <td className="vq-mono">{point.day}</td>
                    <td>{formatCount(point.plays)}</td>
                    <td>{formatCount(point.likes)}</td>
                    <td>{formatCount(point.comments)}</td>
                    <td>{formatCount(point.shares)}</td>
                    <td>{formatCount(point.collects)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : (
            <p className="vq-metric-trend-empty">还没有采到这条链接的公开数据。</p>
          )}
        </div>
      ))}
    </div>
  )
}

function CandidateRow({
  candidate,
  projectId,
  linkId,
  busyKey,
  onConfirm,
}: {
  candidate: MetricCandidate
  projectId: string
  linkId: string
  busyKey: string
  onConfirm: (projectId: string, linkId: string, candidateId: string) => void
}) {
  return (
    <li className="vq-candidate">
      <div className="vq-candidate-main">
        <div className="vq-candidate-title">
          <strong>{candidate.title || '（这条候选没有标题）'}</strong>
          {candidate.authorMatch === null ? <Tag tone="warn">作者未核对</Tag> : null}
        </div>
        <span className="vq-candidate-meta">
          {candidate.author || '作者未知'} · 相似度 {formatSimilarity(candidate.similarity)}
          {candidate.missing ? ' · 有字段采不到' : ''}
        </span>
        <span className="vq-candidate-stats">
          播放 {formatCount(candidate.stats.plays)} · 点赞 {formatCount(candidate.stats.likes)} · 评论 {formatCount(candidate.stats.comments)} · 转发 {formatCount(candidate.stats.shares)} · 收藏 {formatCount(candidate.stats.collects)}
        </span>
      </div>
      <button
        type="button"
        className="vq-button vq-button--primary vq-button--sm"
        disabled={busyKey === 'confirm:' + candidate.id}
        onClick={() => onConfirm(projectId, linkId, candidate.id)}
      >
        {busyKey === 'confirm:' + candidate.id ? '写入中…' : '确认收录'}
      </button>
    </li>
  )
}

export function MetricsPage({ onToast, onOpenProject }: {
  onToast?: ToastFn
  onOpenProject?: (projectId: string) => void
}) {
  const [overview, setOverview] = useState<MetricsOverviewResponse | null>(null)
  const [projectOptions, setProjectOptions] = useState<{ id: string; title: string }[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [busyKey, setBusyKey] = useState('')
  const [expanded, setExpanded] = useState('')
  const [series, setSeries] = useState<Record<string, MetricSeriesResponse>>({})
  const [seriesLoading, setSeriesLoading] = useState<Record<string, boolean>>({})
  const [form, setForm] = useState<{ projectId: string; platform: MetricPlatform; url: string; title: string; author: string }>({
    projectId: '',
    platform: 'douyin',
    url: '',
    title: '',
    author: '',
  })
  const noticeTimer = useRef<number | null>(null)

  const say = useCallback((text: string) => {
    setNotice(text)
    // 页面内已经有 notice 条，就不要再弹一次一样的 toast（r344 复核：同一句出现两遍，浮层还压住卡片）
    if (noticeTimer.current) window.clearTimeout(noticeTimer.current)
    noticeTimer.current = window.setTimeout(() => setNotice(''), 6000)
  }, [onToast])

  const load = useCallback(async () => {
    setLoading(true)
    setError('')
    try {
      const [nextOverview, projectList] = await Promise.all([getMetricsOverview(), listProjects()])
      const items = projectList.items || []
      setOverview(nextOverview)
      setProjectOptions(items.map((item) => ({ id: item.id, title: item.title })))
      setForm((prev) => (prev.projectId && items.some((item) => item.id === prev.projectId) ? prev : { ...prev, projectId: items[0]?.id || '' }))
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '读取数据看板失败')
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load()
    return () => {
      if (noticeTimer.current) window.clearTimeout(noticeTimer.current)
    }
  }, [load])

  const loadSeries = useCallback(async (projectId: string) => {
    setSeriesLoading((prev) => ({ ...prev, [projectId]: true }))
    try {
      const data = await getMetricSeries(projectId)
      setSeries((prev) => ({ ...prev, [projectId]: data }))
    } catch (caught) {
      say(caught instanceof Error ? caught.message : '读取趋势失败')
    } finally {
      setSeriesLoading((prev) => ({ ...prev, [projectId]: false }))
    }
  }, [say])

  function toggleTrend(projectId: string) {
    if (expanded === projectId) {
      setExpanded('')
      return
    }
    setExpanded(projectId)
    if (!series[projectId]) void loadSeries(projectId)
  }

  async function submitLink(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!form.projectId) {
      say('先在作品页建一条作品，再登记上线链接。')
      return
    }
    if (!form.url.trim() || !form.title.trim()) {
      say('链接和标题都要填：自动采集靠标题检索。')
      return
    }
    setBusyKey('register')
    try {
      await addMetricLink({
        projectId: form.projectId,
        platform: form.platform,
        url: form.url.trim(),
        title: form.title.trim(),
        author: form.author.trim(),
      })
      setForm((prev) => ({ ...prev, url: '', title: '', author: '' }))
      say('链接已登记。点「立即检索」找候选；确认之后才写进看板。')
      await load()
    } catch (caught) {
      say(caught instanceof Error ? caught.message : '登记链接失败')
    } finally {
      setBusyKey('')
    }
  }

  async function runSearch(projectId: string, linkId: string) {
    setBusyKey('search:' + linkId)
    try {
      const result = await searchMetricCandidates(projectId, linkId)
      say(result.candidates.length ? '找到 ' + result.candidates.length + ' 条候选，请在「待确认的候选」里核对。' : '没有找到可信候选：标题或作者名对不上。')
      await load()
    } catch (caught) {
      say(caught instanceof Error ? caught.message : '检索失败')
    } finally {
      setBusyKey('')
    }
  }

  async function confirmCandidate(projectId: string, linkId: string, candidateId: string) {
    setBusyKey('confirm:' + candidateId)
    try {
      const result: CollectConfirmResponse = await confirmMetricCandidate(projectId, linkId, candidateId)
      say('已写入 ' + result.snapshot.day + ' 的快照' + (result.snapshot.missing ? '；有字段采不到，显示为 —。' : '。'))
      setSeries((prev) => {
        const next = { ...prev }
        delete next[projectId]
        return next
      })
      await load()
      if (expanded === projectId) void loadSeries(projectId)
    } catch (caught) {
      say(caught instanceof Error ? caught.message : '确认失败')
    } finally {
      setBusyKey('')
    }
  }

  async function removeLink(projectId: string, linkId: string, title: string) {
    if (!window.confirm('删除「' + title + '」？它已采集的快照也会一起删除。')) return
    setBusyKey('delete:' + linkId)
    try {
      await deleteMetricLink(projectId, linkId)
      say('链接已删除')
      setSeries((prev) => {
        const next = { ...prev }
        delete next[projectId]
        return next
      })
      await load()
    } catch (caught) {
      say(caught instanceof Error ? caught.message : '删除失败')
    } finally {
      setBusyKey('')
    }
  }

  function scrollToRegister() {
    scrollToSoft(document.getElementById('metrics-register'), { block: 'start' })
  }

  const totals = overview?.totals
  const projects: OverviewProject[] = overview?.projects ?? []
  const pendingRows = overview?.pending ?? []
  const pendingCount = pendingRows.reduce((sum, row) => sum + row.candidates.length, 0)
  const allLinks = projects.flatMap((row) => row.links.map((link) => ({ projectId: row.projectId, projectTitle: row.title, link })))
  const uncollected = allLinks.filter((entry) => !entry.link.collected)
  const totalsNote = totals
    ? (totals.totalLinks ? '已采集 ' + totals.collectedLinks + ' / ' + totals.totalLinks + ' 条链接' : '还没有登记上线链接')
    : '读取中'

  return (
    <div className="vq-page vq-metrics">
      <PageHead
        kicker={<span className="vq-mono">METRICS · V1</span>}
        title="数据看板"
        desc="登记作品的上线链接，按天采集公开指标。采不到就写「未采集」：不估算、不填 0、不拿别人的数据凑数。"
        actions={
          <button type="button" className="vq-button vq-button--ghost vq-button--sm" onClick={() => void load()} disabled={loading}>
            <RefreshCw size={15} className={loading ? 'spin' : undefined} />
            {loading ? '读取中…' : '刷新'}
          </button>
        }
      />

      {notice ? <p className="vq-metrics-notice" role="status">{notice}</p> : null}
      {error ? (
        <div className="vq-metrics-error" role="alert">
          <AlertCircle size={16} />
          <span>{error}</span>
          <button type="button" className="vq-button vq-button--ghost vq-button--sm" onClick={() => void load()}>重试</button>
        </div>
      ) : null}

      <section className="vq-metric-cards" aria-label="总览">
        <MetricCard
          label="总播放"
          value={formatCount(totals?.plays ?? null)}
          /* 短一点：口径细节（小红书不返回播放量）在页脚那句里已经写明，卡片这行不换行才撑得住首屏 */
          note={totalsNote + (totals?.playsPartial ? ' · 只算已采到的部分' : '')}
        />
        <MetricCard
          label="总成本"
          value={formatCredits(projects.length ? totals?.costCredits ?? null : null)}
          note="积分 · 评审 + 工作流运行；读不到就写 —"
        />
        <MetricCard
          label="每万播放成本"
          value={formatCredits(totals?.costPerTenThousandViews ?? null)}
          note="积分 / 万播放 · 播放为 0 或未采集时不算"
        />
      </section>

      <section className="vq-metrics-section">
        <div className="vq-section-head">
          <h2>作品表现</h2>
          <span className="vq-mono">{projects.length} 条作品 · {totals?.collectedLinks ?? 0} / {totals?.totalLinks ?? 0} 条链接已采集</span>
        </div>
        {projects.length === 0 && loading && !overview ? (
          <p className="vq-metrics-empty-line">读取中…</p>
        ) : projects.length === 0 ? (
          <div className="vq-metrics-empty">
            <strong>还没登记上线链接</strong>
            <p>把作品在抖音 / 小红书的上线地址登记进来，采集公开播放与互动；采不到就显示未采集，不估算。</p>
            <button type="button" className="vq-button vq-button--primary vq-button--sm" onClick={scrollToRegister}>登记第一条链接</button>
          </div>
        ) : (
          <div className="vq-metrics-table-wrap">
            <table className="vq-metric-table">
              <thead>
                <tr>
                  <th scope="col">作品</th>
                  <th scope="col">平台</th>
                  <th scope="col" className="is-num">成本（积分）</th>
                  <th scope="col" className="is-num">耗时</th>
                  <th scope="col" title="来自评审结论的 publishRisk（0 可发布 / 1 小修 / 2 必须先解决），不是质量分">发布风险</th>
                  <th scope="col" className="is-num">播放</th>
                  <th scope="col" className="is-num">每万播放成本（积分）</th>
                  <th scope="col">采集</th>
                  <th scope="col"><span className="vq-sr-only">趋势</span></th>
                </tr>
              </thead>
              <tbody>
                {projects.map((row) => {
                  const isOpen = expanded === row.projectId
                  return (
                    <ProjectRows
                      key={row.projectId}
                      row={row}
                      open={isOpen}
                      series={series[row.projectId]}
                      seriesLoading={Boolean(seriesLoading[row.projectId])}
                      onToggle={() => toggleTrend(row.projectId)}
                      onOpenProject={onOpenProject}
                    />
                  )
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="vq-metrics-section">
        <div className="vq-section-head">
          <h2>待确认的候选</h2>
          <span className="vq-mono">{pendingCount} 条候选</span>
        </div>
        <p className="vq-metrics-hint">检索结果只做候选：标题相似度 ≥ 72% 且作者名匹配；仍要你确认一次才写进看板。不确认，不入库。</p>
        {pendingRows.length === 0 ? (
          <p className="vq-metrics-empty-line">没有待确认的候选。链接登记后点「立即检索」。</p>
        ) : (
          <ul className="vq-candidate-list">
            {pendingRows.map((row) => row.candidates.map((candidate) => (
              <CandidateRow
                key={row.linkId + ':' + candidate.id}
                candidate={candidate}
                projectId={row.projectId}
                linkId={row.linkId}
                busyKey={busyKey}
                onConfirm={(projectId, linkId, candidateId) => void confirmCandidate(projectId, linkId, candidateId)}
              />
            )))}
          </ul>
        )}
      </section>

      <section className="vq-metrics-section">
        <div className="vq-section-head">
          <h2>未采集</h2>
          <span className="vq-mono">{uncollected.length} 条链接</span>
        </div>
        {uncollected.length === 0 ? (
          <p className="vq-metrics-empty-line">所有已登记链接都采到了当天数据。</p>
        ) : (
          <ul className="vq-uncollected-list">
            {uncollected.map(({ projectId, projectTitle, link }) => (
              <li className="vq-uncollected" key={link.id}>
                <div className="vq-uncollected-main">
                  <span className="vq-uncollected-project">{projectTitle}</span>
                  <strong>{link.title || link.url}</strong>
                  <span className="vq-uncollected-meta">
                    {link.platformLabel} · {link.auto ? (link.lastError || '还没有采到公开指标') : '该平台不自动采集，标手动'}
                  </span>
                </div>
                {link.auto ? (
                  <button
                    type="button"
                    className="vq-button vq-button--ghost vq-button--sm"
                    disabled={busyKey === 'search:' + link.id}
                    onClick={() => void runSearch(projectId, link.id)}
                  >
                    <Search size={14} />
                    {busyKey === 'search:' + link.id ? '检索中…' : '立即检索'}
                  </button>
                ) : (
                  <Tag>手动</Tag>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="vq-metrics-section" id="metrics-register">
        <div className="vq-section-head">
          <h2>登记上线链接</h2>
          <span className="vq-mono">每条作品最多 6 条</span>
        </div>
        {projectOptions.length === 0 ? (
          <p className="vq-metrics-empty-line">还没有作品：先在作品页建一条，再回来登记上线链接。</p>
        ) : (
          <form className="vq-metric-form" onSubmit={(event) => void submitLink(event)}>
            <label className="vq-metric-field is-3">
              <span>作品</span>
              <select value={form.projectId} onChange={(event) => setForm((prev) => ({ ...prev, projectId: event.target.value }))}>
                {projectOptions.map((project) => (
                  <option key={project.id} value={project.id}>{project.title}</option>
                ))}
              </select>
            </label>
            <label className="vq-metric-field is-2">
              <span>平台</span>
              <select value={form.platform} onChange={(event) => setForm((prev) => ({ ...prev, platform: event.target.value as MetricPlatform }))}>
                {PLATFORM_OPTIONS.map((platform) => (
                  <option key={platform.value} value={platform.value}>{platform.label}{platform.auto ? ' · 自动' : ' · 手动'}</option>
                ))}
              </select>
            </label>
            <label className="vq-metric-field is-7">
              <span>链接</span>
              <input
                type="url"
                value={form.url}
                placeholder="https://www.douyin.com/video/…"
                onChange={(event) => setForm((prev) => ({ ...prev, url: event.target.value }))}
              />
            </label>
            <label className="vq-metric-field is-7">
              <span>标题</span>
              <input
                value={form.title}
                placeholder="与发布时一致的标题，检索靠它"
                onChange={(event) => setForm((prev) => ({ ...prev, title: event.target.value }))}
              />
            </label>
            <label className="vq-metric-field is-3">
              <span>作者名（可选）</span>
              <input
                value={form.author}
                placeholder="用来核对候选，不填则需自己核对"
                onChange={(event) => setForm((prev) => ({ ...prev, author: event.target.value }))}
              />
            </label>
            <div className="vq-metric-submit">
              <button type="submit" className="vq-button vq-button--primary" disabled={busyKey === 'register'}>
                {busyKey === 'register' ? '登记中…' : '登记链接'}
              </button>
            </div>
          </form>
        )}

        {allLinks.length ? (
          <ul className="vq-metric-link-list">
            {allLinks.map(({ projectId, projectTitle, link }) => (
              <li className="vq-metric-link" key={link.id}>
                <Tag>{link.platformLabel}</Tag>
                <div className="vq-metric-link-main">
                  <strong>{link.title || link.url}</strong>
                  <span className="vq-metric-link-meta">
                    {projectTitle} · {linkStatusText(link)}
                    {link.collected && link.at ? ' · ' + link.at.slice(0, 10) : ''}
                  </span>
                </div>
                <a className="vq-metric-link-open" href={link.url} target="_blank" rel="noreferrer" title="打开原链接">
                  <ExternalLink size={14} />
                  <span className="vq-sr-only">打开原链接</span>
                </a>
                {link.auto ? (
                  <button
                    type="button"
                    className="vq-button vq-button--ghost vq-button--sm"
                    disabled={busyKey === 'search:' + link.id}
                    onClick={() => void runSearch(projectId, link.id)}
                  >
                    {busyKey === 'search:' + link.id ? '检索中…' : '检索'}
                  </button>
                ) : null}
                <button
                  type="button"
                  className="vq-button vq-button--quiet vq-button--sm"
                  disabled={busyKey === 'delete:' + link.id}
                  onClick={() => void removeLink(projectId, link.id, link.title || link.url)}
                  title="删除链接与它的快照"
                >
                  <Trash2 size={14} />
                  <span className="vq-sr-only">删除</span>
                </button>
              </li>
            ))}
          </ul>
        ) : null}
      </section>

      <p className="vq-metrics-footnote">上游缺失的计数会被折成 0；小红书播放量按平台规则恒为空。</p>
    </div>
  )
}

function ProjectRows({
  row,
  open,
  series,
  seriesLoading,
  onToggle,
  onOpenProject,
}: {
  row: OverviewProject
  open: boolean
  series?: MetricSeriesResponse
  seriesLoading: boolean
  onToggle: () => void
  onOpenProject?: (projectId: string) => void
}) {
  return (
    <>
      <tr className="vq-metric-row">
        <td>
          <div className="vq-metric-project-cell">
            {onOpenProject ? (
              <button type="button" className="vq-metric-project" onClick={() => onOpenProject(row.projectId)}>{row.title}</button>
            ) : (
              <span className="vq-metric-project">{row.title}</span>
            )}
            <span className="vq-metric-project-note">{row.latestAt ? '最新 ' + row.latestAt.slice(0, 10) : '还没有采集记录'}</span>
          </div>
        </td>
        <td>
          <div className="vq-metric-platforms">
            {row.platformLabels.length ? row.platformLabels.map((label, index) => <Tag key={row.platforms[index] || label}>{label}</Tag>) : <span className="vq-metric-muted">未登记</span>}
          </div>
        </td>
        <td className="is-num">{formatCredits(row.costCredits)}</td>
        <td className="is-num">{formatDuration(row.durationMs)}</td>
        <td>{publishRiskText(row.reviewScore)}</td>
        <td
          className="is-num vq-metric-plays"
          title={row.playsPartial ? '只算有播放量的平台：小红书接口不返回播放量' : undefined}
        >
          {row.playsPartial && row.plays !== null ? '≈ ' : ''}
          {formatCount(row.plays)}
        </td>
        <td className="is-num">{formatCredits(row.costPerTenThousandViews)}</td>
        <td>
          <span className={'vq-metric-collect' + (row.missing ? ' is-missing' : '')}>
            {row.collectedLinks} / {row.totalLinks}
            {row.missing ? ' · 未采集' : ''}
          </span>
        </td>
        <td>
          <button
            type="button"
            className="vq-button vq-button--quiet vq-button--sm"
            aria-expanded={open}
            onClick={onToggle}
          >
            {open ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
            {open ? '收起' : '趋势'}
          </button>
        </td>
      </tr>
      {open ? (
        <tr className="vq-metric-trend-row">
          <td colSpan={9}>
            <TrendPanel data={series} loading={seriesLoading} />
          </td>
        </tr>
      ) : null}
    </>
  )
}
