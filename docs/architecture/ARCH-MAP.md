# VisionQA 架构地图（v0.9.360 · r390 起）

> 这份地图是「代码库的理想形状 + 当前偏离」的对照表。每轮治理后更新；机器可读版本由 `node scripts/arch/scan.mjs --json` 产出。

## 1. 产品与业务链路（唯一权威描述）

```
找爆款（雷达，抖音/小红书公开数据）
  → 拆解（模板，hook/分镜/脚本，任务化成 decompose）
  → 复刻/开作品（projects，templateId 链回模板）
  → 出片（agents / canvas / flows，走网关出图出视频）
  → 合规评审（compliance：按平台规则判「能不能发」，发不发由用户决定）
  → 上线（projects.links 登记链接）
  → 数据回流（insights：服务端抖音/B站 + 本机 Chrome 读小红书/视频号/快手）
  → 复盘（每万播放成本，尚未接通，见 TASKS P0-1/2）
```

## 2. 分层与依赖方向（必须单向）

| 层 | 目录 | 职责 | 允许依赖 |
| --- | --- | --- | --- |
| 领域规则 | `src/domain/*` | 纯函数：校验、计算、状态机、文案口径 | 只依赖同层与类型 |
| API 客户端 | `src/api/*` | 与后端契约一一对应，不做业务判断 | `domain` 类型 |
| 页面/组件 | `src/pages/*`、`src/components/*` | 交互与呈现 | `domain`、`api`、`lib` |
| 服务端领域 | `server/*.mjs`（非 routes） | 存储、鉴权、外部调用、计费 | `config`、同层领域 |
| 服务端路由 | `server/routes/*.mjs` | 只做 HTTP 编解码与鉴权，业务交给领域模块 | 领域模块 |

**扫描结论（2436 测试全绿时）**：`src` 直接 import `server` = 0 处；`src` 内部循环依赖 = 0 条。这两条已用守卫锁住（`test/architecture.test.mjs`）。

## 3. 状态所有权（谁是某类数据的唯一写者）

| 数据 | 权威位置 | 写入方 | 读取方 |
| --- | --- | --- | --- |
| 账号/会话 | `auth.db` + `server/auth.mjs` | auth 路由 | 全站 |
| 模板 | `templates.json` + `server/templates.mjs` | 模板/拆解/复刻 | 模板库、雷达标记 |
| 作品 | `projects.json` + `server/projects.mjs` | 作品路由 | 工作台、分享 |
| 生成任务 | `media/tasks` + `server/media*.mjs` | media-gen | 快捷创作、画布 |
| 积分 | `credits` + `server/credits.mjs` | 计费中间件 | 顶栏、运行记录 |
| 数据快照 | `insight_snapshots`（SQLite） + `server/insights.mjs` | 采集器/导入 | 看板 |
| 拆解任务 | `decompose-jobs.json` + `server/decompose.mjs` | 拆解路由 | 雷达、模板库 |
| 合规判定 | `compliance-records.json` + `server/compliance.mjs` | 合规路由（本人） | 合规页历史、作品页（待接） |

## 4. 重复实现与偏离清单（扫描产出，按价值排序）

| # | 现象 | 证据 | 处置 |
| --- | --- | --- | --- |
| 1 | 两个页面已无入口 | `src/pages/OverviewPage.tsx`（2406 行）、`ReviewPage.tsx`（1323 行）`scan` 标为 unreachable | 删除（含 4 个专属测试 + 4 个共享测试的对应断言）→ TASKS T-1 |
| 2 | 主题色两份字面值 | `shell.css` / `agents.css` 曾各自重复 `--muted/--faint` | **已修**：只留 `tokens.css`，守卫 `theme-ssot.test.mjs` |
| 3 | 图片模型两套叫法 | 平台 `visionqa-image`（折叠）vs 画布 `gpt-image-2.6/2.5/2`；r388 已展开成四项 | 已对齐命名；画布侧是否改成显式选择待产品确认 → TASKS T-4 |
| 4 | 生成尺寸与卡片比例不符 | 画布卡片 158×280 竖版，请求 `_genPixelW 1536 × H 1024` 横版 | 画布侧修复（外部服务）→ TASKS T-5 |
| 5 | 数据看板与作品/成本不连通 | `server/insights.mjs` 中 `projectId` 出现 0 次；`credits` 记账无 projectId | 加字段 + 绑定入口 → TASKS P0-1/2 |
| 6 | ~~合规判定不落库~~ | 已落库到 `compliance-records.json`（arch/P0-3）；「挂到作品」留作下一步 | 已修一半，见 TASKS P0-3 |
| 7 | 超大文件 | ProjectPage 4535 行/198KB、AgentsPage 3064、server/routes/projects.mjs 2429 | 逐个按「页面壳 + 域逻辑 + 子视图」拆 → TASKS T-2 |
| 8 | 展示格式化三套副本 | `formatBytes` 在 AssetsPage / AgentsPage / SystemSection 各一份；`formatCount`/`formatDuration` 长在 `src/api/radar.ts`（API 层不该有展示逻辑）；`api/agents.ts` 还有个同名不同义的 `formatClock`(ISO) | **已修**：只留 `src/lib/format.ts`，`test/format-ssot.test.mjs` 锁住 |
| 9 | 遗留扩展与旧插件 | `extension/`、`legacy/visionqa-plugin/` 已不再推荐 | 保留（有历史契约），标注 deprecated → TASKS T-3 |

## 5. 工具链与门禁

| 门禁 | 命令 | 现状 |
| --- | --- | --- |
| 类型 | `npx tsc -b` | 0 error |
| Lint | `npm run lint`（oxlint） | 0 error |
| 设计守卫 | `design-grid` / `press-motion` / `login-a11y` / `theme-ssot` | 全绿 |
| 架构守卫 | `test/architecture.test.mjs`（跑 scan --json） | 新增 |
| 全量测试 | `npm test` | 2436 通过 |
| 架构扫描 | `npm run arch:scan` | 新增 |