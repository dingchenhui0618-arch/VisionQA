// 登录页左侧的参考卷轴：把内部做过的片子摆进去（r350）。
// three 走独立 chunk（React.lazy）：首屏先出文字，卷轴晚几十毫秒补上，不拖慢登录。
import { Suspense, lazy } from 'react'

const ElasticReel = lazy(() => import('./ElasticReel'))

const ITEMS = [
  { src: '/works/burger-poster.jpg', alt: '餐饮短片的海报画面', title: '餐饮 · 海报' },
  { src: '/works/burger-film.jpg', alt: '餐饮短片里的成品镜头', title: '餐饮 · 短片' },
  { src: '/works/nuts-film.jpg', alt: '坚果短片里的产品镜头', title: '坚果 · 短片' },
  { src: '/works/kitty-motion.jpg', alt: '猫咪动效的一帧', title: '猫咪 · 动效' },
  { src: '/works/ip-sheet.jpg', alt: 'IP 角色的设定板', title: 'IP · 设定板' },
]

export default function LoginReel() {
  return (
    <div className="vq-login-reel">
      <Suspense fallback={<div className="vq-reel vq-reel--loading" />}>
        <ElasticReel items={ITEMS} height={196} speed={0.55} />
      </Suspense>
    </div>
  )
}
