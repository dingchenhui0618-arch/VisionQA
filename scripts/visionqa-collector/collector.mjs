#!/usr/bin/env node
// VisionQA 本机采集代理（r375）
//
// 麦田同款形态：用你本机已登录的 Chrome（CDP）打开平台的数据页，把「页面上那张表」原样回传，
// 由服务端用同一套列名规则解析入库。不碰平台签名接口、不装扩展、不占服务器内存。
//
// 用法：
//   node scripts/visionqa-collector/collector.mjs login      # 打开专用 Chrome，登录一次，之后不用再登
//   node scripts/visionqa-collector/collector.mjs run        # 采一次并上报
//   node scripts/visionqa-collector/collector.mjs status     # 看配置与上次结果
//
// 配置在 scripts/visionqa-collector/config.json（已 gitignore，不入库）。
// 依赖：本机 Node ≥ 22、本机 Chrome。零 npm 依赖。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const CONFIG_PATH = path.join(HERE, 'config.json')
const STATE_PATH = path.join(HERE, 'state.json')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const CHROME_CANDIDATES = [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
]

// 各平台：打开哪一页、从哪个表里读、表头必须包含什么
const PLATFORMS = {
  xhs: {
    label: '小红书',
    // 笔记数据表（逐条作品）
    url: 'https://creator.xiaohongshu.com/statistics/data-analysis',
    headerWords: ['笔记基础信息', '标题', '作品', '笔记', '播放', '观看', '点赞'],
    // 粉丝总数在「粉丝数据」页（总粉丝数 96 …）
    followersUrl: 'https://creator.xiaohongshu.com/statistics/fans-data',
    followersPattern: '总粉丝数\\s*(\\d+(?:\\.\\d+)?(?:万|亿)?)',
    ready: true,
  },
  // 快手：作品管理页是卡片列表（没有 table），用「重复行 + 标签数字」抽取；账号当前 0 作品，待有作品再验证。
  kuaishou: {
    label: '快手',
    url: 'https://cp.kuaishou.com/article/manage/video',
    mode: 'rows',
    ready: true,
    followersPattern: '(?:粉丝数?|粉丝)\s*[:：]?\s*(\d+(?:\.\d+)?(?:万|亿)?)',
    note: '账号当前 0 作品，抽取逻辑已接，等有作品验证',
  },
  shipinhao: {
    label: '视频号',
    url: 'https://channels.weixin.qq.com/platform/post/list',
    mode: 'shadow-rows',
    // 2026-12-03 实测：内容在 <wujie-app> 的 shadowRoot 里（body.innerText 只有 8 个字）
    shadowHost: 'wujie-app',
    rowSelector: '.post-list-body > *',
    cellSelector: '.data-item',
    // 视频号列表的 5 个数字没有文字标签（只有图标）：按列顺序 播放/点赞/评论/分享/收藏
    columns: ['plays', 'likes', 'comments', 'shares', 'collects'],
    ready: true,
    note: '列顺序按「播放/点赞/评论/分享/收藏」推断，若对不上可调整 columns',
  },
  youtube: { label: 'YouTube', url: 'https://studio.youtube.com', ready: false, note: '用户决定先不做' },
  x: { label: 'X', url: 'https://x.com/home', ready: false, note: '用户决定先不做（X 数据分析要 Premium）' },
}

function findChrome(configured) {
  if (configured && fs.existsSync(configured)) return configured
  for (const candidate of CHROME_CANDIDATES) if (fs.existsSync(candidate)) return candidate
  throw new Error('找不到 Chrome：请在 config.json 里填 chromePath')
}

function loadConfig() {
  if (!fs.existsSync(CONFIG_PATH)) {
    throw new Error('还没有配置：先跑 node scripts/visionqa-collector/collector.mjs login')
  }
  return JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'))
}

function saveConfig(config) {
  fs.mkdirSync(HERE, { recursive: true })
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2), { mode: 0o600 })
}

function saveState(patch) {
  const previous = fs.existsSync(STATE_PATH) ? JSON.parse(fs.readFileSync(STATE_PATH, 'utf8')) : {}
  fs.writeFileSync(STATE_PATH, JSON.stringify({ ...previous, ...patch, at: Date.now() }, null, 2))
}

class Cdp {
  constructor(url) {
    this.ws = new WebSocket(url)
    this.id = 0
    this.pending = new Map()
    this.exceptions = []
    this.ws.addEventListener('message', (event) => {
      const message = JSON.parse(event.data)
      if (message.id && this.pending.has(message.id)) {
        const entry = this.pending.get(message.id)
        this.pending.delete(message.id)
        if (message.error) entry.reject(new Error(message.error.message))
        else entry.resolve(message.result)
        return
      }
      if (message.method === 'Runtime.exceptionThrown') {
        this.exceptions.push(String(message.params?.exceptionDetails?.text || 'exception'))
      }
    })
    this.ready = new Promise((resolve) => this.ws.addEventListener('open', resolve))
  }
  send(method, params = {}) {
    const id = ++this.id
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      this.ws.send(JSON.stringify({ id, method, params }))
    })
  }
  close() { try { this.ws.close() } catch { /* 已关 */ } }
}

async function waitForDebugPort(port, timeoutMs = 25000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const version = await fetch('http://127.0.0.1:' + port + '/json/version').then((r) => r.json())
      if (version && version.webSocketDebuggerUrl) return version
    } catch { /* 还没起 */ }
    await sleep(500)
  }
  throw new Error('Chrome 的调试端口 ' + port + ' 一直没起来')
}

async function reuseOrLaunch(config, foreground) {
  try {
    const version = await fetch('http://127.0.0.1:' + config.port + '/json/version').then((r) => (r.ok ? r.json() : null))
    if (version && version.webSocketDebuggerUrl) return { reused: true, child: null }
  } catch { /* 端口没起，去启动 */ }
  return { reused: false, child: await launchChrome(config, foreground) }
}

async function launchChrome(config, foreground) {
  const profile = config.profileDir || path.join(HERE, 'chrome-profile')
  fs.mkdirSync(profile, { recursive: true })
  const args = [
    '--remote-debugging-port=' + config.port,
    '--user-data-dir=' + profile,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-features=Translate',
  ]
  if (!foreground) args.push('--headless=new')
  // 登录窗口必须脱离本进程：collector 打完提示就退出，Chrome 得继续开着让用户登录。
  // （r375 踩过：detached:false 时父进程一退出，Windows 上 Chrome 跟着没了，调试端口也就没了）
  const child = spawn(findChrome(config.chromePath), args, {
    stdio: 'ignore',
    detached: Boolean(foreground),
    windowsHide: !foreground,
  })
  if (foreground) child.unref()
  child.on('error', (error) => console.error('[collector] Chrome 启动失败：' + error.message))
  await waitForDebugPort(config.port)
  return child
}

async function openTab(config, url) {
  const response = await fetch('http://127.0.0.1:' + config.port + '/json/new?' + encodeURIComponent(url), { method: 'PUT' })
  if (!response.ok) {
    // 老版本 Chrome 用 GET
    const fallback = await fetch('http://127.0.0.1:' + config.port + '/json/new?' + encodeURIComponent(url))
    return fallback.json()
  }
  return response.json()
}

// 页面里跑的取表脚本：把第一张「有表头」的 table 还原成 TSV（含表头），交给服务端解析
const EXTRACT_TABLE = "(() => {\n  const rowsOf = (table) => [...(table.querySelectorAll('tr') || [])];\n  const tables = [...document.querySelectorAll('table')];\n  const wanted = ['笔记基础信息', '标题', '作品', '笔记', '播放', '观看', '点赞'];\n  const build = (table) => {\n    const rows = rowsOf(table);\n    const lines = rows.map((row) => [...row.cells].map((cell) => (cell.innerText || '').replace(/\\s+/g, ' ').trim()).join('\\t')).filter((line) => line.trim());\n    return lines;\n  };\n  let best = [];\n  for (const table of tables) {\n    const head = ((table.querySelector('thead') || table).innerText || '');\n    if (!wanted.some((word) => head.includes(word))) continue;\n    const lines = build(table);\n    if (lines.length > best.length) best = lines;\n  }\n  if (best.length < 2) {\n    return { ok: false, reason: 'TABLE_NOT_READY', rows: best.length, url: location.href, head: (document.body.innerText || '').replace(/\\s+/g, ' ').slice(0, 100) };\n  }\n  const hasNumber = best.slice(1).some((line) => /\\d/.test(line.split('\\t').slice(1).join(' ')));\n  if (!hasNumber) {\n    return { ok: false, reason: 'NO_NUMBERS', rows: best.length, url: location.href, first: best[1] ? best[1].slice(0, 60) : '' };\n  }\n  return { ok: true, url: location.href, table: best.join('\\n'), rows: best.length };\n})()";

const EXTRACT_SHADOW_ROWS = "(() => {\n  const cfg = window.__VQ_SHADOW_CFG || {};\n  const host = document.querySelector(cfg.shadowHost || 'wujie-app');\n  const root = host && host.shadowRoot;\n  if (!root) return { ok: false, reason: 'NO_SHADOW', url: location.href };\n  const num = (v) => {\n    const m = String(v || '').replace(/[,\\s]/g, '').match(/(\\d+(?:\\.\\d+)?)(万|亿|w|k)?/i);\n    if (!m) return null;\n    const scale = ({ 万: 1e4, w: 1e4, 亿: 1e8, k: 1e3 }[(m[2] || '').toLowerCase()] || 1);\n    return Math.round(Number(m[1]) * scale);\n  };\n  const rows = [...root.querySelectorAll(cfg.rowSelector || '.post-list-body > *')];\n  const out = [];\n  for (const row of rows) {\n    const text = (row.textContent || '').replace(/\\s+/g, ' ').trim();\n    if (text.length < 8) continue;\n    const dateMatch = text.match(/\\d{4}[-/.年]\\d{1,2}[-/.月]\\d{1,2}/);\n    const title = text.replace(/\\d{4}[-/.年]\\d{1,2}[-/.月]\\d{1,2}.*$/, '').replace(/\\s+/g, ' ').trim().slice(0, 80);\n    if (!title) continue;\n    const cells = [...row.querySelectorAll(cfg.cellSelector || '.data-item')].map((cell) => num(cell.textContent));\n    const values = {};\n    (cfg.columns || []).forEach((field, index) => { values[field] = cells[index] ?? null });\n    if (!values.plays && !values.likes) continue;\n    out.push([\n      title,\n      dateMatch ? dateMatch[0].replace(/[/.年月]/g, '-').replace(/-+$/, '') : '',\n      values.plays ?? '',\n      values.likes ?? '',\n      values.comments ?? '',\n      values.shares ?? '',\n      values.collects ?? '',\n    ].join('\\t'));\n    if (out.length >= 200) break;\n  }\n  if (!out.length) return { ok: false, reason: 'NO_ROWS', url: location.href, head: (root.textContent || '').replace(/\\s+/g, ' ').slice(0, 100) };\n  const tsv = ['标题\\t发布时间\\t播放\\t点赞\\t评论\\t分享\\t收藏'].concat(out).join('\\n');\n  return { ok: true, url: location.href, table: tsv, rows: out.length };\n})()";
const EXTRACT_ROWS = "(() => {\n  const num = (v) => {\n    const s = String(v || '').replace(/[,\\s]/g, '').match(/(\\d+(?:\\.\\d+)?)(万|亿|w|k)?/i);\n    if (!s) return null;\n    const scale = ({ 万: 1e4, w: 1e4, 亿: 1e8, k: 1e3 }[(s[2] || '').toLowerCase()] || 1);\n    return Math.round(Number(s[1]) * scale);\n  };\n  const field = (text, labels) => {\n    for (const label of labels) {\n      const m = String(text).match(new RegExp(label + '\\\\s*[:：]?\\\\s*(\\\\d+(?:\\\\.\\\\d+)?(?:万|亿)?)', 'i'));\n      if (m) return num(m[1]);\n      const m2 = String(text).match(new RegExp('(\\\\d+(?:\\\\.\\\\d+)?(?:万|亿)?)\\\\s*' + label, 'i'));\n      if (m2) return num(m2[1]);\n    }\n    return null;\n  };\n  const all = [...document.querySelectorAll('div, li, article')];\n  const rows = [];\n  for (const el of all) {\n    const text = (el.innerText || '').replace(/\\s+/g, ' ').trim();\n    if (text.length < 10 || text.length > 200) continue;\n    if (!/播放|观看|点赞|评论|收藏/.test(text)) continue;\n    let childSame = false;\n    for (const child of el.children) {\n      const ct = (child.innerText || '').replace(/\\s+/g, ' ').trim();\n      if (ct.length >= 10 && /播放|观看|点赞|评论|收藏/.test(ct)) { childSame = true; break; }\n    }\n    if (childSame) continue;\n    const dateMatch = text.match(/\\d{4}[-/.]\\d{1,2}[-/.]\\d{1,2}/);\n    const title = text.replace(/\\d{4}[-/.]\\d{1,2}[-/.]\\d{1,2}.*$/, '').replace(/\\s+/g, ' ').trim().slice(0, 80);\n    rows.push([\n      title,\n      dateMatch ? dateMatch[0].replace(/[/.]/g, '-') : '',\n      field(text, ['播放量', '播放', '观看']) ?? '',\n      field(text, ['点赞量', '点赞']) ?? '',\n      field(text, ['评论量', '评论']) ?? '',\n      field(text, ['收藏量', '收藏']) ?? '',\n    ].join('\\t'));\n    if (rows.length >= 200) break;\n  }\n  if (!rows.length) return { ok: false, reason: 'NO_ROWS', url: location.href, head: (document.body.innerText || '').replace(/\\s+/g, ' ').slice(0, 100) };\n  const tsv = ['标题\\t发布时间\\t播放\\t点赞\\t评论\\t收藏'].concat(rows).join('\\n');\n  return { ok: true, url: location.href, table: tsv, rows: rows.length };\n})()";

async function readFromPage(cdp, url, platform) {
  await cdp.send('Page.navigate', { url })
  const deadline = Date.now() + 40000
  let last = { ok: false, reason: 'TIMEOUT' }
  const expression = platform && platform.mode === 'shadow-rows' ? EXTRACT_SHADOW_ROWS
    : (platform && platform.mode === 'rows' ? EXTRACT_ROWS : EXTRACT_TABLE)
  if (platform && platform.mode === 'shadow-rows') {
    await cdp.send('Runtime.evaluate', {
      expression: 'window.__VQ_SHADOW_CFG = ' + JSON.stringify({
        shadowHost: platform.shadowHost,
        rowSelector: platform.rowSelector,
        cellSelector: platform.cellSelector,
        columns: platform.columns,
      }),
    })
  }
  while (Date.now() < deadline) {
    await sleep(1500)
    const result = await cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
    last = result.result?.value || last
    if (last.ok) return last
  }
  return last
}

async function readFollowers(cdp, platform) {
  if (!platform.followersUrl || !platform.followersPattern) return null
  await cdp.send('Page.navigate', { url: platform.followersUrl })
  let lastZero = null
  const deadline = Date.now() + 25000
  while (Date.now() < deadline) {
    await sleep(1500)
    const result = await cdp.send('Runtime.evaluate', {
      expression: '(function(){var t=(document.body.innerText||"");var m=t.match(new RegExp(' + JSON.stringify(platform.followersPattern) + '));return m?m[1]:null})()',
      returnByValue: true,
    })
    const value = result.result?.value
    const parsed = value ? parseCount(value) : null
    // 页面刚打开时「总粉丝数」可能还是 0（数据没回来）：读到 0 不算数，继续等到非 0 或超时
    if (parsed && parsed > 0) return parsed
    lastZero = parsed === null ? lastZero : parsed
  }
  return lastZero
}

function parseCount(value) {
  const text = String(value || '').replace(/[,\s]/g, '')
  const match = text.match(/^(\d+(?:\.\d+)?)(万|亿|w|k)?$/i)
  if (!match) return null
  const scale = { 万: 10000, w: 10000, 亿: 100000000, k: 1000 }[(match[2] || '').toLowerCase()] || 1
  return Math.round(Number(match[1]) * scale)
}

async function collect(config, platformKey) {
  const key_ = platformKey || config.platform
  const key = key_
  const platform = PLATFORMS[key]
  if (!platform) throw new Error('不认识的平台：' + key)
  if (!platform.ready) throw new Error(platform.label + ' 还没接通：' + (platform.note || '数据页尚未验证'))
  const launched = await reuseOrLaunch(config, false)
  try {
    const tab = await openTab(config, platform.url)
    const cdp = new Cdp(tab.webSocketDebuggerUrl)
    await cdp.ready
    await cdp.send('Page.enable')
    await cdp.send('Runtime.enable')
    const extracted = await readFromPage(cdp, platform.url, platform)
    if (process.env.VQ_DEBUG) {
      console.log('[collector] 表格：' + JSON.stringify({ ok: extracted.ok, reason: extracted.reason, rows: extracted.rows, tableLen: String(extracted.table || '').length }))
    }
    if (!extracted.ok) throw new Error('页面没读到表格（' + extracted.reason + '）：' + String(extracted.head || '').slice(0, 80))
    const followers = await readFollowers(cdp, platform)
    if (process.env.VQ_DEBUG) console.log('[collector] 粉丝：' + (followers === null ? '未读到' : followers))
    cdp.close()
    // 一枚密钥只对应一个账号：按平台取各自的 key（老配置里只有一个 collectKey 时兜底用它）
    const key = (config.keys && config.keys[key_]) || config.collectKey
    if (!key) throw new Error('config.json 里没有 ' + key_ + ' 的采集密钥')
    const response = await fetch(config.apiBase.replace(/\/+$/, '') + '/api/insights/ingest', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + key },
      body: JSON.stringify({ table: extracted.table, followers }),
    })
    const body = await response.json().catch(() => ({}))
    if (!response.ok) throw new Error((body && body.error) || ('上报被拒（HTTP ' + response.status + '）'))
    saveState({ ok: true, posts: body.posts, followers, platform: key, message: '' })
    return body
  } finally {
    if (launched.child) launched.child.kill()
  }
}

async function login(config, platformKey) {
  const platform = PLATFORMS[platformKey || config.platform]
  console.log('[collector] 打开专用 Chrome（' + platform.label + '）…')
  const child = await launchChrome(config, true)
  const tab = await openTab(config, platform.url)
  console.log('[collector] 窗口已打开：' + tab.url)
  console.log('[collector] ' + platform.loginHint)
  console.log('[collector] 登录完可以关掉这个窗口，然后跑 run。')
  // 不杀进程：让用户在这个窗口里登录（profile 会保留登录态）
  void child
}

// 一次把所有平台的页面都打开，用户挨个登录（每个平台只需要登录一次，profile 会记住）
async function loginAll(config) {
  const launched = await reuseOrLaunch(config, true)
  if (launched.child) launched.child.unref()
  for (const [key, platform] of Object.entries(PLATFORMS)) {
    if (key === 'xhs' && platform.ready) continue
    const tab = await openTab(config, platform.url)
    console.log('[collector] ' + platform.label + ' → ' + tab.url)
    await sleep(400)
  }
  console.log('[collector] 请在打开的窗口里把这些平台挨个登录，登录完跑 run --platform=all')
}

async function status() {
  const config = fs.existsSync(CONFIG_PATH) ? loadConfig() : null
  const state = fs.existsSync(STATE_PATH) ? JSON.parse(fs.readFileSync(STATE_PATH, 'utf8')) : null
  console.log(JSON.stringify({ config: config ? { ...config, collectKey: config.collectKey ? 'vqi_…（已配置）' : '' } : null, state }, null, 2))
}

const command = (process.argv[2] || 'status').toLowerCase()
try {
  if (command === 'login-all') {
    await loginAll(loadConfig())
    process.exit(0)
  }
  if (command === 'login') {
    if (!fs.existsSync(CONFIG_PATH)) {
      saveConfig({
        apiBase: 'https://visionqa.cn',
        collectKey: '',
        platform: 'xhs',
        port: 9333,
        chromePath: '',
        profileDir: path.join(HERE, 'chrome-profile'),
      })
      console.log('[collector] 已生成 config.json 模板：把 collectKey 填进去（看板「授权账号」里生成）')
    }
    const arg = process.argv.find((item) => item.startsWith('--platform='))
    await login(loadConfig(), arg ? arg.split('=')[1] : undefined)
    process.exit(0)
  }
  if (command === 'run') {
    const config = loadConfig()
    if (!config.collectKey && !(config.keys && Object.keys(config.keys).length)) throw new Error('config.json 里还没有采集密钥（collectKey 或 keys）')
    const arg = process.argv.find((item) => item.startsWith('--platform='))
    const wanted = arg ? arg.split('=')[1] : (config.platform || 'xhs')
    const keys = wanted === 'all' ? Object.keys(PLATFORMS).filter((key) => PLATFORMS[key].ready) : [wanted]
    for (const key of keys) {
      try {
        const result = await collect(config, key)
        console.log('[collector] ' + PLATFORMS[key].label + ' 已上报：' + (result.posts ?? 0) + ' 条作品' + (result.followers === null || result.followers === undefined ? '' : ' · 粉丝 ' + result.followers))
      } catch (error) {
        console.error('[collector] ' + key + ' 失败：' + String((error && error.message) || error))
        if (keys.length === 1) process.exitCode = 1
      }
    }
    process.exit(0)
  }
  await status()
} catch (error) {
  saveState({ ok: false, message: String((error && error.message) || error) })
  console.error('[collector] ' + String((error && error.message) || error))
  process.exit(1)
}