# VisionQA 本机采集代理（小红书等「页面有表、接口有签名墙」的平台）

麦田同款形态：**用你本机已登录的 Chrome** 打开平台的数据页，把页面上的表原样回传，
服务端用同一套列名规则解析入库。不碰平台签名接口、不装浏览器扩展、不占服务器内存。

## 一次性准备

1. 数据看板「授权账号」→ 选小红书 → 生成 `vqi_…` 采集密钥（只显示一次）；
2. 把密钥填进 `scripts/visionqa-collector/config.json` 的 `collectKey`（这个文件已 gitignore，不会入库）。

## 登录一次（之后 profile 保留登录态）

```bash
node scripts/visionqa-collector/collector.mjs login
```

会打开一个**专用 Chrome 窗口**（独立 profile，不动你日常浏览的那个），停在
`creator.xiaohongshu.com/statistics/data-analysis`（数据看板 → 笔记数据）。在这个窗口里登录小红书，然后关掉窗口。

## 采一次

```bash
node scripts/visionqa-collector/collector.mjs run
```

无头模式跑同一个 profile：打开数据页 → 等表格渲染 → 把表转成 TSV → `POST /api/insights/ingest`（带 `vqi_` 密钥）→
服务端解析、按「标题+日期」去重、写当天快照。输出形如 `[collector] 已上报：14 条作品`。

## 看状态

```bash
node scripts/visionqa-collector/collector.mjs status
```

输出配置（密钥打码）与上一次采集结果（`state.json`）。

## 已知边界（如实写）

- **页面表格是唯一数据源**：小红书改版换了列名，需要改 `server/insights.mjs` 的 `COLUMN_ALIASES`（解析在服务端，只维护一处）；
- **必须保持登录态**：profile 里的登录过期后，重新跑一次 `login`；
- **只读**：脚本只读页面表格与 `POST` 上报，不点任何发布/删除按钮；
- **只在数据页有数据**：小红书「笔记管理」页不显示播放点赞，数据只在「数据看板 → 笔记数据」；
- 抖音与 B站不需要它：那两个平台在**服务端**用登录态接口采集（更快、更稳）。

## 平台与页面（2026-12-03 实测）

| 平台 | 页面 | 抽取方式 | 状态 |
| --- | --- | --- | --- |
| 小红书 | `/statistics/data-analysis` + `/statistics/fans-data` | 表格 → TSV；粉丝正则「总粉丝数」 | ✅ 已出数（5 条 / 2,638 播放 / 96 粉） |
| 快手 | `/article/manage/video` | 卡片行 → TSV（无 table） | ⚠️ 已接；账号当前 0 作品，页面无可读行（会明确报 NO_ROWS） |
| 视频号 | `/platform/post/list` | 待验证 | ❌ 窗口停在登录壳（需要扫码） |
| YouTube | Studio | — | ⏸ 用户决定先不做 |
| X | `/home` | — | ⏸ 用户决定先不做（数据分析要 Premium） |
