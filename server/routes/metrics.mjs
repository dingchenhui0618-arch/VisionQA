// /api/metrics：数据看板 v1 的 HTTP 层（契约 §4）。
//
// 只做三件事：鉴权、校验入参、把 deps 拼给 server/metrics.mjs。
// 自动采集走注入的 searchMedia（生产 = server/redfox.mjs，测试 = 假上游），本文件不发网络请求。
//
// 路由：
//   GET    /api/metrics/links?projectId=…   当前账号登记的链接
//   POST   /api/metrics/links                { projectId, platform, url, title, author? }
//   DELETE /api/metrics/links               { projectId, linkId }（也认 query）
//   POST   /api/metrics/collect             { projectId, linkId } 检索，只出候选
//   POST   /api/metrics/collect             { projectId, linkId, candidateId, confirm:true } 确认后才写快照
//   GET    /api/metrics/series?projectId=…  单条作品按天趋势
//   GET    /api/metrics/overview            每条作品的平台 / 成本 / 耗时 / 发布风险分 / 播放 / 每万播放成本
import { readBody, sendJson } from './_shared.mjs'
import { currentUser } from '../auth.mjs'
import { searchMedia as redfoxSearchMedia } from '../redfox.mjs'
import { getProject as findProject, listProjects as listProjectRecords } from '../projects.mjs'
import { projectSpendDetail } from '../project-spend.mjs'
import { listRunsByFlows } from '../flows.mjs'
import { getReview, listReviews } from '../reviews.mjs'
import * as metrics from '../metrics.mjs'

/**
 * 作品成本 / 耗时 / 发布风险分（契约 §4 的看板列）。
 * 成本 = 评审积分 + 工作流运行积分（口径见 server/project-spend.mjs）；
 * 耗时 = 该作品名下所有工作流运行的 durationMs 之和；
 * 发布风险分 = 最近一条带 judge.publishRisk.score 的评审（没有就 null，不拿结论去凑分数）。
 * 任一项读不到就 null：看板宁可写「—」，也不填 0 冒充已知。
 */
async function defaultProjectFacts(user, projects) {
  const facts = {}
  await Promise.all(projects.map(async (project) => {
    const fact = { costCredits: null, durationMs: null, reviewScore: null }
    try {
      const spend = await projectSpendDetail(project, user)
      fact.costCredits = Number(spend?.total) || 0
    } catch { /* 读不到花费就 null */ }
    try {
      const flows = [...new Set([project.flowId, ...(Array.isArray(project.versions) ? project.versions.map((entry) => entry.flowId) : [])].filter(Boolean))]
      if (!flows.length) {
        fact.durationMs = 0
      } else {
        const runs = await listRunsByFlows(flows, { all: true }, user)
        fact.durationMs = (runs?.items || []).reduce((sum, run) => sum + (Number(run.durationMs) || 0), 0)
      }
    } catch { /* 读不到运行就 null */ }
    try {
      const list = await listReviews({ projectId: project.id, limit: 5 }, user)
      for (const item of list?.items || []) {
        const record = await getReview(item.id, user)
        const value = record?.result?.judge?.publishRisk?.score
        if (typeof value === 'number' && Number.isFinite(value)) {
          fact.reviewScore = value
          break
        }
      }
    } catch { /* 读不到评审就 null */ }
    facts[project.id] = fact
  }))
  return facts
}

export function createMetricsRouter({
  searchMedia = redfoxSearchMedia,
  getProject = findProject,
  listProjects = listProjectRecords,
  loadFacts = defaultProjectFacts,
  now = () => new Date().toISOString(),
} = {}) {
  async function requireProject(projectId, user, res) {
    const id = String(projectId ?? '').trim()
    if (!id) {
      sendJson(res, 400, { ok: false, error: '缺少 projectId', code: 'BAD_PROJECT' })
      return null
    }
    const project = await getProject(id, user)
    if (!project) {
      sendJson(res, 404, { ok: false, error: '作品不存在，或不属于当前账号', code: 'PROJECT_NOT_FOUND' })
      return null
    }
    return project
  }

  async function handleLinks(req, res, url, user) {
    if (req.method === 'GET') {
      const projectId = String(url.searchParams.get('projectId') || '').trim()
      if (projectId) {
        const project = await requireProject(projectId, user, res)
        if (!project) return
        sendJson(res, 200, { ok: true, projectId: project.id, links: await metrics.listLinks({ userId: user.id, projectId: project.id }) })
        return
      }
      sendJson(res, 200, { ok: true, links: await metrics.listLinks({ userId: user.id }) })
      return
    }
    if (req.method === 'POST') {
      const body = await readBody(req)
      const project = await requireProject(body.projectId, user, res)
      if (!project) return
      const link = await metrics.addLink({
        userId: user.id,
        projectId: project.id,
        platform: body.platform,
        url: body.url,
        title: body.title,
        author: body.author,
        at: now(),
      })
      sendJson(res, 201, { ok: true, link })
      return
    }
    if (req.method === 'DELETE') {
      const body = await readBody(req)
      const projectId = String(body.projectId || url.searchParams.get('projectId') || '').trim()
      const linkId = String(body.linkId || url.searchParams.get('linkId') || '').trim()
      const project = await requireProject(projectId, user, res)
      if (!project) return
      const link = await metrics.deleteLink({ userId: user.id, projectId: project.id, linkId })
      sendJson(res, 200, { ok: true, deleted: link.id })
      return
    }
    sendJson(res, 405, { ok: false, error: '只支持 GET / POST / DELETE' })
  }

  async function handleCollect(req, res, user) {
    if (req.method !== 'POST') {
      sendJson(res, 405, { ok: false, error: '只支持 POST' })
      return
    }
    const body = await readBody(req)
    const project = await requireProject(body.projectId, user, res)
    if (!project) return
    const linkId = String(body.linkId || '').trim()
    if (!linkId) {
      sendJson(res, 400, { ok: false, error: '缺少 linkId', code: 'BAD_LINK' })
      return
    }
    // 确认阶段：带 candidateId 或 confirm:true 才写快照；否则只检索出候选。
    if (body.confirm === true || body.candidateId) {
      const result = await metrics.confirmCandidate({
        userId: user.id,
        projectId: project.id,
        linkId,
        candidateId: String(body.candidateId || ''),
        at: now(),
      })
      sendJson(res, 200, { ok: true, stage: 'confirmed', ...result })
      return
    }
    const result = await metrics.searchCandidates({
      userId: user.id,
      projectId: project.id,
      linkId,
      searchMedia,
      at: now(),
    })
    sendJson(res, 200, { ok: true, stage: 'search', ...result })
  }

  async function handleSeries(req, res, url, user) {
    if (req.method !== 'GET') {
      sendJson(res, 405, { ok: false, error: '只支持 GET' })
      return
    }
    const project = await requireProject(url.searchParams.get('projectId'), user, res)
    if (!project) return
    sendJson(res, 200, { ok: true, ...(await metrics.projectSeries({ userId: user.id, projectId: project.id })) })
  }

  async function handleOverview(req, res, user) {
    if (req.method !== 'GET') {
      sendJson(res, 405, { ok: false, error: '只支持 GET' })
      return
    }
    const links = await metrics.listLinks({ userId: user.id })
    const projects = await listProjects(user)
    const withLinks = projects.filter((project) => links.some((link) => link.projectId === project.id))
    const facts = withLinks.length ? await loadFacts(user, withLinks) : {}
    const overview = await metrics.projectOverview({ userId: user.id, projects: withLinks, facts })
    sendJson(res, 200, { ok: true, generatedAt: now(), ...overview })
  }

  return {
    prefix: '/api/metrics',
    async handle(req, res, url, pathname) {
      if (pathname !== '/api/metrics' && !pathname.startsWith('/api/metrics/')) return false
      const user = currentUser(req)
      if (!user) {
        sendJson(res, 401, { error: '未登录', loginRequired: true })
        return true
      }
      try {
        if (pathname === '/api/metrics/links') {
          await handleLinks(req, res, url, user)
          return true
        }
        if (pathname === '/api/metrics/collect') {
          await handleCollect(req, res, user)
          return true
        }
        if (pathname === '/api/metrics/series') {
          await handleSeries(req, res, url, user)
          return true
        }
        if (pathname === '/api/metrics/overview') {
          await handleOverview(req, res, user)
          return true
        }
        sendJson(res, 404, { ok: false, error: '未知的数据看板接口', code: 'NOT_FOUND' })
        return true
      } catch (error) {
        const status = Number(error?.status) || 500
        sendJson(res, status, {
          ok: false,
          error: String(error?.message || '数据看板接口失败'),
          code: String(error?.code || 'METRICS_FAILED'),
        })
        return true
      }
    },
  }
}
