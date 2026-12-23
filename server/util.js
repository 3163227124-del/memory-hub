import { createHash } from 'node:crypto'
export const hash = text => createHash('sha256').update(text).digest('hex')
export function check(condition, message = '参数无效', statusCode = 400) {
  if (!condition) throw Object.assign(new Error(message), { statusCode, publicMessage: message })
}
export function required(value, max = 200) {
  check(typeof value === 'string' && value.trim() && value.length <= max)
  return value.trim()
}
export function page({ limit = 50, offset = 0 } = {}) {
  const l = Number(limit), o = Number(offset)
  check(Number.isSafeInteger(l) && l > 0 && Number.isSafeInteger(o) && o >= 0)
  return [Math.min(500,l),o]
}
