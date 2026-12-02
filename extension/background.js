// VisionQA 采集端 · 后台（r359）
//
// 每 6 小时（chrome.alarms）跑一次：打开/复用目标平台页面 → 注入 content.js → 采集 →
// POST 到 /api/insights/ingest。全部数字都来自页面，平台 Cookie 不出浏览器。
//
// 失败策略：网络/服务端 5xx → 记下错误，下次 alarm 再试；密钥 401 → 停在「密钥无效」，
// 不再重试（免得每 6 小时打一次无效请求）。
'use strict'

const DEFAULTS = {
  apiBase: 'https://visionqa.cn',
  collectKey: '',
  platform: 'douyin',
  autoCollect: true,
  intervalMinutes: 360,
}

const ALARM = 'vq-insight-collect'

async function getConfig() {
  const stored = await chrome.storage.local.get(['config', 'status'])
  return {
    config: { ...DEFAULTS, ...(stored.config || {}) },
    status: stored.status || null,
  }
}

async function setStatus(patch) {
  const { status } = await getConfig()
  const next = { ...(status || {}), ...patch, at: Date.now() }
  await chrome.storage.local.set({ status: next })
  return next
}

function localDay(date = new Date()) {
  const y = date.getFullYear()
  const m = String(date.getMonth() + 1).padStart(2, '0')
  const d = String(date.getDate()).padStart(2, '0')
  return y + '-' + m + '-' + d
}

// 打开（或复用）目标平台页面：同一个平台只留一个标签，重复跑不会开一堆
async function ensureTab(url) {
  const tabs = await chrome.tabs.query({})
  const existing = tabs.find((tab) => tab.url && tab.url.startsWith(new URL(url).origin))
  if (existing) {
    await chrome.tabs.update(existing.id, { active: false })
    return existing
  }
  return chrome.tabs.create({ url, active: false })
}

async function waitForLoad(tabId, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const tab = await chrome.tabs.get(tabId)
    if (tab.status === 'complete') return true
    await new Promise((resolve) => setTimeout(resolve, 400))
  }
  return false
}

// r366：Chrome 的「站点访问权限」可能没给到这个域名（用户重装扩展、或站点权限被限制时会这样），
// 这时 executeScript 报 "Cannot access contents of the page"，整次采集就废了。
// 先自己查一遍权限，没有就明确告诉用户「点一下授权」，而不是抛一坨英文错误。
async function ensureHostPermission(origin) {
  const pattern = origin.replace(/\/+$/, '') + '/*'
  try {
    if (await chrome.permissions.contains({ origins: [pattern] })) return { ok: true, pattern }
    return { ok: false, pattern }
  } catch {
    return { ok: true, pattern }
  }
}

async function collectFromTab(tabId, platform) {
  await chrome.scripting.executeScript({ target: { tabId }, files: ['content.js'] })
  const response = await chrome.tabs.sendMessage(tabId, { type: 'VQ_COLLECT', platform })
  return response
}

// 停在了错的页面（通知页、首页…）时，先去作品列表页再读一次。
// 用户真实场景就是：他当时停在「通知」页，扩展复用了那个标签 → 读到 0 条。
async function collectWithRetry(tabId, platform, listUrl) {
  let result = await collectFromTab(tabId, platform)
  if (result && result.reason === 'WRONG_PAGE') {
    await chrome.tabs.update(tabId, { url: listUrl })
    await waitForLoad(tabId)
    await new Promise((resolve) => setTimeout(resolve, 1200))
    result = await collectFromTab(tabId, platform)
  }
  return result
}

function sanitize(payload) {
  // 没有链接的作品没法去重（服务端会当成新作品），这里直接丢掉——宁可少报也不重复计。
  const posts = (payload.posts || [])
    .filter((post) => post && post.url && Number.isFinite(post.plays ?? 0))
    .map((post) => ({
      url: post.url,
      title: post.title || '',
      publishedAt: post.publishedAt || '',
      plays: post.plays ?? null,
      likes: post.likes ?? null,
      comments: post.comments ?? null,
      shares: post.shares ?? null,
      collects: post.collects ?? null,
    }))
  return { followers: payload.followers ?? null, posts }
}

async function runCollect(reason) {
  const { config } = await getConfig()
  if (!config.collectKey) {
    await setStatus({ ok: false, stage: 'NO_KEY', message: '还没填采集密钥：先去数据看板「授权账号」，把密钥填进这里' })
    return { ok: false, stage: 'NO_KEY' }
  }
  await setStatus({ stage: 'RUNNING', message: '正在打开平台页面…', reason })
  try {
    const adapterUrl = { douyin: 'https://creator.douyin.com/creator-micro/content/manage', xiaohongshu: 'https://creator.xiaohongshu.com/publish/publish', bilibili: 'https://member.bilibili.com/platform/upload-manager/article', kuaishou: 'https://cp.kuaishou.com/profile', shipinhao: 'https://channels.weixin.qq.com/platform/post/list', youtube: 'https://studio.youtube.com', x: 'https://x.com/home' }[config.platform]
    if (!adapterUrl) throw new Error('未知平台：' + config.platform)
    const origin = new URL(adapterUrl).origin
    const permission = await ensureHostPermission(origin)
    if (!permission.ok) {
      const message = '还没授权访问 ' + origin + '：点下面的「授权访问」按钮给一次权限（Chrome 要求用户点，脚本不能自己批准）'
      await setStatus({ ok: false, stage: 'PERMISSION', message, origin, pattern: permission.pattern })
      return { ok: false, stage: 'PERMISSION', message, origin }
    }
    const tab = await ensureTab(adapterUrl)
    await waitForLoad(tab.id)
    const result = await collectWithRetry(tab.id, config.platform, adapterUrl)
    if (!result || !result.ok) {
      const reason = (result && result.reason) || 'COLLECT_ERROR'
      const map = {
        UNSUPPORTED_HOST: '当前标签不是支持的平台页；请先打开该平台的创作中心',
        WRONG_PAGE: '没停在作品列表页（已尝试自动跳转一次仍失败）；请手动打开「' + (result && result.pageHint ? result.pageHint : '作品管理') + '」',
        COLLECT_ERROR: '页面读了但解析时出错：' + ((result && result.error) || '未知原因'),
      }
      throw new Error(map[reason] || reason)
    }
    const clean = sanitize(result)
    await setStatus({ stage: 'UPLOADING', message: '读到了 ' + clean.posts.length + ' 条作品，正在上报…' })
    const res = await fetch(config.apiBase.replace(/\/+$/, '') + '/api/insights/ingest', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + config.collectKey },
      body: JSON.stringify({ day: localDay(), followers: clean.followers, posts: clean.posts }),
    })
    const body = await res.json().catch(() => ({}))
    if (!res.ok) {
      const message = (body && body.error) || ('上报被拒（HTTP ' + res.status + '）')
      const hard = res.status === 401 || res.status === 400
      await setStatus({ ok: false, stage: hard ? 'KEY_REJECTED' : 'UPLOAD_FAILED', message, posts: clean.posts.length })
      return { ok: false, stage: hard ? 'KEY_REJECTED' : 'UPLOAD_FAILED', message }
    }
    const status = await setStatus({
      ok: true,
      stage: 'DONE',
      diagnostics: result.diagnostics || null,
      message: '已上报 ' + clean.posts.length + ' 条作品' + (clean.followers !== null ? ' · 粉丝 ' + clean.followers : ''),
      posts: clean.posts.length,
      followers: clean.followers,
      day: localDay(),
    })
    return { ok: true, status }
  } catch (error) {
    const message = String((error && error.message) || error)
    await setStatus({ ok: false, stage: 'COLLECT_FAILED', message })
    return { ok: false, stage: 'COLLECT_FAILED', message }
  }
}

async function ensureAlarm() {
  const { config } = await getConfig()
  const existing = await chrome.alarms.get(ALARM)
  if (!config.autoCollect) {
    if (existing) await chrome.alarms.clear(ALARM)
    return
  }
  const period = Math.max(60, Number(config.intervalMinutes) || DEFAULTS.intervalMinutes)
  if (!existing || Math.abs((existing.periodInMinutes || 0) - period) > 1) {
    await chrome.alarms.create(ALARM, { periodInMinutes: period, delayInMinutes: 1 })
  }
}

chrome.runtime.onInstalled.addListener(() => { void ensureAlarm() })
chrome.runtime.onStartup.addListener(() => { void ensureAlarm() })

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === ALARM) void runCollect('alarm')
})

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || !message.type) return undefined
  if (message.type === 'VQ_GET_STATE') {
    void getConfig().then(({ config, status }) => sendResponse({ config, status }))
    return true
  }
  if (message.type === 'VQ_SAVE_CONFIG') {
    void (async () => {
      const { config } = await getConfig()
      const next = { ...config, ...(message.config || {}) }
      await chrome.storage.local.set({ config: next })
      await ensureAlarm()
      sendResponse({ ok: true, config: next })
    })()
    return true
  }
  if (message.type === 'VQ_RUN_NOW') {
    void runCollect('manual').then((result) => sendResponse(result))
    return true
  }
  // 用户点「授权访问」：由扩展发起授权的必须由用户手势触发，这里只做权限请求 + 立刻重试
  if (message.type === 'VQ_GRANT') {
    void (async () => {
      try {
        const origins = message.pattern ? [message.pattern] : []
        const granted = await chrome.permissions.request({ origins })
        if (!granted) {
          await setStatus({ ok: false, stage: 'PERMISSION', message: '没有拿到授权，采集需要它。再点一次「授权访问」即可。' })
          sendResponse({ ok: false, stage: 'PERMISSION' })
          return
        }
        const result = await runCollect('after-grant')
        sendResponse(result)
      } catch (error) {
        const text = String((error && error.message) || error)
        await setStatus({ ok: false, stage: 'PERMISSION', message: '授权没成功：' + text })
        sendResponse({ ok: false, stage: 'PERMISSION', message: text })
      }
    })()
    return true
  }
  return undefined
})
