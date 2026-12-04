# 治理任务池（TASKS）

> 规则：每条任务必须写「证据 / 方案 / 验收 / 状态」。状态取值：`todo` / `doing` / `done` / `blocked-on-product`（需要产品决策）。
> 每轮开始先读这里，挑一条 `todo` 里价值最高、能闭环的做完再写回状态。

## P0 · 链路断点（不做完，数据看板只是孤岛）

### P0-1 数据看板 ↔ 作品/项目绑定
- 证据：`server/insights.mjs` 中 `projectId` 出现 **0 次**；采集到的帖子只有 url/title。
- 方案：`insight_snapshots` 加 `project_id`（可空）；`POST /api/insights/posts/:id/bind` 手工绑定；采集器上报可带 projectId。
- 验收：看板能显示「这条作品来自哪个项目」；「每万播放成本」能算出来。
- 状态：todo

### P0-2 积分记账带 projectId
- 证据：`server/credits.mjs` 无 `projectId`；单条成本无法归因。
- 方案：扣费入口接受 `projectId`（缺省从 job/run 推导），账本字段落库。
- 验收：任一项目能汇总「花了多少积分」。
- 状态：todo

### P0-3 合规评审结果落库
- 证据：`src/pages/CompliancePage.tsx` 判定只在 `useState`。
- 方案：`compliance_records.json`（userId/projectId/platform/verdict/findings/decidedAt/decision）；作品页展示最近一次。
- 验收：刷新后仍能看到历史判定与用户选择。
- 状态：**done（第一切片）**：`server/compliance.mjs` + `/api/compliance/records` + 合规页历史列表；跨账号隔离与参数校验有测试。剩余：“挂到作品/模板”的入口。

## P1 · 删除与归一

### T-1 删除两个无入口页面（OverviewPage / ReviewPage）
- 证据：`npm run arch:scan` → unreachablePages 含这两个（2406 行 + 1323 行）。
- 影响面：`test/card-affordance`、`first-run`、`list-view`、`reduced-motion-scroll` 各有针对它们的分支要删；`tokens.css` 有 `.review-page` 根节点声明；`App.tsx` import `overview.css`。
- 方案（顺序）：① 先改 4 个共享测试删掉对应断言；② 删 4 个专属测试（overview-showcase / overview-radar-mobile / review-mobile / review-ready）；③ 删页面与 CSS + App import + tokens 根节点；④ 跑全量。
- 验收：`arch:scan` 的 unreachablePages 为空；全量测试绿。
- 状态：**done**（r390 / commit 见 git log；全量 2394 绿）

### T-2 巨型文件拆分（按价值排序）
- 证据：ProjectPage 4535 行/198KB；AgentsPage 3064/119KB；server/routes/projects.mjs 2429/97KB；SystemSection 2188/81KB。
- 方案：页面按「壳（路由/布局） + 视图子组件 + 域逻辑」三段拆，先拆最小风险的 SystemSection。
- 验收：单个文件 ≤1200 行；行为不变（测试全绿 + 真实截图）。
- 状态：todo

### T-3 遗留物标注与收口
- 证据：`extension/`（1.0.x，已不推荐）、`legacy/visionqa-plugin/`（并仓历史）。
- 方案：README 标 deprecated + 代码顶部注释；确认无调用后整体移到 `legacy/`。
- 状态：todo

## P2 · 画布侧（外部服务，需产品确认）

### T-4 画布模型改成显式选择
- 证据：画布 `cost_pricing.py` 的 `IMAGE_CHAIN` 按便宜优先自动切换，同一提示词出现 `gpt-image-2.5` 与 `gpt-image-2` 混用。
- 状态：blocked-on-product（我们侧已展开四项，画布是否跟改待确认）

### T-5 画布按卡片比例请求尺寸
- 证据：节点 `_cardDisplayWidth 158 / _cardDisplayHeight 280`（竖）但 `_genPixelW 1536 / H 1024`（横）。
- 状态：blocked-on-product（同属画布服务）

## 已完成的治理（倒序）

| 轮次 | 内容 | commit |
| --- | --- | --- |
| r390 | 架构扫描工具 + 主题色 SSOT + 架构守卫 + LF 归一 | `7d28d85` / `cfa953b` |
| r390 | **T-1 删除两个无入口页面**（OverviewPage 2406 行 + ReviewPage 1323 行 + 2 份 CSS + 4 个专属测试 + 8 处测试分支 + overview 运营位） | 本轮 commit |

## P0-4 · 快捷创作单框化（对话即生成）

- 现象（12-03 真实会话）：管理员账号在对话里说「做吧」被拒（「我这边不能直接生成图片文件」），同一晚在媒体面板里却能出图；「1:1.42」被悄悄改成 1:1。
- 已确认（2026-12-04 生产探针）：**上游 deepseek-flash 支持 tool_calls**（`tools` + `tool_choice: auto` 返回 1 个调用，同时带正文）。
- 已落地（第一切片，r392）：
  - 比例放开：任意 `a:b`（含 `1:1.42` 小数比）、显式像素尺寸优先；写错的比例**明确报错**，不再静默落 1:1；
  - 参考图上限按上游规格：图片多参考模式 2–16 张（`IMAGE_REF_MAX=16`）、视频仍 9 图 + 3 视频；全局兜底 16。
- 待做（第二切片，路线 A）：
  1. `chatcall` 已支持 `extra.tools` 透传 → 在 `sendChatMessage` / `streamChatMessage` 里加工具循环（生成前确认、一次最多一个生成）；
  2. 工具 `generate_image` / `generate_video` 复用 `resolveSelection` + `runImage` / `runVideo`（扣费、退款、落盘同一套）；
  3. 助手提问时输出**可点比例/尺寸胶囊**（前端渲染 marker）；
  4. 跨轮参考图：会话内保留最近 N 张已发送素材，工具参数可用 `referenceIds` 引用「刚才那张」；
  5. 旧的「开头就是生成指令」关键词路径**删除**，不留两套入口。
- 状态：doing（第一切片已提交，第二切片待做）

- 追加（r393）：`server/chat-tools.mjs` 已落地 —— `generate_image`（n ≤4）/ `generate_video`（≤1）两个工具、
  参考图 id 解析、缺参数明确报错；`server/llm.mjs` 的调用结果现在带回 `toolCalls`（只返回 tool_calls 的轮次不再被当成「空回答」重试）。
  剩余：在 `chat.mjs` 的 `sendChatMessage` / `streamChatMessage` 里接上工具循环（执行 → 回传 → 再要一句总结），
  以及前端「比例/尺寸胶囊 + 单框」和跨轮参考图。