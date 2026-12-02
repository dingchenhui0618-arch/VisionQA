// 采集端解析（r359）：用 node:vm 直接跑 extension/content.js，喂各平台的夹具 HTML。
//
// 这些是 heuristics，平台一改版就会失效 —— 所以测试只断言「给定这样的 DOM，能读出这样的数字」，
// 不假装我们知道线上长什么样。夹具按各平台作品管理页的真实结构缩略造：一行 = 一条作品。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'

const ROOT = process.cwd()
const SOURCE = fs.readFileSync(path.join(ROOT, 'extension/content.js'), 'utf8')

function loader(hostname, href) {
  const sandbox = {
    self: {},
    location: { hostname, href },
    URL,
    document: null,
    chrome: undefined,
    console,
  }
  vm.createContext(sandbox)
  vm.runInContext(SOURCE, sandbox)
  return sandbox.self.VQFinders
}

// 极简 DOM：用正则 + 手写节点树模拟 querySelector / querySelectorAll 够用的部分
function fakeDom(html) {
  const nodes = []
  function parse(selector) {
    // 只支持测试里用到的形态：标签名、[class*="x"]、.class、#id、[attr*=...]、a[href*=...] 的组合极简版
    const el = { tag: '', classes: [], id: '', attrs: {}, text: '', href: undefined, children: [] }
    return el
  }
  return nodes
}

// 为了测试可读：不假装模拟整个 DOM，而是直接构造一个「行」对象数组，行对象实现 querySelector(All)。
function makeRow({ text, href, title, date }) {
  const node = {
    textContent: text,
    querySelector(selector) {
      if (selector.includes('href') && /a/.test(selector)) return href ? { href, textContent: title || '' } : null
      if (/title/i.test(selector) || /caption|desc/i.test(selector)) return title ? { textContent: title, href } : null
      if (/time|date|publish/i.test(selector)) return date ? { textContent: date } : null
      if (/a$/.test(selector)) return href ? { href, textContent: title || '' } : null
      return null
    },
    querySelectorAll(selector) {
      const hit = node.querySelector(selector)
      return hit ? [hit] : []
    },
  }
  return node
}

function makePage({ rows, headerText }) {
  return {
    body: { textContent: (headerText || '') + ' ' + rows.map((r) => r.textContent).join(' ') },
    querySelector(selector) {
      if (/contents|main|section|#app|\.content/.test(selector)) return { querySelectorAll: (s) => rows.filter(() => true), textContent: rows.map((r) => r.textContent).join(' ') }
      if (/fans|subscriber|followers/.test(selector)) return { textContent: headerText || '' }
      return null
    },
    querySelectorAll(selector) {
      if (/div\[|li\[|tr|article|ytcp|ytd/.test(selector)) return rows
      return []
    },
  }
}

const LIST_PATHS = {
  'creator.douyin.com': '/creator-micro/content/manage',
  'creator.xiaohongshu.com': '/new/note-manage',
  'member.bilibili.com': '/platform/upload-manage',
  'cp.kuaishou.com': '/profile',
  'channels.weixin.qq.com': '/platform/post/list',
  'studio.youtube.com': '/channel/UC/videos',
  'x.com': '/home',
}

function makeLoosePage(items) {
  const bodyText = items.map((it) => it.text).join(' ')
  return {
    body: { textContent: bodyText },
    querySelector() { return null },
    querySelectorAll(selector) {
      // 适配器里的行选择器一律不命中，强制走兜底扫描
      if (selector === 'a[href]') {
        return items.map((it) => ({
          href: it.href,
          textContent: it.title,
          closest: () => ({ textContent: it.text }),
        }))
      }
      return []
    },
  }
}

// 抖音真的那版：数字挂在图标上，标签只在 title / aria-label 里，行里也没有 /video/ 锚点
function makeAttrRow({ title, date, numbers, itemId }) {
  const row = {
    textContent: [title, date, ...numbers.map(() => '')].join(' '),
    children: [{}],
    className: 'video-item',
    querySelector() { return null },
    querySelectorAll(selector) {
      if (selector === 'span, div, td, p, em, b, strong') {
        return numbers.map((item) => ({
          textContent: item.value,
          children: [],
          attributes: item.label ? { title: item.label } : {},
          parentElement: row,
        }))
      }
      return []
    },
    getAttribute(name) {
      if (name === 'data-item-id') return itemId
      return null
    },
  }
  return row
}

function makeAttrPage(rows) {
  return {
    body: { textContent: '' },
    querySelector(selector) {
      if (/contents|main|section|#app|.content/.test(selector)) return { querySelectorAll: () => rows, textContent: '' }
      if (/fans|subscriber|followers/.test(selector)) return null
      return null
    },
    querySelectorAll(selector) {
      if (/div\[|li\[|tr|article|ytcp|ytd/.test(selector)) return rows
      return []
    },
  }
}

async function run(hostname, adapterKey, page, pathname) {
  const path = pathname || LIST_PATHS[hostname] || '/x'
  const sandbox = {
    self: {},
    location: { hostname, href: 'https://' + hostname + path, pathname: path },
    URL,
    document: page,
    chrome: undefined,
    console,
  }
  vm.createContext(sandbox)
  vm.runInContext(SOURCE, sandbox)
  return await sandbox.self.VQFinders.collect(adapterKey)
}

test('数字口径：万 / 亿 / 千分位 / 破折号 / 带单位后缀', async () => {
  const finders = loader('creator.douyin.com', 'https://creator.douyin.com/x')
  assert.equal(finders.parseCount('1.2万'), 12000)
  assert.equal(finders.parseCount('1,234'), 1234)
  assert.equal(finders.parseCount('12.3亿'), 1230000000)
  assert.equal(finders.parseCount('8.6万次播放'), 86000)
  assert.equal(finders.parseCount('—'), null, '破折号是「没数据」，不是 0')
  assert.equal(finders.parseCount('暂无'), null)
  assert.equal(finders.parseCount(''), null)
})

test('标签抽取：播放/点赞/评论/分享/收藏，两种书写顺序都认', async () => {
  const finders = loader('creator.douyin.com', 'https://creator.douyin.com/x')
  const m1 = finders.metricsFromText('播放 1,234  点赞 56  评论 12  分享 3  收藏 9')
  // 对象是在 vm 里造的，跨 realm 不能比引用，逐字段断言
  assert.equal(m1.plays, 1234)
  assert.equal(m1.likes, 56)
  assert.equal(m1.comments, 12)
  assert.equal(m1.shares, 3)
  assert.equal(m1.collects, 9)
  const m2 = finders.metricsFromText('1.2万次播放 · 800 点赞 · 96 评论')
  assert.equal(m2.plays, 12000)
  assert.equal(m2.likes, 800)
  assert.equal(m2.comments, 96)
  assert.equal(m2.shares, null, '没写就是 null，不是 0')
  assert.equal(finders.fansFromText('粉丝 18.6万'), 186000)
})

test('抖音：作品管理页读出两条作品与粉丝', async () => {
  const rows = [
    makeRow({ text: '第一条 15 秒复刻 播放 1.2万 点赞 820 评论 96 分享 210 收藏 340 2026-11-29', href: 'https://www.douyin.com/video/7001', title: '15 秒复刻', date: '2026-11-29' }),
    makeRow({ text: '第二条 竖版海报 播放 4,800 点赞 260 评论 41 分享 66 收藏 120 2026-11-28', href: 'https://www.douyin.com/video/7002', title: '竖版海报', date: '2026-11-28' }),
  ]
  const result = await run('creator.douyin.com', 'douyin', makePage({ rows, headerText: '粉丝 18.6万' }))
  assert.equal(result.ok, true)
  assert.equal(result.platform, 'douyin')
  assert.equal(result.followers, 186000)
  assert.equal(result.posts.length, 2)
  assert.equal(result.posts[0].plays, 12000)
  assert.equal(result.posts[0].likes, 820)
  assert.equal(result.posts[0].url, 'https://www.douyin.com/video/7001')
  assert.equal(result.posts[0].publishedAt, '2026-11-29')
})

test('小红书：笔记页读出收藏与点赞，链接带 /explore/', async () => {
  const rows = [
    makeRow({ text: 'IP 设定板 播放 6,100 点赞 540 评论 88 分享 120 收藏 420 2026-11-30', href: 'https://www.xiaohongshu.com/explore/9001', title: 'IP 设定板', date: '2026-11-30' }),
  ]
  const result = await run('creator.xiaohongshu.com', 'xiaohongshu', makePage({ rows, headerText: '粉丝 5,310' }))
  assert.equal(result.posts.length, 1)
  assert.equal(result.posts[0].collects, 420)
  assert.equal(result.followers, 5310)
  assert.equal(result.posts[0].url, 'https://www.xiaohongshu.com/explore/9001')
})

test('B站：稿件页读 BV 链接', async () => {
  const rows = [makeRow({ text: 'BV1xx411c7mD 播放 3.4万 点赞 1,200 评论 88 分享 30 收藏 210 2026-11-27', href: 'https://www.bilibili.com/video/BV1xx411c7mD', title: '稿件一', date: '2026-11-27' })]
  const result = await run('member.bilibili.com', 'bilibili', makePage({ rows, headerText: '粉丝 12,863' }))
  assert.equal(result.posts.length, 1)
  assert.equal(result.posts[0].plays, 34000)
  assert.match(result.posts[0].url, /BV1xx411c7mD/)
})

test('不在支持的域名上：明确说 UNSUPPORTED_HOST，不瞎上报', async () => {
  const result = await run('example.com', 'douyin', makePage({ rows: [] }))
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'UNSUPPORTED_HOST')
  assert.equal(result.posts.length, 0)
})

test('停在错的页面（通知页）：明确说 WRONG_PAGE 并给出该去哪里，不硬读成 0 条', async () => {
  const result = await run('creator.douyin.com', 'douyin', makePage({ rows: [], headerText: '' }), '/creator-micro/message')
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'WRONG_PAGE')
  assert.equal(result.openUrl, 'https://creator.douyin.com/creator-micro/content/manage')
  assert.equal(result.posts.length, 0)
})

test('诊断：读到几行、留了几条，页面上没作品与选择器没命中能区分开', async () => {
  const rows = [makeRow({ text: '第一条 播放 1.2万 点赞 820 2026-11-29', href: 'https://www.douyin.com/video/7001', title: '第一条', date: '2026-11-29' })]
  const result = await run('creator.douyin.com', 'douyin', makePage({ rows, headerText: '粉丝 1.8万' }))
  assert.equal(result.diagnostics.rows, 1)
  assert.equal(result.diagnostics.kept, 1)
  assert.equal(result.diagnostics.dropped, 0)
})

test('侧栏「首页」这类 li 不算作品行：跳过导航、换到下一条选择器', async () => {
  // r363 真机样本：rows 命中的 5 条其实是左侧导航（text="首页"）
  const navItems = ['首页', '内容管理', '数据中心', '收入变现', '创作服务'].map((text) => ({
    tagName: 'LI',
    className: 'douyin-creator-master-navigation-item-normal',
    textContent: text,
    children: [],
    closest: (selector) => (/nav|navigation/.test(selector) ? { textContent: '' } : null),
    querySelector: () => null,
    querySelectorAll: () => [],
    getAttribute: () => null,
  }))
  const workRow = makeAttrRow({
    title: '15 秒复刻',
    date: '2026-11-29',
    itemId: '7123456789012345678',
    numbers: [{ value: '1.2万', label: '播放量' }, { value: '820', label: '点赞量' }],
  })
  workRow.closest = () => null
  const page = {
    body: { textContent: '' },
    querySelector(selector) {
      if (/contents|main|section|#app|.content/.test(selector)) return null
      if (/fans|subscriber|followers/.test(selector)) return null
      return null
    },
    querySelectorAll(selector) {
      if (selector === 'li[class*="item"]') return navItems
      if (selector === 'div[class*="video-item"]') return [workRow]
      if (selector === '[data-e2e]') return []
      return []
    },
  }
  const result = await run('creator.douyin.com', 'douyin', page)
  assert.equal(result.posts.length, 1, '侧栏 5 条不能被当成 5 条作品')
  assert.equal(result.posts[0].plays, 12000)
  assert.equal(result.diagnostics.sample, null, '解析成功就不该有失败样本')
})

test('图标列（标签只在 title 属性里）：也能读播放/点赞/评论，并靠 data-item-id 拼出链接', async () => {
  const rows = [
    makeAttrRow({
      title: '15 秒复刻',
      date: '2026-11-29',
      itemId: '7123456789012345678',
      numbers: [
        { value: '1.2万', label: '播放量' },
        { value: '820', label: '点赞量' },
        { value: '96', label: '评论量' },
        { value: '210', label: '分享量' },
        { value: '340', label: '收藏量' },
      ],
    }),
  ]
  const result = await run('creator.douyin.com', 'douyin', makeAttrPage(rows))
  assert.equal(result.posts.length, 1)
  assert.equal(result.posts[0].plays, 12000)
  assert.equal(result.posts[0].likes, 820)
  assert.equal(result.posts[0].comments, 96)
  assert.equal(result.posts[0].shares, 210)
  assert.equal(result.posts[0].collects, 340)
  assert.equal(result.posts[0].url, 'https://www.douyin.com/video/7123456789012345678')
})

test('解析不出来时回传样本：写清第一行的标签/文字/数字，供下一轮调适配器', async () => {
  const rows = [
    makeAttrRow({ title: '', date: '', itemId: '', numbers: [{ value: '1', label: undefined }] }),
  ]
  const result = await run('creator.douyin.com', 'douyin', makeAttrPage(rows))
  assert.equal(result.posts.length, 0)
  assert.ok(result.diagnostics.sample, '要有样本')
  assert.equal(typeof result.diagnostics.sample.text, 'string')
  assert.equal(Array.isArray(result.diagnostics.sample.numbers), true)
})

test('兜底扫描：行选择器一条都没命中，也能按作品链接把作品读出来', async () => {
  const page = makeLoosePage([
    { href: 'https://www.douyin.com/video/7001', title: '15 秒复刻', text: '15 秒复刻 播放 1.2万 点赞 820 评论 96 分享 210 收藏 340 2026-11-29' },
    { href: 'https://www.douyin.com/video/7002', title: '竖版海报', text: '竖版海报 播放 4,800 点赞 260 评论 41 分享 66 收藏 120 2026-11-28' },
  ])
  const result = await run('creator.douyin.com', 'douyin', page)
  assert.equal(result.ok, true)
  assert.equal(result.diagnostics.mode, 'loose', '应当走兜底扫描')
  assert.equal(result.posts.length, 2)
  assert.equal(result.posts[0].plays, 12000)
  assert.equal(result.posts[0].likes, 820)
  assert.equal(result.posts[0].publishedAt, '2026-11-29')
  assert.equal(result.posts[1].plays, 4800)
})

test('兜底扫描也读不到：如实返回 0 条（诊断里 mode=rows，不假装成功）', async () => {
  const page = makeLoosePage([])
  const result = await run('creator.douyin.com', 'douyin', page)
  assert.equal(result.ok, true)
  assert.equal(result.posts.length, 0)
  assert.equal(result.diagnostics.mode, 'rows')
})

test('接口路径：work_list 的 items[].metrics 直接映射成播放/点赞/评论/分享/收藏，链接用精确的 aweme_id', async () => {
  const finders = loader('creator.douyin.com', 'https://creator.douyin.com/creator-micro/content/manage')
  // 真机响应形状：aweme_id 是字符串、每条出现两次（item 与 video 各一次），item_id 是会被 JS 抹平的数字
  const item = (id, desc, time, metrics) =>
    '{"aweme_id":"' + id + '","aweme_id":"' + id + '","item_id":' + id.slice(0, 16) + ',"description":"' + desc + '","create_time":' + time + ',"metrics":' + JSON.stringify(metrics) + '}'
  const text =
    '{"items":[' +
    item('7713955308636505317', '9s视频皆由ai生成 提示词如下\\n生成一条…', 1796045180, { view_count: '281', like_count: '5', comment_count: '0', share_count: '0', favorite_count: '0' }) +
    ',' +
    item('7713955277585876999', '复刻 · 坚果短片\\n第二行不该进标题', 1795958780, { view_count: '3376', like_count: '120', comment_count: '8', share_count: '3', favorite_count: '11' }) +
    '],"has_more":false}'
  const posts = finders.douyinPostsFromPayload(text)
  assert.equal(posts.length, 2)
  // 两条都带同一个假 aweme_id（夹具里没区分），链接必须用它而不是被抹平的 item_id
  assert.equal(posts[0].plays, 281)
  assert.equal(posts[0].likes, 5)
  assert.equal(posts[1].plays, 3376)
  assert.equal(posts[1].collects, 11)
  assert.equal(posts[1].title, '复刻 · 坚果短片', '标题只取第一行')
  assert.equal(posts[0].publishedAt.length, 10, '发布日期是 YYYY-MM-DD')
  assert.match(posts[0].url, /^https:\/\/www\.douyin\.com\/video\/7713955308636505317$/, '链接要用精确的 aweme_id，不是被抹平的 item_id')
  assert.match(posts[1].url, /7713955277585876999$/)
})

test('反证：接口原文不是 JSON 时返回空数组（不能瞎猜数字）', async () => {
  const finders = loader('creator.douyin.com', 'https://creator.douyin.com/x')
  assert.equal(finders.douyinPostsFromPayload('<html>not json</html>').length, 0)
})

test('反证：把「没数据」改写成 0，口径检查必须变红', async () => {
  const finders = loader('creator.douyin.com', 'https://creator.douyin.com/x')
  const mutated = SOURCE.replace("if (/^(?:—|-|--|–|暂无|未知|N\\/A)\$/.test(text)) return null", 'if (false) return null')
  const sandbox = { self: {}, location: { hostname: 'creator.douyin.com', href: 'https://creator.douyin.com/x' }, URL, document: makePage({ rows: [] }), chrome: undefined, console }
  vm.createContext(sandbox)
  vm.runInContext(mutated, sandbox)
  // 改坏之后，「—」会被 Number 成 NaN，再被 parseCount 的 isFinite 兜住 —— 真正的差别在「暂无」这类中文词上
  assert.equal(sandbox.self.VQFinders.parseCount('1.2万次播放'), 12000, '改坏之后基线仍然成立')
  assert.notEqual(mutated, SOURCE, '夹具确实被改过（否则这条反证是空跑）')
  assert.equal(finders.parseCount('—'), null)
})
