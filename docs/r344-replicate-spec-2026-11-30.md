# r344：复刻 spec v1 + 任务协议 + 数据看板（A 方案第一块）

2026-11-30。用户定版 A（平台出 spec、工具在平台跑、本地智能体编排），并要求「直接同步线上、核实服务器环境、
之后这台服务器就是测试环境」。这一轮把 A 方案的第一块地基落地并发到了线上。

## 1. 服务器环境核实（用户点名要的）

| 项 | 实测（2026-11-30） | 结论 |
| --- | --- | --- |
| Node | v22.12.0，service 带 `--experimental-sqlite` | ✅ 够用（CI 锁的就是这个版本） |
| ffmpeg / ffprobe | **不在 PATH**，但 `node_modules/ffmpeg-static/ffmpeg`（7.0.2）与 `node_modules/ffprobe-static/bin/linux/x64/ffprobe`（4.0.2）在 | ✅ 不用 apt 装；代码一律从 npm 包取路径（`server/frames.mjs:5-9` 已有先例） |
| 内存 | 1.8 G，`NODE_OPTIONS=--max-old-space-size=384` | ⚠️ 只能单次 ffprobe + 抽 1 张小图，**不许转码** |
| 磁盘 | 40 G，已用 29 G，**剩 9.0 G** | ⚠️ 成片不长期留：24 小时清理 + 2 G 总配额，超了 507 |
| 反代体积 | 该主机 `client_max_body_size 64m` | ❌ 交片会被 413 → **已改成 96m**（新增 `^~ /api/agent/jobs/` 段，应用层仍按 64MB 拒） |
| 视频上限 | `MAX_VIDEO_MB=160` | ✅ 与 §1 的 ≤64MB 交片不冲突 |
| 红狐 | `REDFOX_BASE_URL=https://redfox.hk`，出口 200 | ✅ 看板采集可用（抖音 / 小红书） |
| 远端算力 | `REPLICATE_REMOTE_URL` **空值** | ⚠️ 不要假设有远端 worker，ffmpeg 用本机静态二进制 |
| 站点 | `/api/version` 0.9.315、health ok、两个服务 active | ✅ 线上可继续直接发 |

**这台服务器之后就是测试环境**：每轮做完直接发版、在线上验；回滚点逐版留在
`/opt/visionqa/releases/`（本轮是 `20261130-041248-20261130-1225-r344.tar.gz` 之前的那个快照）。

## 2. 三块交付

### 2.1 复刻 spec v1（契约 + 校验）

契约：[docs/replicate-spec-v1-2026-11-30.md](replicate-spec-v1-2026-11-30.md)（唯一真源）。
实现：`server/replicate-spec.mjs` —— `buildReplicateSpec` / `validateReplicateSpec`（**全 strict**，未知字段一律拒，
错误带 `path` 形如 `steps[2].tool`）/ `estimateBudget` / `checkStepAssertions`。
路由：`/api/replicate/spec/meta` 与 `/api/replicate/spec/dry-run`（只读：不开任务、不扣费、不落盘）。

口径（这一轮定的，都写进契约了）：

- 断言词表 9 条（`duration>0/<=45`、三档比例、`mp4`、`h264`、`has_audio`、`首帧非黑`）；**v1 没有「字幕存在」**
  ——facts 里没有可靠来源（烧进画面的字幕 ffprobe 看不见），不做一条"永远失败"的断言。
- 价目表：三个只读工具 0 积分，`media.image` 5 / `media.video` 15 / `review.run` 5（与 `server/agent-tools.mjs` 一致）；
  估算按**步骤实际会发起的次数**算，不是 `maxCalls` 的上限。
- 错误码 14 个、`jobId` 必填、素材 id 必须 `as_` 前缀。

### 2.2 复刻任务协议（本地智能体怎么领活、怎么交片）

`/api/agent/jobs/*` 五个接口 + `/api/agent/tools/:id`，**只认 Bearer `vqc_` 令牌**（与聊天室同一套令牌）：

| 接口 | 规则 |
| --- | --- |
| `claim` | 单令牌同时 1 条；租约 10 分钟；没任务长等 ≤25 秒（两段轮询，无新进程） |
| `heartbeat` | 每次续 10 分钟；租约被回收后 409 |
| `step` | 只能报当前步；`done` 必须带断言要的 facts 且断言通过，否则 409 `ASSERT_FAILED` 且不推进 |
| `tools/:id` | 服务端跑、服务端扣费；**四重闸**：注册表 enabled + spec 步白名单 + `maxCalls` + `budget.credits`；超了 402 |
| `finish` | 先挡状态：前 5 步（analyze/script/shots/assets/render）必须 done（`review` 留人审），否则 409 `STEPS_INCOMPLETE`；再验成片（≤64MB、ffprobe 容器/h264/时长/比例容差 2%、首帧平均亮度 ≥12），不过 422 |

存储：`replicate_agent_jobs` 建在共享的 `auth.db`（没有第二个库）；`steps` 状态与调用计数在 `steps_json`。
回收：`sweepExpiredLeases(now)` 纯函数，`onListening` 里每分钟跑一次；重领上限 2 次（第 3 次再过期直接 failed）。
清理：`cleanupReplicateDir(now)` 删 24 小时前的目录，2 G 总配额兜底。
安全：`jobId` 走 `^[A-Za-z0-9_-]{1,80}$`，落盘文件名是固定常量（不接受 multipart 里的 filename），不存在路径穿越。

### 2.3 数据看板 v1（发布环节已放弃）

`#/metrics`，侧栏「数据看板」（视觉评审之后、积分记录之前）。流程：**登记上线链接 → 红狐检索候选
（标题 2-gram Dice ≥0.72 **且**作者匹配）→ 用户确认 → 按天写快照 → 概览**。

- 采不到一律 `null` + `missing:true`，**不填 0、不估算**；
- 「发布风险」列来自评审的 `publishRisk`（0 可发布 / 1 小修 / 2 必须解决），**不是质量分**，没有评审显示「—」；
- 差异化指标：每万播放成本（播放为 0 或缺失时返回 `null`，不是 Infinity）；
- 已知上游限制写在页面底部：红狐把缺失计数折成 0（分不出真 0 与缺失），小红书播放量按平台规则恒为空；
- 只采公开数据、不登录用户账号、不自动发布。

## 3. 门禁与反证

| 项 | 数字 |
| --- | --- |
| `npm test` | **2332 / 2332**（r343 是 2254：+29 spec、+5 dry-run 路由、+26 协议、+18 看板） |
| `npx tsc -b` | 退出 0 |
| `npm run lint` | 0 error（37 条既有 warning） |
| `npm run scan:secrets` | 1261 个文件无命中 |
| `npm run build` | 通过（入口 `index-BAMnXTzG.js`） |

反证（都在临时副本里做，仓库源码未动；每条都实测退出码 1）：

| 块 | 改坏哪里 | 结果 |
| --- | --- | --- |
| spec | strict 关掉 | 3 条红 |
| spec | 断言词表改成"任意字符串通过" | 1 条红 |
| spec | 删掉 `maxCalls` 白名单检查 | 1 条红 |
| 协议 | 去掉租约回收 | 2 条红 |
| 协议 | 去掉预算闸 | 1 条红 |
| 协议 | 去掉成片校验（坏片放行） | 3 条红 |
| 协议 | 去掉交片步数闸 | 2 条红 |
| 看板 | 相似度阈值 0.72 → 0 | 1 条红 |
| 看板 | 删掉"必须确认"（检索即入库） | 1 条红 |

## 5. 发版（2026-11-30，这台服务器就是测试环境）

- 标签：`20261130-1225-r344`（地基首发，0.9.315）→ `20261130-1225-r344b`（版本 0.9.316）→ `20261130-1235-r344c`（看板聚合）→ `20261130-1245-r344d`（390 窄屏：作品表砍次要列 + 固定布局，docOverflow 646 → 0）
- 入口：`index-BAMnXTzG.js` → `index-CPsR8lxY.js` → `index-CxigKMch.js`（前一版入口一律 404）
- 回滚点：`/opt/visionqa/releases/20261130-043127-20261130-1235-r344c.tar.gz`（＝ r344b 内容）；再往前 `…-r344b.tar.gz`（＝ 0.9.315 r343b）、`…-r344.tar.gz`（＝ r343）
- nginx：新 `^~ /api/agent/jobs/` 段（96m / 600s）已渲染进 `/etc/nginx/conf.d/visionqa.wavisionai.cn.app.inc`，`nginx -t` 通过后 reload；旧文件备份为 `.bak-r344`
- 公网快照：`/api/version` **0.9.316**、health ok templates 28、`/api/agent/jobs/claim` 无令牌回 401 `TOKEN_REQUIRED`（路由已通）、`/api/replicate/spec/meta` 与 `/api/metrics/links` 未登录回 401
- CI：`1c2bdc6` 首跑**失败**（CI 的 `npm ci` 不跑 postinstall，ffmpeg-static 只是空壳路径，成片校验 ENOENT）→ `573a6dc` 改成「静态二进制找不到就退 PATH」后 success → `036fe4d` success
## 4. 已知限制 / 下一轮

- **执行器安装包还没做**（下一轮）：CLI + skill/schema + 配对 + 安装包校验和；包里不含 AGPL 代码。
- **还没有"创建任务"的入口**：协议齐了，但产品侧从雷达一键开任务的接口属于下一轮（要和执行器一起上，
  否则开了任务没人领）。
- 写工具（`media.image` / `media.video` / `review.run`）在注册表里仍是 `enabled:false`，v1 只跑三个只读工具；
  打开它们要另开一轮改注册表 + 补测试。
- 未验：真实 64MB 交片上传（只验了 content-length 预检 413）、真正的 25 秒长轮询与多进程抢同一条任务、
  非 Windows 的 ffmpeg 静态二进制。
- 看板：作品删了以后链接与快照仍留在 `metrics-links.json` / `auth.db`（概览按还存在的作品过滤，不再显示）；
  清理留待后续任务。
