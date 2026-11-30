// 复刻执行器的 HTTP 客户端与令牌存放（visionqa-replicate v1）。
//
// 这个文件只做两件事：把契约 §2 的 5 个接口包装成函数；把 vqc_ 令牌安全地放在本机。
// 不含任何模型 key——执行器只调平台，不直连任何上游模型（契约 §3）。
//
// 令牌约定：
//   - 落 ~/.visionqa/replicate.json（VISIONQA_HOME 可覆盖，测试用），内含 server / token / roomId / memberId / name；
//   - POSIX 上真的 0600；Windows 上 chmod 表达不了权限位，用 icacls 去掉继承、只给本人，
//     等价于「只有这个用户能读」（0600 的语义），见 secureFile / inspectTokenSecurity；
//   - 令牌从不打印：日志里只出现 maskToken() 的前 8 位。
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const TOKEN_FILE_NAME = 'replicate.json'
export const DEFAULT_TIMEOUT_MS = 30000
export const FINISH_TIMEOUT_MS = 120000
export const MAX_WAIT_SEC = 25

export class ApiError extends Error {
  constructor(status, code, message, extra = {}) {
    super(message)
    this.name = 'ApiError'
    this.status = Number(status) || 0
    this.code = String(code || 'API_ERROR')
    this.extra = extra && typeof extra === 'object' ? extra : {}
  }
}

/** 服务器地址规整：只认 http(s)，去掉尾部斜杠；允许带路径前缀（反向代理）。 */
export function normalizeServer(value) {
  const raw = String(value || '').trim()
  if (!raw) throw new ApiError(0, 'SERVER_REQUIRED', '缺少服务器地址：--server https://…')
  let url
  try {
    url = new URL(raw)
  } catch {
    throw new ApiError(0, 'SERVER_URL', '服务器地址不是合法 URL：' + raw)
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new ApiError(0, 'SERVER_URL', '服务器地址只能用 http / https：' + raw)
  }
  const prefix = url.pathname.replace(/\/+$/, '')
  return url.origin + prefix
}

/** 日志里只露出前 8 位：够核对是哪一枚令牌，不够拿去用。 */
export function maskToken(token) {
  const text = String(token || '')
  if (!text) return '(无令牌)'
  if (text.length <= 12) return text.slice(0, 4) + '…'
  return text.slice(0, 8) + '…' + text.slice(-2)
}

function requestHeaders(token) {
  const headers = { accept: 'application/json' }
  if (token) headers.authorization = 'Bearer ' + token
  return headers
}

async function readResponse(response) {
  const text = await response.text()
  let data = null
  try {
    data = text ? JSON.parse(text) : null
  } catch {
    data = null
  }
  if (!response.ok) {
    const body = data && typeof data === 'object' ? data : {}
    const code = body.code || 'HTTP_' + response.status
    const message = body.error || body.message || String(text || '').slice(0, 200) || response.statusText || '请求失败'
    throw new ApiError(response.status, code, String(message), body)
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new ApiError(response.status, 'BAD_RESPONSE', '服务器回的不是 JSON 对象')
  }
  return data
}

async function callJson({ server, token, method = 'GET', apiPath, body, timeoutMs = DEFAULT_TIMEOUT_MS, fetchImpl = fetch }) {
  const base = normalizeServer(server)
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  timer.unref?.()
  const headers = requestHeaders(token)
  let payload
  if (body !== undefined) {
    headers['content-type'] = 'application/json'
    payload = JSON.stringify(body)
  }
  let response
  try {
    response = await fetchImpl(base + apiPath, { method, headers, body: payload, signal: controller.signal })
  } catch (cause) {
    const aborted = cause && cause.name === 'AbortError'
    const reason = aborted ? '等了 ' + Math.round(timeoutMs / 1000) + ' 秒没有响应' : String((cause && cause.message) || cause)
    throw new ApiError(0, aborted ? 'TIMEOUT' : 'NETWORK', '连不上 ' + base + '：' + reason)
  } finally {
    clearTimeout(timer)
  }
  return readResponse(response)
}

// ── 契约 §2 的 5 个接口 ──────────────────────────────────────────────────

/** 配对换令牌（这一步不需要令牌，靠 8 位码）。令牌只回这一次。 */
export async function pair({ server, code, name, provider = 'visionqa-replicate', reclaim = false, fetchImpl = fetch, timeoutMs } = {}) {
  const data = await callJson({
    server,
    method: 'POST',
    apiPath: '/api/agent/pair',
    body: { code: String(code || '').trim(), name: String(name || '').trim() || 'visionqa-replicate', provider, reclaim: reclaim === true },
    fetchImpl,
    timeoutMs,
  })
  if (!data.token || typeof data.token !== 'string') {
    throw new ApiError(0, 'PAIR_NO_TOKEN', '配对成功但没拿到令牌，先别用，找平台侧核对')
  }
  return data
}

/** 领任务：没有任务时服务端最多挂 25 秒。idle=true 表示等完了还没活。 */
export async function claim({ server, token, waitSec = MAX_WAIT_SEC, fetchImpl = fetch, timeoutMs } = {}) {
  const wait = Math.max(0, Math.min(MAX_WAIT_SEC, Math.round(Number(waitSec) || 0)))
  // 服务端要挂 wait 秒，客户端超时必须比它长，否则自己先断了
  const budget = timeoutMs || (wait * 1000 + 15000)
  return callJson({ server, token, method: 'POST', apiPath: '/api/agent/jobs/claim?wait=' + wait, body: {}, fetchImpl, timeoutMs: budget })
}

export async function heartbeat({ server, token, jobId, fetchImpl = fetch } = {}) {
  return callJson({ server, token, method: 'POST', apiPath: '/api/agent/jobs/' + encodeURIComponent(jobId) + '/heartbeat', body: {}, fetchImpl })
}

/** 上报步骤：done 时带该步断言需要的 facts（服务端按它存的 spec 判，判不过回 409）。 */
export async function reportStep({ server, token, jobId, stepId, status, facts, error, fetchImpl = fetch } = {}) {
  const body = { stepId, status }
  if (facts !== undefined) body.facts = facts
  if (error !== undefined) body.error = String(error).slice(0, 200)
  return callJson({ server, token, method: 'POST', apiPath: '/api/agent/jobs/' + encodeURIComponent(jobId) + '/step', body, fetchImpl })
}

/** 调平台工具：服务端跑、服务端扣费；执行器只负责把 jobId 和参数递过去。 */
export async function callTool({ server, token, toolId, jobId, args = {}, fetchImpl = fetch } = {}) {
  return callJson({
    server,
    token,
    method: 'POST',
    apiPath: '/api/agent/tools/' + encodeURIComponent(toolId),
    body: { jobId, args },
    fetchImpl,
  })
}

function mimeOf(name) {
  if (name === 'final.mp4') return 'video/mp4'
  if (name === 'cover.png') return 'image/png'
  return 'application/json'
}

const FINISH_FIELDS = Object.freeze(['final.mp4', 'manifest.json', 'cover.png'])

/** 交片：multipart，只收 final.mp4 / manifest.json / cover.png（契约 §2）。 */
export async function finish({ server, token, jobId, files = {}, fetchImpl = fetch, timeoutMs = FINISH_TIMEOUT_MS } = {}) {
  const base = normalizeServer(server)
  const form = new FormData()
  const sent = []
  for (const name of FINISH_FIELDS) {
    const buffer = files[name]
    if (!buffer || !buffer.length) continue
    form.append(name, new Blob([buffer], { type: mimeOf(name) }), name)
    sent.push({ name, bytes: buffer.length })
  }
  if (!sent.length) throw new ApiError(0, 'FINISH_EMPTY', '交片至少要带 final.mp4 与 manifest.json')
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  timer.unref?.()
  let response
  try {
    response = await fetchImpl(base + '/api/agent/jobs/' + encodeURIComponent(jobId) + '/finish', {
      method: 'POST',
      headers: requestHeaders(token),
      body: form,
      signal: controller.signal,
    })
  } catch (cause) {
    const aborted = cause && cause.name === 'AbortError'
    throw new ApiError(0, aborted ? 'TIMEOUT' : 'NETWORK', '交片时连不上 ' + base + '：' + String((cause && cause.message) || cause))
  } finally {
    clearTimeout(timer)
  }
  const data = await readResponse(response)
  return { ...data, sent }
}

export async function getJob({ server, token, jobId, fetchImpl = fetch } = {}) {
  return callJson({ server, token, method: 'GET', apiPath: '/api/agent/jobs/' + encodeURIComponent(jobId), fetchImpl })
}

// ── 令牌文件 ──────────────────────────────────────────────────────────────

export function visionqaHome(env = process.env) {
  const custom = String((env && env.VISIONQA_HOME) || '').trim()
  if (custom) return path.resolve(custom)
  return path.join(os.homedir(), '.visionqa')
}

export function tokenFilePath(env = process.env) {
  return path.join(visionqaHome(env), TOKEN_FILE_NAME)
}

function currentUserName() {
  const fromEnv = String((process.env && process.env.USERNAME) || '').trim()
  if (fromEnv) return fromEnv
  try {
    return String(os.userInfo().username || '').trim()
  } catch {
    return ''
  }
}

/** Windows 没有 0600：去掉继承、只给自己 FullControl，效果等同「只有本人能读」。 */
function restrictToOwner(file) {
  const user = currentUserName()
  if (!user) throw new ApiError(0, 'ACL_NO_USER', '读不到当前用户名，无法把令牌文件限制成本人可读')
  try {
    execFileSync('icacls', [file, '/inheritance:r', '/grant:r', user + ':(F)'], {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })
  } catch (cause) {
    const stderr = cause && cause.stderr ? String(cause.stderr) : ''
    throw new ApiError(0, 'ACL_FAILED', '设置令牌文件权限失败：' + (stderr.trim() || String((cause && cause.message) || cause)).slice(0, 200))
  }
}

/** 把文件收紧到「只有本人能读」：POSIX 用 0600，Windows 用 ACL。 */
export function secureFile(file) {
  try {
    fs.chmodSync(file, 0o600)
  } catch {
    // 某些文件系统不支持权限位；Windows 会走到下面的 ACL
  }
  if (process.platform === 'win32') restrictToOwner(file)
  return file
}

/** 解析 icacls 的输出：只取「主体:(权限)」里的主体，跳过路径与统计行。 */
export function parseAclPrincipals(text) {
  const principals = []
  const pattern = /([^\s:]+?):((?:\([A-Z]+\))+)/g
  for (const line of String(text || '').split(/\r?\n/)) {
    let match
    pattern.lastIndex = 0
    while ((match = pattern.exec(line)) !== null) {
      const name = match[1]
      if (!name || principals.includes(name)) continue
      principals.push(name)
    }
  }
  return principals
}

function aclPrincipals(file) {
  try {
    const out = execFileSync('icacls', [file], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    return parseAclPrincipals(out)
  } catch {
    return []
  }
}

const SYSTEM_PRINCIPALS = Object.freeze(['system', 'administrators', 'admin', 'trustedinstaller', 'local service', 'network service'])

function tailOf(principal) {
  const text = String(principal || '')
  const cut = text.lastIndexOf('\\')
  return (cut >= 0 ? text.slice(cut + 1) : text).toLowerCase()
}

/**
 * 令牌文件实际有多安全：ownerOnly=true 表示除本人（以及系统账户）之外谁都读不到。
 * POSIX 看权限位；Windows 看 ACL 里的主体列表。
 */
export function inspectTokenSecurity(file) {
  const stat = fs.statSync(file)
  const mode = stat.mode & 0o777
  if (process.platform !== 'win32') {
    const ownerOnly = (mode & 0o077) === 0
    return { platform: process.platform, ownerOnly, mode, principals: [], detail: 'mode 0' + mode.toString(8) }
  }
  const principals = aclPrincipals(file)
  const me = tailOf(currentUserName())
  const ownerOnly =
    principals.length > 0 &&
    principals.some((item) => tailOf(item) === me) &&
    principals.every((item) => tailOf(item) === me || SYSTEM_PRINCIPALS.includes(tailOf(item)))
  return {
    platform: 'win32',
    ownerOnly,
    mode,
    principals,
    detail: principals.length ? principals.join(', ') : 'icacls 没读出主体',
  }
}

/** 写令牌文件：先收紧再落盘（顺序反过来就有一瞬间是可读的）。 */
export function saveTokenFile(record, { env = process.env, filePath = '' } = {}) {
  const file = filePath || tokenFilePath(env)
  const dir = path.dirname(file)
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const payload = {
    server: normalizeServer(record.server),
    token: String(record.token || ''),
    roomId: String(record.roomId || ''),
    roomName: String(record.roomName || ''),
    memberId: String(record.memberId || ''),
    name: String(record.name || ''),
    savedAt: Number(record.savedAt) || Date.now(),
  }
  if (!payload.token) throw new ApiError(0, 'TOKEN_REQUIRED', '没有令牌可存')
  const temp = file + '.tmp-' + process.pid
  fs.writeFileSync(temp, JSON.stringify(payload, null, 2) + '\n', { mode: 0o600 })
  secureFile(temp)
  fs.renameSync(temp, file)
  return file
}

/** 读令牌；文件不存在 / 形状不对都给一句能照着做的话。 */
export function loadToken({ env = process.env, filePath = '' } = {}) {
  const file = filePath || tokenFilePath(env)
  if (!fs.existsSync(file)) {
    throw new ApiError(0, 'NOT_LOGGED_IN', '还没接入：先跑 visionqa-replicate login --pair <配对码> --server https://…')
  }
  let payload
  try {
    payload = JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    throw new ApiError(0, 'TOKEN_BAD_FILE', '令牌文件不是合法 JSON：' + file + '（删掉重新 login）')
  }
  if (!payload || typeof payload.token !== 'string' || !payload.token.startsWith('vqc_')) {
    throw new ApiError(0, 'TOKEN_BAD_FILE', '令牌文件里没有 vqc_ 令牌：' + file + '（删掉重新 login）')
  }
  return {
    file,
    server: String(payload.server || ''),
    token: payload.token,
    roomId: String(payload.roomId || ''),
    roomName: String(payload.roomName || ''),
    memberId: String(payload.memberId || ''),
    name: String(payload.name || ''),
    security: inspectTokenSecurity(file),
  }
}
