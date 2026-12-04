// 卡片轻微三维倾角（思路来自 React Bits 的 Tilted Card）：事件挂在网格容器上，
// 指针命中哪张 `.tilt-card` 就只改那一张的 transform —— 不包一层 DOM，也不改卡片自身的标签与结构。
// 约定：2–4 度、无镜面反光；粗指针设备与 prefers-reduced-motion 直接不启用。
import { useCallback, useRef } from 'react'

type Options = { maxDeg?: number; scale?: number }

export function useTiltGroup({ maxDeg = 3, scale = 1.01 }: Options = {}) {
  const containerRef = useRef<HTMLElement | null>(null)
  const activeRef = useRef<HTMLElement | null>(null)

  const enabled = () => {
    if (typeof window === 'undefined') return false
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return false
    return window.matchMedia?.('(pointer: fine)').matches ?? true
  }

  const reset = useCallback(() => {
    const node = activeRef.current
    if (node) node.style.transform = 'perspective(900px) rotateX(0deg) rotateY(0deg) scale(1)'
    activeRef.current = null
  }, [])

  const onPointerMove = useCallback((event: React.PointerEvent<HTMLElement>) => {
    if (!enabled()) return
    const target = event.target as HTMLElement | null
    const card = target?.closest?.('.tilt-card') as HTMLElement | null
    if (!card) { reset(); return }
    if (activeRef.current && activeRef.current !== card) reset()
    activeRef.current = card
    const rect = card.getBoundingClientRect()
    const px = (event.clientX - rect.left) / rect.width - 0.5
    const py = (event.clientY - rect.top) / rect.height - 0.5
    card.style.transform =
      'perspective(900px) rotateX(' + (-py * maxDeg * 2).toFixed(2) + 'deg) rotateY(' + (px * maxDeg * 2).toFixed(2) + 'deg) scale(' + scale + ')'
  }, [maxDeg, scale, reset])

  const onPointerLeave = useCallback(() => reset(), [reset])

  return { containerRef, onPointerMove, onPointerLeave }
}
