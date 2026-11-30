// 测试用假服务器：只在本机 127.0.0.1 上监听随机端口，不连任何真实上游。
import http from 'node:http'

export async function startFakeServer(handler) {
  const calls = []
  const server = http.createServer((req, res) => {
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', async () => {
      const raw = Buffer.concat(chunks)
      const call = {
        method: req.method || '',
        url: req.url || '',
        headers: req.headers,
        raw,
        get text() {
          return raw.toString('utf8')
        },
        get json() {
          try {
            return JSON.parse(raw.toString('utf8'))
          } catch {
            return null
          }
        },
      }
      calls.push(call)
      try {
        await handler(call, res)
      } catch (error) {
        if (!res.writableEnded) {
          res.writeHead(500, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ ok: false, code: 'TEST_HANDLER', error: String(error) }))
        }
      }
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  return {
    url: 'http://127.0.0.1:' + address.port,
    calls,
    close: () => new Promise((resolve) => server.close(resolve)),
  }
}

export function replyJson(res, status, payload) {
  const body = JSON.stringify(payload)
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body) })
  res.end(body)
}

/** 把 multipart 的原文拆成 [{ name, filename, data }]：够测试断言字段名与字节。 */
export function parseMultipart(call) {
  const contentType = String(call.headers['content-type'] || '')
  const match = /boundary=([^;]+)/i.exec(contentType)
  if (!match) throw new Error('不是 multipart：' + contentType)
  const boundary = '--' + match[1]
  const text = call.raw.toString('latin1')
  const parts = []
  for (const chunk of text.split(boundary)) {
    if (!chunk || chunk === '--\r\n' || chunk === '--') continue
    const separator = chunk.indexOf('\r\n\r\n')
    if (separator < 0) continue
    const head = chunk.slice(0, separator)
    let data = chunk.slice(separator + 4)
    if (data.endsWith('\r\n')) data = data.slice(0, -2)
    const name = /name="([^"]*)"/i.exec(head)
    const filename = /filename="([^"]*)"/i.exec(head)
    parts.push({
      name: name ? name[1] : '',
      filename: filename ? filename[1] : '',
      data: Buffer.from(data, 'latin1'),
    })
  }
  return parts
}
