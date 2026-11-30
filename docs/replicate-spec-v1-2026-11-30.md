# 复刻任务协议 v1（replicate-spec / replicate-agent）— 契约文档

定版于 2026-11-30。**这份文档是唯一契约**：spec 模块、任务协议、执行器、看板都按它实现，
谁要改字段先改这里。目标只有一条：**一键复刻**（给一条爆款 → 复刻一条自己的片子）。

## 0. 生产环境事实（2026-11-30 实测，代码必须按这些数字写）

| 项 | 实测 | 对实现的约束 |
| --- | --- | --- |
| Node | v22.12.0（service 带 `--experimental-sqlite`） | 用 `node:sqlite`、`node:test`，不引新依赖 |
| ffmpeg / ffprobe | **不在 PATH**，但 `node_modules/ffmpeg-static/ffmpeg`（7.0.2）与 `node_modules/ffprobe-static/bin/linux/x64/ffprobe`（4.0.2）都在 | 一律 `import ffmpegPath from 'ffmpeg-static'`（参考 `server/frames.mjs:5-9`），不要调 PATH |
| 内存 | 1.8 G，Node 堆上限 384 MB | 校验只能单次 ffprobe + 最多 4 帧小图，不许转码 |
| 磁盘 | 9.0 G 可用（76% 已用） | 成片**不长期留**：落 `DATA_DIR/replicate/<jobId>/`，24 小时清理；总配额 2 G |
| 反代 | 该主机 `client_max_body_size 64m` | v1 只收 **≤ 64 MB** 的成片，超了直接 413 前就拒（本地先判） |
| 视频上限 | `MAX_VIDEO_MB=160`（业务侧） | spec 的 `targetDurationSec` 与成片体积都要先估 |
| 红狐 | `REDFOX_BASE_URL=https://redfox.hk`，出口 200 | 看板采集可用（抖音 / 小红书） |
| 远端算力 | `REPLICATE_REMOTE_URL` **是空值** | 不要假设有远端 worker；ffmpeg 就用本机静态二进制 |

## 1. spec 形状（`replicate-1`）

```json
{
  "specVersion": "replicate-1",
  "jobId": "rj_...",
  "createdAt": 1764000000000,
  "source": { "kind": "url", "url": "https://…", "platform": "douyin", "durationSec": 68 },
  "intent": { "mode": "structure", "targetDurationSec": 30, "ratios": ["9:16"], "keep": ["钩子节奏"], "replace": ["品牌"] },
  "brand": { "kitId": "bk_…", "colors": ["#0B0B0C"], "logoAsset": "as_…" },
  "assets": { "product": ["as_…"], "avatar": [] },
  "budget": { "credits": 60, "maxCalls": { "media.image": 8, "media.video": 3, "review.run": 2 } },
  "steps": [
    { "id": "analyze", "kind": "platform", "tool": "source.inspect", "assert": ["duration>0"] },
    { "id": "script",  "kind": "platform", "tool": "script.fromSource", "gate": "human" },
    { "id": "shots",   "kind": "platform", "tool": "shots.plan", "gate": "preRender" },
    { "id": "assets",  "kind": "local",    "op": "prepare" },
    { "id": "render",  "kind": "local",    "op": "motion.render", "assert": ["mp4", "ratio=9:16", "duration<=45", "首帧非黑"] },
    { "id": "review",  "kind": "platform", "tool": "review.run", "gate": "human" }
  ],
  "deliverables": ["final.mp4", "manifest.json", "cover.png"]
}
```

### 1.1 校验规则（必须逐条实现，全 strict：未知字段一律拒）

| 字段 | 规则 |
| --- | --- |
| `specVersion` | 必须 `replicate-1` |
| `source.kind` | `url` / `file` / `asset` 之一；`url` 必须 https 且平台 ∈ `douyin` / `xiaohongshu` / `upload` |
| `intent.mode` | `structure` / `shot` / `full`；`targetDurationSec` 5–180 的整数；`ratios` ⊆ `9:16` / `16:9` / `1:1`，非空 |
| `intent.keep/replace` | 字符串数组，最多 6 条、每条 ≤ 24 字（防 prompt 注入：只当标签用，不拼进工具参数） |
| `budget` | `credits` 1–500 的整数；`maxCalls` 的键 ⊆ 平台工具白名单，值 0–20 的整数 |
| `steps` | 必须**正好 6 步**、id 依次为 `analyze, script, shots, assets, render, review`；`kind` 只能是 `platform` / `local`；platform 步的 `tool` ∈ 白名单，local 步的 `op` ∈ `prepare` / `motion.render` |
| `steps[].assert` | 只能取**断言词表**里的字符串（不许自由文本） |
| `deliverables` | ⊆ `final.mp4` / `manifest.json` / `cover.png`，且必须含 `final.mp4` |

**断言词表（v1，写死在 schema 里）**：`duration>0`、`duration<=45`、`ratio=9:16`、`ratio=16:9`、`ratio=1:1`、`mp4`、`h264`、`has_audio`、`首帧非黑`。
新增断言 = 先改这份文档 + 加实现 + 加测试，三件一起。

> v1 **没有**「字幕存在」：facts 里没有可靠的来源（烧进画面的字幕 ffprobe 看不见，只看字幕流又会把"烧字幕"判成没有）。
> 要么加一个真正的检测器（抽帧做 OCR），要么等 v2；先不做，避免出现"这条 spec 永远失败"的坑。

**facts 形状（`checkStepAssertions(step, facts)` 的第二个参数）**：`{ container, codec, durationSec, ratio, firstFrameLuma, hasAudio }`。
缺事实一律按**不通过**算（fail-closed）——宁可退回本地重出，也不要让一条没验过的片子算完成。

**错误码词表（v1，14 个；界面按码出提示，别随手加）**：`unknown_field`、`missing_field`、`invalid_type`、`invalid_value`、`invalid_url`、`out_of_range`、`unknown_tool`、`unknown_op`、`unknown_assertion`、`step_count`、`step_order`、`unknown_deliverable`、`missing_deliverable`、`duplicate`。

**价目表（v1，estimateBudget 就是按它算）**：`source.inspect` / `script.fromSource` / `shots.plan` = 0；`media.image` = 5、`media.video` = 15、`review.run` = 5（与 `server/agent-tools.mjs` 登记的价一致）。
估算口径 = **按步骤实际会发起的次数**（同一个工具出现在两步就算两次），**不是** `maxCalls` 的上限；上限是闸门，超没超由执行时判。

**其它字段的硬规则**：`jobId` 必填（字母 / 数字 / `_` / `-`，≤128；建议 `rj_` 前缀，schema 不强制）；`brand.logoAsset` 与 `assets.*` 里的素材 id 必须是 `as_` 前缀。

### 1.2 `server/replicate-spec.mjs` 的导出（契约）

```js
export const SPEC_VERSION = 'replicate-1'
export const PLATFORM_TOOLS = ['source.inspect', 'script.fromSource', 'shots.plan', 'media.image', 'media.video', 'review.run']
export const LOCAL_OPS = ['prepare', 'motion.render']
export const ASSERTIONS = [/* 见上 */]
export function buildReplicateSpec(input)            // 生成完整 spec（补 specVersion / createdAt / steps 默认值 / jobId 由调用方给）
export function validateReplicateSpec(spec)          // -> { ok:true, spec } | { ok:false, errors:[{ path, code, message }] }
export function estimateBudget(spec)                 // -> { credits, calls:{tool:max} }（不含本地步骤）
export function checkStepAssertions(step, facts)     // -> { ok, failed:[{ assert, got }] }，facts 来自 ffprobe/manifest
```

## 2. 任务协议（`/api/agent/jobs/*`，只认 `Bearer vqc_`）

全部走 `authenticate()`（`server/agent-access.mjs`）——令牌只能看自己房间的任务，不认 `vq_session`。

| 方法 | 路径 | 作用 | 关键规则 |
| --- | --- | --- | --- |
| POST | `/api/agent/jobs/claim` | 领一条任务 | 单令牌同时只 1 条；租约 **10 分钟**；没有任务时最多长等 25 秒（与收件箱同一套） |
| POST | `/api/agent/jobs/:id/heartbeat` | 续租 | 每次续 10 分钟；租约过期未续 → 任务回 `queued`、`lease` 清空 |
| POST | `/api/agent/jobs/:id/step` | 上报步骤 | `{ stepId, status: 'running'|'done'|'failed', facts?, error? }`；done 时必须带该步断言需要的 facts；断言不过 → 409 `ASSERT_FAILED`，不许进下一步 |
| POST | `/api/agent/tools/:id` | 执行平台工具 | 服务端跑、服务端扣费；**不信 spec 里的权限**：以注册表 enabled + spec 白名单 + `maxCalls` + `budget.credits` 四重为准；超预算 402 `BUDGET_EXCEEDED` |
| POST | `/api/agent/jobs/:id/finish` | 交结果 | multipart：`final.mp4` + `manifest.json`（+ `cover.png`）；≤ 64 MB；校验通过才算完成，否则 422 |
| GET | `/api/agent/jobs/:id` | 看状态 | 断线重连用；返回 spec 摘要、步骤状态、已花积分 |

**交片前置闸（finish）**：`analyze / script / shots / assets / render` 五步必须都是 `done`；`review` 是交付后的人审，允许 `pending`。
不满足回 **409 `STEPS_INCOMPLETE`**，响应带 `pending: [stepId…]`。这道闸放在 ffprobe 校验**之前**——先挡状态，再花钱验片。

**完成校验（finish）**：用 `ffprobe-static` 读容器 → 必须 `mp4` / `h264` / 时长 > 0 且 ≤ `intent.targetDurationSec + 5` / 比例对上 `ratios[0]`；`首帧非黑` 用 `ffmpeg-static` 抽第 0 帧成 1 张小 JPEG（≤ 200 KB）算平均亮度，< 12 判黑。校验失败**不退款也不完成**：任务停在 `failed`，已发生的工具调用照实结算（本地步骤不计费）。

**租约回收**：服务端每分钟扫一次过期租约；回收时把这一步标 `failed(lease_expired)`，任务回 `queued`，允许重领；同一任务最多重领 2 次，第 3 次直接 `failed`。

**预算与批准**：写工具（`media.*` / `review.run`）不在 v1 打开——注册表里它们仍是 `enabled:false`。v1 只跑 `source.inspect` / `script.fromSource` / `shots.plan` 三个只读工具 + 本地渲染；要打开写工具，另开一轮改注册表 + 补测试。

## 3. 执行器（安装包，下一阶段）

CLI：`visionqa-replicate login --pair <码>` / `daemon` / `run --spec <文件>`；
只调上面 5 个接口，**不持有任何模型 key**；skill 与 schema 随包（只读、带版本号）；包内不含 AGPL 代码，Apache 组件附 NOTICE。细节等协议落地后再写。

## 4. 数据看板 v1（替代发布）

| 项 | 规则 |
| --- | --- |
| 登记 | 作品上新增 `postedLinks: [{ platform, url, title, author?, at }]`（最多 6 条）；`author` 可选，用来核对候选——不填就标「作者未核对」，且**必须人工确认**才入库 |
| 采集 | 每日一次，机构用 `searchMedia({ platform, keyword: 标题片段 })` 检索 → 标题相似度 ≥ 0.72 **且** 作者名匹配 → 候选 |
| 确认 | 候选**先给用户确认一次**才入库（防看板上出现别人的数据） |
| 存储 | `metric_snapshots`（SQLite，日粒度）：`userId, projectId, platform, url, at, plays, likes, comments, shares, collects` |
| 展示 | 作品列表（成本 / 耗时 / 发布风险 / 播放 / 每万播放成本）、单条趋势、平台汇总 |
| 「发布风险」这一列 | 来自评审的 `judge.publishRisk.score`（0 可发布 / 1 小修 / 2 必须解决），**不是质量分**；没有评审就显示「—」 |
| 已知上游限制 | 红狐的归一化会把缺失计数折成 0，metrics 层分不出「真 0」与「缺失」；小红书播放量按平台规则恒为空。界面必须写清这一点，**不许把 0 当事实展示成 0** |
| 空态 | 采不到就显示「未采集」，**不估算、不填 0** |
| 合规 | 只采公开数据、不登录用户账号、不自动发布 |

## 5. 文件归属（避免同文件两人改）

| 谁 | 只能改这些 |
| --- | --- |
| lead | `server/index.mjs`（挂路由）、`src/router.ts`、`src/nav.ts`、`README.md`、`docs/*`、`package.json`、发版 |
| spec-core | `server/replicate-spec.mjs`、`test/replicate-spec.test.mjs` |
| proto-core | `server/replicate-agent.mjs`、`server/routes/replicate-agent.mjs`、`test/replicate-agent.test.mjs`（可读 `server/agent-access.mjs` 不改） |
| dash-core | `server/metrics.mjs`、`server/routes/metrics.mjs`、`src/pages/MetricsPage.tsx`、`src/api/metrics.ts`、`src/styles/metrics.css`、`test/metrics.test.mjs` |

## 6. 验收与反证（每个组件都要）

- spec-core：合法 spec 通过；**未知字段 / 未知断言 / 步数不对 / 预算越界 / 非 https 链接** 一律拒，错误带 `path`；反证：把 strict 关掉，上面的用例必须变红。
- proto-core：claim→heartbeat→step→finish 全链路（假成片）；租约过期能回收、重领上限 2 次；超预算 402；断言不过 409；**反证**：去掉租约检查 / 去掉预算检查 / 去掉断言检查，各自必须变红。
- dash-core：一条真链接采到数字；采不到显示「未采集」；**反证**：把相似度阈值降到 0 必须拒（防认错）。
- 全部门禁：`npm test` 全绿、`npx tsc -b` 0、`npm run lint` 0 error、密钥扫描无命中。
