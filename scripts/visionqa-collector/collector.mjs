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
    url: 'https://creator.xiaohongshu.com/statistics/data-analysis',
    waitFor: 'table tr',
    ready: '笔记基础信息',
    loginHint: '在打开的窗口里登录小红书（creator.xiaohongshu.com），登录完回终端按回车',
  },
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

async function collect(config) {
  const platform = PLATFORMS[config.platform]
  if (!platform) throw new Error('不认识的平台：' + config.platform)
  const launched = await reuseOrLaunch(config, false)
  try {
    const tab = await openTab(config, platform.url)
    const cdp = new Cdp(tab.webSocketDebuggerUrl)
    await cdp.ready
    await cdp.send('Page.enable')
    await cdp.send('Runtime.enable')
    // 等表格真正渲染出来（最长 30 秒）
    const deadline = Date.now() + 30000
    let extracted = { ok: false, reason: 'TIMEOUT' }
    while (Date.now() < deadline) {
      const result = await cdp.send('Runtime.evaluate', { expression: EXTRACT_TABLE, returnByValue: true, awaitPromise: true })
      extracted = result.result?.value || extracted
      if (extracted.ok) break
      await sleep(1500)
    }
    cdp.close()
    if (process.env.VQ_DEBUG) {
      console.log('[collector] 抽取结果：' + JSON.stringify({ ok: extracted.ok, reason: extracted.reason, rows: extracted.rows, tableLen: String(extracted.table || '').length, head: extracted.head }))
    }
    if (!extracted.ok) throw new Error('页面没读到表格（' + extracted.reason + '）：' + String(extracted.head || '').slice(0, 80))
    const response = await fetch(config.apiBase.replace(/\/+$/, '') + '/api/insights/ingest', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + config.collectKey },
      body: JSON.stringify({ table: extracted.table }),
    })
    const body = await response.json().catch(() => ({}))
    if (!response.ok) throw new Error((body && body.error) || ('上报被拒（HTTP ' + response.status + '）'))
    saveState({ ok: true, posts: body.posts, platform: config.platform, message: '' })
    return body
  } finally {
    // 复用的实例不能杀（那是用户开着的登录窗口）；自己起的才清理
    if (launched.child) launched.child.kill()
  }
}

async function login(config) {
  const platform = PLATFORMS[config.platform]
  console.log('[collector] 打开专用 Chrome（' + platform.label + '）…')
  const child = await launchChrome(config, true)
  const tab = await openTab(config, platform.url)
  console.log('[collector] 窗口已打开：' + tab.url)
  console.log('[collector] ' + platform.loginHint)
  console.log('[collector] 登录完可以关掉这个窗口，然后跑 run。')
  // 不杀进程：让用户在这个窗口里登录（profile 会保留登录态）
  void child
}

async function status() {
  const config = fs.existsSync(CONFIG_PATH) ? loadConfig() : null
  const state = fs.existsSync(STATE_PATH) ? JSON.parse(fs.readFileSync(STATE_PATH, 'utf8')) : null
  console.log(JSON.stringify({ config: config ? { ...config, collectKey: config.collectKey ? 'vqi_…（已配置）' : '' } : null, state }, null, 2))
}

const command = (process.argv[2] || 'status').toLowerCase()
try {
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
    await login(loadConfig())
    process.exit(0)
  }
  if (command === 'run') {
    const config = loadConfig()
    if (!config.collectKey) throw new Error('config.json 里还没有 collectKey')
    const result = await collect(config)
    console.log('[collector] 已上报：' + (result.posts ?? 0) + ' 条作品')
    process.exit(0)
  }
  await status()
} catch (error) {
  saveState({ ok: false, message: String((error && error.message) || error) })
  console.error('[collector] ' + String((error && error.message) || error))
  process.exit(1)
}