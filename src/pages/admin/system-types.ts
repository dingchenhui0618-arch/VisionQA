// 后台「系统」区块的数据形状（arch/T-2 第一刀）：从 2188 行的 SystemSection 里拆出来，
// 让「契约」与「渲染」各自有明确边界；改一个接口字段只动这里。
export type StorageItem = { name: string; bytes: number; files: number }
export type StorageInfo = {
  ok: boolean
  dataDir: string
  bytes: number
  files: number
  items: StorageItem[]
  disk: { totalBytes: number; freeBytes: number } | null
  checkedAt: string
}

export type DiagnosticsInfo = {
  ok: boolean
  mode: string
  generatedAt: string
  package: { name: string; version: string }
  process: {
    pid: number
    node: string
    platform: string
    startedAt: string
    uptimeSec: number
    memoryMb: { rss: number; heapUsed: number; heapTotal: number; external: number }
  }
  config: {
    dataDir: string
    uiMode: string
    models: { chat: string; chatFallbacks: string[]; vision: string; visionFallbacks: string[]; visionModels: string[] }
    upstream: {
      visionBaseUrl: string
      visionKeyConfigured: boolean
      searchKeyConfigured: boolean
      remoteWorker: boolean
      remoteWorkerLabel: string
    }
    auth: { requireAuth: boolean; registrationEnabled: boolean }
    limits: Record<string, number>
    webRead: { timeoutMs: number; maxBytes: number; maxChars: number }
    credits: { prices: Record<string, number>; concurrency: Record<string, number> }
  }
  tools: {
    list: { id: string; label: string; state: string }[]
    webRead: {
      enabled: boolean
      last: { at: string; ok: boolean; host: string; chars: number; ms: number; title: string; code: string } | null
    }
  }
  logs: {
    access: { at: string; id: string; m: string; p: string; s: number; ms: number; u: string; ip: string }[]
    errors: { at: string; id: string; msg: string; scope?: string; method?: string; path?: string }[]
    totals: { access: number; errors: number }
    limits: { access: number; errors: number }
  }
}

export type AlertNotify = { at: string; ok: boolean; status: number; ms: number; error: string; provider?: string; providerLabel?: string }

export type AlertItem = {
  id: string
  kind: string
  level: string
  title: string
  detail: string
  count: number
  firstAt: string
  lastAt: string
  ackAt: string | null
  ackBy: string
  unackAt: string | null
  unackBy: string
  notify?: AlertNotify
}

export type AlertChannel = {
  configured: boolean
  source: 'admin' | 'env' | 'none'
  urlMasked: string
  secretMasked: string
  signed: boolean
  enabled: boolean
  provider: string
  providerLabel: string
  updatedAt: string
  updatedBy: string
  canEdit: boolean
  diskFreeMb: number
}

export type OutboxStats = {
  pending: number
  dead: number
  total: number
  sentCount: number
  lastSentAt: string
  lastSentStatus: number
  lastAttempt: { at: string; status: number; attempts: number; error: string; state: string } | null
}

export type OutboxItem = {
  id: string
  title: string
  kind: string
  attempts: number
  nextAt: string
  lastStatus: number
  lastError: string
  state: string
  createdAt: string
}

// 告警列表的口径：未确认是待办，已确认是可以翻回来的历史——确认不该等于删除
export type AlertStatus = 'open' | 'acked' | 'all'

export type AlertsInfo = {
  status: AlertStatus
  items: AlertItem[]
  counts: { open: number; acked: number; total: number; byKind: Record<string, number> }
  disk: { ok: boolean; freeBytes: number; totalBytes: number; thresholdBytes: number }
  channel: AlertChannel
  outbox: OutboxStats
  outboxItems: OutboxItem[]
}

export type MailChannel = {
  configured: boolean
  source: 'admin' | 'env' | 'none'
  host: string
  port: number
  secure: boolean
  starttls: boolean
  accountMasked: string
  hasPassword: boolean
  fromName: string
  fromAddress: string
  enabled: boolean
  updatedAt: string
  updatedBy: string
  canEdit: boolean
}

export type MailInfo = {
  ok: boolean
  mail: MailChannel
  passwordReset: boolean
  ttlMinutes: number
}

// 短信通道：手机号验证码登录靠它发码。密钥只写不读，AccessKeyId 只给掩码。
export type SmsChannel = {
  configured: boolean
  provider: string
  providerLabel: string
  signName: string
  templateCode: string
  templateParam: string
  region: string
  keyIdMasked: string
  hasSecret: boolean
  ttlMinutes: number
  codeLength: number
  enabled: boolean
  source: 'admin' | 'env' | 'none'
  updatedAt: string
  updatedBy: string
  canEdit: boolean
  providers: { value: string; label: string }[]
}

// 发码结果：只留掩码号码与「服务商当时怎么答的」。
// 手机是否真收到不在我们这儿——那要去阿里云发送记录看回执（最长 72 小时）。
export type SmsUsageItem = {
  at: string
  phone: string
  ok: boolean
  source: 'login' | 'test'
  provider: string
  error: string
  errorCode: string
  ms: number | null
  requestId: string
}

export type SmsUsage = {
  total: number
  ok: number
  failed: number
  lastAt: string
  lastOk: boolean | null
  items: SmsUsageItem[]
}

export type SmsInfo = {
  ok: boolean
  sms: SmsChannel
  smsLogin: boolean
  cooldownSec: number
  usage?: SmsUsage
}

// 复刻任务：以前任务只存内存，发版重启就 404、扣掉的积分也不退。
// 现在真源是 SQLite，后台能看到「这条停在哪一步、退没退」。
export type JobItem = {
  id: string
  userEmail: string
  status: string
  step: string
  progress: number
  error: string | null
  templateId: string | null
  label: string
  cost: number
  refunded: boolean
  createdAt: string
}

export type JobsInfo = {
  ok: boolean
  items: JobItem[]
  counts: Record<string, number>
}


// 「失败」和「中断」分开：前者是链接/素材问题，后者是服务重启——两者的下一步动作不一样
