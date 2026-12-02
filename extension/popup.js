// VisionQA 采集端 · 弹窗（r359）：填密钥、选平台、立即采集，并显示上一次的结果。
'use strict'

const $ = (id) => document.getElementById(id)

function tone(stage) {
  if (!stage) return ''
  if (stage === 'DONE') return 'ok'
  if (stage === 'RUNNING' || stage === 'UPLOADING' || stage === 'NO_KEY') return ''
  return 'fail'
}

function render(state) {
  const { config, status } = state
  $('key').value = config.collectKey || ''
  $('platform').value = config.platform || 'douyin'
  $('apiBase').value = config.apiBase || 'https://visionqa.cn'
  $('autoCollect').checked = Boolean(config.autoCollect)
  $('openDash').href = (config.apiBase || 'https://visionqa.cn') + '/#/metrics'
  if (status) {
    $('stage').textContent = status.stage === 'DONE' ? '已上报' : '未完成'
    let text = status.message || ''
    // 服务端说的是 {error:'采集密钥无效…'} 这种，直接照抄；登录门那条「未登录」不该再出现
    if (/未登录/.test(text)) text = '请求被当成「未登录」拒绝了：如果你看到这句，说明服务端还是旧版本，刷新重试；仍然如此请联系我们'
    $('message').textContent = text
    $('message').dataset.tone = tone(status.stage)
    // 权限没给的时候把「授权访问」这颗按钮露出来
    const needGrant = status.stage === 'PERMISSION'
    $('grant').hidden = !needGrant
    if (needGrant && status.origin) $('grant').dataset.origin = status.origin
    const diag = status.diagnostics
    if (diag) {
      $('diag').textContent =
        '诊断：' + ({ api: '平台接口', rows: '列表行', loose: '作品链接兜底', columns: '按列' }[diag.mode] || diag.mode) +
        ' · 读到 ' + diag.rows + ' 行 · 保留 ' + diag.kept + ' 条 · 丢弃 ' + diag.dropped + ' 条' +
        ' · 粉丝 ' + (diag.followers === null || diag.followers === undefined ? '未读到' : diag.followers) +
        (diag.sample ? ' · 样本已记录（点复制诊断给我们）' : '')
    } else {
      $('diag').textContent = ''
    }
  }
  const hints = {
    douyin: '抖音创作中心 → 作品管理，保持登录再点「立即采集」。',
    xiaohongshu: '小红书创作服务平台 → 笔记管理。',
    bilibili: 'B站创作中心 → 稿件管理。',
    kuaishou: '快手创作者服务平台 → 作品管理。',
    shipinhao: '视频号助手 → 内容管理。',
    youtube: 'YouTube Studio → 内容。',
    x: 'X 首页（只读到当前可见推文的数字）。',
  }
  $('hint').textContent = hints[$('platform').value] || ''
}

async function refresh() {
  const state = await chrome.runtime.sendMessage({ type: 'VQ_GET_STATE' })
  render(state)
}

$('save').addEventListener('click', async () => {
  const config = {
    collectKey: $('key').value.trim(),
    platform: $('platform').value,
    apiBase: $('apiBase').value.trim() || 'https://visionqa.cn',
    autoCollect: $('autoCollect').checked,
  }
  const saved = await chrome.runtime.sendMessage({ type: 'VQ_SAVE_CONFIG', config })
  render(await chrome.runtime.sendMessage({ type: 'VQ_GET_STATE' }))
  $('message').textContent = '已保存。' + (saved && saved.ok ? '' : '（保存可能没成功，再点一次）')
})

$('run').addEventListener('click', async () => {
  $('stage').textContent = '采集中…'
  $('message').textContent = '正在打开平台页面并读取数字，最多等 30 秒…'
  $('message').dataset.tone = ''
  const result = await chrome.runtime.sendMessage({ type: 'VQ_RUN_NOW' })
  const state = await chrome.runtime.sendMessage({ type: 'VQ_GET_STATE' })
  render(state)
  if (result && !result.ok) {
    $('message').textContent = result.message || '没有采集成功，稍后再试'
    $('message').dataset.tone = 'fail'
  }
})

$('copyDiag').addEventListener('click', async () => {
  const state = await chrome.runtime.sendMessage({ type: 'VQ_GET_STATE' })
  // 复制时不含密钥；只带能定位问题的字段
  const payload = {
    at: new Date().toISOString(),
    version: chrome.runtime.getManifest ? chrome.runtime.getManifest().version : 'unknown',
    platform: state.config.platform,
    apiBase: state.config.apiBase,
    status: state.status,
  }
  try {
    await navigator.clipboard.writeText(JSON.stringify(payload, null, 2))
    $('copyDiag').textContent = '已复制，贴给我们就行'
    $('copyDiag').classList.add('completed')
  } catch {
    $('copyDiag').textContent = '复制失败：把上面那行诊断抄给我们也行'
  }
})

$('grant').addEventListener('click', async () => {
  const origin = $('grant').dataset.origin || ''
  const pattern = origin ? origin.replace(/\/+$/, '') + '/*' : $('apiBase').value.trim() + '/*'
  $('stage').textContent = '授权中…'
  const result = await chrome.runtime.sendMessage({ type: 'VQ_GRANT', pattern })
  const state = await chrome.runtime.sendMessage({ type: 'VQ_GET_STATE' })
  render(state)
  if (result && !result.ok) {
    $('message').textContent = result.message || '授权没有完成'
    $('message').dataset.tone = 'fail'
  }
})

$('platform').addEventListener('change', refresh)
document.addEventListener('DOMContentLoaded', refresh)
refresh()
