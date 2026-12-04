# 架构决策记录（ADR）

## ADR-001 · 主题色的唯一权威在 `tokens.css`
- 背景：r382 调文字对比度时改了 `tokens.css`，线上「没变化」——`shell.css` 与 `agents.css` 各自把 `--muted/--faint` 又写了一遍字面值，把它盖掉了。
- 决策：任何主题色 token 的**字面值**只在 `tokens.css` 定义一次；其他文件只允许 `var(--token)` 别名。
- 强制：`test/theme-ssot.test.mjs`（含反证：字面值会被抓、别名不会被抓）。

## ADR-002 · 仓库按 LF 归一，worktree 也必须 LF
- 背景：在 Windows 上新建 worktree 时 `core.autocrlf=true` 会把检出文件写成 CRLF，而约 4 个「反证型」测试按 LF 文本做锚点替换，于是**同一份代码在 worktree 里红、在主仓里绿**。
- 决策：仓库根加 `.gitattributes`（`* text=auto eol=lf`）；新建 worktree 后先 `git config core.autocrlf false` 再 `git rm --cached -r . && git reset --hard`。
- 影响：并行 agent 各自开 worktree 时不再出现「幽灵失败」。

## ADR-003 · 架构事实用脚本产出，不靠口口相传
- 背景：页面是否可达、有没有循环依赖、哪些文件过大，过去只能靠人记。
- 决策：`scripts/arch/scan.mjs` 产出机器可读报告；`test/architecture.test.mjs` 把「无循环依赖、无跨层依赖、无新增死页面」变成 CI 门槛。
- 代价：扫描是文本级启发式（正则），对动态 import 不敏感；接受这个近似，因为它能挡住 99% 的日常退化。
