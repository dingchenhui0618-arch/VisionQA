// r348 手机号自助注册：发码 purpose / 注册二选一 / 一次性验证码 / 手机号登录。
//
// 这组钉住的是「新用户能不能真的用手机号开号，以及开号之后能不能用」：
//   - 注册关了：发注册码 403、注册 403；
//   - 号码已注册：发注册码 409（直接去登录），不发码；
//   - 未注册：能发码，码一次性、5 分钟、错/过期/重复用都 400 SMS_CODE；
//   - 建号：login_name=手机号、邮箱是合成值、welcome 积分照发、会话 cookie 与邮箱注册一致。
// 0 次真实短信：统一用 fake 通道写本机 sms-outbox.json，再从这里取码。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vq-phone-register-'))
process.env.DATA_DIR = dir

const auth = await import('../server/auth.mjs')
const configModule = await import('../server/config.mjs')
const config = configModule.config
const smsConfig = await import('../server/sms-config.mjs')
const smsSend = await import('../server/sms-send.mjs')
const smsLogin = await import('../server/sms-login.mjs')
const credits = await import('../server/credits.mjs')
const { createAuthRouter } = await import('../server/routes/auth.mjs')

const router = createAuthRouter()
const PASSWORD = 'Passw0rd!demo'
const AT = String.fromCharCode(64)
const SMS_DOMAIN = 'sms.visionqa.cn'
let phoneSeq = 0

function nextPhone() {
  phoneSeq += 1
  return '139' + String(10000000 + phoneSeq).slice(-8)
}

function registerBody({ phone, smsCode = '000000', password = PASSWORD, name = '手机用户', acceptedTerms = true, termsVersion = config.site.termsVersion } = {}) {
  return { phone, smsCode, password, name, acceptedTerms, termsVersion }
}

function fakeReq(method, body, { ip = '203.0.113.50', cookies = '' } = {}) {
  const stream = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))])
  const headers = { host: '127.0.0.1:8899', 'user-agent': 'vq-phone-register-test' }
  if (cookies) headers.cookie = cookies
  return Object.assign(stream, { method, headers, socket: { remoteAddress: ip } })
}

function fakeRes() {
  return {
    statusCode: 0,
    headers: {},
    chunks: [],
    setHeader(name, value) {
      this.headers[String(name).toLowerCase()] = value
    },
    writeHead(status, headers) {
      this.statusCode = status
      Object.assign(this.headers, headers || {})
    },
    end(chunk) {
      if (chunk) this.chunks.push(Buffer.from(chunk))
    },
    get body() {
      return Buffer.concat(this.chunks).toString('utf8')
    },
    get json() {
      return this.body ? JSON.parse(this.body) : null
    },
  }
}

async function call(method, pathname, body, options) {
  const res = fakeRes()
  const allowed = await router.handle(fakeReq(method, body, options), res, new URL('http://127.0.0.1:8899' + pathname), pathname.split('?')[0])
  assert.equal(allowed, true, pathname + ' 必须被 auth 路由接住')
  return res
}

async function sendCode(phone, purpose = 'register') {
  return call('POST', '/api/auth/sms/send', { phone, purpose })
}

async function outboxFor(phone) {
  const list = await smsSend.readFakeOutbox()
  return list.filter((item) => smsConfig.normalizePhone(item.phone) === smsConfig.normalizePhone(phone))
}

async function lastCode(phone) {
  const hit = (await outboxFor(phone)).pop()
  return hit ? hit.code : ''
}

function userCount(phone) {
  const row = auth.openDb().prepare('SELECT COUNT(*) AS n FROM users WHERE lower(login_name) = ?').get(String(phone).toLowerCase())
  return Number(row?.n || 0)
}

function existingAccount(phone) {
  return auth.createUser({
    email: phone + AT + SMS_DOMAIN,
    password: PASSWORD,
    name: '老用户',
    loginName: phone,
  })
}

test.beforeEach(async () => {
  config.auth.registrationEnabled = true
  smsLogin.resetSmsRateLimits()
  await smsConfig.saveSms({ provider: 'fake', ttlMinutes: 5, codeLength: 6 }, {})
  fs.rmSync(path.join(dir, 'sms-outbox.json'), { force: true })
})

test('注册关闭：发注册码 403 REGISTRATION_CLOSED，注册也 403', async () => {
  config.auth.registrationEnabled = false
  const phone = nextPhone()
  const sent = await sendCode(phone)
  assert.equal(sent.statusCode, 403)
  assert.equal(sent.json.code, 'REGISTRATION_CLOSED')

  // 关闭优先于格式：连号码写错也先回「未开放」，不把用户引到「改格式再试」
  const malformed = await sendCode('12345')
  assert.equal(malformed.statusCode, 403)
  assert.equal(malformed.json.code, 'REGISTRATION_CLOSED')

  const registered = await call('POST', '/api/auth/register', registerBody({ phone }))
  assert.equal(registered.statusCode, 403)
  assert.equal(registered.json.code, 'REGISTRATION_CLOSED')
  assert.equal(userCount(phone), 0)
})

test('号码已注册：发注册码 409 PHONE_TAKEN，且一条都不发', async () => {
  const phone = nextPhone()
  existingAccount(phone)
  const res = await sendCode(phone)
  assert.equal(res.statusCode, 409)
  assert.equal(res.json.code, 'PHONE_TAKEN')
  assert.match(res.json.error, /已经注册/)
  assert.deepEqual(await outboxFor(phone), [], '已注册的号码不能再发注册码')
})

test('未注册号码：可以发注册码，一次只发一条，码只能用一次', async () => {
  const phone = nextPhone()
  const res = await sendCode(phone)
  assert.equal(res.statusCode, 200, res.body)
  assert.equal(res.json.sent, true)
  assert.equal(res.json.purpose, 'register')
  assert.ok(res.json.expiresAt, '要回过期时间')
  assert.match(res.json.message, /\*\*\*\*/)

  const entries = await outboxFor(phone)
  assert.equal(entries.length, 1, '一次发送只写一条假短信')
  const code = entries[0].code
  assert.match(code, /^[0-9]{6}$/)

  const first = smsLogin.verifySmsCode(phone, code)
  assert.equal(first.ok, true)
  const second = smsLogin.verifySmsCode(phone, code)
  assert.equal(second.ok, false)
  assert.equal(second.reason, 'used', '同一枚码第二次必须失效')
})

test('验证码错：注册 400 SMS_CODE，不建号', async () => {
  const phone = nextPhone()
  await sendCode(phone)
  const res = await call('POST', '/api/auth/register', registerBody({ phone, smsCode: '000000' }))
  assert.equal(res.statusCode, 400)
  assert.equal(res.json.code, 'SMS_CODE')
  assert.equal(res.json.field, 'code')
  assert.equal(userCount(phone), 0)
})

test('验证码过期：注册 400 SMS_CODE', async () => {
  const phone = nextPhone()
  await sendCode(phone)
  const code = await lastCode(phone)
  auth.openDb().prepare('UPDATE sms_codes SET expires_at = ? WHERE phone_hash = ?').run('2000-01-01T00:00:00.000Z', smsLogin.hashPhone(phone))
  const res = await call('POST', '/api/auth/register', registerBody({ phone, smsCode: code }))
  assert.equal(res.statusCode, 400)
  assert.equal(res.json.code, 'SMS_CODE')
  assert.match(res.json.error, /过期/)
  assert.equal(userCount(phone), 0)
})

test('同一枚码重复提交：第二次 400 SMS_CODE，库里只有一个账号', async () => {
  const phone = nextPhone()
  await sendCode(phone)
  const code = await lastCode(phone)
  const first = await call('POST', '/api/auth/register', registerBody({ phone, smsCode: code }))
  assert.equal(first.statusCode, 201, first.body)
  assert.equal(userCount(phone), 1)

  const again = await call('POST', '/api/auth/register', registerBody({ phone, smsCode: code }))
  assert.equal(again.statusCode, 400)
  assert.equal(again.json.code, 'SMS_CODE')
  assert.equal(userCount(phone), 1, '重复提交不能再建一个号')
})

test('手机号非法：发码与注册都 400', async () => {
  const invalid = '12345'
  const sent = await sendCode(invalid)
  assert.equal(sent.statusCode, 400)
  assert.equal(sent.json.field, 'phone')

  const registered = await call('POST', '/api/auth/register', registerBody({ phone: invalid }))
  assert.equal(registered.statusCode, 400)
  assert.equal(registered.json.field, 'phone')
})

test('弱密码：注册 400，字段指到 password', async () => {
  const phone = nextPhone()
  await sendCode(phone)
  const code = await lastCode(phone)
  const res = await call('POST', '/api/auth/register', registerBody({ phone, smsCode: code, password: '12345678' }))
  assert.equal(res.statusCode, 400)
  assert.equal(res.json.field, 'password')
  assert.equal(userCount(phone), 0)
})

test('条款没勾 / 版本不对：注册 400，字段指到 terms', async () => {
  const phone = nextPhone()
  await sendCode(phone)
  const code = await lastCode(phone)
  const unchecked = await call('POST', '/api/auth/register', registerBody({ phone, smsCode: code, acceptedTerms: false }))
  assert.equal(unchecked.statusCode, 400)
  assert.equal(unchecked.json.field, 'terms')

  const stale = await call('POST', '/api/auth/register', registerBody({ phone, smsCode: code, termsVersion: '2000-01-01' }))
  assert.equal(stale.statusCode, 400)
  assert.equal(stale.json.field, 'terms')
  assert.equal(userCount(phone), 0)
})

test('成功注册：login_name=手机号、合成邮箱、welcome 积分、会话 cookie 与邮箱注册一致', async () => {
  const phone = nextPhone()
  const sent = await sendCode(phone)
  assert.equal(sent.statusCode, 200)
  const code = await lastCode(phone)
  const res = await call('POST', '/api/auth/register', registerBody({ phone, smsCode: code, name: '小复刻' }))
  assert.equal(res.statusCode, 201, res.body)
  assert.match(String(res.headers['set-cookie']), /vq_session=/)

  const publicUser = res.json.user
  assert.equal(publicUser.username, phone, '响应里的用户名就是手机号')
  assert.equal(publicUser.email, phone + AT + SMS_DOMAIN, '对外的邮箱是合成值')
  assert.equal(publicUser.name, '小复刻')
  assert.equal(Number(publicUser.credits), config.credits.welcome, 'welcome 积分照发')

  const row = auth.findUserByLoginName(phone)
  assert.equal(row.login_name, phone)
  assert.equal(row.email, phone + AT + SMS_DOMAIN)
  assert.equal(row.terms_version, config.site.termsVersion)
  assert.ok(credits.ledgerOf(row.id, 10).some((item) => item.kind === 'welcome'), 'welcome 流水要入账')
})

test('注册后用手机号 + 密码登录成功（走 login_name）', async () => {
  const phone = nextPhone()
  await sendCode(phone)
  const code = await lastCode(phone)
  const registered = await call('POST', '/api/auth/register', registerBody({ phone, smsCode: code }))
  assert.equal(registered.statusCode, 201)

  const login = await call('POST', '/api/auth/login', { login: phone, password: PASSWORD })
  assert.equal(login.statusCode, 200, login.body)
  assert.equal(login.json.user.username, phone)
  assert.equal(login.json.user.id, registered.json.user.id)
  assert.match(String(login.headers['set-cookie']), /vq_session=/)
})

test('注册后验证码登录也成功', async () => {
  const phone = nextPhone()
  const user = existingAccount(phone)
  const sent = await sendCode(phone, 'login')
  assert.equal(sent.statusCode, 200)
  assert.equal(sent.json.purpose, 'login')
  const code = await lastCode(phone)
  const res = await call('POST', '/api/auth/sms/login', { phone, code })
  assert.equal(res.statusCode, 200, res.body)
  assert.equal(res.json.user.id, user.id)
  assert.match(String(res.headers['set-cookie']), /vq_session=/)
})

test('已有账号再走注册流程：直发的新码验过后 409 PHONE_TAKEN，不重复建号', async () => {
  const phone = nextPhone()
  existingAccount(phone)
  // 注册发码接口对已注册号码会 409，这里直接在库里发一枚码，模拟「用户先拿到码、之后号码被别人注册」的路径。
  const issued = smsLogin.issueSmsCode(phone, { ttlMinutes: 5 })
  const res = await call('POST', '/api/auth/register', registerBody({ phone, smsCode: issued.code }))
  assert.equal(res.statusCode, 409)
  assert.equal(res.json.code, 'PHONE_TAKEN')
  assert.equal(userCount(phone), 1)
})

test('并发两次提交同一枚码：只有一次建号成功', async () => {
  const phone = nextPhone()
  await sendCode(phone)
  const code = await lastCode(phone)
  const body = registerBody({ phone, smsCode: code })
  const [first, second] = await Promise.all([
    call('POST', '/api/auth/register', body),
    call('POST', '/api/auth/register', body),
  ])
  const statuses = [first.statusCode, second.statusCode]
  assert.equal(statuses.filter((status) => status === 201).length, 1, '只能有一次 201：' + statuses.join(','))
  const loser = statuses.find((status) => status !== 201)
  assert.ok(loser === 400 || loser === 409, '失败的那次要么是码已被用（400 SMS_CODE），要么是号码已注册（409），实际 ' + loser)
  assert.equal(userCount(phone), 1, '库里只能有一个账号')
})

test('/api/auth/config：phoneRegistration = 注册开着且短信通道可用', async () => {
  const open = await call('GET', '/api/auth/config')
  assert.equal(open.statusCode, 200)
  assert.equal(open.json.registrationEnabled, true)
  assert.equal(open.json.sms.login, true)
  assert.equal(open.json.phoneRegistration, true)

  config.auth.registrationEnabled = false
  const closed = await call('GET', '/api/auth/config')
  assert.equal(closed.json.phoneRegistration, false)
  config.auth.registrationEnabled = true

  await smsConfig.clearSms()
  const noChannel = await call('GET', '/api/auth/config')
  assert.equal(noChannel.json.sms.login, false)
  assert.equal(noChannel.json.phoneRegistration, false)
})

test('邮箱注册路径不变；邮箱与手机号同时给时以邮箱为准', async () => {
  const email = 'legacy' + AT + 'example.test'
  const phone = nextPhone()
  const res = await call('POST', '/api/auth/register', {
    email,
    phone,
    password: PASSWORD,
    name: '邮箱用户',
    acceptedTerms: true,
    termsVersion: config.site.termsVersion,
  })
  assert.equal(res.statusCode, 201, res.body)
  assert.equal(res.json.user.email, email, '带邮箱时走邮箱注册，phone 被忽略')
  assert.equal(auth.findUserByLoginName(phone), null, '不能顺手建一个手机号账号')
  assert.equal(userCount(phone), 0)
})

test('purpose 只认 login / register；缺省仍是 login（老客户端不受影响）', async () => {
  const phone = nextPhone()
  const invalid = await call('POST', '/api/auth/sms/send', { phone, purpose: 'signup' })
  assert.equal(invalid.statusCode, 400)
  assert.equal(invalid.json.field, 'purpose')

  const legacy = await call('POST', '/api/auth/sms/send', { phone })
  assert.equal(legacy.statusCode, 200)
  assert.equal(legacy.json.purpose, 'login')
  assert.equal(legacy.json.sent, true)
  assert.deepEqual(await outboxFor(phone), [], '登录缺省路径对未注册号码仍然不发码')
})
