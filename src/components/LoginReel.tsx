// 登录页左侧的参考卷轴（r353）：用 React Bits Pro 的 ElasticReel 原样版（见 components/ElasticReel.tsx）。
// three 走独立 chunk（React.lazy）：首屏先出文字，卷轴晚一步补上，不拖慢登录。
//
// 七格：前五格是内部做过的片子，后两格是**占位**（public/works/slot-06.jpg / slot-07.jpg），
// 等选好合适的图直接换文件即可——文件名不变就不用动这里的代码。
import { Suspense, lazy } from 'react'

const ElasticReel = lazy(() => import('./ElasticReel'))

type Slot = { src: string; alt: string; title: string; subtitle: string }

const ITEMS: Slot[] = [
  { src: '/works/burger-poster.jpg', alt: '餐饮短片的海报画面', title: '餐饮 · 海报', subtitle: '竖版 9:16' },
  { src: '/works/burger-film.jpg', alt: '餐饮短片里的成品镜头', title: '餐饮 · 短片', subtitle: '15 秒成片' },
  { src: '/works/nuts-film.jpg', alt: '坚果短片里的产品镜头', title: '坚果 · 短片', subtitle: '产品特写' },
  { src: '/works/kitty-motion.jpg', alt: '猫咪动效的一帧', title: '猫咪 · 动效', subtitle: '角色动效' },
  { src: '/works/ip-sheet.jpg', alt: 'IP 角色的设定板', title: 'IP · 设定板', subtitle: '形象一致性' },
  // ↓ 占位两格：把 public/works/slot-06.jpg / slot-07.jpg 换成真图即可，标题顺手改一下
  { src: '/works/slot-06.jpg', alt: '待替换的参考图（第六格）', title: '参考 · 待定', subtitle: '占位' },
  { src: '/works/slot-07.jpg', alt: '待替换的参考图（第七格）', title: '参考 · 待定', subtitle: '占位' },
]

export default function LoginReel() {
  return (
    <div className="vq-login-reel">
      <Suspense fallback={<div className="vq-reel vq-reel--loading" />}>
        <ElasticReel
          items={ITEMS}
          /* 尺寸（r353）：比上一版大约 25%——barWidth 68 → 85，容器高由 CSS 的 clamp 给 */
          barWidth={85}
          barHeight={0.66}
          gap={12}
          magnify={1.7}
          lift={1.25}
          influence={200}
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
          ariaLabel="内部参考卷轴：五条已经做过的片子，加两张待替换的占位图。鼠标移过去会放大，点一张可看大图，左右方向键可以切换。"
        />
      </Suspense>
    </div>
  )
}
