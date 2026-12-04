// 展示层格式化（arch/SSOT）：数量、时长、字节的唯一权威实现。
//
// 为什么搬到这里：以前 `formatCount` / `formatDuration` 长在 `src/api/radar.ts`（API 层不该有展示逻辑），
// 而 `formatBytes` 在三个页面里各写了一份（AssetsPage / AgentsPage / admin/SystemSection）。
//
// 语义边界（不要为了「统一」把它们并掉）：
//   · formatCount / formatClock —— 公开互动数据的展示（万/亿、mm:ss）；
//   · formatBytes —— 文件与存储体积（B/KB/MB/GB/TB），空值说法由调用方给（`—` 还是 `0 B`）；
//   · formatSeconds —— 素材时长的短写法（1.5s），与 mm:ss 那个是两码事；
//   · 运行记录里的毫秒时长在 admin/data 里另有实现（口径不同，保持独立）。

/** 公开互动数：0 以下归 0；过万用「万」，过亿用「亿」，小数去掉多余的 .0 */
export function formatCount(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '0'
  if (value >= 100000000) return (value / 100000000).toFixed(1).replace(/\.0$/, '') + '亿'
  if (value >= 10000) return (value / 10000).toFixed(1).replace(/\.0$/, '') + '万'
  return String(value)
}

/** 秒数 → mm:ss（无有效值是 `--`） */
export function formatMediaClock(seconds: number | null | undefined): string {
  if (!seconds || seconds <= 0) return '--'
  const total = Math.round(seconds)
  const minutes = Math.floor(total / 60)
  const rest = total % 60
  return minutes ? minutes + ':' + String(rest).padStart(2, '0') : '0:' + String(rest).padStart(2, '0')
}

/** 秒数 → 「1.5s」（素材时长；无有效值给空串，让调用方自己决定不显示） */
export function formatClipSeconds(seconds: number | null | undefined): string {
  if (!seconds || !Number.isFinite(seconds)) return ''
  return (Math.round(seconds * 10) / 10).toFixed(1) + 's'
}

export interface FormatBytesOptions {
  /** 无效值时显示什么：默认 `—`；聊天行里习惯给 `0 B` */
  empty?: string;
  /** 数字与单位之间用不换行空格（窄屏那一行不许把 KB 挤下去） */
  nbsp?: boolean;
}

/** 字节数 → B / KB / MB / GB / TB（唯一实现；空值说法由调用方给） */
export function formatBytes(value: number | null | undefined, options: FormatBytesOptions = {}): string {
  const gap = options.nbsp ? '\u00A0' : ' '
  const empty = options.empty ?? '—'
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return empty
  if (value === 0) return options.empty ? '0' + gap + 'B' : empty
  if (value < 1024) return String(value) + gap + 'B'
  const units = ['KB', 'MB', 'GB', 'TB']
  let size = value / 1024
  let index = 0
  while (size >= 1024 && index < units.length - 1) {
    size /= 1024
    index += 1
  }
  return size.toFixed(size >= 10 ? 0 : 1) + gap + units[index]
}

/** ISO 时间 → 本地 HH:mm（对话记录里的时间戳；无效值给空串） */
export function formatIsoClock(iso: string | null | undefined): string {
  if (!iso) return ''    
  const date = new Date(iso)
  if (!Number.isFinite(date.getTime())) return ''    
  const pad = (n: number) => String(n).padStart(2, '0')    
  return pad(date.getHours()) + ':' + pad(date.getMinutes())
}