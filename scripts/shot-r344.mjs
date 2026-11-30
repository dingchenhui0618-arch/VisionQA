// r344 取证：数据看板（#/metrics）真实渲染截图 + 390 窄屏几何。
//
// 纪律：
//   1) 0 次真实上游调用：出图/问答链路一律不碰（不配 Key、VISION_BASE_URL 指向死路由）；
//      「立即检索」走的是本进程里的 createMetricsRouter + 注入的 searchMedia 桩，但仍然经过真实 HTTP 接口。
//   2) 页面用 vite dev 编当前 src（不 npm run build、不动 dist）。
//   3) 数据是夹具：临时 DATA_DIR + 真 SQLite + 临时账号，跑完即弃。
//
// 跑法（仓库根目录）：node scripts/shot-r344.mjs
// 产物：docs/r344-metrics-1440.png / 390.png / empty.png + .tmp-r344-shots/r344.json（退出码 0 / 1）
import { spawn } from 'node:child_process'
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url))
const ROOT = fs.existsSync(path.join(process.cwd(), 'server', 'index.mjs')) ? process.cwd() : path.resolve(SCRIPT_DIR, '..')
const CHROME = process.env.SHOT_CHROME || 'C:/Program Files/Google/Chrome/Application/chrome.exe'
const TMP_ROOT = process.env.R344_OUT || path.join(ROOT, '.tmp-r344-shots')
const DOCS_DIR = path.join(ROOT, 'docs')
const OUT_FILES = { w1440: 'r344-metrics-1440.png', w390: 'r344-metrics-390.png', empty: 'r344-metrics-empty.png' }
if (!fs.existsSync(CHROME)) throw new Error('找不到 Chrome：' + CHROME)
fs.mkdirSync(TMP_ROOT, { recursive: true })

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const report = { at: new Date().toISOString(), checks: [], shots: [], stubCalls: [], requests: [] }
let failures = 0
function check(id, ok, detail) {
  if (!ok) failures += 1
  report.checks.push({ id, ok: Boolean(ok), detail: detail === undefined ? null : detail })
  console.log((ok ? 'PASS ' : 'FAIL ') + id + ' :: ' + JSON.stringify(detail))
}

const RESERVED = new Set([3080, 5191, 8799, 8800, 10100, 10086])
async function freePort(start, end) {
  for (let port = start; port <= end; port += 1) {
    if (RESERVED.has(port)) continue
    const alive = await fetch('http://127.0.0.1:' + port + '/', { signal: AbortSignal.timeout(300) }).then(() => true).catch(() => false)
    if (!alive) return port
  }
  throw new Error('找不到空闲端口：' + start + '-' + end)
}

// ---------- 临时实例 ----------
const dataDir = fs.mkdtempSync(path.join(TMP_ROOT, 'data-'))
const profile = fs.mkdtempSync(path.join(TMP_ROOT, 'profile-'))
process.env.DATA_DIR = dataDir
const API_PORT = await freePort(8878, 8896)
const SHIM_PORT = await freePort(8898, 8916)
const DEBUG_PORT = await freePort(8920, 8936)
const BASE_API = 'http://127.0.0.1:' + API_PORT
const BASE_VITE = 'http://127.0.0.1:' + SHIM_PORT

const { createSession, createUser } = await import('../server/auth.mjs')
const { markComplete } = await import('../server/onboarding.mjs')
const { createProject } = await import('../server/projects.mjs')
const { addLink, writeSnapshot, ensureMetricsSchema } = await import('../server/metrics.mjs')
const { saveReview } = await import('../server/reviews.mjs')
const { config: cfg } = await import('../server/config.mjs')
const { createMetricsRouter } = await import('../server/routes/metrics.mjs')

const AT = String.fromCharCode(64)
const userA = createUser({ email: 'r344shot' + AT + 'shot.test', password: 'r344-shot-pass1', name: 'r344 取证', kind: 'account' })
const tokenA = createSession(userA, {}).token
markComplete(userA.id, { skipAssets: true })
const userB = createUser({ email: 'r344empty' + AT + 'shot.test', password: 'r344-shot-pass1', name: 'r344 空态', kind: 'account' })
const tokenB = createSession(userB, {}).token
markComplete(userB.id, { skipAssets: true })
ensureMetricsSchema()

// ---------- 夹具数据：两条已采集链接（抖音 + 小红书）+ 一条未采集 ----------
const p1 = await createProject({ title: '春日白色连衣裙 · 种草图' }, userA)
const p2 = await createProject({ title: '手冲咖啡 · 开箱短片' }, userA)
void p2
const linkDouyin = await addLink({
  userId: userA.id, projectId: p1.id, platform: 'douyin',
  url: 'https://www.douyin.com/video/7412880000000000001',
  title: '春天穿这条白裙子，走路都带风', author: '林小满',
})
const linkXhs = await addLink({
  userId: userA.id, projectId: p1.id, platform: 'xiaohongshu',
  url: 'https://www.xiaohongshu.com/explore/66f0aaaa000000001e00bb01',
  title: '白裙子春日穿搭｜一条能穿三季', author: '林小满',
})
const linkPending = await addLink({
  userId: userA.id, projectId: p1.id, platform: 'douyin',
  url: 'https://www.douyin.com/video/7412880000000000002',
  title: '手冲咖啡入门：水温 92 度的理由', author: '陈也',
})
const daysAgo = (n) => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10) + 'T09:30:00.000Z'
const snap = [
  { at: daysAgo(3), stats: { plays: 8600, likes: 1210, comments: 96, shares: 41, collects: 305 } },
  { at: daysAgo(2), stats: { plays: 23400, likes: 3400, comments: 210, shares: 122, collects: 980 } },
  { at: daysAgo(1), stats: { plays: 51200, likes: 7800, comments: 430, shares: 268, collects: 2140 } },
]
for (const row of snap) writeSnapshot({ userId: userA.id, projectId: p1.id, platform: 'douyin', url: linkDouyin.url, at: row.at, stats: row.stats })
for (const row of snap.slice(1)) {
  writeSnapshot({ userId: userA.id, projectId: p1.id, platform: 'xiaohongshu', url: linkXhs.url, at: row.at, stats: { plays: null, likes: 2400 * (row === snap[1] ? 1 : 2.6), comments: 180, shares: 64, collects: 900 * (row === snap[1] ? 1 : 2.3) } })
}
await saveReview({
  user: userA, projectId: p1.id, version: 1,
  source: { kind: 'frame', label: '首帧 · 白裙子街拍' }, intent: '',
  result: { verdict: 'needs_review', judge: { publishRisk: { score: 1 } } },
  credits: { cost: 186, balance: 1180 },
})
await saveReview({
  user: userA, projectId: p1.id, version: 1,
  source: { kind: 'frame', label: '首帧 · 咖啡滤杯特写' }, intent: '',
  result: { verdict: 'pass', judge: { publishRisk: { score: 0 } } },
  credits: { cost: 64, balance: 1116 },
})

// ---------- API 服务（真 server/index.mjs，未改动） ----------
const server = spawn(process.execPath, [path.join(ROOT, 'server', 'index.mjs')], {
  cwd: ROOT,
  env: {
    ...process.env,
    DATA_DIR: dataDir,
    API_PORT: String(API_PORT),
    VQ_REQUIRE_AUTH: '1',
    VQ_SECURE_COOKIES: '0',
    VQ_DEMO_ACCOUNT: '0',
    VQ_REGISTRATION: '0',
    VQ_REDFOX_DISABLED: '1',
    NODE_ENV: 'production',
    VISION_BASE_URL: 'http://127.0.0.1:9/dead-upstream/v1',
    VISION_API_KEY: 'r344-not-a-real-key',
    LLM_MODEL: 'deepseek-flash',
    VQ_GATEWAY_OPEN: '0',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
})
let serverLog = ''
server.stdout.on('data', (chunk) => { serverLog += chunk })
server.stderr.on('data', (chunk) => { serverLog += chunk })

// ---------- 透明代理 + 注入 searchMedia 的 /api/metrics ----------
// 为什么要这一层：server/index.mjs 里 createMetricsRouter() 用生产 searchMedia（会真联网检索）；
// 看板的「立即检索」必须经过真实 HTTP 路由，所以把 /api/metrics/* 在这个进程里接住，
// 其余请求原样转发给真服务。
const STUB = {
  douyin: [
    {
      url: 'https://www.douyin.com/video/7412880000000000099',
      title: '手冲咖啡入门：水温 92 度的理由（完整讲解）',
      author: '陈也',
      publishedAt: daysAgo(4),
      stats: { plays: '182,450', likes: '12,830', comments: '640', shares: '1,280', collects: '2,400' },
    },
  ],
}
const metricsRouter = createMetricsRouter({
  searchMedia: async ({ platform, keyword }) => {
    report.stubCalls.push({ platform, keyword, at: new Date().toISOString() })
    return { items: STUB[platform] || [] }
  },
})
const BUILD_DIR = path.join(TMP_ROOT, 'build')
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.ico': 'image/x-icon',
  '.woff2': 'font/woff2', '.woff': 'font/woff', '.ttf': 'font/ttf', '.mp4': 'video/mp4', '.txt': 'text/plain; charset=utf-8',
}
function serveStatic(req, res, pathname) {
  let rel = decodeURIComponent(pathname)
  if (rel === '/' || rel === '') rel = '/index.html'
  let file = path.join(BUILD_DIR, rel)
  if (!file.startsWith(BUILD_DIR)) { res.writeHead(403); res.end(); return true }
  if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) file = path.join(BUILD_DIR, 'index.html')
  if (!fs.existsSync(file)) { res.writeHead(404); res.end('build missing'); return true }
  const body = fs.readFileSync(file)
  res.writeHead(200, { 'content-type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream', 'content-length': body.length })
  res.end(body)
  return true
}
const shim = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1')
  if (!url.pathname.startsWith('/api/') && url.pathname !== '/api') { serveStatic(req, res, url.pathname); return }
  if (url.pathname === '/api/metrics' || url.pathname.startsWith('/api/metrics/')) {
    metricsRouter.handle(req, res, url, url.pathname).then((handled) => {
      if (handled === false && !res.writableEnded) { res.writeHead(404); res.end('{}') }
    }).catch((error) => {
      if (!res.writableEnded) { res.writeHead(500, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: false, error: String(error && error.message) })) }
    })
    return
  }
  const upstream = http.request({ host: '127.0.0.1', port: API_PORT, method: req.method, path: req.url, headers: req.headers }, (up) => {
    res.writeHead(up.statusCode || 502, up.headers)
    up.pipe(res)
  })
  upstream.on('error', () => { if (!res.writableEnded) { res.writeHead(502); res.end('{}') } })
  req.pipe(upstream)
})
await new Promise((resolve) => shim.listen(SHIM_PORT, '127.0.0.1', resolve))

// ---------- 前端：当前 src 构建到临时目录（绝不碰 dist；不跑 npm run build，跳过 tsc） ----------
// 为什么不用 vite dev：这台机器上 dev 冷启动时 Chrome 会在 80s 内都拿不全模块图（页面停在 #root 空、0 个 resource），
// 截图等不起。build 到 .tmp-r344-shots/build 的是同一份 src，产物只用于截图。
let viteLog = ''
async function ensureBuild() {
  const indexFile = path.join(BUILD_DIR, 'index.html')
  if (fs.existsSync(indexFile) && process.env.R344_SKIP_BUILD === '1') return 'prebuilt'
  viteLog = await new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(ROOT, 'node_modules', 'vite', 'bin', 'vite.js'), 'build', '--outDir', '.tmp-r344-shots/build', '--emptyOutDir'], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] })
    let log = ''
    child.stdout.on('data', (chunk) => { log += chunk })
    child.stderr.on('data', (chunk) => { log += chunk })
    child.on('close', (code) => resolve(log + '\nexit=' + code))
  })
  if (!fs.existsSync(indexFile)) throw new Error('前端构建失败：' + viteLog.slice(-800))
  return 'built'
}
const buildMode = await ensureBuild()
report.buildMode = buildMode

// ---------- Chrome ----------
const chrome = spawn(CHROME, [
  '--headless=new',
  '--remote-debugging-port=' + DEBUG_PORT,
  '--user-data-dir=' + profile,
  '--no-first-run',
  '--no-default-browser-check',
  '--hide-scrollbars',
  '--force-device-scale-factor=1',
  '--window-size=1440,1000',
  'about:blank',
], { stdio: 'ignore' })

class Cdp {
  constructor(url) {
    this.ws = new WebSocket(url)
    this.id = 0
    this.pending = new Map()
    this.exceptions = []
    this.consoleErrors = []
    this.logs = []
    this.hosts = new Set()
    this.paths = []
    this.ws.addEventListener('message', (event) => {
      const message = JSON.parse(event.data)
      if (message.id && this.pending.has(message.id)) {
        const entry = this.pending.get(message.id)
        this.pending.delete(message.id)
        if (message.error) entry.reject(new Error(message.error.message))
        else entry.resolve(message.result)
        return
      }
      this.onEvent(message)
    })
    this.ready = new Promise((resolve) => this.ws.addEventListener('open', resolve))
  }
  onEvent(message) {
    if (message.method === 'Runtime.exceptionThrown') this.exceptions.push(message.params?.exceptionDetails?.text || 'exception')
    if (message.method === 'Runtime.consoleAPICalled' && message.params?.type === 'error') {
      this.consoleErrors.push((message.params.args || []).map((arg) => String(arg.value ?? arg.description ?? '')).join(' '))
    }
    if (message.method === 'Log.entryAdded') this.logs.push({ level: message.params?.entry?.level, text: String(message.params?.entry?.text || '').slice(0, 300) })
    if (message.method === 'Network.loadingFailed') this.logs.push({ level: 'net', text: String(message.params?.errorText || '') + ' ' + String(message.params?.requestId || '') })
    if (message.method === 'Network.requestWillBeSent') {
      const requestUrl = message.params?.request?.url || ''
      try {
        const parsed = new URL(requestUrl)
        if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
          this.hosts.add(parsed.host)
          this.paths.push(parsed.pathname)
        }
      } catch { /* data: / blob: 不看 */ }
    }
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

let cdp = null
async function evaluate(expression) {
  const result = await cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
  if (result && result.exceptionDetails) throw new Error('页面里求值失败：' + JSON.stringify(result.exceptionDetails).slice(0, 240))
  return result && result.result ? result.result.value : undefined
}
async function waitFor(fn, label, tries = 100) {
  for (let i = 0; i < tries; i += 1) {
    try { const value = await fn(); if (value) return value } catch { /* 还没好 */ }
    await sleep(200)
  }
  throw new Error('等待超时：' + label)
}
async function setViewport(width, height) {
  await cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false })
  await sleep(250)
}
async function rectOf(selector, text) {
  const payload = JSON.stringify({ sel: selector, text: text || '' })
  return evaluate('(function(input){var sel=input.sel,text=input.text;var list=Array.prototype.slice.call(document.querySelectorAll(sel));for(var i=0;i<list.length;i++){var el=list[i];if(text&&String(el.textContent||"").replace(/\\s+/g," ").trim()!==text)continue;var r=el.getBoundingClientRect();if(!r.width||!r.height)continue;return {x:r.left+r.width/2,y:r.top+r.height/2,w:r.width,h:r.height,left:r.left,top:r.top,right:r.right,bottom:r.bottom};}return null;})(' + payload + ')')
}
async function clickAt(x, y) {
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none', clickCount: 0 })
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 })
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 })
  await sleep(180)
}
async function shot(name) {
  const captured = await cdp.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false })
  const file = path.join(TMP_ROOT, name)
  fs.writeFileSync(file, Buffer.from(captured.data, 'base64'))
  report.shots.push(name)
  console.log('SHOT ' + name + ' (' + fs.statSync(file).size + ' bytes)')
  return file
}
const pageText = () => evaluate('String(document.body.innerText || "")')
const layoutAt = (width) => evaluate('(function(w){var doc=document.documentElement;var bad=[];Array.prototype.slice.call(document.querySelectorAll("body *")).forEach(function(el){var r=el.getBoundingClientRect();if(r.width>0&&r.right>w+0.5&&r.left<w-0.5){bad.push({tag:el.tagName.toLowerCase(),cls:String(el.className||"").slice(0,60),right:Math.round(r.right),w:Math.round(r.width)})}});bad.sort(function(a,b){return b.right-a.right});var sec={};[".vq-metric-cards",".vq-metric-table",".vq-candidate-list",".vq-uncollected-list","#metrics-register"].forEach(function(s){var el=document.querySelector(s);if(!el){sec[s]=null;return}var r=el.getBoundingClientRect();sec[s]={top:Math.round(r.top),bottom:Math.round(r.bottom),w:Math.round(r.width)}});var outside=[];Array.prototype.slice.call(document.querySelectorAll("body *")).forEach(function(el){if(el.closest&&el.closest(".vq-metrics-table-wrap"))return;var r=el.getBoundingClientRect();if(r.width>0&&r.right>w+0.5){outside.push({tag:el.tagName.toLowerCase(),cls:String(el.className||"").slice(0,50),right:Math.round(r.right),w:Math.round(r.width)})}});outside.sort(function(a,b){return b.right-a.right});var wrap=document.querySelector(".vq-metrics-table-wrap");var tbl=document.querySelector(".vq-metric-table");return {scrollingW:document.scrollingElement?document.scrollingElement.scrollWidth:null,outside:outside.slice(0,8),innerWidth:window.innerWidth,docScrollW:doc.scrollWidth,bodyScrollW:document.body.scrollWidth,docOverflow:doc.scrollWidth-window.innerWidth,pastRightCount:bad.length,pastRight:bad.slice(0,8),scrollH:doc.scrollHeight,sections:sec,wrap: wrap?{clientW:wrap.clientWidth,scrollW:wrap.scrollWidth,left:Math.round(wrap.getBoundingClientRect().left),right:Math.round(wrap.getBoundingClientRect().right)}:null,tableW: tbl?Math.round(tbl.getBoundingClientRect().width):null};})(' + width + ')')

let exitCode = 0
try {
  await waitFor(async () => (await fetch(BASE_API + '/api/health', { signal: AbortSignal.timeout(800) })).ok, 'API /api/health')
  await waitFor(async () => (await fetch(BASE_VITE + '/', { signal: AbortSignal.timeout(1500) })).ok, '静态站就绪')
  const target = await waitFor(async () => {
    const list = await fetch('http://127.0.0.1:' + DEBUG_PORT + '/json/list').then((r) => r.json())
    return (Array.isArray(list) ? list : []).find((item) => item.type === 'page' && item.webSocketDebuggerUrl) || null
  }, 'Chrome 调试端口')

  cdp = new Cdp(target.webSocketDebuggerUrl)
  await cdp.ready
  await cdp.send('Page.enable')
  await cdp.send('Runtime.enable')
  await cdp.send('Network.enable')
  await cdp.send('Log.enable')
  await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true })
  await setViewport(1440, 1000)
  await cdp.send('Network.setCookie', { name: cfg.auth.cookieName, value: tokenA, domain: '127.0.0.1', path: '/', httpOnly: true })
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
    source: "try{localStorage.setItem('vq_welcome_seen:" + userA.id + "','1');localStorage.setItem('vq_mobile_note_seen','1');localStorage.setItem('vq.edition','user')}catch(e){}",
  })
  const open = async (tag) => {
    const token = String(Date.now()) + '-' + (tag || 'x')
    await cdp.send('Page.navigate', { url: BASE_VITE + '/?r=' + token + '#/metrics' })
    await waitFor(() => evaluate('location.search.indexOf("' + token + '") >= 0'), '新文档（' + tag + '）', 200)
    await sleep(2500)
    report.debug1 = await evaluate('(function(){var root=document.getElementById(\"root\");return {ready:document.readyState,rootLen:root?root.innerHTML.length:-1,resources:performance.getEntriesByType(\"resource\").length,preamble:Boolean(window.__vite_plugin_react_preamble_installed__),href:location.href}})()')
    report.debugLogs = cdp.logs.slice(0, 12)
    await waitFor(() => evaluate('Boolean(document.querySelector("#root")) && document.querySelector("#root").children.length > 0'), 'React 挂载（vite 冷启动要几十秒）', 400)
    await waitFor(() => evaluate('Boolean(document.querySelector(".vq-metrics"))'), '看板根节点', 100)
    await waitFor(() => evaluate('Boolean(document.querySelector(".vq-metric-cards")) && document.body.innerText.indexOf("读取中") === -1'), '看板读完（卡片与表格）', 150)
    await sleep(600)
  }
  await open('wide')

  const text = await pageText()
  report.pageText = text.slice(0, 4000)
  const expect = ['数据看板', '总播放', '总成本', '每万播放成本', '作品表现', '待确认的候选', '未采集', '登记上线链接']
  check('page.sections', expect.every((word) => text.includes(word)), expect.filter((word) => !text.includes(word)))
  const brands = text.match(/deepseek|geteapi|redfox|gpt-image|seedream|sora|kling|runway|flash/gi) || []
  check('page.no-upstream-brand', brands.length === 0, brands)

  // 1440 首屏
  const wide = await layoutAt(1440)
  report.layout1440 = wide
  await shot(OUT_FILES.w1440)
  check('wide.no-overflow', wide.docOverflow === 0 && wide.pastRightCount === 0, { docOverflow: wide.docOverflow, pastRight: wide.pastRightCount })

  // 立即检索（真实 POST /api/metrics/collect → 注入桩）
  const searchRect = await waitFor(async () => {
    const list = await evaluate('(function(){var btns=Array.prototype.slice.call(document.querySelectorAll(".vq-uncollected button"));for(var i=0;i<btns.length;i++){if(String(btns[i].textContent||"").indexOf("立即检索")>=0){var r=btns[i].getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2};}}return null;})()')
    return list
  }, '未采集里的「立即检索」按钮')
  await clickAt(searchRect.x, searchRect.y)
  const candidates = await waitFor(() => evaluate('document.querySelectorAll(".vq-candidate").length'), '候选出现', 120).catch(() => 0)
  await sleep(500)
  const candidateText = await evaluate('(function(){var el=document.querySelector(".vq-candidate-list");return el?String(el.innerText||""):"";})()')
  report.candidateText = candidateText
  check('collect.candidates', candidates >= 1 && candidateText.includes('陈也'), { candidates, text: candidateText.slice(0, 300) })
  check('collect.stub-used', report.stubCalls.length === 1, report.stubCalls)
  const pendingReq = cdp.paths.filter((p) => p === '/api/metrics/collect').length
  check('collect.real-http', pendingReq >= 1, { posts: pendingReq })

  await sleep(400)
  const cards = await evaluate('Array.prototype.slice.call(document.querySelectorAll(".vq-metric-card-value")).map(function(el){return String(el.textContent||"").trim()})')
  report.cardsWide = cards
  const noticeCount = await evaluate('(document.body.innerText.match(/找到 1 条候选/g) || []).length')
  report.noticeCount = noticeCount
  const wide2 = await layoutAt(1440)
  report.layout1440AfterSearch = wide2
  const s = wide2.sections
  check('wide.first-screen-has-sections',
    Boolean(s['.vq-metric-cards'] && s['.vq-metric-cards'].bottom <= 1000) &&
    Boolean(s['.vq-metric-table'] && s['.vq-metric-table'].bottom <= 1000) &&
    Boolean(s['.vq-candidate-list'] && s['.vq-candidate-list'].bottom <= 1000) &&
    Boolean(s['.vq-uncollected-list'] && s['.vq-uncollected-list'].bottom <= 1000),
    s)
  await shot(OUT_FILES.w1440)
  check('wide.totals.filled', cards[0] !== '—' && cards[2] !== '—', cards)
  check('notice.not-duplicated', noticeCount === 1, { occurrences: noticeCount })

  // 390 窄屏
  await setViewport(390, 844)
  await sleep(700)
  const diag390 = await evaluate('(function(){var t=document.querySelector(".vq-metric-table");var w=document.querySelector(".vq-metrics-table-wrap");var st=t.style.display;t.style.display="none";var noTable=document.documentElement.scrollWidth;t.style.display=st||"";var oh=null;if(w){w.style.overflow="hidden";oh=document.documentElement.scrollWidth;w.style.overflow=""}var cs=w?getComputedStyle(w):null;return {inlineHiddenDocW:oh,wrapOverflowX:cs?cs.overflowX:null,wrapWidth:cs?cs.width:null,docWWithTable:document.documentElement.scrollWidth,docWNoTable:noTable,tableParentClass:t.parentElement?String(t.parentElement.className||""):null};})()')
  report.diag390 = diag390
  const narrow = await layoutAt(390)
  report.layout390 = narrow
  await shot(OUT_FILES.w390)
  check('narrow.no-overflow', narrow.docOverflow === 0 && narrow.bodyScrollW <= 390 && narrow.pastRightCount === 0,
    { docOverflow: narrow.docOverflow, bodyScrollW: narrow.bodyScrollW, pastRight: narrow.pastRight, wrap: narrow.wrap, tableW: narrow.tableW })

  // 空态：换一个没有任何链接的账号
  await setViewport(1440, 1000)
  await cdp.send('Network.clearBrowserCookies')
  await sleep(150)
  await cdp.send('Network.setCookie', { name: cfg.auth.cookieName, value: tokenB, domain: '127.0.0.1', path: '/', httpOnly: true })
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
    source: "try{localStorage.setItem('vq_welcome_seen:" + userB.id + "','1');localStorage.setItem('vq_mobile_note_seen','1');localStorage.setItem('vq.edition','user')}catch(e){}",
  })
  await open('empty')
  const emptyText = await pageText()
  report.emptyText = emptyText.slice(0, 2000)
  await shot(OUT_FILES.empty)
  const cardsEmpty = await evaluate('Array.prototype.slice.call(document.querySelectorAll(".vq-metric-card-value")).map(function(el){return String(el.textContent||"").trim()})')
  report.cardsEmpty = cardsEmpty
  check('empty.state', emptyText.includes('还没登记上线链接') && !emptyText.includes('读取中'), emptyText.slice(0, 200))
  check('empty.cards.dash', cardsEmpty.length === 3 && cardsEmpty.every(function(v){return v === '—'}), cardsEmpty)

  // 上游 / 网络：只允许本机
  const hosts = [...cdp.hosts]
  report.hosts = hosts
  check('network.local-only', hosts.every((host) => /^(127\.0\.0\.1|localhost)(:\d+)?$/.test(host)), hosts)
  const aiPaths = cdp.paths.filter((p) => /images\/generations|\/api\/chat|media\/tasks|\/api\/flows\/.*run|agents\/.*stream/.test(p))
  check('network.no-ai-upstream', aiPaths.length === 0, aiPaths.slice(0, 6))
  check('page.no-exceptions', cdp.exceptions.length === 0 && cdp.consoleErrors.length === 0, { exceptions: cdp.exceptions.slice(0, 3), console: cdp.consoleErrors.slice(0, 3) })

  // 服务端侧证据：access log 里没有 AI 出图/对话请求
  const logDir = path.join(dataDir, 'logs')
  const logFiles = fs.existsSync(logDir) ? fs.readdirSync(logDir).filter((f) => f.startsWith('access-')) : []
  const accessText = logFiles.map((f) => fs.readFileSync(path.join(logDir, f), 'utf8')).join('\n')
  report.accessTail = accessText.split('\n').slice(-6).join('\n')
  const aiHits = accessText.split('\n').filter((line) => /images\/generations|\/api\/chat\/|media\/tasks/.test(line))
  check('server.no-ai-requests', aiHits.length === 0, aiHits.slice(0, 4))

  for (const name of Object.values(OUT_FILES)) {
    fs.copyFileSync(path.join(TMP_ROOT, name), path.join(DOCS_DIR, name))
    console.log('DOCS ' + name + ' (' + fs.statSync(path.join(DOCS_DIR, name)).size + ' bytes)')
  }
  report.docsCopied = Object.values(OUT_FILES)
} catch (error) {
  exitCode = 1
  report.error = String((error && error.message) || error)
  try {
    report.failUrl = await evaluate('location.href')
    report.failText = String(await pageText()).slice(0, 1200)
    report.failHtmlHead = String(await evaluate('document.body.innerHTML')).slice(0, 600)
    report.failExceptions = cdp ? cdp.exceptions.slice(0, 4) : []
    report.failConsole = cdp ? cdp.consoleErrors.slice(0, 4) : []
  } catch { /* 页面已经没了 */ }
  report.serverLogTail = serverLog.slice(-1500)
  report.viteLogTail = viteLog.slice(-1200)
  console.log('ERROR ' + report.error)
} finally {
  try { if (cdp) cdp.close() } catch { /* ignore */ }
  try { chrome.kill() } catch { /* ignore */ }
  try { server.kill() } catch { /* ignore */ }
  try { shim.close() } catch { /* ignore */ }
  fs.writeFileSync(path.join(TMP_ROOT, 'r344.json'), JSON.stringify(report, null, 2), 'utf8')
  console.log('---- 结论：' + report.checks.filter((item) => item.ok).length + '/' + report.checks.length + ' 通过；FAIL ' + failures + ' 条')
}
process.exit(exitCode || (failures > 0 ? 1 : 0))
