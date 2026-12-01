# legacy/visionqa-plugin —— 早期形态（已并入）

这里是 **2026-10 的视觉评审插件**：可嵌入 Chrome / MCP / 桌面宿主的评审插件，
接收宿主传入的截图、DOM 摘要与 revision，输出可追溯的视觉判断、证据锚点与有界修正方向。

它已经**不再单独维护**：2026-12-01 合并进本仓库（保留完整提交历史），原仓库
`github.com/dingchenhui0618-arch/VisionQA` 已归档。当前产品请回到 [根目录 README](../../README.md)。

## 为什么留着它

1. **评审契约 schema**：`contracts/` 下的 `visual-review-v0.1/v0.2`、`host-capture-v0.1/v0.2`、
   `observation-envelope-v0.1`、`review-profile-v0.1`、`code-review-v0.1` 仍在描述评审的形状；
2. **安全模型的原型**：「默认 Mock、真实 Provider 五道门」的做法最早在这里成形（`SECURITY.md`）；
3. **宿主边界的实现参考**：Chrome 扩展、MCP 适配、Electron 桌面壳与 provider 边界的最小实现。

## 它不参与本仓库的门禁

根目录的 `npm test / tsc -b / oxlint` **不覆盖这个目录**：它有自己的 `package.json`、
自己的 CI（`.github/workflows/ci.yml` 只在原仓库的默认分支上跑，放在这里不会触发）与自己的构建脚本。
要单独跑它，进到 `legacy/visionqa-plugin/web` 按它的 README 来。

## 边界（沿用当时的说法，一字不改）

- 默认 Provider 是 Mock / fixture；任何 fixture 结果都不代表模型准确率或客户采用；
- 桌面 Alpha 未签名，不是生产安装包；渲染进程不拥有任意文件、命令或源码写入权限；
- 源码仓库不保存 API key、`.env`、客户图片或开发日志——合并检查已复核，当前树与历史里都没有真实密钥。
