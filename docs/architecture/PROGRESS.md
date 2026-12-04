# 治理进度（每轮追加）

| 轮 | 日期 | 动作 | 结果 |
| --- | --- | --- | --- |
| R1 | 2026-12-04 | 建 worktree；架构扫描工具；主题色 SSOT；架构守卫；LF 归一；架构地图/任务池/ADR | 全量 2436 绿；新增 3 组守卫（theme-ssot、architecture） |

## R1 细节

1. **`scripts/arch/scan.mjs`**：页面可达性、同名模块、跨层依赖、循环依赖、超大文件，一次跑完；`--json` 给守卫用。
2. **主题色 SSOT**：`shell.css` / `agents.css` 里重复的 `--muted/--faint/--ink-soft/--ink-faint` 字面值删掉，只留 `tokens.css`；`test/theme-ssot.test.mjs` 3 条（含反证）。
3. **架构守卫**：`test/architecture.test.mjs` 4 条 —— 跨层 0、循环 0、无新增死页面（存量两条白名单，跟 T-1 一起删）。
4. **LF 归一**：新增 `.gitattributes`；worktree 里 `core.autocrlf` 会让 4 个反证测试假红，已记进 ADR-002。
5. **文档**：`docs/architecture/ARCH-MAP.md`（链路/分层/状态所有权/偏离清单）、`TASKS.md`（P0 三条 + T-1..T-5）、`DECISIONS.md`（ADR-001..003）。

## R2 细节（同一会话继续）

**T-1 删除两个无入口页面**（Deletion over Accumulation 的第一次真正落地）：

- 删除：`src/pages/OverviewPage.tsx`（2406 行）、`src/pages/ReviewPage.tsx`（1323 行）、`styles/overview.css`、`styles/review.css`；
- 删除专属测试 4 个：`overview-showcase` / `overview-radar-mobile` / `review-mobile` / `review-ready`；
- 迁移 8 处共享测试断言（card-affordance / first-run / list-view / reduced-motion-scroll / button-system / page-width-unify / pill-system / press-motion / press-r333 / press-r340 / scroll / text-readability / promos / promos-admin）；
- 顺手删掉产品侧的「overview 运营位」：它已无挂载点，属于「后台配了永远不会显示」的死配置（`server/promos.mjs` 白名单 + 3 条默认内容 + 前端 `domain/promos.ts` 白名单）；
- 结果：`arch:scan` 无引用页面 **0**；全量 **2394 / 2394** 绿；`tsc -b` 0；`oxlint` 0 error；构建通过。

## 下一轮候选（按价值）

1. **T-1 删除 OverviewPage / ReviewPage**（约 3700 行死代码 + 8 个测试分支要一起收拾，一次批量做完）。
2. **P0-3 合规评审落库**（最小闭环：记录 + 作品页展示）。
3. **T-2 拆 SystemSection**（2188 行里最小风险的一块）。

## R3 细节（同一会话）

- 扫描器新增「没有被引入的 CSS」检测（页面删掉后样式不许留在原地），并修掉一个真 bug：
  原来的导入正则只认 `from '…'` / `import('…')`，**不认 `import './App.css'` 这种副作用导入**，导致第一次跑把 20 多个在用的 CSS 全判成死文件。
- 架构守卫加第 5 条：`unimportedCss` 必须为空。
- 全量测试：**2394 / 2394** 绿（`heavy-lease` 那条并发租约测试偶发一次红，单跑 8/8 通过，属于已知 flake，与本次改动无关）。

## R4 · P0-3 合规判定落库（第一切片）

- 新增 `server/compliance.mjs`：`compliance-records.json` 为唯一权威存储；记录只属于创建者（跨账号 404）；
  findings 只存可复核字段（id/level/title/basis），不存提示词；decision 记为 hold / publish / null。
- 新增 `/api/compliance/records`（GET 列表 / POST 落库）与 `/api/compliance/records/:id/decision`；未登录 401。
- 合规页：判定后立刻落库；页面上多了一块「最近的判定」（平台 / 结论 / 时间 / 我的选择），刷新仍在。
- 修复路由一个真 bug：创建分支只判了 `segments[0]`，把 `/records/:id/decision` 的 POST 也吃掉了（返回 400 而不是 404）。
- 测试：`test/compliance-store.test.mjs` **7 条**（落库字段裁剪、参数校验、跨账号隔离、按作品过滤、选择改写、接口层往返、未登录 401）。
- 全量 **2402 / 2402** 绿；`tsc -b` 0；`oxlint` 0 error；构建通过。
- 说明：UI 视觉验证放在合并并部署之后（本轮在隔离 worktree，未起生产实例）。

## R5 · 展示格式化收敛到 `src/lib/format.ts`（SSOT + 分层修正）

- 删掉三份 `formatBytes`（AssetsPage / AgentsPage / admin SystemSection）、迁走 `formatCount` / `formatDuration`（原在 `src/api/radar.ts`，API 层不该有展示逻辑）；
- 新 `src/lib/format.ts` 按**语义**分家，不为统一而合并：
  `formatCount`（万/亿）· `formatMediaClock`（mm:ss）· `formatClipSeconds`（1.5s）· `formatBytes`（B/KB/MB/GB/TB，空值说法与不换行空格由调用方给选项）· `formatIsoClock`（ISO→HH:mm，原 api/agents 里那个同名不同义的）。
- 迁移调用方 8 个文件（ProjectPage / RadarPage / SharePage / TemplateLibraryPage / ReplicateModal / templateExport / AgentsPage / admin SystemSection）；
- 新增守卫 `test/format-ssot.test.mjs` 3 条：只许定义一次、API 层不许导出展示格式化、反证（含「注释里的定义不算」）。
- 顺带发现并修掉：`api/agents.ts` 的 `formatClock(iso)` 与新的 `formatClock(seconds)` **同名不同义**——这类撞名正是「多套实现」的来源，改成 `formatIsoClock` 并在页面上换掉调用。
- 全量 **2405 / 2405** 绿；`tsc -b` 0；构建通过。

## R6 · 快捷创作：比例与参考图放开（P0-4 第一切片）

- 真实会话证据：管理员 12-03 对话里被拒「不能直接生成图片文件」，同晚媒体面板出图正常；`1:1.42` 被静默改成 `1:1`。
- 上游探针（生产、真调一次文本）：`deepseek-flash` **支持 tool_calls** → 路线 A（原生工具调用）可行。
- 改动：
  - `normalizeRatio` 支持小数比与全角；`sizeFromRatio` 支持小数比（长边 1536、按 8 对齐）；
  - `resolveSelection`：任意可解析比例都算尺寸并按「写死」提交；显式像素尺寸优先；**解析不出的比例明确 400**，不再静默 1:1；
  - 参考图：图片多参考模式 2–16 张（`IMAGE_REF_MAX=16`），`ASSET_REF_CAP` 12 → 16（按上游 specs）；
- 测试：`test/media-ratio-open.test.mjs` **6 条**；全量 **2411 / 2411** 绿。

## R7 · 对话即生成：工具层落地（P0-4 第二切片前半）

- 生产探针确认上游 `deepseek-flash` 支持 `tool_calls`（tools + auto，返回 1 个调用且带正文）。
- `server/chat-tools.mjs`：`generate_image`（一次最多 **4 张**）/ `generate_video`（一次最多 **1 条**）；
  `ratio` 必填（缺了就报错，让模型先问用户）；`referenceIds` 认不出来明确报错；工具复用 `startChatMedia`（限流桶、校验、扣费、退款同一套）。
- `server/llm.mjs`：调用结果带 `toolCalls`；「只有 tool_calls 没有正文」的轮次不再被判成空回答重试。
- 测试：`test/chat-tools.test.mjs` **7 条**（预算夹取、视频 1 条、缺比例报错、参考图解析、未知工具）。
- 全量 **2418**：2414 通过；4 条失败全是已知的队列/租约并发 flake（单跑 8/8 绿，与本次改动无关）。
