import { check, RequestError } from './schedule.js'

export async function jsonBody(req, limit) {
  check(/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || ''), '需要 application/json。', 415)
  check(!req.headers['content-encoding'], '请使用未压缩 JSON。', 415)
  check(Number(req.headers['content-length'] || 0) <= limit, '请求体过大。', 413)
  const chunks = []
  let size = 0
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length
    check(size <= limit, '请求体过大。', 413)
    chunks.push(chunk)
  }
  let data
  try {
    data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)))
  } catch {
    throw new RequestError('无法解析 UTF-8 JSON。')
  }
  check(data && typeof data === 'object' && !Array.isArray(data), '需要 JSON 对象。')
  return data
}

export function reply(res, data, status = 200) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(data))
}
