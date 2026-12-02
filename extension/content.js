// VisionQA 采集端 · 内容脚本（r359）
//
// 跑在你自己登录的平台页面上，只读「你自己的」作品列表与账号数字，然后把结果交给 background。
// 三条纪律：
//   1. 只读：不发评论、不点赞、不改任何东西；
//   2. 只认页面上一眼能看到的数字（播放/点赞/评论/分享/收藏/粉丝），看不到就不报（不估算）；
//   3. 全程在页面里跑，平台的 Cookie 不出浏览器——我们只把「数字」发回 VisionQA。
//
// 这个文件是 classic script（content script 不能用 ESM），所以它把适配器挂在 self.VQFinders 上，
// 单测用 node:vm 在同一份文件上跑夹具，不另存一份实现。
;(function () {
  'use strict'

  // ---------- 数字 ----------
  // 平台混着写「1.2万」「1,234」「1.2亿」「—」，这里统一成整数；认不出就 null（不拿 0 冒充）。
  function parseCount(raw) {
    if (raw === null || raw === undefined) return null
    let text = String(raw).trim().replace(/\s+/g, '')
    if (!text) return null
    if (/^(?:—|-|--|–|暂无|未知|N\/A)$/.test(text)) return null
    let scale = 1
    if (/万/.test(text)) scale = 10000
    else if (/亿/.test(text)) scale = 100000000
    text = text.replace(/万|亿|次|个|人|播放|点赞|评论|分享|转发|收藏|粉丝/g, '')
    text = text.replace(/[，,]/g, '').replace(/\+$/, '')
    const match = text.match(/-?\d+(?:\.\d+)?/)
    if (!match) return null
    const value = Number(match[0])
    if (!Number.isFinite(value) || value < 0) return null
    return Math.round(value * scale)
  }

  const NUMBER = '(?:\\d+(?:[.,]\\d{3})*(?:\\.\\d+)?(?:万|亿)?)'

  // "播放 1,234" / "1,234 播放" / "播放量：1.2万" —— 两种顺序都认
  function labeled(text, labels) {
    if (!text) return null
    const source = String(text).replace(/\s+/g, ' ')
    for (const label of labels) {
      const escaped = label.replace(/[.*+?^\${}()|[\]\\]/g, '\\$&')
      const after = new RegExp(escaped + '\\s*[:：]?\\s*' + NUMBER)
      const hitAfter = source.match(after)
      if (hitAfter) {
        const value = parseCount(hitAfter[0].replace(label, ''))
        if (value !== null) return value
      }
      // 「1.2万次播放」这种：数字和标签中间还夹一个量词（次 / 个 / 条 / 人）
      const before = new RegExp(NUMBER + '(?:次|个|条|人)?\\s*' + escaped)
      const hitBefore = source.match(before)
      if (hitBefore) {
        const value = parseCount(hitBefore[0].replace(label, '').replace(/次|个|条|人/g, ''))
        if (value !== null) return value
      }
    }
    return null
  }

  const FIELD_LABELS = {
    plays: ['播放量', '播放次数', '播放', '观看', '浏览'],
    likes: ['点赞量', '点赞', '赞'],
    comments: ['评论量', '评论', '留言'],
    shares: ['分享量', '转发量', '分享', '转发'],
    collects: ['收藏量', '收藏'],
  }

  // 抖音/小红书这类后台，「播放量 1.2万」常常并不在文字里：数字挂在一个图标上，
  // 标签只存在于 title / aria-label / data-* 属性。按「数字所在元素的 3 层祖先」找标签。
  const FIELD_ALIAS = [
    ['plays', /播放|观看|浏览量|播放量|play|view/i],
    ['likes', /点赞|赞|like/i],
    ['comments', /评论|留言|comment/i],
    ['shares', /分享|转发|share/i],
    ['collects', /收藏|collect|save/i],
  ]

  function labelledByAttrs(node) {
    let cursor = node
    for (let depth = 0; depth < 4 && cursor; depth += 1) {
      const attrs = cursor.attributes || {}
      const values = [attrs.title, attrs['aria-label'], attrs['data-title'], attrs['data-label'], cursor.className]
      const text = values.filter(Boolean).join(' ')
      if (text) {
        for (const [field, pattern] of FIELD_ALIAS) {
          if (pattern.test(text)) return field
        }
      }
      cursor = cursor.parentElement
    }
    return null
  }

  // 行里的「叶子数字」：本身没有子元素、文字就是一个数字（允许 万/亿/千分位）
  function leafNumbers(row) {
    if (!row || !row.querySelectorAll) return []
    const out = []
    for (const node of Array.prototype.slice.call(row.querySelectorAll('span, div, td, p, em, b, strong'))) {
      if (node.children && node.children.length) continue
      const text = String(node.textContent || '').trim()
      if (!/^\d+(?:[.,]\d+)*(?:万|亿|w|W)?$/.test(text) && !/^\d+(?:\.\d+)?(?:万|亿|w|W)?$/.test(text)) continue
      const value = parseCount(text)
      if (value === null) continue
      out.push({ node, value })
    }
    return out
  }

  // 按属性标签读一行：{plays, likes, ...}；读不到就是空对象
  function metricsFromAttrs(row) {
    const out = {}
    for (const item of leafNumbers(row)) {
      const field = labelledByAttrs(item.node)
      if (!field) continue
      if (out[field] === undefined || out[field] === null) out[field] = item.value
    }
    return out
  }

  function metricsFromText(text) {
    const out = {}
    for (const field of Object.keys(FIELD_LABELS)) out[field] = labeled(text, FIELD_LABELS[field])
    return out
  }

  function fansFromText(text) {
    return labeled(text, ['粉丝数', '粉丝', '关注者', '订阅者', 'followers', 'subscribers'])
  }

  // ---------- 通用：按行扫 ----------
  // 选择器既可以写成一个字符串，也可以写成候选数组（适配器里两种都出现，这里统一收口）
  function asList(selectors) {
    if (!selectors) return []
    return Array.isArray(selectors) ? selectors : [selectors]
  }

  function pickFirst(selectors, root) {
    for (const selector of asList(selectors)) {
      try {
        const hit = (root || document).querySelector(selector)
        if (hit) return hit
      } catch { /* 选择器写坏就当没写 */ }
    }
    return null
  }

  function pickAll(selectors, root) {
    for (const selector of asList(selectors)) {
      try {
        const hits = Array.prototype.slice.call((root || document).querySelectorAll(selector))
        if (hits.length) return hits
      } catch { /* 同上 */ }
    }
    return []
  }

  function absolute(href) {
    if (!href) return ''
    try { return new URL(String(href), location.href).toString() } catch { return String(href) }
  }

  function looksLikePostUrl(url, platform) {
    if (!url) return false
    const rules = {
      douyin: /\/video\/(\d+)/,
      xiaohongshu: /\/explore\/|\/discovery\/item/,
      bilibili: /\/video\/(BV[0-9A-Za-z]+|av\d+)/,
      kuaishou: /\/short-video\/|\/photo\//,
      shipinhao: /\/sph\/|finder/,
      youtube: /\/watch\?v=|youtu\.be\//,
      x: /\/status\/\d+/,
    }
    const rule = rules[platform]
    return rule ? rule.test(url) : true
  }

  // 从一行里抽「作品」：优先用适配器给的列，抽不出来再退回整行文本
  function postFromRow(row, adapter) {
    const link = adapter.link ? absolute((pickFirst(adapter.link, row) || {}).href || '') : ''
    const titleEl = adapter.title ? pickFirst(adapter.title, row) : null
    const title = (titleEl ? titleEl.textContent : row.textContent) || ''
    const dateEl = adapter.date ? pickFirst(adapter.date, row) : null
    const dateText = dateEl ? dateEl.textContent : row.textContent
    const dateMatch = String(dateText || '').match(/\d{4}[-/.]\d{1,2}[-/.]\d{1,2}/) || String(dateText || '').match(/\d{2}[-/.]\d{1,2}/)
    let publishedAt = dateMatch ? dateMatch[0].replace(/[/.]/g, '-') : ''
    if (publishedAt && publishedAt.length <= 5) publishedAt = ''
    let metrics = metricsFromText(row.textContent)
    const missing = Object.keys(FIELD_LABELS).filter((field) => metrics[field] === null)
    if (missing.length) {
      const byAttrs = metricsFromAttrs(row)
      for (const field of missing) {
        if (byAttrs[field] !== undefined && byAttrs[field] !== null) metrics[field] = byAttrs[field]
      }
    }
    const cleanTitle = String(title).replace(/\s+/g, ' ').trim().slice(0, 120)
    // 没有 /video/ 锚点时，抖音后台的行里通常带 data-item-id / data-video-id，用它拼链接
    let url = link && looksLikePostUrl(link, adapter.key) ? link : ''
    if (!url && row.getAttribute) {
      const id = row.getAttribute('data-item-id') || row.getAttribute('data-video-id') || row.getAttribute('data-id') || ''
      if (/^\d{6,}$/.test(id)) {
        url = adapter.key === 'douyin' ? 'https://www.douyin.com/video/' + id : ''
      }
    }
    return {
      url,
      title: cleanTitle,
      publishedAt,
      ...metrics,
    }
  }

  function dateFrom(text) {
    const source = String(text || '')
    const full = source.match(/\d{4}[-/.]\d{1,2}[-/.]\d{1,2}/)
    if (full) return full[0].replace(/[/.]/g, '-')
    const short = source.match(/\d{2}[-/.]\d{1,2}/)
    return short ? short[0].replace(/[/.]/g, '-') : ''
  }

  // 兜底扫描（r362）：平台改版后 rows 常常一条都选不中，但作品链接还在。
  // 按「作品链接」为锚点，往上找一块容器，从那块容器的文字里读数字；同一个链接只算一次。
  // 这是一条明确的、可解释的退化路径：宁可多试一次，也不要在真机上永远报 0 条。
  function collectLoose(adapter) {
    if (!document || !document.querySelectorAll) return []
    const anchors = Array.prototype.slice.call(document.querySelectorAll('a[href]'))
    const seen = new Set()
    const posts = []
    for (const anchor of anchors) {
      const href = absolute(anchor.href || anchor.getAttribute?.('href') || '')
      if (!href || seen.has(href) || !looksLikePostUrl(href, adapter.key)) continue
      const container =
        (anchor.closest && anchor.closest('div, li, article, tr, section, ytd-video-renderer, ytcp-video-row')) ||
        anchor.parentElement ||
        anchor
      const text = (container && container.textContent) || ''
      const metrics = metricsFromText(text)
      if (metrics.plays === null && metrics.likes === null && metrics.comments === null) continue
      seen.add(href)
      posts.push({
        url: href,
        title: String(anchor.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 120) || '未命名作品',
        publishedAt: dateFrom(text),
        ...metrics,
      })
      if (posts.length >= 60) break
    }
    return posts
  }

  const NAV_WORDS = /navigation|nav-item|menu|side|tab|breadcrumb|sidebar/i

  // 侧栏「首页 / 内容管理 / 数据中心」也是 li[class*="item"]——抖音那页就是这样被选中的（r363 的真机样本）。
  function isNavigationRow(row) {
    if (!row) return true
    if (NAV_WORDS.test(String(row.className || ''))) return true
    if (typeof row.closest === 'function' && row.closest('nav, aside, header, footer, [role="navigation"]')) return true
    const text = String(row.textContent || '').replace(/\s+/g, '')
    return text.length > 0 && text.length < 8 && !/\d/.test(text)
  }

  // 「这行像不像一条作品」：有数字、有作品链接、有 item id、或者文字里提到播放/点赞/评论
  function hasEvidence(row) {
    if (!row) return false
    if (leafNumbers(row).length) return true
    if (typeof row.querySelector === 'function') {
      if (row.querySelector('a[href*="/video/"], a[href*="watch?v="], a[href*="/explore/"], a[href*="/status/"]')) return true
    }
    if (row.getAttribute && (row.getAttribute('data-item-id') || row.getAttribute('data-video-id'))) return true
    return /播放|点赞|评论|分享|收藏|观看/.test(String(row.textContent || ''))
  }

  // 抖音这类后台到处是 data-e2e：取「出现次数 ≥2 且带数字或链接」的那个值，当作作品行
  function e2eRows() {
    if (!document || !document.querySelectorAll) return { rows: [], summary: [] }
    const all = Array.prototype.slice.call(document.querySelectorAll('[data-e2e]'))
    const counts = new Map()
    for (const node of all) {
      const value = String(node.getAttribute('data-e2e') || '')
      if (!value) continue
      counts.set(value, (counts.get(value) || 0) + 1)
    }
    const summary = Array.prototype.slice.call(all).slice(0, 300).reduce((acc, node) => {
      const value = String(node.getAttribute('data-e2e') || '')
      if (!value || acc.some((item) => item.value === value)) return acc
      acc.push({ value: value.slice(0, 40), count: counts.get(value) || 1 })
      return acc
    }, []).slice(0, 6)
    const ranked = Array.from(counts.entries())
      .filter(([value, count]) => count >= 2 && !/nav|menu|tab|header|footer|sidebar/i.test(value))
      .sort((a, b) => b[1] - a[1])
    for (const [value] of ranked) {
      const rows = all.filter((node) => String(node.getAttribute('data-e2e') || '') === value)
      if (rows.filter(hasEvidence).length >= Math.min(2, rows.length)) return { rows, summary }
    }
    return { rows: [], summary }
  }

  function collectGeneric(adapter) {
    const scanned = { rows: 0, source: 'rows' }
    const root = adapter.root ? pickFirst(adapter.root) : document
    let rows = []
    for (const selector of asList(adapter.rows)) {
      let candidates = []
      try {
        candidates = Array.prototype.slice.call((root || document).querySelectorAll(selector))
      } catch { candidates = [] }
      candidates = candidates.filter((row) => !isNavigationRow(row)).slice(0, 60)
      if (!candidates.length) continue
      const evidence = candidates.filter(hasEvidence).length
      // 至少一半像作品行才认；否则换下一条选择器（侧栏、工具栏就是这么漏进来的）
      if (evidence >= Math.max(2, Math.ceil(candidates.length * 0.5)) || (candidates.length === 1 && evidence === 1)) {
        rows = candidates
        break
      }
    }
    if (!rows.length) {
      const e2e = e2eRows()
      rows = e2e.rows.filter((row) => !isNavigationRow(row)).slice(0, 60)
      if (rows.length) scanned.source = 'data-e2e:' + String(rows[0].getAttribute('data-e2e') || '')
    }
    const posts = []
    for (const row of rows) {
      // rowsScanned 用来区分「页面上没有作品」和「选择器没命中」——诊断里要看得到
      scanned.rows += 1
      const post = postFromRow(row, adapter)
      if (!post.title && !post.url) continue
      if (!post.url && !post.plays) continue
      posts.push(post)
    }
    const fansHost = adapter.followersRoot ? pickFirst(adapter.followersRoot) : document
    const followers = fansHost ? fansFromText(fansHost.textContent) : null
    // 一行样本：标签名 + 前 200 字 + 这一行里的数字，诊断用
    let sample = null
    if (rows.length && posts.length === 0) {
      const row = rows[0]
      sample = {
        tag: String((row.tagName || '').toLowerCase() || '?'),
        className: String(row.className || '').slice(0, 60),
        text: String(row.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 200),
        numbers: leafNumbers(row).map((item) => item.value).slice(0, 8),
        anchors: Array.prototype.slice.call(row.querySelectorAll('a[href]') || []).map((a) => String(a.getAttribute('href') || '')).slice(0, 3),
      }
    }
    return {
      followers,
      posts,
      rowsScanned: scanned.rows,
      sample,
      // 页面结构线索：命中来源 + data-e2e 分布（只取值名与次数，不含内容）
      source: scanned.source,
      e2e: (function () {
        if (!document || !document.querySelectorAll) return []
        const all = Array.prototype.slice.call(document.querySelectorAll('[data-e2e]'))
        const counts = new Map()
        for (const node of all) {
          const value = String(node.getAttribute('data-e2e') || '')
          if (value) counts.set(value, (counts.get(value) || 0) + 1)
        }
        return Array.from(counts.entries()).sort((a, b) => b[1] - a[1]).slice(0, 6)
          .map(([value, count]) => ({ value: value.slice(0, 40), count }))
      })(),
    }
  }

  // ---------- 接口采集器（r365） ----------
  // 2026-12-02 实测：抖音「作品管理」页面上只有 作品/审核状态/体裁/发布日期，**没有播放点赞**；
  // 真正的逐条数字在它自己的 JSON 接口里（页面本来就调它）：
  //   https://creator.douyin.com/janus/douyin/creator/pc/work_list?status=0&count=20&max_cursor=0&scene=star_atlas
  // 返回 items[].metrics = { view_count, like_count, comment_count, share_count, favorite_count }，
  // 且 "aweme_id" 是精确的字符串 id（item_id 是数字，超过 2^53 会被 JS 抹掉，不能用）。
  //
  // 这条路径比解析 DOM 稳得多，平台改版也不会把数字读错；取不到就退回 DOM 解析。
  const API_BASE = {
    douyin: 'https://creator.douyin.com/janus/douyin/creator/pc/work_list?status=0&count=20&scene=star_atlas',
  }

  function uniqueAwemeIds(text) {
    const ids = []
    const pattern = /"aweme_id":"(\d+)"/g
    let match
    while ((match = pattern.exec(String(text || '')))) {
      if (ids[ids.length - 1] !== match[1]) ids.push(match[1])
    }
    return ids
  }

  function isoDay(epochSeconds) {
    const value = Number(epochSeconds)
    if (!Number.isFinite(value) || value <= 0) return ''
    const date = new Date(value * 1000)
    const y = date.getFullYear()
    const mo = String(date.getMonth() + 1).padStart(2, '0')
    const d = String(date.getDate()).padStart(2, '0')
    return y + '-' + mo + '-' + d
  }

  // 纯函数：喂接口原文（测试直接用它），产出 posts
  function douyinPostsFromPayload(text) {
    let json
    try { json = JSON.parse(text) } catch { return [] }
    const items = Array.isArray(json.items) ? json.items : []
    const ids = uniqueAwemeIds(text)
    const posts = []
    for (let index = 0; index < items.length; index += 1) {
      const item = items[index] || {}
      const metrics = item.metrics || {}
      const id = ids[index] || ''
      const title = String(item.description || '').split('\n')[0].replace(/\s+/g, ' ').trim().slice(0, 100)
      if (!id || !title) continue
      posts.push({
        url: 'https://www.douyin.com/video/' + id,
        title: title,
        publishedAt: isoDay(item.create_time),
        plays: parseCount(metrics.view_count),
        likes: parseCount(metrics.like_count),
        comments: parseCount(metrics.comment_count),
        shares: parseCount(metrics.share_count),
        collects: parseCount(metrics.favorite_count),
      })
    }
    return posts
  }

  async function collectDouyinByApi() {
    let cursor = 0
    let posts = []
    let pages = 0
    while (pages < 4) {
      const url = API_BASE.douyin + '&max_cursor=' + encodeURIComponent(String(cursor))
      const res = await fetch(url, { credentials: 'include' })
      if (!res.ok) throw new Error('接口返回 HTTP ' + res.status)
      const text = await res.text()
      const page = douyinPostsFromPayload(text)
      posts = posts.concat(page)
      let json = {}
      try { json = JSON.parse(text) } catch { break }
      pages += 1
      if (!json.has_more || !page.length) break
      cursor = json.max_cursor
    }
    return { posts, followers: null }
  }

  const API_COLLECTORS = { douyin: collectDouyinByApi }

  // ---------- 各平台的页子与选择器 ----------
  // 都是 heuristics：平台改版就会失效。失效时采集结果会是 posts: 0，
  // 弹窗里会明确说「这个页面没读到作品」，不会静默上报空数据。
  const ADAPTERS = [
    {
      key: 'douyin',
      label: '抖音',
      hosts: /creator\.douyin\.com/,
      listPattern: /\/creator-micro\/content\/manage/,
      pageHint: '抖音创作中心 → 作品管理',
      openUrl: 'https://creator.douyin.com/creator-micro/content/manage',
      root: '.content-container, .works-list, #work-list',
      rows: [
        'div[class*="video-item"]',
        'div[class*="works-item"]',
        'li[class*="item"]',
        'div[data-react-automation-id*="item"]',
        'tr',
      ],
      title: ['[class*="title"]', '.video-title', 'span[title]'],
      date: ['[class*="time"]', '[class*="date"]', 'span[class*="publish"]'],
      link: ['a[href*="/video/"]', 'a[href*="video"]', 'a'],
      followersRoot: '.fans-count, [class*="fans"], .header-fans',
    },
    {
      key: 'xiaohongshu',
      label: '小红书',
      hosts: /creator\.xiaohongshu\.com/,
      listPattern: /\/new\/note-manage|\/publish\/|\.com\/note/,
      pageHint: '小红书创作服务平台 → 笔记管理',
      openUrl: 'https://creator.xiaohongshu.com/publish/publish?source=official',
      root: '.note-list, .content, #app',
      rows: ['.note-item', 'div[class*="note"]', 'li[class*="item"]', 'tr'],
      title: ['.note-title', '[class*="title"]', 'a[href*="explore"]'],
      date: ['[class*="time"]', '[class*="date"]'],
      link: ['a[href*="/explore/"]', 'a[href*="note"]', 'a'],
      followersRoot: '[class*="fans"], .fans-count',
    },
    {
      key: 'bilibili',
      label: 'B站',
      hosts: /member\.bilibili\.com/,
      listPattern: /\/platform\/upload-manage|\/platform\/upload/,
      pageHint: 'B站创作中心 → 稿件管理',
      openUrl: 'https://member.bilibili.com/platform/upload-manager/article',
      root: '.content-body, .video-table',
      rows: ['tr[class*="row"]', '.video-card', 'tr', 'li[class*="item"]'],
      title: ['a[href*="/video/BV"]', '[class*="title"]'],
      date: ['[class*="time"]', '[class*="date"]', 'td'],
      link: ['a[href*="/video/BV"]', 'a[href*="video"]'],
      followersRoot: '[class*="fans"], .fan-count',
    },
    {
      key: 'kuaishou',
      label: '快手',
      hosts: /cp\.kuaishou\.com/,
      listPattern: /\/profile|\/article/,
      pageHint: '快手创作者服务平台 → 作品管理',
      openUrl: 'https://cp.kuaishou.com/profile',
      root: '.work-list, .content, #app',
      rows: ['div[class*="work"]', 'div[class*="item"]', 'li[class*="item"]', 'tr'],
      title: ['[class*="title"]', '[class*="caption"]'],
      date: ['[class*="time"]', '[class*="date"]'],
      link: ['a[href*="/short-video/"]', 'a[href*="/photo/"]', 'a'],
      followersRoot: '[class*="fans"], .fans-count',
    },
    {
      key: 'shipinhao',
      label: '视频号',
      hosts: /channels\.weixin\.qq\.com/,
      listPattern: /\/platform\/post\/list|\/platform\/post/,
      pageHint: '视频号助手 → 内容管理',
      openUrl: 'https://channels.weixin.qq.com/platform/post/list',
      root: '.post-list, .content, #app',
      rows: ['.post-item', 'div[class*="post"]', 'li[class*="item"]', 'tr'],
      title: ['[class*="title"]', '[class*="desc"]'],
      date: ['[class*="time"]', '[class*="date"]'],
      link: ['a[href*="sph"]', 'a[href*="finder"]', 'a'],
      followersRoot: '[class*="fans"], .fans-count',
    },
    {
      key: 'youtube',
      label: 'YouTube',
      hosts: /studio\.youtube\.com/,
      listPattern: /\/channel\/.+\/|\/videos/,
      pageHint: 'YouTube Studio → 内容',
      openUrl: 'https://studio.youtube.com/channel/UC/videos',
      root: '#contents, ytd-grid-video-renderer',
      rows: ['ytcp-video-row', 'ytd-video-renderer', 'tr'],
      title: ['#video-title', 'a#video-title', '[id*="title"]'],
      date: ['[class*="date"]', '[id*="date"]', 'span'],
      link: ['a[href*="watch?v="]', 'a'],
      followersRoot: '#subscriber-count, .subscriber-count',
    },
    {
      key: 'x',
      label: 'X',
      hosts: /(x\.com|twitter\.com)/,
      listPattern: /\.com\/(home|.*\/media|.*\/with_replies)/,
      pageHint: 'X → 创作者数据（本页只读到可见的推文数字）',
      openUrl: 'https://x.com/home',
      root: 'main, section',
      rows: ['article[data-testid="tweet"]', 'article'],
      title: ['div[data-testid="tweetText"]', '[lang]'],
      date: ['time'],
      link: ['a[href*="/status/"]', 'a[href*="/status/"] time'],
      followersRoot: 'a[href$="/followers"]',
    },
  ]

  // 只按「当前页面域名」认平台：用户在下拉里选错平台时，宁可报 UNSUPPORTED_HOST，
  // 也不要把一个页面的数字记到另一个平台上（那是最难查的脏数据）。
  function adapterForHost(hostname) {
    const host = String(hostname || '')
    return ADAPTERS.find((item) => item.hosts.test(host)) || null
  }

  async function collect(_requestedKey) {
    const adapter = adapterForHost(location.hostname)
    if (!adapter) {
      return { ok: false, reason: 'UNSUPPORTED_HOST', host: location.hostname, posts: [] }
    }
    // 不在作品列表页（比如停在了「通知」页）：直接说清楚，别硬读成「0 条作品」
    if (adapter.listPattern && !adapter.listPattern.test(location.pathname)) {
      return {
        ok: false,
        reason: 'WRONG_PAGE',
        platform: adapter.key,
        label: adapter.label,
        host: location.hostname,
        pageUrl: location.href,
        pageHint: adapter.pageHint,
        openUrl: adapter.openUrl,
        posts: [],
        diagnostics: { rows: 0, expected: adapter.openUrl },
      }
    }
    let apiError = ''
    // 先走平台自己的 JSON 接口（最稳）：抖音的作品列表与逐条数字都在这儿
    const apiCollector = API_COLLECTORS[adapter.key]
    if (apiCollector) {
      try {
        const viaApi = await apiCollector()
        if (viaApi && viaApi.posts && viaApi.posts.length) {
          return {
            ok: true,
            platform: adapter.key,
            label: adapter.label,
            host: location.hostname,
            pageUrl: location.href,
            pageHint: adapter.pageHint,
            openUrl: adapter.openUrl,
            followers: viaApi.followers ?? null,
            posts: viaApi.posts,
            diagnostics: {
              mode: 'api',
              rows: viaApi.posts.length,
              kept: viaApi.posts.length,
              dropped: 0,
              followers: viaApi.followers ?? null,
              source: 'work_list',
            },
            finishedAt: Date.now(),
          }
        }
      } catch (error) {
        // 接口挂了就退回 DOM，不把整次采集判死
        apiError = String((error && error.message) || error)
      }
    }
    const result = collectGeneric(adapter)
    let mode = 'rows'
    if (!result.posts.length) {
      const loose = collectLoose(adapter)
      if (loose.length) {
        result.posts = loose
        result.rowsScanned = loose.length
        mode = 'loose'
      }
    }
    // 粉丝再兜一次：适配器的选择器没命中时，从整页文字里找「粉丝 N」
    let followers = result.followers
    if (followers === null && document && document.body) followers = fansFromText(document.body.textContent || '')
    return {
      ok: true,
      platform: adapter.key,
      label: adapter.label,
      host: location.hostname,
      pageUrl: location.href,
      pageHint: adapter.pageHint,
      openUrl: adapter.openUrl,
      ...result,
      followers,
      // 诊断信息：走的是哪条路径、读到几行、留了几条；样本给「第一行长什么样」，
      // 解析失败时靠它定位（只带一行、只留 200 字，不含任何账号信息）
      diagnostics: {
        mode,
        rows: Number(result.rowsScanned || 0),
        kept: result.posts.length,
        dropped: Math.max(0, Number(result.rowsScanned || 0) - result.posts.length),
        followers,
        sample: result.sample || null,
        source: result.source || null,
        apiError: apiError || null,
        e2e: result.e2e || [],
      },
      finishedAt: Date.now(),
    }
  }

  self.VQFinders = { collect, parseCount, metricsFromText, fansFromText, adapterForHost, ADAPTERS, collectGeneric, postFromRow, douyinPostsFromPayload, uniqueAwemeIds }

  // content script 被 message 唤醒时执行一次采集，把结果回给 background / popup
  if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.onMessage) {
    chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
      if (!message || message.type !== 'VQ_COLLECT') return undefined
      collect(message.platform)
        .then((result) => sendResponse(result))
        .catch((error) => sendResponse({ ok: false, reason: 'COLLECT_ERROR', error: String((error && error.message) || error), posts: [] }))
      return true
    })
  }
})()
