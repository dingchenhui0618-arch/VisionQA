// 数据看板 v2（r357）：以「授权账号」为单位，看每个平台账号与自己发布的每条作品。
//
// 数据从哪来：用户在平台登录后，由本机采集端（浏览器扩展 / 本地执行器）用一次性 collectKey
// 把数字推上来；服务端不登录任何平台、不存平台密码。采不到就是「未采集」，不填 0、不估算。
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { AlertCircle, ArrowUpRight, Download, KeyRound, Link2, Plus, RefreshCw, Table2, Trash2, X } from 'lucide-react'
import PageHead from '../components/PageHead'
import { SpotlightCard } from '../components/SpotlightCard'
import { CountUp } from '../components/CountUp'
import { useModalFocus } from '../components/useModalFocus'
import {
  authorizeInsightAccount,
  collectInsights,
  importInsightTable,
  setInsightFollowers,
  createInsightAccount,
  deleteInsightAccount,
  getInsightOverview,
  getInsightPost,
  revokeInsightAuth,
  INSIGHT_METRIC_LABELS,
  INSIGHT_PLATFORM_OPTIONS,
  type InsightAccount,
  type InsightMetric,
  type InsightOverview,
  type InsightPlatform,
  type InsightPost,
  type InsightPostDetail,
} from '../api/insights'
import '../styles/insights.css'

type ToastFn = (message: string) => void

const DASH = '—'

function num(value: number | null | undefined, unit = ''): string {
  if (value === null || value === undefined) return DASH
  return value.toLocaleString('zh-CN') + unit
}

function deltaText(value: number | null | undefined): string {
  if (value === null || value === undefined) return DASH
  if (value === 0) return '持平'
  return (value > 0 ? '+' : '') + value.toLocaleString('zh-CN')
}

function Spark({ values }: { values: (number | null)[] }) {
  const numbers = values.filter((v): v is number => typeof v === 'number' && Number.isFinite(v))
  if (numbers.length < 2) return <span className="vq-insight-spark is-empty">不足两天，画不出趋势</span>
  const max = Math.max(...numbers)
  const min = Math.min(...numbers)
  const span = Math.max(1, max - min)
  return (
    <span className="vq-insight-spark" aria-hidden="true">
      {values.map((value, index) => {
        const height = value === null ? 2 : Math.round(4 + ((value - min) / span) * 28)
        return <i key={index} style={{ height: height + 'px' }} data-empty={value === null ? '1' : '0'} />
      })}
    </span>
  )
}

function AccountCard({
  account,
  onDelete,
  onAuthorize,
  onRevoke,
  onImport,
  onSetFollowers,
}: {
  account: InsightAccount
  onDelete: (account: InsightAccount) => void
  onAuthorize: (account: InsightAccount) => void
  onRevoke: (account: InsightAccount) => void
  onImport: (account: InsightAccount) => void
  onSetFollowers: (account: InsightAccount) => void
}) {
  return (
    <SpotlightCard className="vq-insight-account" intensity={0.14}>
      <div className="vq-insight-account-head">
        <span className="vq-insight-platform">{account.platformLabel}</span>
        <span className={'vq-insight-status' + (account.hasAuth ? ' is-ok' : '')}>
          {account.hasAuth ? '登录态已接通' : account.status === 'authorized' ? '扩展曾上报' : '待接通'}
        </span>
      </div>
      <p className="vq-insight-account-name">{account.nickname}</p>
      <div className="vq-insight-account-fans">
        <span className="vq-insight-label">粉丝</span>
        <strong>{num(account.followers)}</strong>
        <span className="vq-insight-delta">今日 {deltaText(account.fansDelta)}</span>
      </div>
      <Spark values={account.spark} />
      {account.lastCollect ? (
        <p className={'vq-insight-collect-note' + (account.lastCollect.ok ? '' : ' is-fail')}>
          上次采集 {new Date(account.lastCollect.at).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })}
          {account.lastCollect.ok ? ' · ' + account.lastCollect.posts + ' 条' : ' 失败：' + account.lastCollect.message}
        </p>
      ) : null}
      <dl className="vq-insight-account-facts">
        <div><dt>作品</dt><dd>{num(account.posts)}</dd></div>
        <div><dt>播放</dt><dd>{num(account.plays)}</dd></div>
        <div><dt>互动率</dt><dd>{account.engagement === null ? DASH : account.engagement + '%'}</dd></div>
      </dl>
      <div className="vq-insight-account-actions">
        <button type="button" className="vq-button vq-button--ghost vq-button--sm" onClick={() => onSetFollowers(account)}>
          补粉丝
        </button>
        <button type="button" className="vq-button vq-button--ghost vq-button--sm" onClick={() => onAuthorize(account)}>
          <KeyRound size={13} />
          {account.hasAuth ? '更新登录态' : '接入登录态'}
        </button>
        {account.hasAuth ? (
          <button type="button" className="vq-button vq-button--ghost vq-button--sm" onClick={() => onRevoke(account)}>
            清除登录态
          </button>
        ) : null}
        <button type="button" className="vq-button vq-button--ghost vq-button--sm" onClick={() => onImport(account)}>
          <Table2 size={13} />
          导入表格
        </button>
        <button type="button" className="vq-insight-account-del" onClick={() => onDelete(account)} title="取消授权并删除这个账号的数据">
          <Trash2 size={13} />
          取消授权
        </button>
      </div>
    </SpotlightCard>
  )
}

function MetricCard({ metric, active, onPick }: { metric: InsightMetric; active: boolean; onPick: () => void }) {
  return (
    <button
      type="button"
      className={'vq-insight-metric' + (active ? ' is-active' : '')}
      onClick={onPick}
      aria-pressed={active}
    >
      <span className="vq-insight-label">{INSIGHT_METRIC_LABELS[metric.metric]}</span>
      <strong>{num(metric.total)}</strong>
      <span className="vq-insight-delta">今日 {deltaText(metric.delta)}</span>
    </button>
  )
}

function PostDrawer({
  post,
  onClose,
}: {
  post: InsightPost
  onClose: () => void
}) {
  const [detail, setDetail] = useState<InsightPostDetail | null>(null)
  const [metric, setMetric] = useState<InsightMetric['metric']>('plays')
  const [error, setError] = useState('')
  // r357：浮层的焦点、Tab 兜底、锁滚与「关掉后回到那颗按钮」统一交给 useModalFocus。
  const drawerRef = useRef<HTMLDivElement | null>(null)
  useModalFocus(drawerRef, true, { initial: 'first', lockScroll: true })

  useEffect(() => {
    let alive = true
    getInsightPost(post.id)
      .then((data) => { if (alive) setDetail(data) })
      .catch((caught) => { if (alive) setError(caught instanceof Error ? caught.message : '详情没读到') })
    return () => { alive = false }
  }, [post.id])

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') onClose() }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [onClose])

  const picked = detail?.metrics.find((item) => item.metric === metric) || null
  const filled = useMemo(() => (picked ? picked.window.filter((row) => row.value !== null) : []), [picked])

  return (
    <div className="vq-insight-drawer" role="dialog" aria-modal="true" ref={drawerRef} aria-label={'作品详情：' + post.title}>
      <div className="vq-insight-drawer-head">
        <div>
          <span className="vq-insight-label">{post.platformLabel} · {post.publishedAt || '发布时间未记录'}</span>
          <h3>{post.title}</h3>
        </div>
        <button type="button" className="vq-button vq-button--ghost vq-button--sm" onClick={onClose} aria-label="关闭详情">
          <X size={15} />
        </button>
      </div>

      {post.url ? (
        <a className="vq-insight-drawer-link" href={post.url} target="_blank" rel="noreferrer">
          <Link2 size={13} />
          {post.url}
          <ArrowUpRight size={13} />
        </a>
      ) : null}

      {error ? <p className="vq-insight-error"><AlertCircle size={14} />{error}</p> : null}

      {!detail && !error ? <p className="vq-insight-muted">正在读这条作品的明细…</p> : null}

      {detail && !detail.collected ? (
        <p className="vq-insight-muted">
          这条作品还没有采集到数据。采集端接通后，这里会按天记录播放、点赞、评论、转发与收藏。
        </p>
      ) : null}

      {detail && detail.collected ? (
        <>
          <div className="vq-insight-metrics" role="group" aria-label="指标">
            {detail.metrics.map((item) => (
              <MetricCard key={item.metric} metric={item} active={item.metric === metric} onPick={() => setMetric(item.metric)} />
            ))}
          </div>

          <section className="vq-insight-detail">
            <div className="vq-insight-detail-head">
              <h4>{INSIGHT_METRIC_LABELS[metric]} · 近 {detail.days} 天</h4>
              <span className="vq-insight-muted">共 {filled.length} 天有数据</span>
            </div>
            {filled.length === 0 ? (
              <p className="vq-insight-muted">这个指标还没有采到过数字。</p>
            ) : (
              <table className="vq-insight-table">
                <thead>
                  <tr><th scope="col">日期</th><th scope="col">{INSIGHT_METRIC_LABELS[metric]}</th><th scope="col">较前一次</th></tr>
                </thead>
                <tbody>
                  {(picked?.window || []).map((row, index, all) => {
                    const prev = index > 0 ? all[index - 1].value : null
                    const diff = row.value !== null && prev !== null ? row.value - prev : null
                    return (
                      <tr key={row.day}>
                        <td>{row.day}</td>
                        <td className="is-num">{num(row.value)}</td>
                        <td className="is-num">{row.value === null ? DASH : deltaText(diff)}</td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            )}
          </section>
        </>
      ) : null}
    </div>
  )
}

export function InsightsPage({ onToast }: { onToast?: ToastFn }) {
  const [overview, setOverview] = useState<InsightOverview | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [authorizing, setAuthorizing] = useState(false)
  const [platform, setPlatform] = useState<InsightPlatform>('douyin')
  const [nickname, setNickname] = useState('')
  const [issuedKey, setIssuedKey] = useState('')
  const [openPost, setOpenPost] = useState<InsightPost | null>(null)
  const [busy, setBusy] = useState('')
  // r367：服务端采集——用户把平台登录态交给平台（加密存储、可随时清除）
  const [authFor, setAuthFor] = useState<InsightAccount | null>(null)
  const [cookieInput, setCookieInput] = useState('')
  const [authBusy, setAuthBusy] = useState(false)
  const [authHint, setAuthHint] = useState('')
  const [collectBusy, setCollectBusy] = useState(false)
  // r381：作品表加平台筛选 + 排序，卡上加「手动补粉丝」
  const [postFilter, setPostFilter] = useState<string>('all')
  const [postSort, setPostSort] = useState<'recent' | 'plays'>('recent')
  const [fansFor, setFansFor] = useState<InsightAccount | null>(null)
  const [fansInput, setFansInput] = useState('')
  // r372：表格导入（小红书这类接口有签名墙的平台，靠「复制后台表格 → 粘贴」）
  const [importFor, setImportFor] = useState<InsightAccount | null>(null)
  const [importText, setImportText] = useState('')
  const [importHint, setImportHint] = useState('')
  const [importBusy, setImportBusy] = useState(false)

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const data = await getInsightOverview(7)
      setOverview(data)
      setError('')
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '看板没有读到')
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => { void load() }, [load])

  const submitAccount = async () => {
    if (busy) return
    setBusy('authorize')
    try {
      const created = await createInsightAccount({ platform, nickname: nickname.trim() || undefined })
      setIssuedKey(created.collectKey)
      setNickname('')
      await load()
      onToast?.('账号已加入，接着把这枚采集密钥填进采集端')
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '账号没有加上')
    } finally {
      setBusy('')
    }
  }

  const removeAccount = async (account: InsightAccount) => {
    if (!window.confirm('取消「' + account.nickname + '」的授权？它在这个看板上的作品与历史数据会一起删除。')) return
    setBusy(account.id)
    try {
      await deleteInsightAccount(account.id)
      await load()
      onToast?.('已取消授权')
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '没有删掉')
    } finally {
      setBusy('')
    }
  }

  const submitCookie = async () => {
    if (!authFor || authBusy) return
    setAuthBusy(true)
    setAuthHint('')
    try {
      const result = await authorizeInsightAccount(authFor.id, cookieInput.trim())
      setAuthHint('登录态已验证通过，读到 ' + result.posts + ' 条作品。点「采集一次」就会写进看板。')
      setCookieInput('')
      await load()
    } catch (caught) {
      setAuthHint(caught instanceof Error ? caught.message : '登录态没有验证通过')
    } finally {
      setAuthBusy(false)
    }
  }

  const clearAuth = async (account: InsightAccount) => {
    if (!window.confirm('清除「' + account.nickname + '」的登录态？我们会立刻删除加密保存的那份凭据；之前采集到的数字保留。')) return
    try {
      await revokeInsightAuth(account.id)
      await load()
      onToast?.('已清除登录态')
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '没有清除成功')
    }
  }

  const collectNow = async () => {
    if (collectBusy) return
    setCollectBusy(true)
    try {
      const result = await collectInsights()
      const ok = result.results.filter((item) => item.ok)
      const total = ok.reduce((sum, item) => sum + (item.posts || 0), 0)
      const failed = result.results.filter((item) => !item.ok)
      onToast?.(failed.length ? '采集完成：' + ok.length + ' 个账号成功 / ' + failed.length + ' 个失败（' + failed[0].message + '）' : '采集完成：' + total + ' 条作品')
      await load()
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '采集没有成功')
    } finally {
      setCollectBusy(false)
    }
  }

  const submitFollowers = async () => {
    if (!fansFor) return
    const value = Number(fansInput)
    if (!Number.isFinite(value) || value < 0) { onToast?.('粉丝数要填非负整数'); return }
    try {
      await setInsightFollowers(fansFor.id, Math.round(value))
      setFansFor(null)
      setFansInput('')
      await load()
      onToast?.('粉丝数已记录')
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '粉丝数没存上')
    }
  }

  const submitImport = async () => {
    if (!importFor || importBusy || !importText.trim()) return
    setImportBusy(true)
    setImportHint('')
    try {
      const result = await importInsightTable(importFor.id, importText)
      setImportHint('导入了 ' + result.posts + ' 条作品' + (result.skipped ? '（跳过 ' + result.skipped + ' 行）' : '') + '。')
      setImportText('')
      await load()
    } catch (caught) {
      setImportHint(caught instanceof Error ? caught.message : '表格没有导入成功')
    } finally {
      setImportBusy(false)
    }
  }

  const kpis = overview?.kpis
  const accounts = overview?.accounts || []
  const posts = overview?.posts || []
  // 平台筛选 + 排序（r381）：作品多了以后先按平台看，再按播放或时间排
  const platformTabs = useMemo(() => {
    const labels = Array.from(new Set(posts.map((item) => item.platformLabel)))
    return labels.map((label) => ({ label, count: posts.filter((item) => item.platformLabel === label).length }))
  }, [posts])
  const visiblePosts = useMemo(() => {
    const list = postFilter === 'all' ? posts.slice() : posts.filter((item) => item.platformLabel === postFilter)
    if (postSort === 'plays') list.sort((a, b) => (b.plays ?? -1) - (a.plays ?? -1))
    return list
  }, [posts, postFilter, postSort])

  return (
    <div className="vq-page vq-insights">
      <PageHead
        kicker={<span className="vq-insight-kicker">数据看板</span>}
        title="发布表现"
        desc="授权你的平台账号，采集端按天推上自己的播放、互动与粉丝；采不到就写「未采集」，不估算、不拿别人的数据凑数。"
        actions={(
          <>
            <button type="button" className="vq-button vq-button--primary vq-button--sm" onClick={() => setAuthorizing((value) => !value)}>
              <Plus size={15} />
              授权账号
            </button>
            <button type="button" className="vq-button vq-button--primary vq-button--sm" onClick={() => void collectNow()} disabled={collectBusy}>
              <RefreshCw size={15} className={collectBusy ? 'spin' : undefined} />
              {collectBusy ? '采集中…' : '采集一次'}
            </button>
            <button type="button" className="vq-button vq-button--ghost vq-button--sm" onClick={() => void load()} disabled={loading}>
              <RefreshCw size={15} className={loading ? 'spin' : undefined} />
              {loading ? '读取中…' : '刷新'}
            </button>
          </>
        )}
      />

      {error ? <p className="vq-insight-error"><AlertCircle size={14} />{error}</p> : null}

      {authorizing ? (
        <section className="vq-insight-authorize">
          <div className="vq-insight-authorize-form">
            <label className="vq-insight-field">
              <span className="vq-insight-label">平台</span>
              <select value={platform} onChange={(event) => setPlatform(event.target.value as InsightPlatform)}>
                {INSIGHT_PLATFORM_OPTIONS.map((item) => (
                  <option key={item.value} value={item.value} disabled={!item.ready}>
                    {item.label}{item.ready ? '' : '（暂未接通）'}
                  </option>
                ))}
              </select>
            </label>
            <label className="vq-insight-field">
              <span className="vq-insight-label">账号名（可选）</span>
              <input value={nickname} onChange={(event) => setNickname(event.target.value)} placeholder="例如：主号 / 品牌号" maxLength={40} />
            </label>
            <button type="button" className="vq-button vq-button--primary" onClick={() => void submitAccount()} disabled={Boolean(busy)}>
              生成采集密钥
            </button>
          </div>
          {issuedKey ? (
            <div className="vq-insight-key">
              <span className="vq-insight-label">采集密钥（只显示这一次）</span>
              <p className="vq-insight-key-value">{issuedKey}</p>
              <p className="vq-insight-muted">
                把这枚密钥填进采集端（浏览器扩展 / 本机执行器）。它在你自己登录的平台里读取数据、按天推上来——
                我们不保存你的平台密码，也不登录任何平台。换机器或怀疑泄露时，取消授权再重新生成。
              </p>
              <ol className="vq-insight-steps">
                <li>装扩展：下载 zip 解压，chrome://extensions 开「开发者模式」→「加载已解压的扩展程序」。</li>
                <li>把上面这枚密钥粘进扩展弹窗，选平台，保存。</li>
                <li>保持该平台已登录，点「立即采集」；之后每 6 小时自动跑一次。</li>
              </ol>
              <div className="vq-insight-downloads">
                <a className="vq-button vq-button--ghost vq-button--sm" href="/downloads/visionqa-insight-extension-1.0.6.zip" download>
                  <Download size={15} />
                  下载采集端（33 KB）
                </a>
                <a className="vq-insight-muted" href="#/help/insights">看接入说明</a>
              </div>
            </div>
          ) : null}
        </section>
      ) : null}

      {fansFor ? (
        <section className="vq-insight-authorize" aria-label="手动补粉丝">
          <div className="vq-insight-section-head">
            <h3>给「{fansFor.nickname}」填粉丝数（{fansFor.platformLabel}）</h3>
            <button type="button" className="vq-button vq-button--ghost vq-button--sm" onClick={() => setFansFor(null)}>
              <X size={14} />
            </button>
          </div>
          <div className="vq-insight-downloads">
            <input
              className="vq-insight-fans-input"
              type="number"
              min={0}
              value={fansInput}
              onChange={(event) => setFansInput(event.target.value)}
              placeholder="例如 17988"
            />
            <button type="button" className="vq-button vq-button--primary vq-button--sm" onClick={() => void submitFollowers()} disabled={!fansInput.trim()}>
              存为今天
            </button>
            <span className="vq-insight-muted">平台页面读不到粉丝时用这个补；每天会记一条，能画趋势。</span>
          </div>
        </section>
      ) : null}

      {importFor ? (
        <section className="vq-insight-authorize" aria-label="导入表格">
          <div className="vq-insight-section-head">
            <h3>导入「{importFor.nickname}」的作品表格（{importFor.platformLabel}）</h3>
            <button type="button" className="vq-button vq-button--ghost vq-button--sm" onClick={() => { setImportFor(null); setImportHint('') }}>
              <X size={14} />
            </button>
          </div>
          <ol className="vq-insight-steps">
            <li>打开该平台的数据看板/内容分析页，把带「标题 / 播放 / 点赞 / 评论 / 分享 / 收藏」的那张表选中复制（或导出 CSV 后用 Excel 打开再复制）。</li>
            <li>粘贴到下面，第一行要是表头。列名按中文认：播放量、点赞、评论、分享、收藏、发布时间都行。</li>
            <li>点「导入并写入看板」。同一份表格重复导入不会翻倍（按「标题 + 日期」去重）。</li>
          </ol>
          <textarea
            className="vq-insight-cookie"
            value={importText}
            onChange={(event) => setImportText(event.target.value)}
            placeholder={'标题\t发布时间\t播放量\t点赞\t评论\t分享\t收藏\n第一条\t2026-11-30\t1.2万\t820\t96\t210\t340'}
            rows={6}
            spellCheck={false}
          />
          <div className="vq-insight-downloads">
            <button type="button" className="vq-button vq-button--primary vq-button--sm" onClick={() => void submitImport()} disabled={importBusy || !importText.trim()}>
              <Table2 size={14} />
              {importBusy ? '导入中…' : '导入并写入看板'}
            </button>
            <span className="vq-insight-muted">数字支持 1.2万 / 3.4亿 / 千分位；「合计、总计」这类汇总行会自动跳过。</span>
          </div>
          {importHint ? <p className="vq-insight-muted">{importHint}</p> : null}
        </section>
      ) : null}

      {authFor ? (
        <section className="vq-insight-authorize" aria-label="接入登录态">
          <div className="vq-insight-section-head">
            <h3>接入「{authFor.nickname}」的登录态（{authFor.platformLabel}）</h3>
            <button type="button" className="vq-button vq-button--ghost vq-button--sm" onClick={() => { setAuthFor(null); setAuthHint('') }}>
              <X size={14} />
            </button>
          </div>
          <ol className="vq-insight-steps">
            <li>在浏览器里登录 {authFor.platformLabel} 创作中心，按 F12 打开开发者工具 → Network 面板。</li>
            <li>刷新页面，点任意一个 {authFor.platform === 'bilibili' ? 'member.bilibili.com' : 'creator.douyin.com'} 的请求，在请求头里找到 <code>Cookie:</code> 这一整行。</li>
            <li>把冒号后面那一整段粘到下面，点「保存并验证」（抖音要含 sessionid，B站要含 SESSDATA）。</li>
          </ol>
          <textarea
            className="vq-insight-cookie"
            value={cookieInput}
            onChange={(event) => setCookieInput(event.target.value)}
            placeholder="sessionid=…; uid_tt=…; ttwid=…; passport_csrf_token=…"
            rows={4}
            spellCheck={false}
          />
          <div className="vq-insight-downloads">
            <button type="button" className="vq-button vq-button--primary vq-button--sm" onClick={() => void submitCookie()} disabled={authBusy || !cookieInput.trim()}>
              <KeyRound size={14} />
              {authBusy ? '验证中…' : '保存并验证'}
            </button>
            <span className="vq-insight-muted">
              登录态等于这个账号的权限，我们会 AES 加密保存、只在采集时用，随时可以「清除登录态」。
            </span>
          </div>
          {authHint ? <p className="vq-insight-muted">{authHint}</p> : null}
        </section>
      ) : null}

      <section className="vq-insight-kpis" aria-label="总览">
        {[
          { label: '总播放', value: num(kpis?.plays), delta: kpis?.todayPlaysDelta },
          { label: '总互动', value: num(kpis?.interactions), delta: null },
          { label: '粉丝合计', value: num(kpis?.followers), delta: kpis?.todayFansDelta },
          { label: '已发布', value: num(kpis?.posts), delta: null },
        ].map((item) => (
          <SpotlightCard className="vq-insight-kpi" key={item.label} intensity={0.14}>
            <span className="vq-insight-label">{item.label}</span>
            <strong>{item.value === '—' ? '—' : <CountUp end={Number(String(item.value).replace(/,/g, ''))} />}</strong>
            {item.delta !== null && item.delta !== undefined ? <span className="vq-insight-delta">今日 {deltaText(item.delta)}</span> : <span className="vq-insight-delta is-quiet">按天采集</span>}
          </SpotlightCard>
        ))}
      </section>

      {accounts.length === 0 ? (
        <div className="vq-insight-empty">
          <strong>还没有授权账号</strong>
          <p>授权一个平台账号，采集端就会按天把它的粉丝与作品数据推到这里。没有授权之前，这个看板不会显示任何数字。</p>
          <button type="button" className="vq-button vq-button--primary vq-button--sm" onClick={() => setAuthorizing(true)}>
            <Plus size={15} />
            授权第一个账号
          </button>
        </div>
      ) : (
        <section className="vq-insight-accounts" aria-label="账号">
          {accounts.map((account) => (
            <AccountCard
              key={account.id}
              account={account}
              onDelete={(item) => void removeAccount(item)}
              onAuthorize={(item) => { setAuthFor(item); setAuthHint('') }}
              onRevoke={(item) => void clearAuth(item)}
              onImport={(item) => { setImportFor(item); setImportHint('') }}
              onSetFollowers={(item) => {
                setFansFor(item)
                setFansInput(item.followers === null || item.followers === undefined ? '' : String(item.followers))
              }}
            />
          ))}
        </section>
      )}

      {accounts.length > 0 ? (
        <section className="vq-insight-posts">
          <div className="vq-insight-section-head">
            <h2>已发布作品</h2>
            <div className="vq-insight-filters">
              <button
                type="button"
                className={'vq-insight-chip' + (postFilter === 'all' ? ' is-on' : '')}
                onClick={() => setPostFilter('all')}
              >
                全部 <span>{posts.length}</span>
              </button>
              {platformTabs.map((tab) => (
                <button
                  key={tab.label}
                  type="button"
                  className={'vq-insight-chip' + (postFilter === tab.label ? ' is-on' : '')}
                  onClick={() => setPostFilter(tab.label)}
                >
                  {tab.label} <span>{tab.count}</span>
                </button>
              ))}
              <button
                type="button"
                className={'vq-insight-chip' + (postSort === 'plays' ? ' is-on' : '')}
                onClick={() => setPostSort(postSort === 'plays' ? 'recent' : 'plays')}
                title="切换排序：按最近采集 / 按播放"
              >
                {postSort === 'plays' ? '按播放 ↓' : '按最近'}
              </button>
            </div>
          </div>
          {posts.length === 0 ? (
            <p className="vq-insight-muted">账号接通后，采集端会把它发布的每条作品报上来；这里先空着。</p>
          ) : (
            <table className="vq-insight-table vq-insight-posts-table">
              <thead>
                <tr>
                  <th scope="col">作品</th>
                  <th scope="col">平台</th>
                  <th scope="col" className="is-num">播放</th>
                  <th scope="col" className="is-num">互动</th>
                  <th scope="col">最近采集</th>
                  <th scope="col"><span className="vq-insight-sr">详情</span></th>
                </tr>
              </thead>
              <tbody>
                {visiblePosts.map((post) => (
                  <tr key={post.id} className="vq-insight-post-row">
                    <td>
                      <button type="button" className="vq-insight-post-title" onClick={() => setOpenPost(post)}>
                        <span className="vq-insight-post-cover" aria-hidden="true" />
                        <span>
                          <strong>{post.title}</strong>
                          <small>{post.publishedAt || '发布时间未记录'}</small>
                        </span>
                      </button>
                    </td>
                    <td>{post.platformLabel}</td>
                    <td className="is-num">
                      {num(post.plays)}
                      {post.playsDelta !== null ? <small className="vq-insight-delta"> {deltaText(post.playsDelta)}</small> : null}
                    </td>
                    <td className="is-num">{num(post.interactions)}</td>
                    <td>{post.collected ? post.day : '未采集'}</td>
                    <td>
                      <button type="button" className="vq-button vq-button--ghost vq-button--sm" onClick={() => setOpenPost(post)}>
                        详情
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </section>
      ) : null}

      {openPost ? <PostDrawer post={openPost} onClose={() => setOpenPost(null)} /> : null}
    </div>
  )
}