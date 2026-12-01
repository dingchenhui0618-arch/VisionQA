// 登录页左侧的「参考资料卷轴」（r350）：内部做过的片子摆成一排，鼠标扫过去会放大、旁边的会变虚。
//
// 这是 ElasticReel（WebGL 着色卡片）的精简版：保留视觉语言——圆角卡片、悬停放大与抬升、
// 邻位模糊压暗、弹性跟随、空闲时自动扫掠；去掉拖拽 / 开合 / 字幕这些登录页用不到的部分。
// 三条纪律：① three 走独立 chunk（调用方用 React.lazy 引入），登录首屏不为它多等；
// ② 尊重「减少动态效果」，开了只画静态一帧；③ WebGL 起不来就退成一排 <img>，不留空洞。
import { useEffect, useRef, useState } from 'react'
import * as THREE from 'three'

export type ReelItem = { src: string; alt: string; title?: string }

type Props = { items: ReelItem[]; height?: number; speed?: number; className?: string }

const VERT = `
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`

const FRAG = `
precision highp float;
uniform sampler2D uImage;
uniform float uAspect;
uniform vec2 uSize;
uniform float uMargin;
uniform float uRadius;
uniform float uFocus;
uniform float uBlur;
uniform float uAlpha;
uniform float uLoaded;
uniform float uDim;
varying vec2 vUv;

float roundBox(vec2 p, vec2 b, float r) {
  vec2 q = abs(p) - b + r;
  return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - r;
}

void main() {
  vec2 full = uSize + 2.0 * uMargin;
  vec2 p = (vUv - 0.5) * full;
  float radius = min(uRadius, 0.5 * min(uSize.x, uSize.y));
  float d = roundBox(p, 0.5 * uSize, radius);
  float px = max(fwidth(d), 1e-4);
  float card = 1.0 - smoothstep(-0.7 * px, 0.7 * px, d);
  if (card < 0.002) discard;

  float scale = max(uSize.y, uSize.x / uAspect);
  vec2 extent = 0.5 * uSize / (scale * vec2(uAspect, 1.0));
  float cx = clamp(uFocus, extent.x, 1.0 - extent.x);
  vec2 uv = vec2(cx, 0.5) + vec2(p.x / (scale * uAspect), p.y / scale);
  vec3 color = texture2D(uImage, uv, max(uBlur * 3.0, 0.0)).rgb;
  color *= 1.0 - uDim;
  gl_FragColor = vec4(color, card * uAlpha * uLoaded);
}
`

export default function ElasticReel({ items, height = 220, speed = 0.7, className = '' }: Props) {
  const hostRef = useRef<HTMLDivElement>(null)
  const itemsRef = useRef(items)
  itemsRef.current = items
  const [failed, setFailed] = useState(false)
  const [ready, setReady] = useState(false)

  useEffect(() => {
    const host = hostRef.current
    const list = itemsRef.current
    if (!host || !list.length) return

    let renderer: THREE.WebGLRenderer
    try {
      renderer = new THREE.WebGLRenderer({ antialias: false, alpha: true, powerPreference: 'low-power' })
    } catch {
      setFailed(true)
      return
    }

    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches
    const canvas = renderer.domElement
    canvas.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;display:block'
    host.appendChild(canvas)
    renderer.setClearColor(0x000000, 0)

    const scene = new THREE.Scene()
    const camera = new THREE.OrthographicCamera(-1, 1, 1, -1, -10, 10)
    const geometry = new THREE.PlaneGeometry(1, 1)
    const loader = new THREE.TextureLoader()
    const blank = new THREE.DataTexture(new Uint8Array([24, 24, 24, 255]), 1, 1)
    blank.needsUpdate = true

    type Bar = { mesh: THREE.Mesh<THREE.PlaneGeometry, THREE.ShaderMaterial>; m: number; mv: number; a: number }
    const bars: Bar[] = []

    list.forEach((item) => {
      const material = new THREE.ShaderMaterial({
        uniforms: {
          uImage: { value: blank as THREE.Texture },
          uAspect: { value: 1.4 },
          uSize: { value: new THREE.Vector2(44, 160) },
          uMargin: { value: 14 },
          uRadius: { value: 10 },
          uFocus: { value: 0.5 },
          uBlur: { value: 0 },
          uAlpha: { value: 0 },
          uLoaded: { value: 0 },
          uDim: { value: 0 },
        },
        vertexShader: VERT,
        fragmentShader: FRAG,
        transparent: true,
        depthTest: false,
        depthWrite: false,
      })
      const mesh = new THREE.Mesh(geometry, material)
      mesh.frustumCulled = false
      scene.add(mesh)
      const texture = loader.load(item.src, (tex) => {
        const image = tex.image as HTMLImageElement | undefined
        if (image && image.naturalWidth) {
          const aspect = image.naturalWidth / Math.max(image.naturalHeight, 1)
          material.uniforms.uAspect.value = Math.min(Math.max(aspect, 0.6), 2.4)
        }
        material.uniforms.uImage.value = tex
        material.uniforms.uLoaded.value = 1
        if (reduce) draw()
      })
      texture.colorSpace = THREE.NoColorSpace
      texture.minFilter = THREE.LinearMipmapLinearFilter
      texture.magFilter = THREE.LinearFilter
      texture.generateMipmaps = true
      bars.push({ mesh, m: 0, mv: 0, a: reduce ? 1 : 0 })
    })

    let width = 0
    let heightPx = 0
    let pointerX = -1
    let pointerInside = false
    let phase = 0
    let last = 0
    let raf = 0
    let visible = true
    let running = true

    const resize = () => {
      const w = Math.max(2, Math.round(host.clientWidth))
      const h = Math.max(2, Math.round(host.clientHeight))
      if (w === width && h === heightPx) return
      width = w
      heightPx = h
      renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.5))
      renderer.setSize(w, h, false)
      camera.left = -w / 2
      camera.right = w / 2
      camera.top = h / 2
      camera.bottom = -h / 2
      camera.updateProjectionMatrix()
      measure()
    }

    /** 悬停位置换算成「第几根」（可为小数）；不在上面返回 -1 */
    const focusIndex = () => {
      if (!pointerInside || pointerX < 0 || !width) return -1
      return (pointerX / width) * bars.length - 0.5
    }

    // 几何量只在尺寸变化时算一次：每帧重算会让卡片随鼠标「挪位置」，看起来就不流畅了。
    // 放大改用 mesh.scale（位置固定），邻居不会被推着走。
    const geo = { restW: 44, pitch: 52, baseH: 150, radius: 10, x0: 0 }
    const measure = () => {
      const n = bars.length
      if (!n || !width) return
      const gap = Math.max(8, Math.round(width * 0.012))
      const side = Math.max(10, Math.round(width * 0.012))
      const avail = width - side * 2
      const restW = Math.max(28, Math.min(56, (avail - gap * (n - 1)) / n))
      geo.restW = restW
      geo.pitch = restW + gap
      geo.baseH = Math.min(heightPx * 0.7, 232)
      geo.radius = Math.max(8, Math.round(restW * 0.24))
      geo.x0 = -((restW + gap) * n - gap) / 2 + restW / 2
    }

    const layout = (focus: number) => {
      const n = bars.length
      if (!n || !width) return
      for (let i = 0; i < n; i += 1) {
        const bar = bars[i]
        const distance = focus < 0 ? 99 : Math.abs(i - focus)
        const proximity = Math.max(0, 1 - distance / 1.5)
        // 宽度 1.28 倍、高度 1.1 倍：够看得出「这张是主角」，又不会挡住邻居
        const w = geo.restW * (1 + 0.28 * bar.m)
        const h = geo.baseH * (1 + 0.1 * bar.m)
        bar.mesh.position.set(geo.x0 + i * geo.pitch, 0, 0)
        bar.mesh.scale.set(w + 28, h + 28, 1)
        const u = bar.mesh.material.uniforms
        u.uSize.value.set(w, h)
        u.uMargin.value = 14
        u.uRadius.value = geo.radius
        u.uAlpha.value = bar.a
        u.uBlur.value = (1 - bar.m) * proximity * 0.6
        // 不在鼠标附近也要能看清：基础压暗只给 4%，模糊/压暗主要发生在悬停时的邻居上
        u.uDim.value = (1 - bar.m) * proximity * 0.38 + (1 - proximity) * 0.04
      }
    }

    const draw = () => {
      layout(focusIndex())
      renderer.render(scene, camera)
    }

    const frame = (time: number) => {
      raf = 0
      if (!running) return
      const dt = last ? Math.min(Math.max((time - last) / 1000, 0), 0.05) : 1 / 60
      last = time
      const focus = focusIndex()
      if (focus < 0) phase += dt * speed
      const sweep = focus < 0 ? (bars.length - 1) / 2 + Math.sin(phase) * ((bars.length - 1) / 2) * 0.8 : focus
      let busy = false
      bars.forEach((bar, index) => {
        const target = Math.max(0, 1 - Math.abs(index - sweep) / 1.35)
        const omega = 8
        bar.mv += (omega * omega * (target - bar.m) - 2 * 0.85 * omega * bar.mv) * dt
        bar.m += bar.mv * dt
        bar.a = Math.min(1, bar.a + dt / 0.4)
        if (Math.abs(bar.m - target) > 0.002 || Math.abs(bar.mv) > 0.002 || bar.a < 1) busy = true
      })
      layout(focus)
      renderer.render(scene, camera)
      if (visible && (busy || focus < 0 || pointerInside)) raf = requestAnimationFrame(frame)
    }

    const start = () => {
      if (reduce || raf) return
      raf = requestAnimationFrame(frame)
    }

    const onMove = (event: PointerEvent) => {
      const rect = host.getBoundingClientRect()
      pointerInside = true
      pointerX = event.clientX - rect.left
      if (reduce) draw()
      else start()
    }
    const onLeave = () => {
      pointerInside = false
      pointerX = -1
      if (reduce) draw()
      else start()
    }

    host.addEventListener('pointermove', onMove)
    host.addEventListener('pointerleave', onLeave)
    const observer = new ResizeObserver(() => {
      resize()
      if (reduce) draw()
      else start()
    })
    observer.observe(host)
    const io = typeof IntersectionObserver === 'undefined' ? null : new IntersectionObserver(([entry]) => {
      visible = entry.isIntersecting
      if (visible) start()
      else if (raf) {
        cancelAnimationFrame(raf)
        raf = 0
      }
    }, { rootMargin: '80px' })
    io?.observe(host)

    resize()
    setReady(true)
    if (reduce) draw()
    else start()

    return () => {
      running = false
      if (raf) cancelAnimationFrame(raf)
      host.removeEventListener('pointermove', onMove)
      host.removeEventListener('pointerleave', onLeave)
      observer.disconnect()
      io?.disconnect()
      bars.forEach((bar) => bar.mesh.material.dispose())
      geometry.dispose()
      blank.dispose()
      renderer.dispose()
      if (!renderer.getContext().isContextLost()) renderer.forceContextLoss()
      canvas.remove()
    }
  }, [speed])

  if (failed) {
    return (
      <div className={'vq-reel vq-reel--fallback ' + className} style={{ height }}>
        {items.map((item) => (
          <img key={item.src} src={item.src} alt={item.alt} title={item.title} loading="lazy" />
        ))}
      </div>
    )
  }

  return (
    <div
      ref={hostRef}
      className={'vq-reel ' + className}
      style={{ height }}
      role="img"
      aria-label={'内部参考：' + items.map((item) => item.title || item.alt).join('、')}
      data-ready={ready ? '1' : '0'}
    />
  )
}
