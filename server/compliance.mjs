// 合规判定记录（arch/P0-3）：把「这条能不能发」的判定变成有权威存储的数据。
//
// 为什么要有它：判定以前只在 CompliancePage 的 useState 里，刷新即消失——
// 它也是 ARCH-MAP「状态所有权」表里唯一一个没有权威存储的的业务概念。
//
// 约定：
//   · 记录只属于创建它的账号（跨账号 404，不泄露别人的判定）；
//   · findings 只留可复核的字段（id/level/title/basis），不存整段提示词；
//   · decision 记用户自己的选择（hold = 按建议改 / publish = 我知道风险仍要发布 / null = 还没选）。
//   · 同一账号同一平台同日重复判定不会去重：每次判定都是独立的一次审计事件。
import fsp from 'node:fs/promises'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { config } from './config.mjs'
import { writeFileAtomic } from './atomic-write.mjs'

const file = path.join(config.dataDir, 'compliance-records.json')
const fail = (status, code, message) => Object.assign(new Error(message), { status, code })
const ownerOf = (user) => String((user && (user.id || user.email)) || '')
const DECISIONS = new Set(['hold', 'publish'])

let cache = null
let cacheAt = 0
async function load() {
  if (cache && Date.now() - cacheAt < 1000) return cache
  try {
    const parsed = JSON.parse(await fsp.readFile(file, 'utf8'))
    cache = Array.isArray(parsed.records) ? parsed : { records: [] }
  } catch {
    cache = { records: [] }
  }
  cacheAt = Date.now()
  return cache
}

async function persist(store) {
  cache = store
  cacheAt = Date.now()
  await fsp.mkdir(config.dataDir, { recursive: true })
  await writeFileAtomic(file, JSON.stringify(store, null, 2), { mode: 0o666 })
}

const trimFinding = (finding) => ({
  id: String(finding?.id || '').slice(0, 40),
  level: ['block', 'fix', 'pass'].includes(finding?.level) ? finding.level : 'fix',
  title: String(finding?.title || '').slice(0, 120),
  basis: String(finding?.basis || '').slice(0, 200),
})

export async function saveComplianceRecord({ user, projectId = '', platform = '', verdict = '', findings = [], decision = null, now = Date.now() }) {
  const owner = ownerOf(user)
  if (!owner) throw fail(401, 'COMPLIANCE_LOGIN', '请先登录')
  if (!['pass', 'fix', 'block'].includes(verdict)) throw fail(400, 'COMPLIANCE_VERDICT', 'verdict 只能是 pass / fix / block')
  if (!String(platform).trim()) throw fail(400, 'COMPLIANCE_PLATFORM', '要记下是哪个平台的判定')
  if (decision !== null && !DECISIONS.has(decision)) throw fail(400, 'COMPLIANCE_DECISION', 'decision 只能是 hold / publish / null')
  const store = await load()
  const record = {
    id: 'cmp_' + randomUUID().slice(0, 8),
    owner,
    ownerId: owner,
    projectId: String(projectId || '').slice(0, 40),
    platform: String(platform).slice(0, 30),
    verdict,
    decision,
    findings: (Array.isArray(findings) ? findings : []).slice(0, 40).map(trimFinding),
    createdAt: now,
  }
  store.records = [record, ...store.records].slice(0, 500)
  await persist(store)
  return record
}

export async function listComplianceRecords({ user, projectId = '', limit = 20 }) {
  const owner = ownerOf(user)
  if (!owner) throw fail(401, 'COMPLIANCE_LOGIN', '请先登录')
  const store = await load()
  const rows = store.records.filter((row) => row.owner === owner && (!projectId || row.projectId === projectId))
  return rows.slice(0, Math.min(Math.max(Number(limit) || 20, 1), 100))
}

export async function setComplianceDecision({ user, id, decision }) {
  const owner = ownerOf(user)
  const store = await load()
  const record = store.records.find((row) => row.id === id && row.owner === owner)
  if (!record) throw fail(404, 'COMPLIANCE_RECORD', '没有这条判定记录')
  if (!DECISIONS.has(decision)) throw fail(400, 'COMPLIANCE_DECISION', 'decision 只能是 hold / publish')
  record.decision = decision
  record.decidedAt = Date.now()
  await persist(store)
  return record
}
