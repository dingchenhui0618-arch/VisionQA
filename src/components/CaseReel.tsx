// 案例卷轴（r385）：登录页左侧那套 ElasticReel 搬到首页「模板参考」区。
// 卡片是成片的封面帧；点一张打开播放器（Modal），播放它就是那支成片。
import { Suspense, lazy, useEffect, useRef, useState } from 'react'
import { X } from 'lucide-react'
import { useModalFocus } from './useModalFocus'

const ElasticReel = lazy(() => import('./ElasticReel'))

export interface CaseFilm {
  id: string
  title: string
  poster: string
  video: string
  duration: number
  aspect: string
}

export function CaseReel({ height = 340 }: { height?: number }) {
  const [films, setFilms] = useState<CaseFilm[]>([])
  const [playing, setPlaying] = useState<CaseFilm | null>(null)
  const dialogRef = useRef<HTMLDivElement | null>(null)
  useModalFocus(dialogRef, playing !== null, { initial: 'first', lockScroll: true })

  useEffect(() => {
    let alive = true
    fetch('/works/films/manifest.json')
      .then((response) => (response.ok ? response.json() : []))
      .then((data) => { if (alive && Array.isArray(data)) setFilms(data) })
      .catch(() => { /* 读不到就不显示卷轴，页面其余部分照常 */ })
    return () => { alive = false }
  }, [])

  if (!films.length) return null

  return (
    <>
      <div className="vq-home-reel vq-case-reel" style={{ height }}>
        <Suspense fallback={<div className="vq-reel vq-reel--loading" />}>
          <ElasticReel
            items={films.map((film) => ({
              src: film.poster,
              alt: film.title + ' 的封面帧',
              title: film.title,
              subtitle: film.aspect + ' · ' + Math.round(film.duration / 60) + ':' + String(film.duration % 60).padStart(2, '0'),
            }))}
            barWidth={70}
            barHeight={0.66}
            gap={10}
            magnify={1.7}
            lift={1.2}
            influence={180}
            blur={0.45}
            dim={0.35}
            autoplay="sweep"
            speed={1}
            wheel={false}
            dpr={1.5}
            backgroundColor="#111111"
            ariaLabel="案例成片：鼠标移过去会放大，点一张可以播放那支成片"
            onOpen={(item) => {
              const hit = films.find((film) => film.poster === item.src)
              if (hit) setPlaying(hit)
            }}
          />
        </Suspense>
      </div>

      {playing ? (
        <div className="vq-case-modal" role="dialog" aria-modal="true" aria-label={playing.title} ref={dialogRef}>
          <button type="button" className="vq-case-modal-close" onClick={() => setPlaying(null)} aria-label="关闭">
            <X size={18} />
          </button>
          <video src={playing.video} poster={playing.poster} controls autoPlay playsInline preload="metadata" />
          <p className="vq-case-modal-title">{playing.title}<span>{playing.aspect}</span></p>
        </div>
      ) : null}
    </>
  )
}