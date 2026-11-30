# VisionQA 复刻执行器 v1 · 安装与使用

这是一个**命令行工具**：把它装在你自己的电脑上，用房间里的配对码接上，之后它会替你领复刻任务、
在本机把片子做出来、交给平台。它不持有任何模型 key，也连不上你的账号后台。

## 先说清楚 v1 只做什么

**v1 只出「预览成片」**：把分镜图按顺序做定帧拼接（没有分镜图就出一张纯色底 + 标题文字），
编码成 h264 的 mp4。**没有动效引擎**——它不是成片，是用来对齐节奏、画幅、首帧与文案的预览。
每一份交上去的 manifest 里都写着 `renderer: preview-montage` / `engine: none`，不冒充动效引擎产物。

v1 也不做这些：不跑 `review`（那是交付后的人审）、不下载或搬运来源片子、不替你花积分
（平台工具由服务端判权、服务端扣费）、不自动发布。

## 一、装什么

| 需要 | 说明 |
| --- | --- |
| Node.js **22.12 或更新**（<25） | `node -v` 能看到 v22.12+ 就行 |
| ffmpeg / ffprobe | 出片与校验要用。装在 PATH 上即可；也可以用环境变量 `VISIONQA_FFMPEG` / `VISIONQA_FFPROBE` 指到可执行文件 |
| 一个配对码 | 房间右栏「接入我的智能体」里生成，8 位，24 小时有效 |

ffmpeg 没有？Windows 上 `winget install Gyan.FFmpeg`，macOS 上 `brew install ffmpeg`，
Linux 上用发行版的包管理器。装完**新开一个终端**让 PATH 生效。

## 二、解压与第一次运行

1. 把 `visionqa-replicate-1.0.0.zip` 解压到任意目录（例如 `D:\visionqa-replicate`）。
2. **Windows 会拦一次**：双击或首次运行 `node cli.mjs` 时，SmartScreen 可能弹「Windows 已保护你的电脑」。
   点**「更多信息」→「仍要运行」**即可。这是没做代码签名的正常提示，不是文件损坏。
   （如果你更想避免这一步，也可以在 PowerShell 里先执行 `Unblock-File .\*` 解除「来自网络」标记。）
3. 自检：

   ```bash
   node cli.mjs --help
   node cli.mjs --version
   ```

   想少敲几个字：`npm link`（在解压目录里执行一次），之后直接用 `visionqa-replicate`。

## 三、接入（配对）

在 VisionQA 里打开你的房间 → 右栏「接入我的智能体」→ 生成 8 位配对码，然后：

```bash
node cli.mjs login --pair 7KQ2-LMZ9 --server https://visionqa.wavisionai.cn
```

成功后会打印房间名与成员名，并把令牌写到：

- Linux / macOS：`~/.visionqa/replicate.json`，权限 **0600**（只有你能读）
- Windows：同一路径，用 ACL 去掉了继承、只给当前用户（等价于 0600）

令牌只显示这一次，**不要贴群、不要提交到仓库**。泄露了就回房间撤销，再 login 一次。
换机器重新接入时加 `--reclaim`（同名成员会顶掉旧令牌）。

## 四、干活

```bash
# 领一条任务：没有任务时最多挂 25 秒
node cli.mjs claim --wait 25
# 领到会落一个 spec-<jobId>.json，然后：
node cli.mjs run --spec spec-rj_xxx.json

# 或者一步到位，让它一直守着：领到就做，失败不退出（Ctrl+C 停）
node cli.mjs daemon

# 看某条任务的状态
node cli.mjs status --job rj_xxx
```

### 分镜图放哪儿

`run` 按这个顺序找图：

1. 命令行显式给：`--images a.png,b.png`（按给出的顺序）
2. spec 文件旁边的 `shots/` 目录：里面的 `.png / .jpg / .jpeg / .webp / .bmp` 按文件名排序
3. 都没有：一张纯色底 + 标题（标题默认取 spec 的 `intent.keep[0]`，可用 `--title` 覆盖）

其它可调项：`--audio bgm.mp3`（垫音轨）、`--duration 12`（预览时长，默认 min(15, 目标时长)）、
`--keep`（保留 `work/` 中间文件排查问题）。

### 产物在哪

```
replicate-<jobId>/
  final.mp4      成片（h264 / mp4）
  manifest.json  逐步耗时、工具调用与积分、facts、renderer/engine、本机 ffmpeg 版本
  cover.png      交付物里要求时才有
  work/          --keep 时保留的中间文件
```

## 五、出问题时看这里的码

| 现象 | 意思 | 怎么办 |
| --- | --- | --- |
| 401 / `TOKEN_REQUIRED` | 令牌失效或没配对 | 回房间重新拿配对码，`login` 一次 |
| 403 `JOB_LEASE` | 这条任务不在你手上（已被别的执行器领走） | 别抢，重新 `claim` |
| 403 `TOOL_DISABLED` / `TOOL_UNKNOWN` | 平台工具 v1 还没开 | 执行器会本地跳过并写进 manifest，不算失败 |
| 402 `BUDGET_EXCEEDED` | 预算或单工具次数用完了 | 换一条任务；这是平台侧的钱，别硬试 |
| 409 `ASSERT_FAILED` | 成片没通过断言（例如首帧太黑） | 换一张更亮的首图，或换画幅重新 claim |
| 422 `FINISH_INVALID` | 交上去的片子容器/编码/时长/画幅不对 | 看输出里的 checks，按那一项改 |
| `FFMPEG_MISSING` | 找不到 ffmpeg | 装好或用 `VISIONQA_FFMPEG` 指过去 |

## 六、卸载

1. 删掉解压出来的整个目录；
2. 删掉 `~/.visionqa`（令牌与配置都在里面）；
3. Windows 上如果 `npm link` 过：`npm unlink -g visionqa-replicate`。

想立刻让令牌作废（不只是删本地文件）：回房间把那个成员移除 / 撤销令牌。

## 七、升级

用新版 zip 覆盖解压目录即可（`~/.visionqa/replicate.json` 保留，不用重新配对）。
每个包都带 SHA256，收到时先核对：

```bash
# Windows PowerShell
Get-FileHash .\visionqa-replicate-1.0.0.zip -Algorithm SHA256

# Linux / macOS
shasum -a 256 visionqa-replicate-1.0.0.zip
```
