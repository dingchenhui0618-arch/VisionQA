// 工作台首页（r384 重排）：① 欢迎 + 总览 + 产出数据 ② 模板参考（可直接复刻） ③ 我的作品 / 我的资产。
import { useCallback, useEffect, useMemo, useState } from 'react'
import { ArrowUpRight, Boxes, Clapperboard, Infinity as InfinityIcon, LayoutTemplate, Radar, RefreshCw, ShieldCheck, Sparkles, Wand2 } from 'lucide-react'
import PageHead from '../components/PageHead'
import type { Page } from '../domain/types'
import type { ToastFn } from '../domain/toast'
import { request } from '../api/client'
import { getInsightOverview, type InsightOverview } from '../api/insights'
import { listProjects } from '../api/projects'
import { CaseReel } from '../components/CaseReel'
import { TextType } from '../components/TextType'
import { SpotlightCard } from '../components/SpotlightCard'
import { CountUp } from '../components/CountUp'
import '../styles/home.css'

interface TemplateRow { id?: string; title?: string; name?: string; cover?: string; coverUrl?: string; platform?: string; kind?: string }

// 首页只需要「标题 / 阶段」这几项，用宽松类型，避免绑死 projects 的导出形状
type ProjectRow = { id?: string; title?: string; name?: string; platform?: string; stage?: string }



export function HomePage({ userName, onNavigate, onToast }: { userName: string; onNavigate: (page: Page) => void; onToast?: ToastFn }) {
  const [overview, setOverview] = useState<InsightOverview | null>(null)
  const [templates, setTemplates] = useState<TemplateRow[]>([])
  const [projects, setProjects] = useState<ProjectRow[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const [insight, templatePage, projectList] = await Promise.all([
        getInsightOverview(7).catch(() => null),
        request<{ items: TemplateRow[] }>('/api/templates').catch(() => ({ items: [] as TemplateRow[] })),
        listProjects().catch(() => [] as ProjectRow[]),
      ])
      setOverview(insight as InsightOverview | null)
      setTemplates((templatePage?.items || []).slice(0, 12))
      // r430：listProjects 返回的是 { items, total }，不是数组——这里按数组处理会永远得到空列表，
      // 于是首页「我的作品」不管有多少条都说「还没有作品」。两种形状都接住。
      const rows = Array.isArray(projectList) ? projectList : ((projectList as { items?: ProjectRow[] } | null)?.items || [])
      setProjects((rows as ProjectRow[]).slice(0, 6))
      setError('')
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '首页数据没读到')
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => { void load() }, [load])

  const totals = useMemo(() => ({
    plays: overview?.kpis?.plays ?? null,
    interactions: overview?.kpis?.interactions ?? null,
    followers: overview?.kpis?.followers ?? null,
    posts: overview?.kpis?.posts ?? 0,
    accounts: overview?.kpis?.accounts ?? 0,
  }), [overview])



  return (
    <div className="vq-page vq-home">
      <section className="vq-home-hero vq-home-in">
        <PageHead
          kicker={<span>{'个人工作区 · ' + new Date().toLocaleDateString('zh-CN', { month: '2-digit', day: '2-digit' })}</span>}
          // r389：标题用打字机效果（用户给的 TextType 源码），只打一次、打完光标收起来
          title={
            <TextType
              as="span"
              text={userName ? userName + '，欢迎回来' : '欢迎回来'}
              typingSpeed={38}
              initialDelay={220}
              loop={false}
              showCursor
              hideCursorWhileTyping={false}
              hideCursorWhenDone
              cursorBlinkDuration={0.6}
            />
          }
          desc="今天想复刻哪一条？先看下面的参考，或者直接去挑一条爆款。"
          actions={(
            <button type="button" className="vq-button vq-button--ghost" onClick={() => void load()} disabled={loading}>
              <RefreshCw size={14} className={loading ? 'spin' : undefined} />
              刷新
            </button>
          )}
        />
        {error ? <p className="vq-home-error">{error}</p> : null}
        <div className="vq-home-facts">
          <div className="vq-home-fact"><span>工具模块</span><strong>8</strong></div>
          <div className="vq-home-fact"><span>模板</span><strong>{templates.length || '—'}</strong></div>
          <div className="vq-home-fact"><span>作品</span><strong>{projects.length || totals.posts || 0}</strong></div>
          <div className="vq-home-fact"><span>接通平台</span><strong>{totals.accounts || '—'}</strong></div>
        </div>
        <div className="vq-home-kpis">
          <SpotlightCard className="vq-home-kpi" theme="dark" intensity={0.2}>
            <span>总播放</span>
            <strong>{totals.plays === null ? '—' : <CountUp end={totals.plays} />}</strong>
          </SpotlightCard>
          <SpotlightCard className="vq-home-kpi" theme="dark" intensity={0.2}>
            <span>总互动</span>
            <strong>{totals.interactions === null ? '—' : <CountUp end={totals.interactions} />}</strong>
          </SpotlightCard>
          <SpotlightCard className="vq-home-kpi" theme="dark" intensity={0.2}>
            <span>粉丝合计</span>
            <strong>{totals.followers === null ? '—' : <CountUp end={totals.followers} />}</strong>
          </SpotlightCard>
          <SpotlightCard className="vq-home-kpi is-action" intensity={0.16}>
            <button type="button" className="vq-home-kpi-link" onClick={() => onNavigate('metrics')}>
              <span>数据看板</span>
              <strong><CountUp end={totals.posts} /> 条作品</strong>
              <ArrowUpRight size={14} aria-hidden="true" />
            </button>
          </SpotlightCard>
        </div>
      </section>

      {/* r425：常用工具做成 Bento 网格（React Bits 的 Bento 思路）：
          每个入口一张卡，第一格跨两列；卡片沿用 SpotlightCard 的跟随光斑。 */}
      <section className="vq-home-section vq-home-in" aria-labelledby="vq-home-tools-title">
        <div className="vq-home-section-head">
          <h2 id="vq-home-tools-title"><Wand2 size={16} aria-hidden="true" />常用工具</h2>
          <span className="vq-home-section-note">做一条片子的完整路径，都在这里</span>
        </div>
        <div className="vq-home-bento">
          {[
            { page: 'agents' as Page, icon: Wand2, title: '快捷创作', desc: '一句话出图出视频，比例和参考图直接说', wide: true },
            { page: 'board' as Page, icon: InfinityIcon, title: '无限画布', desc: '素材随便摆，出片就地发生' },
            { page: 'radar' as Page, icon: Radar, title: '爆款雷达', desc: '先看别人怎么火，再挑一条复刻' },
            { page: 'templates' as Page, icon: LayoutTemplate, title: '模板库', desc: '脚本与分镜都在，直接开成作品' },
            { page: 'compliance' as Page, icon: ShieldCheck, title: '合规评审', desc: '上线前把风险点过一遍' },
            { page: 'metrics' as Page, icon: Clapperboard, title: '数据看板', desc: '播放、互动、粉丝按天回看', wide: true },
          ].map((item) => (
            <SpotlightCard
              key={item.page}
              className={'vq-home-bento-card' + (item.wide ? ' is-wide' : '')}
              intensity={0.16}
            >
              <button type="button" className="vq-home-bento-link" onClick={() => onNavigate(item.page)}>
                <span className="vq-home-bento-icon"><item.icon size={16} aria-hidden="true" /></span>
                <strong>{item.title}</strong>
                <span className="vq-home-bento-desc">{item.desc}</span>
                <ArrowUpRight size={14} className="vq-home-bento-go" aria-hidden="true" />
              </button>
            </SpotlightCard>
          ))}
        </div>
      </section>

      <section className="vq-home-section vq-home-in" aria-labelledby="vq-home-ref-title">
        <div className="vq-home-section-head">
          <h2 id="vq-home-ref-title"><Sparkles size={16} aria-hidden="true" />案例成片</h2>
          <span className="vq-home-section-note">点一张看成片；想复刻就进模板库</span>
          <button type="button" className="vq-button vq-button--ghost vq-button--sm" onClick={() => { onNavigate('templates'); onToast?.('模板库里可以拿这些结构开一条复刻', 'info') }}>
            全部模板<ArrowUpRight size={14} />
          </button>
        </div>
        <CaseReel height={360} />
      </section>

      <section className="vq-home-section vq-home-in" aria-labelledby="vq-home-work-title">
        <div className="vq-home-split">
          <div className="vq-home-col">
            <div className="vq-home-section-head">
              <h2 id="vq-home-work-title"><LayoutTemplate size={16} aria-hidden="true" />我的作品</h2>
              <button type="button" className="vq-button vq-button--ghost vq-button--sm" onClick={() => onNavigate('projects')}>查看全部<ArrowUpRight size={14} /></button>
            </div>
            {projects.length === 0 ? (
              <div className="vq-home-empty">
                <p>还没有作品。从上面的参考里挑一张，或者先去爆款雷达找一条。</p>
                <div className="vq-home-empty-actions">
                  <button type="button" className="vq-button vq-button--primary vq-button--sm" onClick={() => onNavigate('radar')}>去爆款雷达</button>
                  <button type="button" className="vq-button vq-button--ghost vq-button--sm" onClick={() => onNavigate('templates')}>看模板库</button>
                </div>
              </div>
            ) : (
              <ul className="vq-home-works">
                {projects.map((project, index) => (
                  <li key={String(project.id || index)}>
                    <SpotlightCard className="vq-home-work" intensity={0.12}>
                      <button type="button" className="vq-home-work-link" onClick={() => onNavigate('projects')}>
                        <strong>{String(project.title || project.name || '未命名作品')}</strong>
                        <span>{String(project.platform || project.stage || '草稿')}</span>
                        <ArrowUpRight size={13} aria-hidden="true" />
                      </button>
                    </SpotlightCard>
                  </li>
                ))}
              </ul>
            )}
          </div>
          <div className="vq-home-col">
            <div className="vq-home-section-head"><h2><Boxes size={16} aria-hidden="true" />我的资产</h2></div>
            <div className="vq-home-empty vq-home-empty--asset">
              <span className="vq-home-empty-icon"><Boxes size={16} aria-hidden="true" /></span>
              <p>商品图与数字人建好之后，出片时可以直接引用，不用每次重传。</p>
              <div className="vq-home-empty-actions">
                <button type="button" className="vq-button vq-button--primary vq-button--sm" onClick={() => onNavigate('assets')}>去建资产</button>
              </div>
            </div>
          </div>
        </div>
      </section>
    </div>
  )
}