# 无限画布：为什么弹密码、能接入什么（讨论稿）

日期：2026-12-04 · 状态：待确认后执行

## 一、为什么弹 Sign in（三层原因，按阻断顺序）

| # | 原因 | 证据 |
| --- | --- | --- |
| 1 | **画布前面的 nginx 有 Basic Auth** | `/etc/nginx/conf.d/canvas.wavisionai.cn.conf`：`auth_basic $bdc_realm; auth_basic_user_file /etc/nginx/.htpasswd-canvas;`，只有带 `bdc_auth` cookie 或走 `/__auth` 才免 |
| 2 | **账号互通（SSO）两端都没开** | 画布侧 `visionqa_trust.py` 要求 `VISIONQA_TRUST_SECRET`；VisionQA 侧要求 `VQ_CANVAS_SHARED_SECRET`。生产两边都没配（`/opt/bdcanvas/.env` 只有 `ENTERPRISE_KEY_SECRET`，`visionqa.service` 里没有任何 `VQ_CANVAS_*` / `BDC_*`）→ `trust_enabled()` 为假，画布只能回落到它自己的登录 |
| 3 | 跨站 cookie 被浏览器拦 | 画布在 `canvas.wavisionai.cn`、工作台在 `visionqa.cn`，属于**不同站点**；`/__auth` 种的 `bdc_auth` 是 `SameSite=Lax`，在 iframe 里不发送 → Basic Auth 每次都弹 |

所以「已连接」那枚绿点是**探活通过**（服务在），不代表登录打通。

## 二、修复方案（三步，缺一不可）

| 步 | 做什么 | 风险 |
| --- | --- | --- |
| 1 | 生成一把 64 位随机密钥，**两端同时配**：画布 `/opt/bdcanvas/.env` 加 `VISIONQA_TRUST_SECRET` / `VISIONQA_TRUST_ISSUER=visionqa` / `VISIONQA_TRUST_AUDIENCE=bd-canvas` / `VISIONQA_HOST_URL=https://visionqa.cn`；`visionqa.service` 加 `VQ_CANVAS_SHARED_SECRET`（同值）+ `BDC_EMBED_URL`；两端重启 | 中（要重启两个服务，签名不符会 401，可回滚） |
| 2 | 去掉画布 nginx 的 Basic Auth（或保留但只在 `/admin` 用）——身份由票据接管 | 低（改一行 + reload） |
| 3 | 域名改用 **canvas.visionqa.cn**：DNS A 记录 + 证书 + nginx server_name（老域名 301 到新域名） | 中（涉及证书签发与 DNS） |

收益：同站（`visionqa.cn` 与 `canvas.visionqa.cn` 属同一 site）→ cookie 不再被拦；画布对自己登录的依赖彻底解除。

## 三、画布自带能力清单（从 `/opt/bdcanvas` 源码与文档实读）

| 能力 | 说明 | 我们能否直接同步接入 |
| --- | --- | --- |
| 无限画布（节点连线） | 画布/多画布、节点拖放、连线、批量运行 | **已接**：画板列表/新建/写笔记（`server/bdc.mjs`） |
| 文生图 / 图生图 | `gpt-image` / `gpt-image-2` / `cgcm-image2`(-lite/-std/-pro/-5) | **已接**：画布出图走我们网关（`/api/gateway/v1/images/generations`） |
| 文生视频 | `text2video`（seedance 系） | **已接**（同上，`/api/gateway/v1`） |
| 图生视频 | `image2video` / `singleImage2video` / `mixed2video` / `frames2video` / `videoEdit2video` | **可直接接**：网关已有 seedance 全家 + 首帧/多模态参考 |
| 多图参考（multi-image） | 一张提示词带多张参考 | **可直接接**：我们 r392 已放开图片多参考（2–16 张） |
| 语音合成 | `volcengine-tts` | 需确认：我们网关目前没有 TTS 通道 |
| 提示词反推 | 图片/视频 → 提示词（Qwen 视觉） | **可直接接**：我们已有视觉链（评审/看图） |
| 视频换脸 / 人脸模糊 | video-face-blur 节点 | 需产品决策（合规风险高） |
| 素材库 / 资产 | 画布内素材、产品卖点文档参与反推 | **部分已接**：我们的「我的资产」与画布素材是两套，可做引用互通 |
| 企业后台 | 用户、额度、生成记录、审计 | 画布自带；我们后台已看到「画布身份」页，可做账号映射 |
| 生成记录 / 媒体备份 | 每次生成落 `media-backups/…/audit` | **可直接接**：回流到我们的数据看板（按 projectId） |
| 模板（画布 → 模板库） | 画布产出可导出为模板 | 需设计：与我们 `decompose` 模板结构对接 |

## 四、建议的接入顺序

1. **SSO + 去 Basic Auth**（本次就能解决「要密码」）；
2. **域名迁移到 canvas.visionqa.cn**（同站 cookie，长期最稳）；
3. 图生视频/多参考/反推 三条通道确认是同一网关口径后，在画布里显式给出「用平台模型」；
4. 生成记录回流到「数据看板」（与 P0-1 一起做）；
5. TTS、换脸单独立项（涉及新通道与合规）。

## 五、需要你确认的一点

域名迁移会短暂影响画布访问（证书签发 + nginx reload，约 1–2 分钟）。要不要**今晚就切**（先 SSO，再域名），还是**先只做 SSO、域名等你有空再切**？

## 执行进展（2026-12-04 16:45）

- ✅ 两端共享密钥已配（`/opt/bdcanvas/.env` 的 `VISIONQA_TRUST_SECRET` 等 4 项；`visionqa.service.d/canvas-trust.conf` 的 `VQ_CANVAS_SHARED_SECRET`），两服务已重启；
- ✅ 画布 nginx Basic Auth 已删除（备份 `canvas.wavisionai.cn.conf.bak-r403`）；
- ✅ 实测：`#/board/vq-mx16c8pl` 在 iframe 里直接进入画布编辑界面，无登录框（截图 `docs/r403-canvas-board.png`）；
- ⏳ `canvas.visionqa.cn` 解析仍未生效：223.5.5.5 与 Cloudflare 均返回 NXDOMAIN（`visionqa.cn` 本身解析正常），需要确认记录是否加在 `visionqa.cn` 这个域里（主机记录 `canvas`、类型 A、值 `139.196.123.28`）；
- ⏳ 企业后台映射：`/enterprise/api/visionqa/users` 目前返回 **0 个用户**（画布侧还没有把票据身份落成企业用户），下一轮排查票据落库与用户映射；
- ⏳ 画布来源的坏画布名（`Load failed: vq-mx16c8pl`）待重命名清理。

### 修正（17:50）：企业后台映射已打通

`/enterprise/api/visionqa/users` 之前返回 0 条，原因不是没人用画布，而是**企业服务进程没有拿到 `VISIONQA_TRUST_SECRET`**（`.env` 没被 systemd 进程读到）→ `_guard()` 直接 401。
补了 `bdc-enterprise.service.d/visionqa-trust.conf`（4 个环境变量）并重启后实测：

```
GET /enterprise/api/visionqa/users  → 200
items: 6 条，含 VisionQA 管理员（usr_DHZnmjNxrF0e，lastLoginAt 2026-12-04 16:25:06）
```

也就是说今天 16:25 那次进入画布**票据交换是真的成功了**（SSO 不是假通）。

### 域名切换完成（2026-12-04 18:30）

| 步 | 结果 |
| --- | --- |
| DNS | `canvas.visionqa.cn` → `139.196.123.28`（阿里云解析，2026-12-04 添加，10 分钟 TTL） |
| 证书 | `certbot --nginx -d canvas.visionqa.cn` 签发成功（`/etc/letsencrypt/live/canvas.visionqa.cn`） |
| nginx | 主块 `server_name` 收为 `canvas.visionqa.cn`；旧域 `canvas.wavisionai.cn` 单独一块 → **301 到新域名** |
| 画布前端 | `vite.config.ts` / `vite.build.config.ts` 的 `allowedHosts` 补 `canvas.visionqa.cn`（否则 Vite 直接 403 Blocked request） |
| 工作台 | `BDC_EMBED_URL=https://canvas.visionqa.cn`（`visionqa.service.d/canvas-trust.conf`） |

实测：

```
https://canvas.visionqa.cn/        → 200
https://canvas.wavisionai.cn/      → 301 → https://canvas.visionqa.cn/
#/board/vq-mx16c8pl 在 iframe 里正常进入画布编辑界面（无登录框）
```

### 追加（18:40）：画布前端可信域名

切域名后发现画布被当成「公开网页访客」：`src/features/startup/runtimeMode.ts` 的 `VITE_TRUSTED_HOSTS` 默认只认 `canvas.wavisionai.cn`，
新域名不在名单里 → 画布退回 localStorage 模式（所以板子是空的、右上角还显示旧域名）。
已给 `bdc-web.service` 加 drop-in：`VITE_TRUSTED_HOSTS=canvas.visionqa.cn,canvas.wavisionai.cn` 并重启，`https://canvas.visionqa.cn/` 200。

待办：画布内部仍有一个名为「Load failed: vq-mx…」的旧标签（画布自己记的开标签会话），需在画布 UI 里重命名/关闭；
以及 `vq-mx16c8pl` 板本身 0 节点，那 16 个节点在 `load-failed-vq-mx16c8pl` 板里，要合并过去。
