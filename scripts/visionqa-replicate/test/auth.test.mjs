import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  ApiError,
  inspectTokenSecurity,
  loadToken,
  maskToken,
  normalizeServer,
  saveTokenFile,
  tokenFilePath,
  visionqaHome,
} from '../api.mjs'

// 令牌就是「这个房间里的那个成员」：文件权限松一格，等于把房间借给别人。
// POSIX 看 0600，Windows 看 ACL（chmod 在 Windows 上表达不了权限位，只能靠去掉继承 + 只给本人）。

function tempHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'vq-home-'))
}

function insecureFile(file) {
  if (process.platform === 'win32') {
    execFileSync('icacls', [file, '/grant', '*S-1-1-0:(R)'], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    return
  }
  fs.chmodSync(file, 0o644)
}

test('令牌文件：只有本人能读，且内容是约定的那几项', () => {
  const env = { VISIONQA_HOME: tempHome() }
  const file = saveTokenFile(
    {
      server: 'https://visionqa.test/',
      token: 'vqc_testtoken0001',
      roomId: 'rm_1',
      roomName: '复刻房间',
      memberId: 'mb_1',
      name: '我的执行器',
    },
    { env },
  )
  assert.equal(file, tokenFilePath(env))
  assert.equal(path.basename(file), 'replicate.json')

  const security = inspectTokenSecurity(file)
  assert.equal(security.ownerOnly, true, '令牌文件必须只有本人能读，实际：' + security.detail)
  if (process.platform !== 'win32') assert.equal(security.mode & 0o077, 0, 'POSIX 上必须是 0600')

  const payload = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.equal(payload.server, 'https://visionqa.test', '服务器地址要去掉尾斜杠')
  assert.equal(payload.token, 'vqc_testtoken0001')
  assert.equal(payload.roomId, 'rm_1')
  assert.equal(payload.roomName, '复刻房间')
  assert.equal(payload.memberId, 'mb_1')
  assert.equal(payload.name, '我的执行器')

  const loaded = loadToken({ env })
  assert.equal(loaded.token, payload.token)
  assert.equal(loaded.server, payload.server)
  assert.equal(loaded.security.ownerOnly, true)
})

test('权限用例真的会红：给令牌文件加上「谁都能读」就能被看穿', () => {
  const env = { VISIONQA_HOME: tempHome() }
  const file = saveTokenFile({ server: 'https://visionqa.test', token: 'vqc_testtoken0002' }, { env })
  assert.equal(inspectTokenSecurity(file).ownerOnly, true)
  insecureFile(file)
  const leaked = inspectTokenSecurity(file)
  assert.equal(leaked.ownerOnly, false, '加了 Everyone / 0644 之后必须判成不安全：' + leaked.detail)
})

test('没有令牌 / 令牌坏了：给一句能照着做的话，而不是堆栈', () => {
  const env = { VISIONQA_HOME: tempHome() }
  assert.throws(
    () => loadToken({ env }),
    (error) => error instanceof ApiError && error.code === 'NOT_LOGGED_IN' && /login/.test(error.message),
  )
  const file = tokenFilePath(env)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, 'not json')
  assert.throws(() => loadToken({ env }), (error) => error.code === 'TOKEN_BAD_FILE')
  fs.writeFileSync(file, JSON.stringify({ token: 'vq_session_like' }))
  assert.throws(() => loadToken({ env }), (error) => error.code === 'TOKEN_BAD_FILE' && /vqc_/.test(error.message))
})

test('maskToken 不泄露整枚令牌；visionqaHome 认 VISIONQA_HOME', () => {
  const token = 'vqc_abcdefghijklmnop'
  const masked = maskToken(token)
  assert.ok(!masked.includes(token))
  assert.ok(masked.startsWith('vqc_'))
  assert.equal(maskToken(''), '(无令牌)')
  assert.equal(visionqaHome({ VISIONQA_HOME: 'D:/custom/home' }), path.resolve('D:/custom/home'))
  assert.ok(visionqaHome({}).endsWith('.visionqa'))
})

test('normalizeServer：只认 http(s)，去掉尾斜杠，保留路径前缀', () => {
  assert.equal(normalizeServer('https://a.test'), 'https://a.test')
  assert.equal(normalizeServer('https://a.test/'), 'https://a.test')
  assert.equal(normalizeServer('https://a.test/api/v1/'), 'https://a.test/api/v1')
  assert.throws(() => normalizeServer(''), (error) => error.code === 'SERVER_REQUIRED')
  assert.throws(() => normalizeServer('a.test'), (error) => error.code === 'SERVER_URL')
  assert.throws(() => normalizeServer('ftp://a.test'), (error) => error.code === 'SERVER_URL')
})
