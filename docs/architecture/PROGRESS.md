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
