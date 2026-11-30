---
name: visionqa-replicate
version: 1.0.0
spec: replicate-1
---

# visionqa-replicate（复刻执行器 v1 · 只读随包）

这是随安装包一起分发的**只读**说明，给要驱动这个 CLI 的智能体看。
不要改这个文件，也不要改 `schema/replicate-1.json`：它们的版本号跟着包走。

## 你能用它做什么

一条命令一条命：领任务 → 在本机出预览成片 → 交片。你**不需要**任何模型 key，也**不可能**
替主人花积分：平台工具由服务端判权、服务端扣费，你只递 `jobId` 和参数。

## 命令与退出码

| 命令 | 作用 | 退出码 |
| --- | --- | --- |
| `login --pair <码> --server <url>` | 用配对码换令牌，写 `~/.visionqa/replicate.json`（0600） | 0 / 1 |
| `claim [--wait 25]` | 领一条任务，落 `spec-<jobId>.json`；没任务时打印「没有任务」 | 0 / 1 |
| `run --spec <file>` | 执行一条 spec 并交片 | 0 成功；1 失败（断言/渲染/交片被打回） |
| `daemon` | 长轮询：领到就做，失败不退出 | 0（Ctrl+C） |
| `status --job <id>` | 看任务状态 | 0 / 1 |
| `--help` / `--version` | 帮助 / 版本 | 0 |

参数错误一律 **2**，并且不碰网络。所有网络错误都是 **1**，消息里带平台的错误码。

## 一次典型流程

1. `claim --wait 25` → 打印任务 id 与目标（秒数 / 画幅 / 预算），生成 `spec-rj_xxx.json`
2. 需要出真实画面？把分镜图放进 `shots/`（与 spec 同目录），或者 `--images a.png,b.png`
3. `run --spec spec-rj_xxx.json` → 打印每一步做了什么、花了多少，最后交片
4. `status --job rj_xxx` → 确认状态与成片校验

## 契约（spec `replicate-1`）里你该知道的

- 6 步固定顺序：`analyze → script → shots → assets → render → review`；顺序不能换。
- 断言词表只有 9 条：`duration>0`、`duration<=45`、`ratio=9:16`、`ratio=16:9`、
  `ratio=1:1`、`mp4`、`h264`、`has_audio`、`首帧非黑`。缺事实按不过算。
- `review` 是**交付后**的人审，执行器不跑它，留在 `pending`（平台允许）。
- 成片硬要求：mp4 容器 / h264 / 时长 > 0 且 ≤ 目标时长 + 5 秒 / 画幅对上 `intent.ratios[0]` /
  第 0 帧平均亮度 ≥ 12。

## 边界（不要越线）

- **不要**自己伪造 `facts`、自己写 `final.mp4`、自己拼 manifest：交假片会被服务端 422 打回，
  而且这条任务会停成 `failed`，主人的钱不退。
- **不要**把令牌写进日志、URL、仓库或聊天记录。
- **不要**并发跑两条 `run`：一条令牌同时只该持有一条任务，抢来的任务会被 `JOB_LEASE` 挡回去。
- v1 **没有动效引擎**：`render` 只出分镜图定帧拼接的预览片，manifest 里 `renderer: preview-montage` /
  `engine: none`。别把它说成「动效成品」。
- 平台只读工具（`source.inspect` / `script.fromSource` / `shots.plan`）在 v1 可能返回
  `TOOL_DISABLED`：执行器会本地跳过并把这件事写进 manifest，这不是错，也不要重试到天亮。
