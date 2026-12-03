// 拆解任务（r387）：雷达条目 → 一键拆解 → 状态机 → 模板。
//
// 为什么要有「任务」：以前雷达→模板一步到位（只落链接+互动数据），拆解过程完全不可见，
// 用户看不到「拆到哪一步、依据是什么、失败为什么」。现在拆解是一段可观察的流程：
//
//   pending  → （开始拆解）→ parsing → ready（产出模板，带 hook/shots/script/evidence）
//                              ↘ failed（缺素材 / 素材解析不出结构，可重试）
//
// 设计原则：
//   1. 不假装拆解成功：没有口播/分镜这类素材时，任务直接 failed 并写清「缺什么」；
//   2. 产物可追溯：模板记来源条目 id、任务 id、拆解依据（evidence 条目）；
//   3. 状态只前进不跳步，失败可重试（每次重试加一轮 attempt，不覆盖历史。
import fsp from 'node:fs/promises'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { config } from './config.mjs'
import { writeFileAtomic } from './atomic-write.mjs'
import { createDecomposedTemplate } from './templates.mjs'

export const DECOMPOSE_STATUS = ['pending', 'parsing', 'ready', 'failed']

const jobsFile = path.join(config.dataDir, 'decompose-jobs.json')
const fail = (status, code, message) => Object.assign(new Error(message), { status, code })

let cache = null
let cacheAt = 0
async function loadJobs() {
  if (cache && Date.now() - cacheAt < 1000) return cache
  try {
    const parsed = JSON.parse(await fsp.readFile(jobsFile, 'utf8'))
    cache = Array.isArray(parsed.jobs) ? parsed : { jobs: [] }
  } catch {
    cache = { jobs: [] }
  }
  cacheAt = Date.now()
  return cache
}

async function persist(store) {
  cache = store
  cacheAt = Date.now()
  await fsp.mkdir(config.dataDir, { recursive: true })
  await writeFileAtomic(jobsFile, JSON.stringify(store, null, 2), { mode: 0o666 })
}

const ownerOf = (user) => String((user && (user.id || user.email)) || '')

/** 纯函数：把粘贴来的素材拆成 hook / shots / script。解析不出结构就抛错，不硬塞空模板。 */
export function parseMaterials({ transcript = '', shotList = '', title = '' } = {}) {
  const text = String(transcript || '').replace(/\r/g, '').trim()
  const shotsRaw = String(shotList || '').replace(/\r/g, '').trim()
  if (!text && !shotsRaw) throw fail(400, 'DECOMPOSE_MATERIALS', '没有素材：先把口播文案或分镜表粘进来（或用一键复刻跑出分镜）')

  const shots = []
  if (shotsRaw) {
    for (const line of shotsRaw.split('\n')) {
      const clean = line.replace(/^\s*(?:\d+[.、)]|\d+\s*[|｜]\s*|-)\s*/, '').trim()
      if (!clean) continue
      const parts = clean.split(/[|｜]/).map((part) => part.trim())
      shots.push({
        index: shots.length + 1,
        shot: parts[0] || '',
        duration: parts[1] || '',
        line: parts[2] || '',
        note: parts[3] || '',
      })
      if (shots.length >= 40) break
    }
  }

  const script = text || shots.map((item) => item.line).filter(Boolean).join('\n')
  // 钩子优先取第一镜的台词，没有台词才用镜头说明
  const hookSource = shots.length ? (shots[0].line || shots[0].shot) : script.split('\n')[0] || ''
  const hook = String(hookSource || title).slice(0, 60)
  if (!hook) throw fail(400, 'DECOMPOSE_STRUCTURE', '素材里读不出开场钩子：至少给一句口播或第一镜的说明')

  const hookType = /^\s*(?:你有没有|你知道吗|别再|千万别|为什么)/.test(hook)
    ? '提问/警示'
    : /^\s*\d/.test(hook) ? '数字' : '陈述'

  const evidence = []
  if (text) evidence.push({ kind: 'transcript', note: '口播文案 ' + text.length + ' 字' })
  if (shots.length) evidence.push({ kind: 'shots', note: '分镜 ' + shots.length + ' 镜' })

  return {
    hook,
    hookType,
    script,
    shots,
    evidence,
    title: String(title || '').slice(0, 60) || hook.slice(0, 30),
  }
}

export async function createJob({ user, item, now = Date.now() }) {
  const owner = ownerOf(user)
  if (!owner) throw fail(401, 'DECOMPOSE_LOGIN', '请先登录')
  if (!item || !String(item.title || item.url || '').trim()) throw fail(400, 'DECOMPOSE_SOURCE', '要拆的条目没有标题或链接')
  const store = await loadJobs()
  const job = {
    id: 'dec_' + randomUUID().slice(0, 8),
    owner,
    ownerId: owner,
    status: 'pending',
    step: '等待开始',
    title: String(item.title || '未命名条目').slice(0, 80),
    source: {
      id: String(item.id || ''),
      url: String(item.url || ''),
      platform: String(item.platform || 'douyin'),
      platformLabel: String(item.platformLabel || ''),
      author: String(item.author || ''),
      publishedAt: String(item.publishedAt || ''),
      durationSec: Number(item.durationSec) || 0,
      stats: item.stats || null,
    },
    materials: { transcript: '', shotList: '' },
    attempts: 0,
    templateId: '',
    error: '',
    history: [{ at: now, status: 'pending', step: '等待开始' }],
    createdAt: now,
    updatedAt: now,
  }
  store.jobs = [job, ...store.jobs]
  await persist(store)
  return job
}

export async function listJobs({ user }) {
  const owner = ownerOf(user)
  const store = await loadJobs()
  return store.jobs.filter((job) => job.owner === owner)
}

export async function getJob({ user, id }) {
  const owner = ownerOf(user)
  const store = await loadJobs()
  const job = store.jobs.find((entry) => entry.id === id && entry.owner === owner)
  if (!job) throw fail(404, 'DECOMPOSE_JOB', '没有这个拆解任务')
  return job
}

/** 保存素材（开始拆解前必须先有素材；允许先存后跑） */
export async function saveMaterials({ user, id, transcript = '', shotList = '' }) {
  const owner = ownerOf(user)
  const store = await loadJobs()
  const job = store.jobs.find((entry) => entry.id === id && entry.owner === owner)
  if (!job) throw fail(404, 'DECOMPOSE_JOB', '没有这个拆解任务')
  if (job.status === 'ready') throw fail(409, 'DECOMPOSE_DONE', '这条已经拆解完了，要重拆请新建任务')
  job.materials = { transcript: String(transcript || '').slice(0, 8000), shotList: String(shotList || '').slice(0, 8000) }
  job.updatedAt = Date.now()
  await persist(store)
  return job
}

/** 跑一次拆解：pending/parsing → parsing → ready/failed。状态只前进，失败可重试。 */
export async function runJob({ user, id, now = Date.now() }) {
  const owner = ownerOf(user)
  const store = await loadJobs()
  const job = store.jobs.find((entry) => entry.id === id && entry.owner === owner)
  if (!job) throw fail(404, 'DECOMPOSE_JOB', '没有这个拆解任务')
  if (job.status === 'ready') throw fail(409, 'DECOMPOSE_DONE', '这条已经拆解完了')

  job.status = 'parsing'
  job.step = '解析素材'
  job.attempts += 1
  job.updatedAt = now
  job.history.push({ at: now, status: 'parsing', step: '解析素材', attempt: job.attempts })
  await persist(store)

  try {
    const structure = parseMaterials({ ...job.materials, title: job.title })
    const template = await createDecomposedTemplate({
      user,
      item: { ...job.source, title: job.title },
      structure,
      evidence: [...structure.evidence, { kind: 'job', note: '拆解任务 ' + job.id + ' · 第 ' + job.attempts + ' 次' }],
      jobId: job.id,
      now: new Date(now).toISOString(),
    })
    job.status = 'ready'
    job.step = '已产出模板'
    job.templateId = template.id
    job.error = ''
    job.history.push({ at: now, status: 'ready', step: '已产出模板', templateId: template.id })
  } catch (error) {
    job.status = 'failed'
    job.step = '拆解失败'
    job.error = String((error && error.message) || error)
    job.history.push({ at: now, status: 'failed', step: '拆解失败', error: job.error })
    job.updatedAt = now
    await persist(store)
    throw error
  }
  job.updatedAt = now
  await persist(store)
  return job
}

export async function deleteJob({ user, id }) {
  const owner = ownerOf(user)
  const store = await loadJobs()
  const index = store.jobs.findIndex((entry) => entry.id === id && entry.owner === owner)
  if (index < 0) throw fail(404, 'DECOMPOSE_JOB', '没有这个拆解任务')
  store.jobs.splice(index, 1)
  await persist(store)
  return { ok: true }
}
