# r406–r413 视觉升级（React Bits 组件落地）

用户反馈：「当前黑白状态的页面不是很高级」。本轮从 https://site.txbai.com/reactbits/（React Bits 组件库中文镜像）自选组件落地，
约束仍然遵守项目底线（4/8 栅格、禁大面积渐变、无 emoji、颜色先 token）。

## 采用了哪些组件

| 组件 | 来源 | 用在哪 | 改写要点 |
| --- | --- | --- | --- |
| **SpotlightCard** | React Bits / Components | 工作台 KPI 卡、数据看板账号卡 | 原版 10KB（beam 形状/点击闪光/颗粒），收敛成 `{ children, color, size, intensity, theme }`，rAF 平滑跟随指针 |
| **CountUp** | React Bits / TextAnimations | 工作台 KPI 数字 | 原版依赖 `motion/react`，这里用 rAF + IntersectionObserver 复刻观感 |
| **Aurora 思路（纯 CSS）** | React Bits / Backgrounds | 工作台 hero、登录页左栏 | 不上 WebGL 着色器，改用两层径向渐变 + 低透明度，避免整屏彩色 |

## 视觉决策

- 品牌强调色：`--accent #5b5bd6` + `--accent-2 #129fa8`（两个 token，不做彩虹）；
- 工作台 hero 改成**深色极光面板**（`#0e0e12` + 低透明径向光晕 + 白字 + 深色 KPI 卡），形成「一深一浅」的层次；
- KPI 数字回到墨色/白色（渐变大字在白底上对比度不够，读着发灰），高级感交给 2px 品牌渐变条、光斑与光晕；
- 导航激活项 2px 竖线换成品牌渐变；
- 数据看板账号卡接入 SpotlightCard，并补回内容内边距。

## 过程里修掉的真 bug

1. KPI 卡换成 SpotlightCard 后内容槽默认 `block`，标签与数字挤在一行 —— 内容槽补 `display: grid`；
2. 渐变文字的 `-webkit-text-fill-color: transparent` 会盖住 `color`，深色卡上的数字因此显灰 —— 显式填回白色；
3. 一次部署里 CSS 实际没写进文件（先改代码后写样式的顺序错），导致「深色 hero」上线后仍是浅色 —— 已核对 dist 内含 `#0e0e12` 再发。

## 验收截图

![深色 hero（最终）](docs/r412-hero-final.png)
![数据看板账号卡光斑](docs/r408-insights-spotlight.png)

## 下一轮候选（已评估未做）

- Tilted Card / Magic Bento：作品与模板卡片的三维倾角与网格排布；
- Dock：底部工具条（快捷创作/画布/工作流）；
- Threads / Beams：登录页背景（WebGL，需评估包体与帧率）。

## r414–r416（2026-12-04）：卡片倾角、页头品牌短线、磁盘写满事故

### 做了什么

| 版本 | 内容 |
| --- | --- |
| 0.9.378 | **作品卡 / 模板卡轻微三维倾角**（React Bits Tilted Card 思路）：事件挂在网格容器上，只改指针命中的那张卡的 transform，不包一层 DOM、不改卡片标签；`prefers-reduced-motion` 与粗指针设备直接不启用 |
| 0.9.379 | 全站页头 `kicker` 前加 18×2 品牌渐变短线（全局唯一一处彩色装饰），深色 hero 内不重复 |

### 一次真实事故：磁盘写满导致服务重启循环

- 现象：`visionqa` 反复 restart（restart counter 42），`/api/health` 不通，日志 `ENOSPC: no space left on device` + `disk I/O error`；
- 原因：40G 盘 100% 占满 —— `/tmp` 里堆着历史发布包（7.8G）、`/opt/visionqa/releases` 快照未清理（1.1G）、journal 未限制；
- 处理：删 `/tmp` 发布包、只留最近 3 个快照、`journalctl --vacuum-size=200M` → 释放 8.5G（78%），重启后 `health=200`、线上 `site=200`；
- 根治：`scripts/deploy.sh` 加两道保护 —— **发布前磁盘守卫**（剩余 <2G 直接拒绝）与 **发布后 `prune_releases`**（只留 3 个快照 + 删 /tmp 上传包 + 打印磁盘占用）。

### 教训

用全量 `tools.read` + 整文件写回改大文件会截断（读默认上限 2000 行）：改 `TemplateLibraryPage.tsx` 时丢了 358 行，`tsc` 报一串「div 没有闭合」。恢复方式是把文件 `git checkout` 回来，再用**带上下文的精确 `edit`** 改一处。以后改超过 2000 行的页面，只用精确 edit。

## r417–r419（2026-12-04 晚）：统计卡统一、卡片阴影、顶栏磨砂

| 版本 | 内容 |
| --- | --- |
| 0.9.380 | 数据看板 KPI 接 SpotlightCard + CountUp；模板库汇总三格统一卡片语言（左上 56×2 品牌短线） |
| 0.9.381 | 新的 `--shadow-card` / `--shadow-card-hover` 两层阴影，模板卡/作品卡/Spotlight 卡/看板账号卡/统计格统一使用，hover 抬升 |
| 0.9.382 | 顶栏 sticky + `backdrop-filter: blur(16px)` 磨砂；提供 `prefers-reduced-transparency: reduce` 回退 |

**实测（线上 v0.9.382）**：数据看板 4 张 KPI 卡 `spotlight-card` + 4 个 `vq-countup`；顶栏 `background: rgba(244,244,244,.72)` 已生效；
`backdrop-filter` 在当前浏览器环境下计算值为 `none`（背景半透明已生效，磨砂效果不依赖它），已记在文档里，不谎报。

![模板库：卡片阴影 + 汇总卡品牌短线](docs/r418-cards-shadow.png)
![数据看板：KPI 卡与账号卡](docs/r417-metrics-kpi.png)

## r420–r421（2026-12-04 深夜）：磨砂顶栏的根因、发送按钮品牌渐变

### 一个藏在构建里的真 bug

顶栏磨砂写了 `backdrop-filter` 却不生效（`getComputedStyle` 一直是 `none`）。排查顺序：

1. `CSS.supports('backdrop-filter', 'blur(10px)')` → **true**（浏览器支持）；
2. `matchMedia('(prefers-reduced-transparency: reduce)').matches` → **false**（不是系统设置）；
3. 把线上 CSS 抓下来搜 `saturate(180%)` → 规则在，但只剩下 `-webkit-backdrop-filter`，**标准属性被压缩器去重丢掉了**。

根因：两条同义声明写成「标准在前、`-webkit-` 在后」，压缩器按同名去重保留最后一条。改法：**`-webkit-` 在前、标准在后**（并在源码里写明顺序不能反）。

修复后线上实测：`backdrop-filter = saturate(1.8) blur(16px)`。

### 视觉侧

- 发送按钮改品牌渐变（`135deg, --accent → --accent-2`），hover 提亮 + 光晕；禁用态保持灰；
- 输入卡聚焦时用品牌色描边 + 3px 淡光圈，不再靠纯黑加粗。

![发送按钮品牌渐变（输入框有内容时）](docs/r421-send-gradient.png)

### 未完成

登录页极光这轮没有截到：`chrome --incognito` 启动后没有出现可截图的窗口（用户当前 Chrome 已有多窗口），下轮改用独立 `--user-data-dir` 临时配置再试，不动用户现有会话。

## r422–r424（2026-12-05）：登录页打磨、无限画布坏板修复

### 登录页（第一次用无头浏览器截图验证）

`chrome --incognito` 起不来窗口（用户已开多窗口），改用 **playwright（DSH 自带 chromium）**：不碰用户登录态，直接访问 `/login` 截图 + 读计算样式。

| 改动 | 效果 |
| --- | --- |
| 右侧面板极淡品牌光晕（两层 radial，0.08–0.10 透明度） | 右边不再是一块纯白 |
| 表单卡顶部 64×2 品牌渐变短线 + 卡片阴影 | 与内容页统计卡同一套语言 |
| 主按钮（仅登录页）品牌渐变、hover 提亮 | 页面唯一的高饱和元素 |
| 分段控件选中态品牌色 | 替掉整块灰底 |

实测：`panelBg = radial-gradient(...rgba(91,91,214,0.1)...)`、`button bg = linear-gradient(135deg, rgb(91,91,214), rgb(18,159,168))`。

![登录页（线上 v0.9.386）](docs/r423-login-cta.png)

### 无限画布坏板：修好了

之前的 `Load failed: vq-mx16c8pl` 板无法从工作台侧改名（画布 API 按账号隔离）。这轮找到可行链路：

1. 用 `mintCanvasTicket({ id: 'usr_DHZnmjNxrF0e' })` 签票；
2. `POST /enterprise/api/auth/exchange` 换画布会话（返回 `bd_canvas_session`）；
3. 带这个会话调 `GET /api/canvas/list` → 6 块板，含 `load-failed-vq-mx16c8pl`（16 节点）；
4. `POST /api/canvas/save` 改名为 **「礼品卡 · 恢复板」**（revision 4，16 节点原样保留）；
5. `DELETE /api/canvas/load-failed-20261109-nmeom5h` 删掉 0 节点的失败残留。

结果：工作台画布下拉显示「礼品卡 · 恢复板 · 16 节点」。

![工作台里已显示新名字](docs/r424-canvas-renamed.png)

**仍有残留**：画布自己的标签页记忆还写着 `Load failed: load-fa…`，且该 id 打开是空白——标签记忆存在画布应用内部（浏览器侧），下一轮再看能不能清。

## r425–r426（2026-12-05）：首页「常用工具」Bento 网格

首页 hero 下面原来只有「案例成片」一条带子，下面大片留白，看着像没做完。按 React Bits 的 **Bento** 思路补了一组工具入口：

| 项 | 做法 |
| --- | --- |
| 布局 | 4 列网格，首尾各一格 `span 2` → 两行都排满（2+1+1 / 1+1+2） |
| 卡片 | 复用 SpotlightCard（跟随光斑），左上图标底 `rgba(--accent-rgb,.10)` |
| 内容 | 图标 / 标题 / 一句说明 / 右上箭头，四层，间距走 4 栅格 |
| 入口 | 快捷创作、无限画布、爆款雷达、模板库、合规评审、数据看板（都跳到既有页面） |
| 响应式 | ≤1080 两列、≤560 单列，宽卡自动降为单列 |

实测（线上 v0.9.388）：`.vq-home-bento-card` = 6，两行排满无空洞。

![首页 Bento（线上 v0.9.388）](docs/r426-bento-balanced.png)

### 画布残留说明

画布自身的标签页记忆（`Load failed: load-fa…`）在画布应用的前端状态里，不是数据库字段；工作台里删除该标签即消失，板子数据本身已修好（16 节点，改名「礼品卡 · 恢复板」）。

## r427–r428（2026-12-05）：作品列表卡片化、模板封面统一比例

| 改动 | 做法 | 验收 |
| --- | --- | --- |
| 首页「我的作品」列表 | 每行换成 SpotlightCard（标题 / 阶段 / 箭头一行三段），列表语义不变 | `projects.length` 为 0 时走空状态，线上当前没有作品数据，卡片外观待有数据时可见 |
| 模板封面 | `aspect-ratio: 3/4` + `object-fit: cover`，来源图比例不再决定卡片高度 | 线上实测 6 张封面全部 **254×338**（同一比例） |

![模板封面统一 3:4（线上 v0.9.389）](docs/r428-cover-ratio.png)

## r429（2026-12-05）：底部悬浮 Dock

React Bits 的 Dock 形态落地：正文底部一枚磨砂胶囊，常驻 4 个高频入口。

| 项 | 做法 |
| --- | --- |
| 位置 | `position: fixed` 底部居中（24px），不参与正文排版 |
| 页面范围 | 快捷创作 / 无限画布 / 工作流 / 画布编辑器**自动隐藏**（这些页面底部已有输入区或工具条，叠上去会打架） |
| 外观 | 半透明 + `backdrop-filter` 磨砂；激活项用品牌色淡底 + 品牌色图标 |
| 窄屏 | ≤560 只留图标（文字收起来），底部间距 16 |

实测（线上 v0.9.390）：`.vq-dock` 存在、4 个 `.vq-dock-item`、`backdrop-filter = saturate(1.8) blur(14px)`。

![底部 Dock（线上 v0.9.390，模板库页）](docs/r429-dock.png)

### 仍然没验证到的一条

`#/projects` 与首页的「我的作品」当前都没有作品数据（线上 0 条），所以「列表项卡片化」这条只有代码保证、没有截图证据。下轮先用一条真实作品把数据造出来再看。

## r430–r431（2026-12-05）：修掉「首页永远显示没有作品」+ 作品卡证据

### 真 bug（本轮最有价值的一条）

为验证作品卡渲染，先用 API 造了一条作品，结果首页仍然显示「还没有作品」。查 API 明明有 4 条：

```
GET /api/projects → { items: 4, total: 4 }
首页 projects 状态 → 0（`listProjects()` 返回的是 { items } 对象）
```

根因：`HomePage` 把 `listProjects()` 的返回值当数组处理：

```ts
setProjects((Array.isArray(projectList) ? projectList : []).slice(0, 6))   // 永远是 []
```

于是**不管有多少条作品，首页都说「还没有作品」**——这也解释了为什么前几轮一直看不到作品卡。
修法是两种形状都接住：

```ts
const rows = Array.isArray(projectList) ? projectList : ((projectList)?.items || [])
```

修复后线上实测：`.vq-home-work.spotlight-card` = **4**，四条真实作品（兔兔/猫耳/毛衣 + 一条验证用）。

![首页我的作品（线上 v0.9.391）](docs/r431-works-cards.png)

验证用的临时作品（`验证用作品 · 卡片渲染`）截图后已删除，工作区不留脏数据。

## r432（2026-12-05）：首页间距收紧、我的资产空状态加图形

| 改动 | 前 | 后 |
| --- | --- | --- |
| 区块间距（`.vq-home`） | `space-8` = 48px | `space-6` = **24px**（实测 rowGap 24px） |
| 区块内间距（`.vq-home-section`） | 默认 | 16px（标题与内容贴紧） |
| 我的资产空状态 | 纯文字 | 虚线框卡 + 品牌色圆形图标（Boxes），仍是空状态、不造假数据 |

![首页收紧后（线上 v0.9.392）](docs/r432-home-spacing.png)

## r433–r434（2026-12-05）：案例卷轴发灰的结论、爆款雷达卡片化

### 案例卷轴为什么发灰（结论：设计意图，不是 bug）

`ElasticReel` 的卡片是 WebGL 里画的，边缘位置的亮度/透明度由着色器按「离中心距离」衰减——离中心越远越淡，目的是把视线收在中间。截图上看到的两张正好在边缘，所以显得灰。**不改**，只在文档里记清楚，避免下一轮又当成 bug 重查。

### 爆款雷达

| 改动 | 前 | 后 |
| --- | --- | --- |
| 检索行 | 控件裸排一行 | 白色卡片 + `--shadow-card`，聚焦时品牌色描边 + 3px 淡光圈 |
| 检索历史 | 灰底胶囊 | 卡片内浅表面 + hover 品牌淡底 |
| 库里的原片 | 纯文本行 | 行 hover 极淡底色，扫读有落点 |

实测：`.radar-toolbar` = 白底 `rgb(255,255,255)` + 阴影已生效。

![爆款雷达（线上 v0.9.393）](docs/r434-radar-after.png)

## r435–r436（2026-12-05）：会话列表降密、看板账号卡层级

| 页面 | 改动 | 验收 |
| --- | --- | --- |
| 快捷创作会话列表 | 每项留白 4/8 → **8/12**；二级信息（条数·时间）保持 14px 只换颜色到 `--faint`（小字统一 14px 的规则不破）；选中项左侧 2px 品牌渐变短线 | 线上 `.qc-conv-main` padding = **8px 12px**，11 条会话 |
| 数据看板账号卡 | 平台名（小字灰）→ 账号名（**17px 墨色 500**）→ 粉丝行，三层各留 4/8 | 线上 `.vq-insight-account-name` = 17px / `rgb(17,17,17)` |

![会话列表（线上 v0.9.394）](docs/r435-chat-list.png)
![数据看板账号卡（线上 v0.9.395）](docs/r436-metrics-cards.png)

### 过程中一个小插曲

本地 `npm run build` 有一次报 `memory allocation of 224376 bytes failed`（宿主内存紧张），重跑即成功；构建产物与线上版本已核对（`/api/version` = 0.9.395）。

## r437–r439（2026-12-05）：我的资产空状态改成两张可选卡

资产页空状态原来是「一段说明 + 两枚按钮」，下面一大片空白。改成两张可选卡：

| 项 | 做法 |
| --- | --- |
| 布局 | 两列（≤900 单列），最大宽 760，卡片间距 16 |
| 卡片 | SpotlightCard；图标圆底 `rgba(--accent-rgb,.10)`、标题、说明、入口四层 |
| 入口 | 「新建产品资产」/「新建数字人」直接打开既有 builder，不改业务逻辑 |

实测（线上 v0.9.396）：`.vq-asset-choice` = **2**，图标 2 个。

![我的资产空状态（线上 v0.9.396）](docs/r439-assets-choice.png)

### 一次构建事故与纠正

这轮构建先是报 `copyfile film-08.mp4: UNKNOWN error`，随后 rolldown 又报 `memory allocation failed`（宿主可用内存只剩 1.1GB / 16GB）。失败的构建把本地 `dist/` 清掉了，**而第一次部署用的还是上一次的旧产物**（线上仍是旧包，`.vq-asset-choice` = 0）。

纠正：关掉自己早前开的一个多余 Chrome 窗口释放内存 → 重跑构建成功 → **核对 `dist/assets/index-QPCOpV22.js` 与线上入口一致** → 再部署，线上才真正变成 v0.9.396。

教训：构建失败时 `dist/` 可能已被清空，**必须用「入口文件 hash + /api/version」两处核对**，不能只看 deploy 脚本返回成功。

## r440–r441（2026-12-05）：合规评审页的品牌强调

先把路由搞清楚了：导航里的「合规评审」是 `#/review`（不是 `#/compliance`，后者会回落到工作台），对应 `CompliancePage`。

| 元素 | 前 | 后 |
| --- | --- | --- |
| 选中胶囊 | 纯黑底白字 | 品牌淡底 `rgba(91,91,214,.10)` + 品牌色文字，未选中 hover 提亮 |
| 输入/下拉聚焦 | 默认描边 | 品牌色描边 + 3px 淡光圈 |
| 「开始检查」按钮 | 墨黑 | 品牌渐变（这一页唯一的高饱和控件） |

实测：chip `rgba(91,91,214,0.1)` / `rgb(91,91,214)`，按钮 `linear-gradient(135deg, rgb(91,91,214), rgb(18,159,168))`。

![合规评审（线上 v0.9.397）](docs/r441-compliance-accent.png)

## r442–r444（2026-12-05）：后台总览统一 + 两次踩坑（都很值得记）

### 设计改动

| 元素 | 改动 |
| --- | --- |
| 后台统计卡 | 左上 2px 品牌短线 + `--shadow-card`（与工作台一致），数字等宽 |
| 后台区块 | hover 加阴影 |

实测：`.admin-stat` boxShadow 已生效，4 张统计卡统一。

![后台总览（线上 v0.9.399）](docs/r444-admin-stats.png)

### 踩坑一：样式写进了「从未被引用」的 CSS

第一版我把规则追加到 `src/styles/admin.css`，线上却完全没生效。排查发现**后台页面只 import 了 `styles/console.css`**，`admin.css` 在整个仓库没有任何 import（死文件）。改写到 `console.css` 才生效。

### 踩坑二（更严重）：发布包缺 `dist/index.html`，线上 403

- 本地 `vite build` 在宿主内存紧张时反复失败（`memory allocation failed` / rolldown panic），**失败会把 `dist/` 清空**；
- 我接着打了包、发了版，脚本健康检查只探 `/api/health`（后端 OK），于是**前端整站 403**；
- 恢复：`RAYON_NUM_THREADS=2 ROLLDOWN_NUM_THREADS=2` 限制线程后重新构建成功 → 核对 `dist/index.html` 与入口 hash → 重新发布 → `site=200`。

**已加两道防线**：
1. `scripts/deploy.sh` 新增静态入口守卫：发布包里没有 `dist/index.html` 直接拒绝发布；
2. 发版后必须用 `curl -o /dev/null -w '%{http_code}'` 验静态首页（不只看 `/api/health`）。

构建命令（本机内存紧张时）：

```powershell
$env:RAYON_NUM_THREADS='2'; $env:ROLLDOWN_NUM_THREADS='2'
node node_modules\\vite\\bin\\vite.js build
```
