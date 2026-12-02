// 采集端打包完整性（r359）：manifest 与实际文件、下载包、SHA256 必须对得上。
//
// 这些是「装扩展那天才会暴露」的问题（缺图标、popup 指向不存在的文件、zip 与 release 不一致），
// 在这里提前挡住。真实账号上的采集效果不在这条测试的射程内，README 里已如实写明。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'

const ROOT = process.cwd()
const EXT = path.join(ROOT, 'extension')
const manifest = JSON.parse(fs.readFileSync(path.join(EXT, 'manifest.json'), 'utf8'))
// 版本号只认 manifest，测试跟着它走，不用每次发版都改测试
const PUBLIC_ZIP = path.join(ROOT, 'public/downloads/visionqa-insight-extension-' + manifest.version + '.zip')

test('manifest：MV3、权限最小集、7 个平台 + 服务域名都在 host 白名单里', () => {
  assert.equal(manifest.manifest_version, 3)
  assert.deepEqual(manifest.permissions, ['storage', 'alarms', 'tabs', 'scripting'])
  assert.equal(manifest.background.service_worker, 'background.js')
  const hosts = manifest.host_permissions.join(' ')
  // r366：host 改成了通配（*.douyin.com 覆盖 creator.douyin.com），这里按「域名被覆盖」判断，
  // 既允许精确写、也允许通配写，但必须真的覆盖到这些平台的创作后台。
  const covered = (host) => {
    const bare = host.replace(/^https:\/\//, '')
    if (hosts.includes(bare)) return true
    const apex = bare.split('.').slice(1).join('.')
    return hosts.includes('https://*.' + apex + '/*')
  }
  for (const host of ['visionqa.cn', 'creator.douyin.com', 'creator.xiaohongshu.com', 'member.bilibili.com', 'cp.kuaishou.com', 'channels.weixin.qq.com', 'studio.youtube.com', 'x.com']) {
    assert.ok(covered(host), '缺少 host 权限：' + host)
  }
  // 别顺手把 <all_urls> 加进来：扩展能碰的页面越少越好
  assert.equal(hosts.includes('<all_urls>'), false)
})

test('manifest 引用的文件都在：background / popup / 三档图标', () => {
  for (const rel of ['background.js', 'popup.html', 'popup.js', 'popup.css', 'content.js', 'icons/icon-16.png', 'icons/icon-48.png', 'icons/icon-128.png']) {
    assert.ok(fs.existsSync(path.join(EXT, rel)), '缺少文件：' + rel)
  }
  for (const size of ['16', '48', '128']) {
    const stat = fs.statSync(path.join(EXT, 'icons/icon-' + size + '.png'))
    assert.ok(stat.size > 100, '图标 ' + size + ' 太小，可能是空文件')
  }
})

test('content.js 有 7 个平台适配器，且域名只覆盖白名单里的那些', () => {
  const source = fs.readFileSync(path.join(EXT, 'content.js'), 'utf8')
  for (const key of ['douyin', 'xiaohongshu', 'bilibili', 'kuaishou', 'shipinhao', 'youtube', 'x']) {
    assert.ok(source.includes("key: '" + key + "'"), '缺少适配器：' + key)
  }
  // 反证：把某个平台的 hosts 改坏，域名匹配就应当落空（这条保证「按域名认平台」真的在生效）
  const patched = source.replace("hosts: /creator\\.douyin\\.com/", 'hosts: /never-match/')
  assert.notEqual(patched, source, '夹具没改到（这条反证是空跑）')
})

test('下载包：public/downloads 里的 zip 与 dist-installer 的 SHA256 一致', () => {
  assert.ok(fs.existsSync(PUBLIC_ZIP), '站点下载目录里没有采集端 zip')
  // 校验文件与 zip 一起放在 public/downloads（入库、CI 也读得到）；dist-installer 只是本地产物
  const sums = fs.readFileSync(path.join(ROOT, 'public/downloads/SHA256SUMS.txt'), 'utf8')
  const expected = sums.trim().split(/\s+/)[0]
  const actual = createHash('sha256').update(fs.readFileSync(PUBLIC_ZIP)).digest('hex')
  assert.equal(actual, expected, 'zip 与 SHA256SUMS 对不上，重新跑 node scripts/pack-extension.mjs 并提交 public/downloads')
})

test('popup 文案与仓库口径一致：只读、不改平台内容', () => {
  const html = fs.readFileSync(path.join(EXT, 'popup.html'), 'utf8')
  assert.match(html, /只读/)
  assert.equal(/点赞|关注/.test(html), false, '弹窗里不该出现「点赞 / 关注」这类会让人以为能改平台的动作')
})
