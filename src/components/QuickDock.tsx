// 悬浮工具条（React Bits 的 Dock 形态）：常驻在正文底部，放 4 个高频入口。
// 只在「内容页」出现——快捷创作与画布自己有底部控件，叠上去会打架。
import { Clapperboard, Infinity as InfinityIcon, Radar, Wand2 } from 'lucide-react'
import type { Page } from '../domain/types'
import '../styles/dock.css'

const DOCK_ITEMS: { page: Page; label: string; icon: typeof Wand2 }[] = [
  { page: 'agents', label: '快捷创作', icon: Wand2 },
  { page: 'board', label: '无限画布', icon: InfinityIcon },
  { page: 'radar', label: '爆款雷达', icon: Radar },
  { page: 'projects', label: '我的作品', icon: Clapperboard },
]

// 这些页面底部已有输入区或画布工具条，Dock 让位
const HIDDEN_ON: Page[] = ['agents', 'board', 'canvas', 'agent-editor']

export function QuickDock({ activePage, onNavigate }: { activePage: Page; onNavigate: (page: Page) => void }) {
  if (HIDDEN_ON.includes(activePage)) return null
  return (
    <nav className="vq-dock" aria-label="常用入口">
      {DOCK_ITEMS.map((item) => {
        const Icon = item.icon
        const active = activePage === item.page
        return (
          <button
            key={item.page}
            type="button"
            className={'vq-dock-item' + (active ? ' is-active' : '')}
            onClick={() => onNavigate(item.page)}
            aria-label={item.label}
            title={item.label}
          >
            <Icon size={17} aria-hidden="true" />
            <span>{item.label}</span>
          </button>
        )
      })}
    </nav>
  )
}
