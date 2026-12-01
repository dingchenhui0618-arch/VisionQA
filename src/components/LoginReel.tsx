// 登录页左侧的参考卷轴（r352）：用 React Bits Pro 的 ElasticReel 原样版（见 components/ElasticReel.tsx）。
// three 走独立 chunk（React.lazy）：首屏先出文字，卷轴晚一步补上，不拖慢登录。
import { Suspense, lazy } from 'react'

const ElasticReel = lazy(() => import('./ElasticReel'))

/** 内部做过的片子：尺寸跟着登录页这条 640 宽的内容线走（用户允许调大小）。 */
const ITEMS = [
  { src: '/works/burger-poster.jpg', alt: '餐饮短片的海报画面', title: '餐饮 · 海报', subtitle: '竖版 9:16' },
  { src: '/works/burger-film.jpg', alt: '餐饮短片里的成品镜头', title: '餐饮 · 短片', subtitle: '15 秒成片' },
  { src: '/works/nuts-film.jpg', alt: '坚果短片里的产品镜头', title: '坚果 · 短片', subtitle: '产品特写' },
  { src: '/works/kitty-motion.jpg', alt: '猫咪动效的一帧', title: '猫咪 · 动效', subtitle: '角色动效' },
  { src: '/works/ip-sheet.jpg', alt: 'IP 角色的设定板', title: 'IP · 设定板', subtitle: '形象一致性' },
]

export default function LoginReel() {
  return (
    <div className="vq-login-reel">
      <Suspense fallback={<div className="vq-reel vq-reel--loading" />}>
        <ElasticReel
          items={ITEMS}
          /* 尺寸：这条内容线 640 宽、这块高 300；卡片比默认略宽一点，五张正好铺满 */
          barWidth={68}
          barHeight={0.62}
          gap={12}
          magnify={1.8}
          lift={1.25}
          influence={170}
          openSize={0.62}
          elasticity={0.3}
          blur={0.45}
          dim={0.4}
          rim={0.14}
          autoplay="sweep"
          speed={1.1}
          /* 登录页不要滚轮劫持：整页还能正常滚 */
          wheel={false}
          dpr={1.5}
          backgroundColor="#111111"
          ariaLabel="内部参考：餐饮海报、餐饮短片、坚果短片、猫咪动效、IP 设定板。鼠标移过去会放大，点一张可看大图，左右方向键可以切换。"
        />
      </Suspense>
    </div>
  )
}
