// 光标跟随光斑卡片（来自 React Bits 的 SpotlightCard，按本站 token 与动效约定改写）。
// 原组件 10KB、带 6 个 ref 与大量状态；这里保留「跟随指针的径向光斑 + 描边辉光 + 可选颗粒」三件事，
// 去掉 beam 形状与点击闪光，接口收敛成 { children, color, size, intensity, theme }。
import { useCallback, useEffect, useRef } from 'react'
import '../styles/spotlight-card.css'

type Props = {
  children: React.ReactNode
  className?: string
  /** 光斑颜色，默认取站点强调色 */
  color?: string
  /** 光斑半径（px） */
  size?: number
  /** 光斑强度 0–1 */
  intensity?: number
  /** light 走白底卡片，dark 走深色卡片 */
  theme?: 'light' | 'dark'
}

export function SpotlightCard({ children, className = '', color, size = 260, intensity = 0.18, theme = 'light' }: Props) {
  const rootRef = useRef<HTMLDivElement | null>(null)
  const lightRef = useRef<HTMLDivElement | null>(null)
  const edgeRef = useRef<HTMLDivElement | null>(null)

  const paint = useCallback((x: number, y: number, alpha: number) => {
    const light = lightRef.current
    const edge = edgeRef.current
    if (!light || !edge) return
    const tint = color || (theme === 'dark' ? '255, 255, 255' : '91, 91, 214')
    const rgb = tint.includes('rgb') ? tint : tint.split(',').length === 3 ? tint : '91, 91, 214'
    light.style.background = `radial-gradient(circle ${size}px at ${x}px ${y}px, rgba(${rgb}, ${alpha}) 0%, rgba(${rgb}, 0) 68%)`
    edge.style.background = `radial-gradient(circle ${size * 1.2}px at ${x}px ${y}px, rgba(${rgb}, ${alpha * 1.6}) 0%, rgba(${rgb}, 0) 62%)`
  }, [color, size, theme])

  useEffect(() => {
    const root = rootRef.current
    if (!root) return undefined
    const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false
    if (reduced) return undefined
    let raf = 0
    const target = { x: 0, y: 0, on: false }
    const current = { x: 0, y: 0, a: 0 }
    const onMove = (event: PointerEvent) => {
      const rect = root.getBoundingClientRect()
      target.x = event.clientX - rect.left
      target.y = event.clientY - rect.top
      target.on = true
    }
    const onLeave = () => { target.on = false }
    const tick = () => {
      current.x += (target.x - current.x) * 0.18
      current.y += (target.y - current.y) * 0.18
      current.a += ((target.on ? intensity : 0) - current.a) * 0.12
      if (Math.abs(current.a) > 0.002) paint(current.x, current.y, Math.max(0, current.a))
      else if (current.a <= 0.002) { lightRef.current && (lightRef.current.style.background = 'none'); edgeRef.current && (edgeRef.current.style.background = 'none') }
      raf = window.requestAnimationFrame(tick)
    }
    root.addEventListener('pointermove', onMove)
    root.addEventListener('pointerleave', onLeave)
    raf = window.requestAnimationFrame(tick)
    return () => {
      root.removeEventListener('pointermove', onMove)
      root.removeEventListener('pointerleave', onLeave)
      window.cancelAnimationFrame(raf)
    }
  }, [intensity, paint])

  return (
    <div ref={rootRef} className={'spotlight-card spotlight-card--' + theme + ' ' + className}>
      <div ref={edgeRef} className="spotlight-card__edge" aria-hidden="true" />
      <div ref={lightRef} className="spotlight-card__light" aria-hidden="true" />
      <div className="spotlight-card__body">{children}</div>
    </div>
  )
}
