// 拆解任务（r387）：雷达条目 → 建任务 → 存素材 → 跑 → 看状态。
import { request } from './client'

export interface DecomposeSource {
  id?: string
  url?: string
  platform?: string
  platformLabel?: string
  author?: string
  publishedAt?: string
  durationSec?: number
  stats?: Record<string, number> | null
}

export interface DecomposeJob {
  id: string
  status: 'pending' | 'parsing' | 'ready' | 'failed'
  step: string
  title: string
  source: DecomposeSource
  attempts: number
  templateId: string
  error: string
  history: { at: number; status: string; step: string; attempt?: number; error?: string }[]
  createdAt: number
  updatedAt: number
}

export function createDecomposeJob(item: { id?: string; title?: string; url?: string; platform?: string; platformLabel?: string; author?: string; durationSec?: number; stats?: Record<string, number> }): Promise<{ ok: boolean; job: DecomposeJob }> {
  return request('/api/decompose', { method: 'POST', body: JSON.stringify({ item }) })
}

export function saveDecomposeMaterials(id: string, materials: { transcript?: string; shotList?: string }): Promise<{ ok: boolean; job: DecomposeJob }> {
  return request('/api/decompose/' + encodeURIComponent(id) + '/materials', { method: 'POST', body: JSON.stringify(materials) })
}

export function runDecomposeJob(id: string): Promise<{ ok: boolean; job: DecomposeJob }> {
  return request('/api/decompose/' + encodeURIComponent(id) + '/run', { method: 'POST', body: JSON.stringify({}) })
}

export function listDecomposeJobs(): Promise<{ ok: boolean; jobs: DecomposeJob[] }> {
  return request('/api/decompose')
}
