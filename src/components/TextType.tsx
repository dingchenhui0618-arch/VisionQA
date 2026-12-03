// 打字机标题（r389）：用户给的 TextType 源码移植版。
//
// 与源码的差别只有两处，都为了适配本站：
//   1. 光标闪烁改用 CSS 动画（本站不引 gsap，一个光标不值得多 70KB 依赖）；
//   2. 尊重 prefers-reduced-motion：开了减弱动态效果就直接显示整句，不做打字。
import { createElement, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import '../styles/text-type.css'

export interface TextTypeProps {
  text: string | string[]
  as?: string
  typingSpeed?: number
  initialDelay?: number
  pauseDuration?: number
  deletingSpeed?: number
  loop?: boolean
  className?: string
  showCursor?: boolean
  hideCursorWhileTyping?: boolean
  hideCursorWhenDone?: boolean
  cursorCharacter?: string | ReactNode
  cursorClassName?: string
  cursorBlinkDuration?: number
  textColors?: string[]
  variableSpeed?: { min: number; max: number }
  onSentenceComplete?: (sentence: string, index: number) => void
  startOnVisible?: boolean
  reverseMode?: boolean
}

function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || !window.matchMedia) return false
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches
}

export function TextType({
  text,
  as: Component = 'div',
  typingSpeed = 50,
  initialDelay = 0,
  pauseDuration = 2000,
  deletingSpeed = 30,
  loop = true,
  className = '',
  showCursor = true,
  hideCursorWhileTyping = false,
  hideCursorWhenDone = false,
  cursorCharacter = '|',
  cursorClassName = '',
  cursorBlinkDuration = 0.5,
  textColors = [],
  variableSpeed,
  onSentenceComplete,
  startOnVisible = false,
  reverseMode = false,
  ...props
}: TextTypeProps) {
  const textArray = useMemo(() => (Array.isArray(text) ? text : [text]), [text])
  const [displayedText, setDisplayedText] = useState('')
  const [currentCharIndex, setCurrentCharIndex] = useState(0)
  const [isDeleting, setIsDeleting] = useState(false)
  const [currentTextIndex, setCurrentTextIndex] = useState(0)
  const [isVisible, setIsVisible] = useState(!startOnVisible)
  const [done, setDone] = useState(false)
  const [reduced, setReduced] = useState(false)
  const containerRef = useRef<HTMLElement | null>(null)

  // 减弱动态效果：整句直接出现，后面所有计时器都不启动
  useEffect(() => { setReduced(prefersReducedMotion()) }, [])

  useEffect(() => {
    if (!reduced) return
    setDisplayedText(textArray[0] || '')
    setDone(true)
  }, [reduced, textArray])

  useEffect(() => {
    if (!startOnVisible || !containerRef.current) return
    const observer = new IntersectionObserver(
      (entries) => { entries.forEach((entry) => { if (entry.isIntersecting) setIsVisible(true) }) },
      { threshold: 0.1 },
    )
    observer.observe(containerRef.current)
    return () => observer.disconnect()
  }, [startOnVisible])

  const getRandomSpeed = useCallback(() => {
    if (!variableSpeed) return typingSpeed
    const { min, max } = variableSpeed
    return Math.random() * (max - min) + min
  }, [variableSpeed, typingSpeed])

  useEffect(() => {
    if (!isVisible || reduced) return
    let timeout: ReturnType<typeof setTimeout> | undefined
    const currentText = textArray[currentTextIndex]
    const processedText = reverseMode ? currentText.split('').reverse().join('') : currentText

    const step = () => {
      if (isDeleting) {
        if (displayedText === '') {
          setIsDeleting(false)
          if (currentTextIndex === textArray.length - 1 && !loop) return
          onSentenceComplete?.(textArray[currentTextIndex], currentTextIndex)
          setCurrentTextIndex((prev) => (prev + 1) % textArray.length)
          setCurrentCharIndex(0)
          timeout = setTimeout(() => {}, pauseDuration)
        } else {
          timeout = setTimeout(() => setDisplayedText((prev) => prev.slice(0, -1)), deletingSpeed)
        }
      } else if (currentCharIndex < processedText.length) {
        timeout = setTimeout(() => {
          setDisplayedText((prev) => prev + processedText[currentCharIndex])
          setCurrentCharIndex((prev) => prev + 1)
        }, variableSpeed ? getRandomSpeed() : typingSpeed)
      } else if (textArray.length >= 1) {
        if (!loop && currentTextIndex === textArray.length - 1) {
          setDone(true)
          return
        }
        timeout = setTimeout(() => setIsDeleting(true), pauseDuration)
      }
    }

    if (currentCharIndex === 0 && !isDeleting && displayedText === '') {
      timeout = setTimeout(step, initialDelay)
    } else {
      step()
    }
    return () => { if (timeout) clearTimeout(timeout) }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentCharIndex, displayedText, isDeleting, typingSpeed, deletingSpeed, pauseDuration, textArray, currentTextIndex, loop, initialDelay, isVisible, reverseMode, reduced])

  const typingNow = currentCharIndex < textArray[currentTextIndex].length || isDeleting
  const shouldHideCursor = (hideCursorWhileTyping && typingNow) || (hideCursorWhenDone && done)
  const color = textColors.length ? textColors[currentTextIndex % textColors.length] : 'inherit'
  const rootClass = 'text-type ' + className
  const cursorClass = 'text-type__cursor ' + cursorClassName + (shouldHideCursor ? ' text-type__cursor--hidden' : '')

  return createElement(
    Component as string,
    { ref: containerRef, className: rootClass.trim(), ...props },
    createElement('span', { className: 'text-type__content', style: { color } }, displayedText),
    showCursor
      ? createElement(
          'span',
          {
            className: cursorClass.trim(),
            style: { animationDuration: String(cursorBlinkDuration * 2) + 's' },
            'aria-hidden': true,
          },
          cursorCharacter,
        )
      : null,
  )
}

export default TextType