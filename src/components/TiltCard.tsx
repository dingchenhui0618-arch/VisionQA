// 登录页右侧的「跟手卡片」（r347）：鼠标在卡片上移动时，整块表单做很小的位移与倾角。
//
// 三条克制（用户明确要求「不要那么大振幅、也不要变形」）：
//   1) 只用 rotateX/rotateY（≤2.6°）与 translate（≤6px）——**不做缩放、不做错切**，
//      所以文字和输入框不会跟着变形；
//   2) 表单一获得焦点就停（打字时页面不许晃），指针离开再恢复；
//   3) 系统开了「减少动态效果」就完全不跟手。
//
// 为什么不用 three.js / WebGL（用户给的 ChromaCard 是 shader 卡）：一个登录页为这点效果
// 多背 600KB 依赖不划算，而且 WebGL 在低端机会抢 GPU 掉帧；我们要的只是「跟手 + 轻微透视」，
// CSS transform 就够，还没有 shader 编译失败的风险。
import { useEffect, useRef, useState } from 'react'
import type { CSSProperties, PointerEvent as ReactPointerEvent, ReactNode } from 'react'

/** 最大倾角（度）：再大就读着晕，表单不是展示品。 */
const MAX_ROTATE = 2.6
/** 最大跟手位移（px）：够看出「它在跟手」，又不至于偏离视觉位置。 */
const MAX_SHIFT = 6

export function TiltCard({ children, className = '' }: { children: ReactNode; className?: string }) {
  const [transform, setTransform] = useState<CSSProperties>({})
  const paused = useRef(false)
  const reduced = useRef(false)

  useEffect(() => {
    const query = window.matchMedia('(prefers-reduced-motion: reduce)')
    reduced.current = query.matches
    const onChange = (event: MediaQueryListEvent) => {
      reduced.current = event.matches
      if (event.matches) setTransform({})
    }
    query.addEventListener?.('change', onChange)
    return () => query.removeEventListener?.('change', onChange)
  }, [])

  const reset = () => setTransform({})

  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (paused.current || reduced.current) return
    const rect = event.currentTarget.getBoundingClientRect()
    if (!rect.width || !rect.height) return
    // -1 .. 1：以卡片中心为原点
    const x = ((event.clientX - rect.left) / rect.width) * 2 - 1
    const y = ((event.clientY - rect.top) / rect.height) * 2 - 1
    const rotateY = x * MAX_ROTATE
    const rotateX = -y * MAX_ROTATE * 0.75
    setTransform({
      transform:
        'perspective(1200px) rotateX(' + rotateX.toFixed(2) + 'deg) rotateY(' + rotateY.toFixed(2) + 'deg) ' +
        'translate3d(' + (x * MAX_SHIFT).toFixed(2) + 'px, ' + (y * MAX_SHIFT * 0.6).toFixed(2) + 'px, 0)',
    })
  }

  return (
    <div
      className={'vq-tilt-card ' + className}
      style={transform}
      onPointerMove={onPointerMove}
      onPointerLeave={reset}
      onFocus={() => {
        paused.current = true
        reset()
      }}
      onBlur={() => {
        paused.current = false
      }}
    >
      {children}
    </div>
  )
}
