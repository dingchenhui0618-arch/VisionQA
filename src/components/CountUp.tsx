// 数字滚动（参考 React Bits 的 CountUp；原版依赖 motion/react，这里用 rAF 复刻同样的观感，不再引依赖）。
// 约定：进入视口才动；prefers-reduced-motion 直接显示终值；保留 separator 千分位。
import { useEffect, useRef, useState } from 'react'

type Props = {
  end: number
  duration?: number
  separator?: string
  className?: string
}

const easeOut = (t: number) => 1 - (1 - t) ** 3

export function CountUp({ end, duration = 1100, separator = ',', className = '' }: Props) {
  const [value, setValue] = useState(0)
  const [started, setStarted] = useState(false)
  const ref = useRef<HTMLSpanElement | null>(null)

  useEffect(() => {
    const node = ref.current
    if (!node) return undefined
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) { setValue(end); return undefined }
    const observer = new IntersectionObserver((entries) => {
      entries.forEach((entry) => { if (entry.isIntersecting) { setStarted(true); observer.disconnect() } })
    }, { threshold: 0.4 })
    observer.observe(node)
    return () => observer.disconnect()
  }, [end])

  useEffect(() => {
    if (!started) return undefined
    let raf = 0
    const startedAt = performance.now()
    const step = (now: number) => {
      const t = Math.min(1, (now - startedAt) / duration)
      setValue(Math.round(end * easeOut(t)))
      if (t < 1) raf = window.requestAnimationFrame(step)
    }
    raf = window.requestAnimationFrame(step)
    return () => window.cancelAnimationFrame(raf)
  }, [started, end, duration])

  const text = Number.isFinite(value) ? value.toLocaleString('en-US') : '—'
  const shown = separator === ',' ? text : text.split(',').join(separator)
  return <span ref={ref} className={'vq-countup ' + className}>{shown}</span>
}
