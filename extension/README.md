# VisionQA 采集端（Chrome 扩展 · MV3）

把你在各平台**自己账号**的作品数据，按天送进 VisionQA 的数据看板。

**只读**：不点赞、不评论、不发布、不改任何内容；平台的 Cookie 不出浏览器——我们只把数字发回 VisionQA。

## 装（30 秒）

1. 打开 `chrome://extensions`，右上角开「开发者模式」；
2. 点「加载已解压的扩展程序」，选这个 `extension/` 目录（或用 release 里的 zip 解压出来的目录）；
3. 点扩展图标，粘贴数据看板里生成的 `vqi_…` 密钥，选平台，保存；
4. 保持该平台**已登录**，点「立即采集」。成功后会显示「已上报 N 条作品」。

之后扩展每 6 小时自动跑一次（可以在弹窗里关掉）。采集到的是**当天累计值**：播放、点赞、评论、分享、收藏、粉丝。

## 它到底怎么工作

```
chrome.alarms（每 6 小时 / 手动触发）
  → 打开或复用该平台的后台页面（创作中心 / 稿件管理 / 频道内容）
  → chrome.scripting 注入 content.js（在你的登录态里跑）
  → 按行读作品 + 标签对应的数字（播放 / 点赞 / 评论 / 分享 / 收藏 / 粉丝）
  → POST https://visionqa.cn/api/insights/ingest（Bearer vqi_…）
```

服务端不登录任何平台、不保存平台密码；一枚密钥只对应一个账号，作废后重新生成即可。

## 支持的平台与页面

| 平台 | 页面 |
| --- | --- |
| 抖音 | `creator.douyin.com` → 作品管理 |
| 小红书 | `creator.xiaohongshu.com` → 笔记管理 |
| B站 | `member.bilibili.com` → 稿件管理 |
| 快手 | `cp.kuaishou.com` → 作品管理 |
| 视频号 | `channels.weixin.qq.com` → 内容管理 |
| YouTube | `studio.youtube.com` → 内容 |
| X | `x.com`（只读到当前可见推文的数字） |

## 已知边界（如实写）

- **解析是 heuristics**：平台一改版，某些页面会读不到（结果会是 0 条 + 明确提示），不会静默上报错误数字。
- **必须已登录**：扩展用的是你自己的登录态；掉登录会提示「页面没有返回采集结果」。
- **没有链接的作品会被丢弃**：服务端按链接去重，没链接的没法去重，扩展直接不报。
- **一台机器一个平台一个账号**：同一平台多账号要分浏览器 profile，或用不同机器。
- **测试覆盖**：`test/insight-adapters.test.mjs` 用夹具 HTML 验解析逻辑（7 条，含反证）；
  **没有在真实账号上跑过全平台**——第一次上真机时建议先在一个平台验证一遍，再开自动采集。

## 文件

| 文件 | 作用 |
| --- | --- |
| `manifest.json` | MV3 声明：storage / alarms / tabs / scripting + 7 个平台的 host 权限 |
| `background.js` | 定时器、开页面、注入、上报、错误分类（401 停止重试） |
| `content.js` | 在平台页面里跑的解析器（数字口径、标签抽取、各平台适配器） |
| `popup.*` | 弹窗：填密钥、选平台、立即采集、显示上次结果 |

## 打包

```bash
node scripts/pack-extension.mjs   # 产出 dist-installer/visionqa-insight-extension-<版本>.zip + SHA256SUMS.txt
```
