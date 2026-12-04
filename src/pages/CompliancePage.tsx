// 发布合规评审页（r384）：选平台 → 填内容 → 判定能不能发。
//
// 交互约定：这里**只做判定**，「发不发」由用户决定（结论面板底部给「仍要发布」并留痕）。
import { useEffect, useMemo, useState } from 'react'
import { AlertTriangle, CheckCircle2, CircleSlash, ScanLine, ShieldCheck } from 'lucide-react'
import PageHead from '../components/PageHead'
import type { ToastFn } from '../domain/toast'
import { listComplianceRecords, saveComplianceRecord, setComplianceDecision, type ComplianceRecord } from '../api/compliance'
import {
  checkCompliance,
  PLATFORM_PROFILES,
  PLATFORM_REDLINES,
  VERDICT_META,
  type ComplianceContent,
  type ComplianceInput,
  type CompliancePlatform,
} from '../domain/compliance'
import '../styles/compliance.css'

const PLATFORMS = Object.entries(PLATFORM_PROFILES).map(([id, meta]) => ({ id: id as CompliancePlatform, label: meta.label }))
const CONTENT_TYPES: { id: ComplianceContent; label: string }[] = [
  { id: 'video', label: '短视频' },
  { id: 'image', label: '图文' },
  { id: 'text', label: '纯文案' },
]
const ASPECTS = ['9:16', '16:9', '1:1', '3:4']

export function CompliancePage({ onToast }: { onToast?: ToastFn }) {
  const [platform, setPlatform] = useState<CompliancePlatform>('douyin')
  const [content, setContent] = useState<ComplianceContent>('video')
  const [title, setTitle] = useState('')
  const [script, setScript] = useState('')
  const [duration, setDuration] = useState('15')
  const [aspect, setAspect] = useState('9:16')
  const [hasAiLabel, setHasAiLabel] = useState(false)
  const [hasOriginalClaim, setHasOriginalClaim] = useState(false)
  const [coverTextRatio, setCoverTextRatio] = useState('10')
  const [report, setReport] = useState<ReturnType<typeof checkCompliance> | null>(null)
  // arch/P0-3：判定落库后的记录 id 与历史（刷新页面还能看见「上次判定」）
  const [recordId, setRecordId] = useState('')
  const [history, setHistory] = useState<ComplianceRecord[]>([])
  const [decided, setDecided] = useState<'publish' | 'hold' | null>(null)

  const redline = PLATFORM_REDLINES[platform]
  const profile = PLATFORM_PROFILES[platform]

  const input = useMemo<ComplianceInput>(() => ({
    platform,
    content,
    title,
    script,
    durationSec: Number(duration) > 0 ? Number(duration) : null,
    aspect,
    hasAiLabel,
    hasOriginalClaim,
    coverTextRatio: Number(coverTextRatio) >= 0 ? Number(coverTextRatio) : null,
  }), [platform, content, title, script, duration, aspect, hasAiLabel, hasOriginalClaim, coverTextRatio])

  // 历史：进页面先读一次，判定后本地插一条，不必刷新
  useEffect(() => {
    let alive = true
    listComplianceRecords()
      .then((data) => { if (alive) setHistory(data.records || []) })
      .catch(() => { /* 读不到历史不影响做判定 */ })
    return () => { alive = false }
  }, [])

  const run = async () => {
    if (!title.trim() && !script.trim()) {
      onToast?.('先贴一段标题或口播文案再检查', 'info')
      return
    }
    setDecided(null)
    const next = checkCompliance(input)
    setReport(next)
    try {
      const saved = await saveComplianceRecord({
        platform: next.platform,
        verdict: next.verdict,
        findings: next.findings.map((item) => ({ id: item.id, level: item.level, title: item.title, basis: item.basis })),
      })
      setRecordId(saved.record.id)
      setHistory((current) => [saved.record, ...current].slice(0, 20))
    } catch (caught) {
      onToast?.('判定出来了，但没存进记录：' + (caught instanceof Error ? caught.message : '未知错误'), 'fail')
    }
  }

  const choose = async (value: 'hold' | 'publish') => {
    setDecided(value)
    if (!recordId) return
    try {
      const saved = await setComplianceDecision(recordId, value)
      setHistory((current) => current.map((item) => (item.id === saved.record.id ? saved.record : item)))
    } catch { /* 记不住选择不影响这次判定 */ }
  }

  const meta = report ? VERDICT_META[report.verdict] : null
  const grouped = report
    ? {
        block: report.findings.filter((item) => item.level === 'block'),
        fix: report.findings.filter((item) => item.level === 'fix'),
      }
    : { block: [], fix: [] }

  return (
    <div className="vq-page vq-compliance">
      <PageHead
        kicker={<span>发布前 · 合规检查</span>}
        title="这条内容能不能发"
        desc="按平台规则逐条对：红线词、违禁表述、站外导流、AI 标识、时长与比例。这里只给判定，发不发你自己定。"
        actions={
          <button type="button" className="vq-button vq-button--primary" onClick={() => void run()}>
            <ScanLine size={15} />
            开始检查
          </button>
        }
      />

      <section className="vq-compliance-form vq-card">
        <div className="vq-compliance-row">
          <span className="vq-compliance-label">平台</span>
          <div className="vq-compliance-chips">
            {PLATFORMS.map((item) => (
              <button
                key={item.id}
                type="button"
                className={'vq-compliance-chip' + (platform === item.id ? ' is-on' : '')}
                onClick={() => { setPlatform(item.id); setReport(null) }}
              >
                {item.label}
              </button>
            ))}
          </div>
        </div>

        <div className="vq-compliance-row">
          <span className="vq-compliance-label">内容类型</span>
          <div className="vq-compliance-chips">
            {CONTENT_TYPES.map((item) => (
              <button
                key={item.id}
                type="button"
                className={'vq-compliance-chip' + (content === item.id ? ' is-on' : '')}
                onClick={() => { setContent(item.id); setReport(null) }}
              >
                {item.label}
              </button>
            ))}
          </div>
        </div>

        <label className="vq-compliance-field">
          <span className="vq-compliance-label">标题</span>
          <input value={title} onChange={(event) => setTitle(event.target.value)} placeholder={'例如：9 秒复刻 · 坚果短片（' + profile.titleMax + ' 字以内）'} maxLength={120} />
        </label>

        <label className="vq-compliance-field">
          <span className="vq-compliance-label">口播 / 文案</span>
          <textarea value={script} onChange={(event) => setScript(event.target.value)} rows={5} placeholder="粘贴口播稿、字幕或笔记正文" spellCheck={false} />
        </label>

        <div className="vq-compliance-grid">
          <label className="vq-compliance-field">
            <span className="vq-compliance-label">时长（秒）</span>
            <input type="number" min={1} value={duration} onChange={(event) => setDuration(event.target.value)} />
          </label>
          <label className="vq-compliance-field">
            <span className="vq-compliance-label">比例</span>
            <select value={aspect} onChange={(event) => setAspect(event.target.value)}>
              {ASPECTS.map((item) => <option key={item} value={item}>{item}</option>)}
            </select>
          </label>
          <label className="vq-compliance-field">
            <span className="vq-compliance-label">封面文字占比（%）</span>
            <input type="number" min={0} max={100} value={coverTextRatio} onChange={(event) => setCoverTextRatio(event.target.value)} />
          </label>
        </div>

        <div className="vq-compliance-toggles">
          <label className="vq-compliance-toggle">
            <input type="checkbox" checked={hasAiLabel} onChange={(event) => setHasAiLabel(event.target.checked)} />
            <span>已标注「AI 生成」</span>
          </label>
          <label className="vq-compliance-toggle">
            <input type="checkbox" checked={hasOriginalClaim} onChange={(event) => setHasOriginalClaim(event.target.checked)} />
            <span>素材是我自己拍的 / 已获授权</span>
          </label>
          <p className="vq-compliance-hint">
            {profile.label} 红线词 {redline.words.length} 个：{redline.words.slice(0, 6).join('、')}…
          </p>
        </div>
      </section>

      {history.length ? (
        <section className="vq-compliance-history" aria-label="最近的合规判定">
          <div className="vq-compliance-section-head">
            <h3>最近的判定</h3>
            <span className="vq-compliance-hint">{history.length} 条 · 会一直留着（刷新也在）</span>
          </div>
          <ul>
            {history.slice(0, 6).map((row) => (
              <li key={row.id} className="vq-compliance-history-row">
                <span className={'vq-compliance-badge level-' + (row.verdict === 'block' ? 'block' : 'fix')}>
                  {row.verdict === 'pass' ? '可发布' : row.verdict === 'fix' ? '需修改' : '不可发布'}
                </span>
                <span className="vq-compliance-history-platform">{row.platform}</span>
                <span className="vq-compliance-hint">{new Date(row.createdAt).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })}</span>
                <span className="vq-compliance-history-decision">
                  {row.decision === 'publish' ? '仍要发布' : row.decision === 'hold' ? '按建议改' : '还没选'}
                </span>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      {report && meta ? (
        <section className={'vq-compliance-report tone-' + meta.tone} aria-live="polite">
          <header className="vq-compliance-verdict">
            <span className="vq-compliance-verdict-icon" aria-hidden="true">
              {report.verdict === 'pass' ? <CheckCircle2 size={22} /> : report.verdict === 'fix' ? <AlertTriangle size={22} /> : <CircleSlash size={22} />}
            </span>
            <div>
              <h2>{meta.label}</h2>
              <p>{meta.line}</p>
            </div>
            <span className="vq-compliance-count">{report.findings.length} 项命中</span>
          </header>

          {report.findings.length === 0 ? (
            <p className="vq-compliance-empty">没有命中任何规则：红线词、违禁表述、导流、AI 标识、时长与比例都通过。</p>
          ) : (
            <ul className="vq-compliance-list">
              {[...grouped.block, ...grouped.fix].map((item) => (
                <li key={item.id + item.title} className={'vq-compliance-item level-' + item.level}>
                  <div className="vq-compliance-item-head">
                    <span className={'vq-compliance-badge level-' + item.level}>{item.level === 'block' ? '不可发布' : '需修改'}</span>
                    <strong>{item.title}</strong>
                  </div>
                  <p className="vq-compliance-detail">{item.detail}</p>
                  {item.fix ? <p className="vq-compliance-fix"><ShieldCheck size={13} /> {item.fix}</p> : null}
                  <p className="vq-compliance-basis">依据：{item.basis}</p>
                </li>
              ))}
            </ul>
          )}

          <footer className="vq-compliance-foot">
            <span className="vq-compliance-hint">判定到此为止。发不发由你决定——下面是你的选择，会留痕。</span>
            <div className="vq-compliance-actions">
              <button
                type="button"
                className={'vq-button vq-button--ghost' + (decided === 'hold' ? ' is-chosen' : '')}
                onClick={() => void choose('hold')}
              >
                按建议改
              </button>
              <button
                type="button"
                className={'vq-button' + (decided === 'publish' ? ' is-chosen' : '')}
                onClick={() => void choose('publish')}
              >
                我知道风险，仍要发布
              </button>
            </div>
          </footer>
        </section>
      ) : null}
    </div>
  )
}
