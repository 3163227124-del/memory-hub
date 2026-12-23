const MASK = '[REDACTED]'
// Keep the prefix bounded. Quoted values consume escaped characters in pairs so
// a JSON password containing a quote is masked through the real closing quote.
const assignments = /(?<!\w)(?:[\w.-]{1,40}[_-])?(?:(?:api|access|private)[_-]?key|(?:access|session|refresh|auth|id|github|oauth|bearer)?[_-]?token|password|passwd|(?:client|api)?[_-]?secret|authorization|cookie|密钥|密码)["']?\s*[:=：]\s*(?:"(?:[^"\\\r\n]|\\.)*"?|'(?:[^'\\\r\n]|\\.)*'?|[^\s,;&"'<>}]+)/gi
// Only the generic long-token pass may preserve a complete timestamp + UUID filename.
const rollout = /(?<![\w+.-])rollout-\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])T(?:[01]\d|2[0-3])-[0-5]\d-[0-5]\d(?:\.\d{1,6})?-[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}\.jsonl(?=$|[\s"'\x60<>),\]}，。])/
const opaque = /(?<![\w+-])[\w+-]{40,}={0,2}|(?<![A-Za-z0-9+/])[A-Za-z0-9+/]{48,}={1,2}/
const longTokens = new RegExp(rollout.source + '|' + opaque.source, 'gi')
const rules = [
  /-----BEGIN (?:[A-Z0-9 ]{1,40} )?PRIVATE KEY-----[\s\S]*?(?:-----END (?:[A-Z0-9 ]{1,40} )?PRIVATE KEY-----|$)/gi,
  /\b(?:bearer|basic)\s+[A-Za-z0-9._~+\/=:-]{4,}/gi,
  /(?:sk-[a-zA-Z0-9_-]{12,}|AIza[\w-]{12,}|gh[pousr]_[\w-]{8,}|github_pat_[\w-]{10,}|xox[baprs]-[\w-]{10,}|(?:AKIA|ASIA)[A-Z0-9]{16})/g,
  /\beyJ[\w-]{4,}\.[\w-]{4,}\.[\w-]{4,}/g,
  /[\w+.-]{1,24}:\/\/[^\s\/<>@]+@/g,
  assignments,
  longTokens
]
export function redact(text, stats) {
  if (typeof text !== 'string') return text
  text = text.replaceAll('\0','')
  for (const rule of rules) text = text.replace(rule, (match,index,source) => {
    if (match === MASK) return match
    if (rule === longTokens) {
      if (/\.jsonl$/i.test(match)) return match
      if (/^[a-f\d]{40}$/i.test(match) && /(?:commit|sha|rev(?:ision)?|提交)[\s:=：#]+$/i.test(source.slice(Math.max(0,index-24),index))) return match
    }
    if (stats) stats.redactions = (stats.redactions ?? 0) + 1
    return MASK
  })
  return text
}
export function sanitize(value, stats) {
  if (Array.isArray(value)) return value.map(v => sanitize(v, stats))
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k,v]) => [k, sanitize(v, stats)]))
  }
  return redact(value, stats)
}
