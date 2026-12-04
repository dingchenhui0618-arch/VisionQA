// 合规判定记录（arch/P0-3）：判定要落库，刷新后还能看到。
import { request } from './client'

export interface ComplianceRecord {
  id: string
  projectId: string
  platform: string
  verdict: 'pass' | 'fix' | 'block'
  decision: 'hold' | 'publish' | null
  findings: { id: string; level: string; title: string; basis: string }[]
  createdAt: number
}

export function saveComplianceRecord(input: {
  platform: string
  verdict: ComplianceRecord['verdict']
  findings: ComplianceRecord['findings']
  projectId?: string
  decision?: ComplianceRecord['decision']
}): Promise<{ ok: boolean; record: ComplianceRecord }> {
  return request('/api/compliance/records', { method: 'POST', body: JSON.stringify(input) })
}

export function setComplianceDecision(id: string, decision: 'hold' | 'publish'): Promise<{ ok: boolean; record: ComplianceRecord }> {
  return request('/api/compliance/records/' + encodeURIComponent(id) + '/decision', { method: 'POST', body: JSON.stringify({ decision }) })
}

export function listComplianceRecords(projectId = ''): Promise<{ ok: boolean; records: ComplianceRecord[] }> {
  const query = projectId ? '?projectId=' + encodeURIComponent(projectId) : ''
  return request('/api/compliance/records' + query)
}
