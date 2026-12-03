// 工作台首页（r384 重排）：① 欢迎 + 总览 + 产出数据 ② 模板参考（可直接复刻） ③ 我的作品 / 我的资产。
import { useCallback, useEffect, useMemo, useState } from 'react'
import { ArrowUpRight, Boxes, LayoutTemplate, RefreshCw, Sparkles } from 'lucide-react'
import PageHead from '../components/PageHead'
import type { Page } from '../domain/types'
import type { ToastFn } from '../domain/toast'
import { request } from '../api/client'
import { getInsightOverview, type InsightOverview } from '../api/insights'
import { listProjects } from '../api/projects'
import '../styles/home.css'

interface TemplateRow { id?: string; title?: string; name?: string; cover?: string; coverUrl?: string; platform?: string; kind?: string }

// 首页只需要「标题 / 阶段」这几项，用宽松类型，避免绑死 projects 的导出形状
type ProjectRow = { id?: string; title?: string; name?: string; platform?: string; stage?: string }

const BUILTIN_REFERENCES = [
  { title: '餐饮 · 海报', tag: '竖版 9:16', src: '/works/burger-poster.jpg' },
  { title: '餐饮 · 短片', tag: '15 秒成片', src: '/works/burger-film.jpg' },
  { title: '坚果 · 短片', tag: '产品特写', src: '/works/nuts-film.jpg' },
  { title: '猫咪 · 动效', tag: '角色动效', src: '/works/kitty-motion.jpg' },
  { title: 'IP · 设定板', tag: '形象一致性', src: '/works/ip-sheet.jpg' },
]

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
      setProjects(((Array.isArray(projectList) ? projectList : []) as unknown as ProjectRow[]).slice(0, 6))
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

  const references = useMemo(() => {
    if (templates.length) {
      return templates.filter((item) => item.title || item.name).map((item) => ({
        key: String(item.id || item.title || item.name),
        title: String(item.title || item.name),
        tag: item.platform || item.kind || '模板',
        src: item.cover || item.coverUrl || '',
      }))
    }
    return BUILTIN_REFERENCES.map((item) => ({ key: item.title, ...item }))
  }, [templates])

  return (
    <div className="vq-page vq-home">
      <section className="vq-home-hero vq-home-in">
        <PageHead
          kicker={<span>{'个人工作区 · ' + new Date().toLocaleDateString('zh-CN', { month: '2-digit', day: '2-digit' })}</span>}
          title={userName ? userName + '，欢迎回来' : '欢迎回来'}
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
          <div className="vq-home-kpi"><span>总播放</span><strong>{totals.plays === null ? '—' : totals.plays.toLocaleString('zh-CN')}</strong></div>
          <div className="vq-home-kpi"><span>总互动</span><strong>{totals.interactions === null ? '—' : totals.interactions.toLocaleString('zh-CN')}</strong></div>
          <div className="vq-home-kpi"><span>粉丝合计</span><strong>{totals.followers === null ? '—' : totals.followers.toLocaleString('zh-CN')}</strong></div>
          <button type="button" className="vq-home-kpi is-action" onClick={() => onNavigate('metrics')}>
            <span>数据看板</span>
            <strong>{totals.posts} 条作品</strong>
            <ArrowUpRight size={14} aria-hidden="true" />
          </button>
        </div>
      </section>

      <section className="vq-home-section vq-home-in" aria-labelledby="vq-home-ref-title">
        <div className="vq-home-section-head">
          <h2 id="vq-home-ref-title"><Sparkles size={16} aria-hidden="true" />模板参考</h2>
          <span className="vq-home-section-note">内置参考，点一张就能拿去复刻</span>
          <button type="button" className="vq-button vq-button--ghost vq-button--sm" onClick={() => onNavigate('templates')}>
            全部模板<ArrowUpRight size={14} />
          </button>
        </div>
        <div className="vq-home-reel" role="list">
          {references.map((item, index) => (
            <button key={item.key} type="button" role="listitem" className="vq-home-ref" style={{ animationDelay: String(120 + index * 60) + 'ms' }}
              onClick={() => { onNavigate('templates'); onToast?.('已跳到模板库：可以拿这张参考开一条复刻') }}>
              {item.src ? <img src={item.src} alt="" loading="lazy" /> : <span className="vq-home-ref-blank" aria-hidden="true" />}
              <span className="vq-home-ref-meta"><strong>{item.title}</strong><span>{item.tag}</span></span>
              <span className="vq-home-ref-cta">复刻<ArrowUpRight size={13} aria-hidden="true" /></span>
            </button>
          ))}
        </div>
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
                  <li key={String(project.id || index)} className="vq-home-work">
                    <strong>{String(project.title || project.name || '未命名作品')}</strong>
                    <span>{String(project.platform || project.stage || '草稿')}</span>
                  </li>
                ))}
              </ul>
            )}
          </div>
          <div className="vq-home-col">
            <div className="vq-home-section-head"><h2><Boxes size={16} aria-hidden="true" />我的资产</h2></div>
            <div className="vq-home-empty">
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