// r345 取证：帮助中心「下载复刻执行器（本机跑）」(#/help/executor) 的真实渲染图。
//
// 纪律：0 次真实上游调用（VISION_BASE_URL 指向死路由、不配 Key、不触发任何生成）；页面用当前 src 构建到
// .tmp-r345-shots/build 后由本地静态站 + API 代理提供（不碰 dist、不跑 npm run build）；跑完关 chromium / server。
//
// 用法：node scripts/shot-r345.mjs
// 产物：docs/r345-executor-download-1440.png、docs/r345-executor-download-390.png、.tmp-r345-shots/r345.json
import { spawn } from 'node:child_process'
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url))
const ROOT = fs.existsSync(path.join(process.cwd(), 'server', 'index.mjs')) ? process.cwd() : path.resolve(SCRIPT_DIR, '..')
const CHROME = process.env.SHOT_CHROME || 'C:/Program Files/Google/Chrome/Application/chrome.exe'
const TMP_ROOT = process.env.R345_OUT || path.join(ROOT, '.tmp-r345-shots')
const DOCS_DIR = path.join(ROOT, 'docs')
const OUT_FILES = { w1440: 'r345-executor-download-1440.png', w390: 'r345-executor-download-390.png' }
const ZIP_HREF = 'https://github.com/dingchenhui0618-arch/creator-canvas-studio/releases/download/replicate-exec-v1.0.0/visionqa-replicate-1.0.0.zip'
const SHA256 = '536d2cf3fb34d9780e808e8ee0acb870150d8201b52e9d22f5879dbe5b688578'
if (!fs.existsSync(CHROME)) throw new Error('找不到 Chrome：' + CHROME)
fs.mkdirSync(TMP_ROOT, { recursive: true })

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const report = { at: new Date().toISOString(), checks: [], shots: [] }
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

const dataDir = fs.mkdtempSync(path.join(TMP_ROOT, 'data-'))
const profile = fs.mkdtempSync(path.join(TMP_ROOT, 'profile-'))
process.env.DATA_DIR = dataDir
const API_PORT = await freePort(8858, 8876)
const SHIM_PORT = await freePort(8878, 8896)
const DEBUG_PORT = await freePort(8920, 8936)
const BASE_API = 'http://127.0.0.1:' + API_PORT
const BASE_APP = 'http://127.0.0.1:' + SHIM_PORT

const { createSession, createUser } = await import('../server/auth.mjs')
const { markComplete } = await import('../server/onboarding.mjs')
const { config: cfg } = await import('../server/config.mjs')

const AT = String.fromCharCode(64)
const user = createUser({ email: 'r345shot' + AT + 'shot.test', password: 'r345-shot-pass1', name: 'r345 取证', kind: 'account' })
const token = createSession(user, {}).token
markComplete(user.id, { skipAssets: true })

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
    VISION_API_KEY: 'r345-not-a-real-key',
    LLM_MODEL: 'deepseek-flash',
    VQ_GATEWAY_OPEN: '0',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
})
let serverLog = ''
server.stdout.on('data', (chunk) => { serverLog += chunk })
server.stderr.on('data', (chunk) => { serverLog += chunk })

const BUILD_DIR = path.join(TMP_ROOT, 'build')
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.ico': 'image/x-icon',
  '.woff2': 'font/woff2', '.woff': 'font/woff', '.ttf': 'font/ttf', '.mp4': 'video/mp4', '.txt': 'text/plain; charset=utf-8',
}
const shim = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1')
  if (!url.pathname.startsWith('/api/') && url.pathname !== '/api') {
    let rel = decodeURIComponent(url.pathname)
    if (rel === '/' || rel === '') rel = '/index.html'
    let file = path.join(BUILD_DIR, rel)
    if (!file.startsWith(BUILD_DIR)) { res.writeHead(403); res.end(); return }
    if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) file = path.join(BUILD_DIR, 'index.html')
    if (!fs.existsSync(file)) { res.writeHead(404); res.end('build missing'); return }
    const body = fs.readFileSync(file)
    res.writeHead(200, { 'content-type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream', 'content-length': body.length })
    res.end(body)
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

let buildLog = ''
async function ensureBuild() {
  const indexFile = path.join(BUILD_DIR, 'index.html')
  if (fs.existsSync(indexFile) && process.env.R345_SKIP_BUILD === '1') return 'prebuilt'
  buildLog = await new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(ROOT, 'node_modules', 'vite', 'bin', 'vite.js'), 'build', '--outDir', '.tmp-r345-shots/build', '--emptyOutDir'], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] })
    let log = ''
    child.stdout.on('data', (chunk) => { log += chunk })
    child.stderr.on('data', (chunk) => { log += chunk })
    child.on('close', (code) => resolve(log + '\nexit=' + code))
  })
  if (!fs.existsSync(indexFile)) throw new Error('前端构建失败：' + buildLog.slice(-800))
  return 'built'
}
report.buildMode = await ensureBuild()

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
    if (message.method === 'Network.requestWillBeSent') {
      try {
        const parsed = new URL(message.params?.request?.url || '')
        if (parsed.protocol === 'http:' || parsed.protocol === 'https:') { this.hosts.add(parsed.host); this.paths.push(parsed.pathname) }
      } catch { /* data: / blob: */ }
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
async function waitFor(fn, label, tries = 120) {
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
async function shot(name) {
  const captured = await cdp.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false })
  const file = path.join(TMP_ROOT, name)
  fs.writeFileSync(file, Buffer.from(captured.data, 'base64'))
  report.shots.push(name)
  console.log('SHOT ' + name + ' (' + fs.statSync(file).size + ' bytes)')
  return file
}
const pageText = () => evaluate('String(document.body.innerText || "")')
// 量「这一节在不在首屏」：按标题文字找 section，返回它的 rect 和关键子元素
const sectionBox = (heading) => evaluate('(function(h){var list=Array.prototype.slice.call(document.querySelectorAll(".vq-help-section"));for(var i=0;i<list.length;i++){var h2=list[i].querySelector("h2");if(h2&&String(h2.textContent||"").indexOf(h)>=0){var r=list[i].getBoundingClientRect();return {top:Math.round(r.top),bottom:Math.round(r.bottom),h:Math.round(r.height)}}}return null})(' + JSON.stringify(heading) + ')')
const layoutAt = (width) => evaluate('(function(w){var doc=document.documentElement;var bad=[];Array.prototype.slice.call(document.querySelectorAll("body *")).forEach(function(el){var r=el.getBoundingClientRect();if(r.width>0&&r.right>w+0.5&&r.left<w-0.5){bad.push({tag:el.tagName.toLowerCase(),cls:String(el.className||"").slice(0,60),right:Math.round(r.right),w:Math.round(r.width)})}});bad.sort(function(a,b){return b.right-a.right});var h1=document.querySelector(".vq-help-card h1");return {innerWidth:window.innerWidth,docScrollW:doc.scrollWidth,bodyScrollW:document.body.scrollWidth,docOverflow:doc.scrollWidth-window.innerWidth,scrollH:doc.scrollHeight,pastRightCount:bad.length,pastRight:bad.slice(0,8),h1:h1?{top:Math.round(h1.getBoundingClientRect().top),bottom:Math.round(h1.getBoundingClientRect().bottom),text:String(h1.textContent||"")}:null};})(' + width + ')')

let exitCode = 0
try {
  await waitFor(async () => (await fetch(BASE_API + '/api/health', { signal: AbortSignal.timeout(800) })).ok, 'API /api/health')
  await waitFor(async () => (await fetch(BASE_APP + '/', { signal: AbortSignal.timeout(1500) })).ok, '静态站就绪')
  const target = await waitFor(async () => {
    const list = await fetch('http://127.0.0.1:' + DEBUG_PORT + '/json/list').then((r) => r.json())
    return (Array.isArray(list) ? list : []).find((item) => item.type === 'page' && item.webSocketDebuggerUrl) || null
  }, 'Chrome 调试端口')

  cdp = new Cdp(target.webSocketDebuggerUrl)
  await cdp.ready
  await cdp.send('Page.enable')
  await cdp.send('Runtime.enable')
  await cdp.send('Network.enable')
  await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true })
  await setViewport(1440, 1000)
  await cdp.send('Network.setCookie', { name: cfg.auth.cookieName, value: token, domain: '127.0.0.1', path: '/', httpOnly: true })
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
    source: "try{localStorage.setItem('vq_welcome_seen:" + user.id + "','1');localStorage.setItem('vq_mobile_note_seen','1');localStorage.setItem('vq.edition','user')}catch(e){}",
  })
  const token2 = String(Date.now())
  await cdp.send('Page.navigate', { url: BASE_APP + '/?r=' + token2 + '#/help/executor' })
  await waitFor(() => evaluate('location.search.indexOf("' + token2 + '") >= 0 && Boolean(document.querySelector(".vq-help"))'), '帮助页根节点', 200)
  await waitFor(() => evaluate('Boolean(document.querySelector(".vq-help-card h1")) && document.body.innerText.indexOf("下载复刻执行器") >= 0'), '文章标题', 100)
  await sleep(600)

  const text = await pageText()
  report.pageText = text.slice(0, 4000)
  const expect = ['下载复刻执行器（本机跑）', '它是什么、不是什么', '下载与校验', 'SHA256', 'certutil -hashfile', 'shasum -a 256', 'SmartScreen', '更多信息', '仍要运行']
  check('page.content', expect.every((word) => text.includes(word)), expect.filter((word) => !text.includes(word)))
  const brands = text.match(/deepseek|geteapi|redfox|gpt-image|seedream|sora|kling|runway/gi) || []
  check('page.no-upstream-brand', brands.length === 0, brands)

  const wide = await layoutAt(1440)
  report.layout1440 = wide
  const secWhat = await sectionBox('它是什么')
  const secDl = await sectionBox('下载与校验')
  const linkInfo = await evaluate('(function(){var a=Array.prototype.slice.call(document.querySelectorAll(".vq-help-link")).filter(function(el){return String(el.getAttribute("href")||"").indexOf("releases/download")>=0})[0];if(!a)return null;var r=a.getBoundingClientRect();return {href:a.getAttribute("href"),abs:a.href,label:String(a.textContent||"").trim(),top:Math.round(r.top),bottom:Math.round(r.bottom),right:Math.round(r.right)}})()')
  const shaLine = await evaluate('(function(){var list=Array.prototype.slice.call(document.querySelectorAll(".vq-help-list li"));for(var i=0;i<list.length;i++){var el=list[i];if(String(el.textContent||"").indexOf("SHA256")>=0){var r=el.getBoundingClientRect();var cs=getComputedStyle(el);return {text:String(el.textContent||"").trim(),top:Math.round(r.top),bottom:Math.round(r.bottom),right:Math.round(r.right),clientW:el.clientWidth,scrollW:el.scrollWidth,overflowX:cs.overflowX,whiteSpace:cs.whiteSpace,wordBreak:cs.wordBreak,overflowWrapped:el.scrollWidth>el.clientWidth}}}return null})()')
  report.sectionWhat = secWhat
  report.sectionDownload = secDl
  report.downloadLink = linkInfo
  report.shaLine = shaLine
  await shot(OUT_FILES.w1440)

  check('wide.first-screen', Boolean(wide.h1) && wide.h1.bottom <= 1000 && Boolean(secWhat) && secWhat.bottom <= 1000 && Boolean(secDl) && secDl.bottom <= 1000,
    { h1: wide.h1, what: secWhat, download: secDl })
  check('wide.download-link', Boolean(linkInfo) && linkInfo.href === ZIP_HREF, linkInfo)
  check('wide.sha-line', Boolean(shaLine) && shaLine.text.indexOf(SHA256) >= 0 && shaLine.right <= 1440, shaLine && { top: shaLine.top, right: shaLine.right, overflowWrapped: shaLine.overflowWrapped, clientW: shaLine.clientW, scrollW: shaLine.scrollW })

  // 顺手留一张 SmartScreen 那两步的证据图（只落 .tmp，不进 docs）
  const stepInfo = await evaluate('(function(){var list=Array.prototype.slice.call(document.querySelectorAll(".vq-help-section"));for(var i=0;i<list.length;i++){var h2=list[i].querySelector("h2");if(h2&&String(h2.textContent||"").indexOf("Windows 会拦一次")>=0){list[i].scrollIntoView({block:"center"});var steps=Array.prototype.slice.call(list[i].querySelectorAll(".vq-help-step")).map(function(el){var s=el.querySelector("span:last-child");var r=el.getBoundingClientRect();return {title:String(el.querySelector("strong")?el.querySelector("strong").textContent:""),text:String(s?s.textContent:"").slice(0,200),right:Math.round(r.right),w:Math.round(r.width),textOverflow:s?s.scrollWidth>s.clientWidth+1:null}});return steps}}return null})()')
  report.smartScreenSteps = stepInfo
  await sleep(500)
  await shot('r345-smartscreen-1440.png')
  await evaluate('window.scrollTo(0,0)')
  await sleep(300)

  // 390 窄屏
  await setViewport(390, 844)
  await sleep(700)
  const narrow = await layoutAt(390)
  report.layout390 = narrow
  await shot(OUT_FILES.w390)
  check('narrow.no-overflow', narrow.docOverflow === 0 && narrow.bodyScrollW <= 390 && narrow.pastRightCount === 0,
    { docOverflow: narrow.docOverflow, bodyScrollW: narrow.bodyScrollW, pastRight: narrow.pastRight })

  const hosts = [...cdp.hosts]
  report.hosts = hosts
  check('network.local-only', hosts.every((host) => /^(127\.0\.0\.1|localhost)(:\d+)?$/.test(host)), hosts)
  const aiPaths = cdp.paths.filter((p) => /images\/generations|\/api\/chat|media\/tasks|media\/generate/.test(p))
  check('network.no-ai-upstream', aiPaths.length === 0, aiPaths.slice(0, 6))
  check('page.no-exceptions', cdp.exceptions.length === 0, cdp.exceptions.slice(0, 3))

  const logDir = path.join(dataDir, 'logs')
  const logFiles = fs.existsSync(logDir) ? fs.readdirSync(logDir).filter((f) => f.startsWith('access-')) : []
  const accessText = logFiles.map((f) => fs.readFileSync(path.join(logDir, f), 'utf8')).join('\n')
  const aiHits = accessText.split('\n').filter((line) => /images\/generations|\/api\/chat\/|media\/tasks|media\/generate/.test(line))
  check('server.no-ai-requests', aiHits.length === 0, aiHits.slice(0, 4))

  for (const name of Object.values(OUT_FILES)) {
    fs.copyFileSync(path.join(TMP_ROOT, name), path.join(DOCS_DIR, name))
    console.log('DOCS ' + name + ' (' + fs.statSync(path.join(DOCS_DIR, name)).size + ' bytes)')
  }
  report.docsCopied = Object.values(OUT_FILES)
} catch (error) {
  exitCode = 1
  report.error = String((error && error.message) || error)
  report.serverLogTail = serverLog.slice(-1500)
  report.buildLogTail = buildLog.slice(-800)
  try { report.failUrl = await evaluate('location.href'); report.failText = String(await pageText()).slice(0, 600) } catch { /* 页面没了 */ }
  console.log('ERROR ' + report.error)
} finally {
  try { if (cdp) cdp.close() } catch { /* ignore */ }
  try { chrome.kill() } catch { /* ignore */ }
  try { server.kill() } catch { /* ignore */ }
  try { shim.close() } catch { /* ignore */ }
  fs.writeFileSync(path.join(TMP_ROOT, 'r345.json'), JSON.stringify(report, null, 2), 'utf8')
  console.log('---- 结论：' + report.checks.filter((item) => item.ok).length + '/' + report.checks.length + ' 通过；FAIL ' + failures + ' 条')
}
process.exit(exitCode || (failures > 0 ? 1 : 0))
