import { useEffect, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import { ArrowRight, Eye, EyeOff, Loader2, Lock, Mail, ScanSearch, ShieldCheck, Smartphone, User } from 'lucide-react'
import {
  AuthError,
  DEFAULT_MIN_PASSWORD_LENGTH,
  EXAMPLE_EMAIL,
  NAME_MAX_LENGTH,
  TwoFactorRequired,
  register as registerAccount,
} from '../auth/session'
import type { RegisterInput, Session, SignInInput, SmsSignInInput } from '../auth/session'
import { forgotPassword, getAuthConfig, sendSmsCode } from '../api/auth'
import type { SmsLoginConfig } from '../api/auth'
import { useSiteInfo, useUiMode } from '../api/app'
import { FeedbackModal } from '../components/FeedbackModal'
import { TiltCard } from '../components/TiltCard'
import '../styles/shell.css'

type Mode = 'signin' | 'signup'

type FormErrors = { email?: string; phone?: string; password?: string; name?: string; terms?: string; code?: string; form?: string }

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

// r347：邀请码从注册流程里整段拿掉（自助注册已经开放）。#/register 仍然直接进注册态，
// 但地址里带的 ?code= 不再消费——老邀请链接打开也只是进到注册页，不会报「码无效」。
function signupFromHash(): boolean {
  if (typeof window === 'undefined') return false
  const raw = window.location.hash.replace(/^#/, '')
  const [pathPart] = raw.split('?')
  return /^\/register\b/.test(pathPart)
}

// 注册成功后把 #/register 收拾干净：工作台已经进来了，地址栏不该还挂着注册地址。
function leaveAuthLink(): void {
  if (/^#\/(?:register|login)(?:[?]|$)/.test(window.location.hash)) {
    window.history.replaceState(null, '', '#/overview')
  }
}

type Props = {
  notice?: string
  onSignIn: (input: SignInInput) => Promise<Session>
  /** 手机号验证码登录：后台配了短信通道才用得上，没配时页面不出现这个切换 */
  onSignInSms?: (input: SmsSignInInput) => Promise<Session>
  /**
   * 宿主的注册入口（useSession().register）。未接线时回退成「注册 + 登录」两次请求：
   * 后端注册已下发 cookie，回退路径只是为了让页面在宿主补齐之前也能用。
   */
  onRegister?: (input: RegisterInput) => Promise<Session>
  /** 两步验证第二步：拿到 challenge 后换会话 */
  onVerifyTwoFactor?: (challenge: string, code: string, remember: boolean) => Promise<Session>
}

export function LoginPage({ notice, onSignIn, onSignInSms, onRegister, onVerifyTwoFactor }: Props) {
  const { internal } = useUiMode()
  const site = useSiteInfo()
  const [mode, setMode] = useState<Mode>(() => (signupFromHash() ? 'signup' : 'signin'))
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [name, setName] = useState('')
  const [remember, setRemember] = useState(true)
  // 条款同意：注册必须真的勾上，服务端会把「同意的版本 + 时间」记到账号上
  const [acceptedTerms, setAcceptedTerms] = useState(false)
  // 两步验证第二步：口令通过但账号开了 2FA 时，先停在这一步
  const [twoFactor, setTwoFactor] = useState<{ challenge: string; remember: boolean; email: string } | null>(null)
  const [showPassword, setShowPassword] = useState(false)
  const [busy, setBusy] = useState(false)
  const [errors, setErrors] = useState<FormErrors>({})
  const [info, setInfo] = useState('')
  // 注册开关与密码长度由后端下发；登录页不再展示任何演示账号或口令。
  // 首屏默认不显示注册入口（跟服务端 fail-closed 一致），拿到配置再放开。
  const [registrationEnabled, setRegistrationEnabled] = useState(false)
  // r348：手机号自助注册（后端 phoneRegistration = 注册开启 + 短信通道可用）
  const [phoneRegistration, setPhoneRegistration] = useState(false)
  const [signupChannel, setSignupChannel] = useState<'phone' | 'email'>('email')
  const [regPhone, setRegPhone] = useState('')
  const [regCode, setRegCode] = useState('')
  const [regSending, setRegSending] = useState(false)
  const [regCooldown, setRegCooldown] = useState(0)
  const [regHint, setRegHint] = useState('')
  // 服务端配了邮件通道才提供自助找回；没配就如实说「找管理员」，不摆一个点了没用的入口。
  const [passwordReset, setPasswordReset] = useState(false)
  // 短信验证码登录：只有后台配了短信通道（并且签名 / 模板 / 密钥齐）才显示这个切换。
  const [smsConfig, setSmsConfig] = useState<SmsLoginConfig | null>(null)
  const [smsMode, setSmsMode] = useState(false)
  const [phone, setPhone] = useState('')
  const [smsCode, setSmsCode] = useState('')
  const [smsSending, setSmsSending] = useState(false)
  const [smsCooldown, setSmsCooldown] = useState(0)
  const [smsHint, setSmsHint] = useState('')
  const [forgotOpen, setForgotOpen] = useState(false)
  // 登录进不来时也要有一条求助路径：反馈不需要登录，留联系方式即可
  const [feedbackOpen, setFeedbackOpen] = useState(false)
  // 密码长度以后端配置为准，这里只放一个兜底值；登录不校验长度。
  const [minPasswordLength, setMinPasswordLength] = useState(DEFAULT_MIN_PASSWORD_LENGTH)
  const [passwordPolicy, setPasswordPolicy] = useState('')
  const passwordRef = useRef<HTMLInputElement>(null)
  const isSignup = mode === 'signup'
  // 只看后端开关：regression 情况下默认不显示注册入口（fail-closed）
  const canSignup = registrationEnabled

  useEffect(() => {
    const controller = new AbortController()
    let active = true
    getAuthConfig(controller.signal)
      .then((config) => {
        if (!active) return
        setRegistrationEnabled(config.registrationEnabled)
        setPhoneRegistration(Boolean(config.phoneRegistration))
        // 手机号能注册时默认就手机号：这是新用户手上唯一一定有的东西
        if (config.phoneRegistration) setSignupChannel('phone')
        if (config.minPasswordLength > 0) setMinPasswordLength(config.minPasswordLength)
        if (config.passwordPolicy) setPasswordPolicy(config.passwordPolicy)
        setPasswordReset(Boolean(config.passwordReset))
        setSmsConfig(config.sms && config.sms.login ? config.sms : null)
      })
      .catch(() => {
        // 后端没起来：注册入口按最保守处理（不显示），登录照常可填。
        if (active) setRegistrationEnabled(false)
      })
    return () => {
      active = false
      controller.abort()
    }
  }, [])

  // 重发冷却按服务端给的秒数走：按钮上是倒计时，不用用户自己数。
  useEffect(() => {
    if (smsCooldown <= 0) return
    const timer = window.setInterval(() => setSmsCooldown((value) => (value <= 1 ? 0 : value - 1)), 1000)
    return () => window.clearInterval(timer)
  }, [smsCooldown])

  // 注册用的发码冷却与登录分开：两处状态各自计时，互不干扰。
  useEffect(() => {
    if (regCooldown <= 0) return
    const timer = window.setInterval(() => setRegCooldown((value) => (value <= 1 ? 0 : value - 1)), 1000)
    return () => window.clearInterval(timer)
  }, [regCooldown])

  /** 注册发码：purpose=register，服务端允许「还没注册的号码」收码；已注册会回 409。 */
  const sendRegisterCode = async () => {
    if (regSending || regCooldown > 0 || busy) return
    const digits = regPhone.replace(/[^0-9]/g, '')
    if (!/^1[3-9][0-9]{9}$/.test(digits)) {
      setErrors({ phone: '请输入 11 位国内手机号' })
      return
    }
    setErrors((previous) => ({ ...previous, phone: undefined, code: undefined }))
    setRegHint('')
    setRegSending(true)
    try {
      const result = await sendSmsCode(digits, 'register')
      setRegCooldown(Number(result.cooldownSec) || 60)
      setRegHint(result.message || '验证码已发出')
    } catch (error) {
      const detail = error as { status?: number; message?: string; field?: string; code?: string }
      if (detail?.code === 'PHONE_TAKEN') setErrors({ phone: detail.message || '这个手机号已经注册，直接登录' })
      else if (detail?.status === 429) setRegHint(detail.message || '发送太频繁，请稍等')
      else setErrors({ form: detail?.message || '验证码没发出去，请稍后重试' })
    } finally {
      setRegSending(false)
    }
  }

  const sendCode = async () => {
    if (smsSending || smsCooldown > 0) return
    const digits = phone.replace(/[^0-9]/g, '')
    if (!/^1[3-9][0-9]{9}$/.test(digits)) {
      setErrors({ phone: '请输入 11 位国内手机号' })
      return
    }
    setErrors({})
    setSmsHint('')
    setSmsSending(true)
    try {
      const result = await sendSmsCode(digits)
      setSmsCooldown(Number(result.cooldownSec) || 60)
      setSmsHint(result.message || '验证码已发出')
    } catch (error) {
      const detail = error as { status?: number; message?: string; field?: string }
      if (detail?.status === 429) setSmsHint(detail.message || '发送太频繁，请稍等')
      else setErrors({ form: detail?.message || '验证码没发出去，请稍后重试' })
    } finally {
      setSmsSending(false)
    }
  }

  const submitSms = async () => {
    if (!onSignInSms) return
    setErrors({})
    setInfo('')
    const digits = phone.replace(/[^0-9]/g, '')
    if (!/^1[3-9][0-9]{9}$/.test(digits)) {
      setErrors({ phone: '请输入 11 位国内手机号' })
      return
    }
    if (!/^[0-9]{4,8}$/.test(smsCode.trim())) {
      setErrors({ code: '请输入短信里的数字验证码' })
      return
    }
    setBusy(true)
    try {
      await onSignInSms({ phone: digits, code: smsCode.trim(), remember })
      leaveAuthLink()
    } catch (error) {
      setBusy(false)
      if (error instanceof TwoFactorRequired) {
        setTwoFactor({ challenge: error.challenge, remember, email: digits })
        setErrors({})
        setInfo('')
        return
      }
      if (error instanceof AuthError) {
        if (error.field === 'phone') setErrors({ phone: error.message })
        else if (error.field === 'code') setErrors({ code: error.message })
        else setErrors({ form: error.message })
      } else {
        setErrors({ form: '登录没有完成，请稍后重试。' })
      }
    }
  }

  const switchMode = (next: Mode) => {
    if (busy || next === mode) return
    setMode(next)
    setErrors({})
    setInfo('')
  }

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (busy) return
    // 验证码登录没有口令：走到同一个表单的同一颗按钮，这里分流。
    if (smsMode) {
      await submitSms()
      return
    }

    const trimmedEmail = email.trim()
    const trimmedName = name.trim()
    // 注册走手机号还是邮箱（r348）：手机号这一路不校验邮箱，改校验号码与验证码。
    const phoneMode = isSignup && phoneRegistration && signupChannel === 'phone'
    const regDigits = regPhone.replace(/[^0-9]/g, '')
    const nextErrors: FormErrors = {}
    if (phoneMode) {
      if (!/^1[3-9][0-9]{9}$/.test(regDigits)) nextErrors.phone = '请输入 11 位国内手机号'
      if (!/^[0-9]{4,8}$/.test(regCode.trim())) nextErrors.code = '请输入短信里的验证码'
    } else {
      if (!trimmedEmail) nextErrors.email = isSignup ? '请输入邮箱' : '请输入手机号或邮箱'
      else if (trimmedEmail.includes('@')) {
        if (!EMAIL_PATTERN.test(trimmedEmail)) nextErrors.email = '邮箱格式看起来不太对'
      } else if (isSignup) {
        nextErrors.email = '注册需要邮箱'
      } else if (trimmedEmail.length < 4 || trimmedEmail.length > 64) {
        nextErrors.email = '用户名 4-64 位'
      }
    }
    if (isSignup) {
      // 只有注册校验密码长度，长度取后端下发的 minPasswordLength。
      if (!password) nextErrors.password = '请设置密码'
      else if (password.length < minPasswordLength) nextErrors.password = `密码至少 ${minPasswordLength} 位`
      else if (!/[A-Za-z]/.test(password) || !/[0-9]/.test(password)) nextErrors.password = '密码要同时包含字母和数字'
      if (trimmedName.length > NAME_MAX_LENGTH) nextErrors.name = `昵称最多 ${NAME_MAX_LENGTH} 字`
      if (!acceptedTerms) nextErrors.terms = '请先阅读并勾选同意服务条款与隐私说明'
    } else if (!password) {
      nextErrors.password = '请输入密码'
    }

    setInfo('')
    if (nextErrors.email || nextErrors.phone || nextErrors.code || nextErrors.password || nextErrors.name || nextErrors.terms) {
      setErrors(nextErrors)
      return
    }

    setErrors({})
    setBusy(true)
    let created = false
    try {
      const signupPayload = phoneMode
        ? {
            phone: regDigits,
            smsCode: regCode.trim(),
            password,
            name: trimmedName || undefined,
            acceptedTerms,
            termsVersion: site.termsVersion,
          }
        : {
            email: trimmedEmail,
            password,
            name: trimmedName || undefined,
            acceptedTerms,
            termsVersion: site.termsVersion,
          }
      if (mode === 'signup') {
        if (onRegister) {
          await onRegister(signupPayload)
          leaveAuthLink()
        } else {
          await registerAccount(signupPayload)
          created = true
          setInfo('账号已创建，正在建立会话…')
          // 手机号注册完用手机号补一次登录（login 认 login_name）
          await onSignIn({ email: phoneMode ? regDigits : trimmedEmail, password, remember })
          leaveAuthLink()
        }
      } else {
        await onSignIn({ email: trimmedEmail, password, remember })
        leaveAuthLink()
      }
    } catch (error) {
      setBusy(false)
      const detail = error instanceof AuthError ? error.message : ''
      // 账号已经建好、只是自动登录没走通：必须让用户知道「别再注册一次」。
      if (created) {
        setErrors({ form: `账号已创建，但自动登录没有完成${detail ? `（${detail}）` : ''}，请直接用该邮箱登录。` })
        return
      }
      // 不是失败：换到第二步输入验证码，页面别报「登录没有完成」
      if (error instanceof TwoFactorRequired) {
        setTwoFactor({ challenge: error.challenge, remember, email: trimmedEmail })
        setErrors({})
        setInfo('')
        return
      }
      if (error instanceof AuthError) {
        if (error.field === 'email') setErrors({ email: error.message })
        else if (error.field === 'password') setErrors({ password: error.message })
        else if (error.field === 'name') setErrors({ name: error.message })
        else if (error.field === 'terms') setErrors({ terms: error.message })
        else if (error.field === 'code') setErrors({ code: error.message })
        else setErrors({ form: error.message })
      } else {
        setErrors({ form: isSignup ? '注册没有完成，请稍后重试。' : '登录没有完成，请稍后重试。' })
      }
    }
  }

  // 第二步：6 位 TOTP 或一枚备用码
  const submitTotp = async (code: string) => {
    if (busy || !twoFactor || !onVerifyTwoFactor) return
    const trimmed = code.trim()
    if (!trimmed) {
      setErrors({ code: '请输入验证码' })
      return
    }
    setErrors({})
    setInfo('')
    setBusy(true)
    try {
      await onVerifyTwoFactor(twoFactor.challenge, trimmed, twoFactor.remember)
    } catch (error) {
      setBusy(false)
      if (error instanceof AuthError) {
        setErrors(error.field === 'code' ? { code: error.message } : { form: error.message })
      } else {
        setErrors({ form: '验证没有完成，请稍后重试。' })
      }
    }
  }

  return (
    <div className="vq-scope vq-login">
      <section className="vq-login-brand" aria-label="VisionQA 品牌介绍">
        <span className="vq-login-watermark-text" aria-hidden="true">VisionQA</span>
        <header className="vq-login-brand-head">
          <span className="vq-login-brand-dot" aria-hidden="true" />
          <span className="vq-login-wordmark">VisionQA</span>
        </header>

        <div className="vq-login-brand-body">
          {/* r346：文案对齐产品真实路径（找参考 → 复刻 → 评审 → 数据），不再只讲「截图评审」 */}
          <p className="vq-login-label">Find · Replicate · Review · Measure</p>
          <h1>
            从一条爆款，
            <br />
            到一条你自己的片子。
          </h1>
          <p className="vq-login-lede">
            VisionQA 把「找参考 → 拆结构 → 出片 → 评审判据 → 上线看数据」串成一条链：检索公开爆款，
            复刻成可改的脚本与分镜，在自己的素材上出片，再用每万播放成本回看效果。
          </p>
          <ul className="vq-login-facts">
            <li>
              <span className="vq-login-label">01</span>
              <div>
                <strong>找参考</strong>
                <p>按平台与关键词检索公开内容，看互动与结构；只存链接与结构，不下载原片。</p>
              </div>
            </li>
            <li>
              <span className="vq-login-label">02</span>
              <div>
                <strong>一键复刻</strong>
                <p>一条爆款变成一份 spec：平台出参数与脚本，本机执行器按步骤出片，可改可重跑。</p>
              </div>
            </li>
            <li>
              <span className="vq-login-label">03</span>
              <div>
                <strong>视觉评审</strong>
                <p>结论只有通过、待确认、问题三种，每条都指向画面上的具体区域。</p>
              </div>
            </li>
            <li>
              <span className="vq-login-label">04</span>
              <div>
                <strong>数据看板</strong>
                <p>登记上线链接采公开指标；每万播放成本算得出来，采不到就写「未采集」。</p>
              </div>
            </li>
          </ul>
        </div>

        <div className="vq-login-evidence" aria-label="复刻任务示例">
          <div className="vq-login-evidence-head">
            <span className="vq-login-label">RJ-0142 · 9:16</span>
            <span className="vq-login-verdict">已完成</span>
          </div>
          <p>15 秒预览成片已交片：mp4 · h264 · 首帧亮度 51。</p>
          <div className="vq-login-evidence-meta">
            <ScanSearch size={13} />
            <span className="vq-login-label">前 5 步完成 · 0 积分 · 清单 5 KB</span>
          </div>
        </div>

        <footer className="vq-login-brand-foot">
          {/* 备案号：公开可读的 /api/app 下发，没填就退回版权行（r346） */}
          <span className="vq-login-label">{site.icp || '© 2026 VisionQA'}</span>
        </footer>
      </section>

      <main className="vq-login-panel">
        <TiltCard className="vq-login-form-wrap">
          {twoFactor ? (
            <TwoFactorStep
              email={twoFactor.email}
              busy={busy}
              error={errors.code || errors.form || ''}
              onSubmit={(code) => void submitTotp(code)}
              onCancel={() => {
                setTwoFactor(null)
                setErrors({})
                setInfo('')
              }}
            />
          ) : forgotOpen ? (
            <ForgotStep
              email={email}
              supportEmail={site.supportEmail}
              onBack={() => {
                setForgotOpen(false)
                setErrors({})
                setInfo('')
              }}
            />
          ) : (
            <>
          <div className="vq-login-form-head">
            <span className="vq-login-label">{isSignup ? 'Create account' : 'Sign in'}</span>
            <h2>{isSignup ? '创建账号' : '登录 VisionQA'}</h2>
            <p>
              {isSignup
                ? '注册完直接进入工作台。昵称只是显示名，可以稍后再补。'
                : smsMode
                  ? '用开通时登记的手机号收验证码。会话由服务端校验，凭据不进浏览器存储。'
                  : internal
                    ? '用手机号或邮箱继续。会话由服务端校验，凭据不进浏览器存储。'
                    : '用手机号或邮箱继续。登录状态会安全保存，凭据不留在浏览器里。'}
            </p>
          </div>

          {canSignup && (
            <div className="vq-login-modes" role="group" aria-label="登录或注册">
              <button
                type="button"
                className="vq-login-mode"
                aria-pressed={!isSignup}
                onClick={() => switchMode('signin')}
                disabled={busy}
              >
                登录
              </button>
              <button
                type="button"
                className="vq-login-mode"
                aria-pressed={isSignup}
                onClick={() => switchMode('signup')}
                disabled={busy}
              >
                注册
              </button>
            </div>
          )}

          {notice && (
            <div className="vq-banner vq-banner--info" role="status">
              <ShieldCheck size={14} />
              <span>{notice}</span>
            </div>
          )}
          {info && (
            <div className="vq-banner vq-banner--info" role="status">
              <ShieldCheck size={14} />
              <span>{info}</span>
            </div>
          )}
          {errors.form && (
            <div className="vq-banner vq-banner--error" role="alert">
              <Lock size={14} />
              <span>{errors.form}</span>
            </div>
          )}

          <form className="vq-login-form" onSubmit={submit} noValidate>
            {/* r348：注册方式切换。手机号是默认路线（新用户手上一定有的东西）。 */}
            {isSignup && phoneRegistration ? (
              <div className="vq-login-modes" role="group" aria-label="注册方式">
                <button
                  type="button"
                  className="vq-login-mode"
                  aria-pressed={signupChannel === 'phone'}
                  onClick={() => {
                    if (busy) return
                    setSignupChannel('phone')
                    setErrors({})
                  }}
                  disabled={busy}
                >
                  手机号
                </button>
                <button
                  type="button"
                  className="vq-login-mode"
                  aria-pressed={signupChannel === 'email'}
                  onClick={() => {
                    if (busy) return
                    setSignupChannel('email')
                    setErrors({})
                  }}
                  disabled={busy}
                >
                  邮箱
                </button>
              </div>
            ) : null}

            {isSignup && phoneRegistration && signupChannel === 'phone' ? (
              <>
                <div className="vq-field">
                  <label className="vq-field-label" htmlFor="vq-reg-phone">
                    手机号 <em className="vq-login-label">phone</em>
                  </label>
                  <span className={`vq-input${errors.phone ? ' is-invalid' : ''}`}>
                    <Smartphone size={15} />
                    <input
                      id="vq-reg-phone"
                      type="tel"
                      name="regPhone"
                      inputMode="tel"
                      autoComplete="tel"
                      placeholder="11 位手机号"
                      value={regPhone}
                      onChange={(event) => {
                        setRegPhone(event.target.value)
                        if (errors.phone) setErrors((previous) => ({ ...previous, phone: undefined }))
                      }}
                      aria-invalid={Boolean(errors.phone)}
                      disabled={busy}
                    />
                    <button
                      type="button"
                      className="vq-input-action vq-input-action--wide"
                      onClick={() => void sendRegisterCode()}
                      disabled={busy || regSending || regCooldown > 0}
                    >
                      {regCooldown > 0 ? regCooldown + 's' : regSending ? '发送中' : '获取验证码'}
                    </button>
                  </span>
                  {errors.phone ? (
                    <span className="vq-field-error">{errors.phone}</span>
                  ) : regHint ? (
                    <span className="vq-field-hint is-ok">{regHint}</span>
                  ) : (
                    <span className="vq-field-hint">验证码 5 分钟内有效，60 秒后可重发。</span>
                  )}
                </div>
                <div className="vq-field">
                  <label className="vq-field-label" htmlFor="vq-reg-code">
                    验证码 <em className="vq-login-label">sms code</em>
                  </label>
                  <span className={`vq-input${errors.code ? ' is-invalid' : ''}`}>
                    <Lock size={15} />
                    <input
                      id="vq-reg-code"
                      type="text"
                      name="regCode"
                      inputMode="numeric"
                      autoComplete="one-time-code"
                      placeholder="短信里的 6 位数字"
                      value={regCode}
                      onChange={(event) => {
                        setRegCode(event.target.value)
                        if (errors.code) setErrors((previous) => ({ ...previous, code: undefined }))
                      }}
                      aria-invalid={Boolean(errors.code)}
                      disabled={busy}
                    />
                  </span>
                  {errors.code ? <span className="vq-field-error">{errors.code}</span> : null}
                </div>
              </>
            ) : null}

            {!isSignup && smsConfig && onSignInSms ? (
              <div className="vq-login-modes" role="group" aria-label="登录方式">
                <button
                  type="button"
                  className="vq-login-mode"
                  aria-pressed={!smsMode}
                  onClick={() => {
                    if (busy) return
                    setSmsMode(false)
                    setErrors({})
                    setSmsHint('')
                  }}
                  disabled={busy}
                >
                  口令登录
                </button>
                <button
                  type="button"
                  className="vq-login-mode"
                  aria-pressed={smsMode}
                  onClick={() => {
                    if (busy) return
                    setSmsMode(true)
                    setErrors({})
                    setInfo('')
                  }}
                  disabled={busy}
                >
                  验证码登录
                </button>
              </div>
            ) : null}

            {smsMode ? (
              <>
                <div className="vq-field">
                  <label className="vq-field-label" htmlFor="vq-phone">
                    手机号 <em className="vq-login-label">phone</em>
                  </label>
                  <span className={`vq-input${errors.phone ? ' is-invalid' : ''}`}>
                    <Smartphone size={15} />
                    <input
                      id="vq-phone"
                      type="tel"
                      name="phone"
                      inputMode="tel"
                      autoComplete="tel"
                      placeholder="11 位手机号"
                      value={phone}
                      onChange={(event) => {
                        setPhone(event.target.value)
                        if (errors.phone) setErrors((previous) => ({ ...previous, phone: undefined }))
                      }}
                      aria-invalid={Boolean(errors.phone)}
                      aria-describedby={errors.phone ? 'vq-phone-error' : 'vq-phone-hint'}
                      disabled={busy}
                    />
                  </span>
                  {errors.phone ? (
                    <span className="vq-field-error" id="vq-phone-error">
                      {errors.phone}
                    </span>
                  ) : (
                    <span className="vq-field-hint" id="vq-phone-hint">
                      用后台开通时登记的手机号，短信验证码登录。
                    </span>
                  )}
                </div>
                <div className="vq-field">
                  <label className="vq-field-label" htmlFor="vq-sms-code">
                    验证码 <em className="vq-login-label">sms code</em>
                  </label>
                  <span className={`vq-input${errors.code ? ' is-invalid' : ''}`}>
                    <Lock size={15} />
                    <input
                      id="vq-sms-code"
                      type="text"
                      name="smsCode"
                      inputMode="numeric"
                      autoComplete="one-time-code"
                      placeholder={smsConfig ? smsConfig.codeLength + ' 位数字' : '短信里的数字'}
                      maxLength={8}
                      value={smsCode}
                      onChange={(event) => {
                        setSmsCode(event.target.value.replace(/[^0-9]/g, ''))
                        if (errors.code) setErrors((previous) => ({ ...previous, code: undefined }))
                      }}
                      aria-invalid={Boolean(errors.code)}
                      aria-describedby={errors.code ? 'vq-sms-code-error' : undefined}
                      disabled={busy}
                    />
                    <button
                      type="button"
                      className="vq-input-action vq-input-action--wide"
                      onClick={() => void sendCode()}
                      disabled={busy || smsSending || smsCooldown > 0}
                    >
                      {smsSending ? '发送中…' : smsCooldown > 0 ? smsCooldown + 's 后重发' : '发送验证码'}
                    </button>
                  </span>
                  {errors.code && (
                    <span className="vq-field-error" id="vq-sms-code-error">
                      {errors.code}
                    </span>
                  )}
                  {smsHint && !errors.code ? <span className="vq-field-hint is-ok">{smsHint}</span> : null}
                </div>
              </>
            ) : isSignup && phoneRegistration && signupChannel === 'phone' ? null : (
              <div className="vq-field">
                <label className="vq-field-label" htmlFor="vq-email">
                  {isSignup ? '邮箱' : '手机号或邮箱'} <em className="vq-login-label">{isSignup ? 'email' : 'phone / email'}</em>
                </label>
                <span className={`vq-input${errors.email ? ' is-invalid' : ''}`}>
                  <Mail size={15} />
                  <input
                    id="vq-email"
                    type={isSignup ? 'email' : 'text'}
                    name="email"
                    inputMode={isSignup ? 'email' : 'text'}
                    autoComplete="username"
                    placeholder={isSignup ? EXAMPLE_EMAIL : '手机号 或 ' + EXAMPLE_EMAIL}
                    value={email}
                    onChange={(event) => setEmail(event.target.value)}
                    aria-invalid={Boolean(errors.email)}
                    aria-describedby={errors.email ? 'vq-email-error' : undefined}
                    disabled={busy}
                  />
                </span>
                {errors.email && (
                  <span className="vq-field-error" id="vq-email-error">
                    {errors.email}
                  </span>
                )}
              </div>
            )}

            {isSignup && (
              <div className="vq-field">
                <label className="vq-field-label" htmlFor="vq-name">
                  昵称 <em className="vq-login-label">name · 可选</em>
                </label>
                <span className={`vq-input${errors.name ? ' is-invalid' : ''}`}>
                  <User size={15} />
                  <input
                    id="vq-name"
                    type="text"
                    name="name"
                    autoComplete="nickname"
                    placeholder="例如：林可"
                    maxLength={NAME_MAX_LENGTH}
                    value={name}
                    onChange={(event) => setName(event.target.value)}
                    aria-invalid={Boolean(errors.name)}
                    aria-describedby={errors.name ? 'vq-name-error' : undefined}
                    disabled={busy}
                  />
                </span>
                {errors.name && (
                  <span className="vq-field-error" id="vq-name-error">
                    {errors.name}
                  </span>
                )}
              </div>
            )}

            {smsMode ? null : (
            <div className="vq-field">
              <label className="vq-field-label" htmlFor="vq-password">
                密码 <em className="vq-login-label">password</em>
              </label>
              <span className={`vq-input${errors.password ? ' is-invalid' : ''}`}>
                <Lock size={15} />
                <input
                  id="vq-password"
                  ref={passwordRef}
                  type={showPassword ? 'text' : 'password'}
                  name="password"
                  autoComplete={isSignup ? 'new-password' : 'current-password'}
                  placeholder={isSignup ? `至少 ${minPasswordLength} 位，含字母和数字` : '账户密码'}
                  value={password}
                  onChange={(event) => setPassword(event.target.value)}
                  aria-invalid={Boolean(errors.password)}
                  aria-describedby={errors.password ? 'vq-password-error' : isSignup ? 'vq-password-policy' : undefined}
                  disabled={busy}
                />
                <button
                  type="button"
                  className="vq-input-action"
                  onClick={() => setShowPassword((value) => !value)}
                  aria-label={showPassword ? '隐藏密码' : '显示密码'}
                  tabIndex={-1}
                >
                  {showPassword ? <EyeOff size={14} /> : <Eye size={14} />}
                </button>
              </span>
              {errors.password && (
                <span className="vq-field-error" id="vq-password-error">
                  {errors.password}
                </span>
              )}
              {isSignup && !errors.password && (
                <span className="vq-field-hint" id="vq-password-policy">
                  {passwordPolicy || `至少 ${minPasswordLength} 位，且同时包含字母和数字`}
                </span>
              )}
            </div>
            )}

            {!isSignup && (
              <div className="vq-login-row">
                <label className="vq-check">
                  <input
                    type="checkbox"
                    checked={remember}
                    onChange={(event) => setRemember(event.target.checked)}
                    disabled={busy}
                  />
                  <span>记住我</span>
                </label>
                {smsMode ? null : (
                <button
                  type="button"
                  className="vq-link"
                  onClick={() => {
                    if (passwordReset) {
                      setForgotOpen(true)
                      setErrors({})
                      setInfo('')
                      return
                    }
                    setInfo(
                      internal
                        ? '内部环境：管理员在「后台 → 账号」里可直接重置口令，新口令只显示一次；该账号所有旧会话会被注销。'
                        : site.supportEmail
                          ? '这个部署还没配置邮件通道，不能自助找回。请找管理员重置（' + site.supportEmail + '）：管理员在「后台 → 账号」里直接改，新口令只显示一次。平台不会以任何方式向你索要当前口令。'
                          : '这个部署还没配置邮件通道，不能自助找回。请找工作区管理员重置：管理员在「后台 → 账号」里直接改，新口令只显示一次。平台不会以任何方式向你索要当前口令。',
                    )
                  }}
                >
                  忘记密码？
                </button>
                )}
              </div>
            )}

            {isSignup && (
              <div className="vq-field vq-field--terms">
                <label className="vq-check">
                  <input
                    type="checkbox"
                    checked={acceptedTerms}
                    onChange={(event) => setAcceptedTerms(event.target.checked)}
                    disabled={busy}
                  />
                  <span>
                    我已阅读并同意
                    <a className="vq-link" href="#/legal/terms" target="_blank" rel="noreferrer">
                      服务条款
                    </a>
                    与
                    <a className="vq-link" href="#/legal/privacy" target="_blank" rel="noreferrer">
                      隐私说明
                    </a>
                    {site.termsVersion ? <em className="vq-check-note">版本 {site.termsVersion}</em> : null}
                  </span>
                </label>
                {errors.terms ? <span className="vq-field-error">{errors.terms}</span> : null}
              </div>
            )}

            <button className="vq-button vq-button--primary vq-button--lg" type="submit" disabled={busy}>
              {busy ? (
                <>
                  <Loader2 size={15} className="vq-spin" />
                  {isSignup ? '正在创建账号…' : smsMode ? '正在核对验证码…' : '正在验证凭据…'}
                </>
              ) : (
                <>
                  {isSignup ? '创建账号' : '登录'}
                  <ArrowRight size={15} />
                </>
              )}
            </button>
          </form>

          <p className="vq-login-foot vq-login-foot--legal">
            <a className="vq-link" href="#/help">帮助</a>
            <a className="vq-link" href="#/legal/terms">服务条款</a>
            <a className="vq-link" href="#/legal/privacy">隐私说明</a>
            <button type="button" className="vq-link" onClick={() => setFeedbackOpen(true)}>
              反馈问题
            </button>
          </p>
            </>
          )}
        </TiltCard>
      </main>

      {feedbackOpen ? <FeedbackModal onClose={() => setFeedbackOpen(false)} page="#/login" /> : null}
    </div>
  )
}

/** 登录第二步：认证器 6 位数字，或一枚一次性备用码。 */
function TwoFactorStep({
  email,
  busy,
  error,
  onSubmit,
  onCancel,
}: {
  email: string
  busy: boolean
  error: string
  onSubmit: (code: string) => void
  onCancel: () => void
}) {
  const [code, setCode] = useState('')
  return (
    <>
      <div className="vq-login-form-head">
        <span className="vq-login-label">Two-factor</span>
        <h2>两步验证</h2>
        <p>
          {email ? email + ' 已开启两步验证。' : '这个账号已开启两步验证。'}
          输入认证器 App 里「VisionQA」这一条的 6 位数字；换了手机就用一枚一次性备用码。
        </p>
      </div>

      {error ? (
        <div className="vq-banner vq-banner--error" role="alert">
          <Lock size={14} />
          <span>{error}</span>
        </div>
      ) : null}

      <form
        className="vq-login-form"
        onSubmit={(event) => {
          event.preventDefault()
          onSubmit(code)
        }}
        noValidate
      >
        <div className="vq-field">
          <label className="vq-field-label" htmlFor="vq-totp">
            验证码 <em className="vq-login-label">code</em>
          </label>
          <span className="vq-input">
            <ShieldCheck size={15} />
            <input
              id="vq-totp"
              name="code"
              inputMode="numeric"
              autoComplete="one-time-code"
              autoFocus
              placeholder="6 位数字，或 XXXXX-XXXXX 备用码"
              value={code}
              onChange={(event) => setCode(event.target.value)}
              disabled={busy}
            />
          </span>
          <span className="vq-field-hint">验证码每 30 秒变一次；备用码每枚只能用一次。</span>
        </div>

        <button className="vq-button vq-button--primary vq-button--lg" type="submit" disabled={busy}>
          {busy ? (
            <>
              <Loader2 size={15} className="vq-spin" />
              正在验证…
            </>
          ) : (
            <>
              验证并进入
              <ArrowRight size={15} />
            </>
          )}
        </button>
        <button type="button" className="vq-link vq-login-back" onClick={onCancel} disabled={busy}>
          返回，换一个账号登录
        </button>
      </form>
    </>
  )
}

/** 找回密码第一步：填邮箱发链接。服务端对「有没有这个账号」回同一句话，这里照它显示。 */
function ForgotStep({
  email: initial,
  supportEmail,
  onBack,
}: {
  email: string
  supportEmail: string
  onBack: () => void
}) {
  const [email, setEmail] = useState(initial)
  const [busy, setBusy] = useState(false)
  const [note, setNote] = useState('')
  const [error, setError] = useState('')

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (busy) return
    const trimmed = email.trim()
    if (!trimmed) {
      setError('请输入邮箱')
      return
    }
    if (!trimmed.includes('@')) {
      // 手机号账号没有邮箱：这里只认邮箱地址，别让对方等一封永远收不到的信
      setError('这里只发邮件，要填邮箱地址。用手机号登录的账号没有绑定邮箱，收不到这封信——请让管理员在后台「重置口令」。')
      return
    }
    if (!EMAIL_PATTERN.test(trimmed)) {
      setError('邮箱格式看起来不太对')
      return
    }
    setError('')
    setBusy(true)
    try {
      const result = await forgotPassword(trimmed)
      setNote(result.message || '如果这个邮箱有账号，重置邮件已经发出。')
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '没有发出去，请稍后重试')
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      <div className="vq-login-form-head">
        <span className="vq-login-label">Reset password</span>
        <h2>找回口令</h2>
        <p>填绑定的邮箱，我们会发一封带一次性链接的邮件，链接 30 分钟内有效。手机号账号没有绑定邮箱，收不到这封信，请让管理员在后台「重置口令」。</p>
      </div>

      {note ? (
        <div className="vq-banner vq-banner--info" role="status">
          <ShieldCheck size={14} />
          <span>{note}</span>
        </div>
      ) : null}
      {error ? (
        <div className="vq-banner vq-banner--error" role="alert">
          <Lock size={14} />
          <span>{error}</span>
        </div>
      ) : null}

      <form className="vq-login-form" onSubmit={submit} noValidate>
        <div className="vq-field">
          <label className="vq-field-label" htmlFor="vq-forgot-email">
            邮箱 <em className="vq-login-label">email</em>
          </label>
          <span className={'vq-input' + (error ? ' is-invalid' : '')}>
            <Mail size={15} />
            <input
              id="vq-forgot-email"
              type="email"
              inputMode="email"
              autoComplete="username"
              autoFocus
              placeholder={EXAMPLE_EMAIL}
              value={email}
              onChange={(event) => {
                setEmail(event.target.value)
                if (error) setError('')
              }}
              disabled={busy}
            />
          </span>
          <span className="vq-field-hint">
            {supportEmail ? '收不到就找管理员重置（' + supportEmail + '）。' : '收不到就找工作区管理员重置。'}
            手机号登录的账号请直接让管理员重置。平台不会向你索要当前口令。
          </span>
        </div>

        <button className="vq-button vq-button--primary vq-button--lg" type="submit" disabled={busy}>
          {busy ? (
            <>
              <Loader2 size={15} className="vq-spin" />
              正在发送…
            </>
          ) : (
            <>
              发送重置邮件
              <ArrowRight size={15} />
            </>
          )}
        </button>
        <button type="button" className="vq-link vq-login-back" onClick={onBack} disabled={busy}>
          返回登录
        </button>
      </form>
    </>
  )
}

