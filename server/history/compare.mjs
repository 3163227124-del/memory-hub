// Compare facts only after establishing a shared topic. Ignore case and value
// placeholders when measuring how much of a sentence the two memories share.
const location = /(?:[a-z]:[\\/]|(?:^|[\s=：:「`'"(])(?:~|\.{1,2})?\/)[^\s,，。；;」`'")]+/giu
const zhDigits = { 零: '0', 一: '1', 二: '2', 两: '2', 三: '3', 四: '4', 五: '5', 六: '6', 七: '7', 八: '8', 九: '9', 十: '10' }
const enDigits = { zero: '0', one: '1', two: '2', three: '3', four: '4', five: '5', six: '6', seven: '7', eight: '8', nine: '9', ten: '10' }
const zhNum = /(?<!第)([零一二两三四五六七八九十])(?=位|天|小时|分钟|秒|个|条|页|px|层|次|项|行|列|倍|种|张|份|字节|字符)/gu
const enNum = /\b(zero|one|two|three|four|five|six|seven|eight|nine|ten)\b(?=\s+(?:decimal|day|hour|minute|second|item|row|page|pixel|line|column|layer|color|char|character))/giu
const ordinal = /^\s*(?:第\s*(\d+|[零一二两三四五六七八九十]+)\s*[项条步个部分页]|(\d+)[.)、])/u
const number = /\d+(?:\.\d+)*/gu
const negative = /不要使用|不允许|不建议|不得|禁用|禁止|关闭|停用|避免|无需|不再|不使用|不用|不能|不启用|不可|\b(?:no|not|never|off|false|disable[d]?|avoid|deny)\b/giu
const positive = /启用|使用|需要|必须|默认|开启|允许|应当|建议|采用|\b(?:use|must|on|true|enable[d]?|allow)\b/giu
const exclusive = [
  ['格式不同', /\b(?:png|jpe?g|webp|avif|gif|svg|pdf|csv|tsv|json|ya?ml|toml|xml)\b/giu, v => v === 'jpeg' ? 'jpg' : v === 'yml' ? 'yaml' : v],
  ['编码不同', /\b(?:utf-?8|utf-?16|gbk|gb2312|ascii|latin1)\b/giu, v => v.replaceAll('-', '')],
  ['背景不同', /不透明|透明|白底|\b(?:transparent|opaque|white\s+background)\b/giu, v => /^(?:透明|transparent)/.test(v) ? 'transparent' : 'opaque'],
  ['生成方式不同', /(?:单独|分开|合并)(?:生成|导出|保存|存放)|\b(?:separately|together)\b/giu, v => /^(?:单独|分开|separately)/.test(v) ? 'separate' : 'together'],
  ['排序方式不同', /升序|降序|\b(?:ascending|descending|asc|desc)\b/giu, v => /^(?:升序|asc)/.test(v) ? 'asc' : 'desc'],
  ['展开状态不同', /折叠|展开|\b(?:collapsed?|expanded?)\b/giu, v => /^(?:折叠|collapsed?)/.test(v) ? 'collapsed' : 'expanded']
]
function normalizeNumerals(text) {
  return text.replace(zhNum, ch => zhDigits[ch]).replace(enNum, w => enDigits[w.toLowerCase()])
}
function facts(text) {
  const paths = Array.from(text.matchAll(location), ([p]) => p.trim().replace(/^[=：:「`'"(]/u, '').replaceAll('\\', '/'))
  const lower = normalizeNumerals(text.replace(location, ' PATH ').normalize('NFKC').toLowerCase())
  const numbers = lower.match(number) || []
  const enums = exclusive.map(([, re, canon]) => [...new Set(Array.from(lower.matchAll(re), m => canon(m[0])))].sort())
  const polarity = lower.match(negative) ? -1 : lower.match(positive) ? 1 : 0
  const base = lower.replace(negative, '').replace(positive, '').replace(number, '#')
  const rawSkeleton = base.replace(/[^\p{L}#]/gu, '')
  let plain = base
  for (const [, re] of exclusive) plain = plain.replace(re, '')
  const skeleton = plain.replace(/[^\p{L}#]/gu, '')
  const listIndex = text.match(ordinal)?.[1] ?? text.match(ordinal)?.[2] ?? null
  return { paths, numbers, enums, polarity, skeleton, rawSkeleton, listIndex }
}

function similar(a, b) {
  if (a.length < 3 || b.length < 3) return false
  if (a === b) return true
  const grams = s => new Set(Array.from({length:s.length - 1}, (_,i) => s.slice(i,i+2)))
  const x = grams(a), y = grams(b)
  let n = 0
  for (const key of x) if (y.has(key)) n++
  return 2*n >= 0.78*(x.size+y.size)
}

export function contradiction(a,b) {
  if (a.project_id !== b.project_id || a.id === b.id || a.status !== 'active' || b.status !== 'active') return null
  if (a.content.trim() === b.content.trim() && a.title === b.title) return null
  const x = facts(a.content.slice(0,8192)), y = facts(b.content.slice(0,8192))
  const same = a.topic_key && b.topic_key && a.topic_key.toLowerCase() === b.topic_key.toLowerCase()
  if (!same && x.listIndex && y.listIndex && x.listIndex !== y.listIndex) return null
  const shortEnumMatch = x.skeleton.length >= 2 && x.skeleton === y.skeleton && exclusive.some((_,i) => x.enums[i].length && y.enums[i].length)
  if (!same && !shortEnumMatch && !similar(x.skeleton,y.skeleton) && !similar(facts(a.title).skeleton,facts(b.title).skeleton)) return null
  const differs = (p,q) => p.length && q.length && JSON.stringify(p) !== JSON.stringify(q)
  const tags = []
  if (differs(x.numbers,y.numbers)) tags.push(/port|端口/i.test(a.content+b.content) ? '端口不同' : '数值不同')
  if (differs(x.paths,y.paths)) tags.push('路径不同')
  if (x.polarity*y.polarity < 0) tags.push('肯定与否定相反')
  if (same || x.skeleton === y.skeleton || similar(x.rawSkeleton,y.rawSkeleton)) {
    for (let i=0; i<exclusive.length; i++) if (differs(x.enums[i],y.enums[i])) tags.push(exclusive[i][0])
  }
  return tags.length ? {reason:tags.join('、'),severity:same ? 'high' : 'medium'} : null
}

// Preserve empty lines and trailing newlines. Cap the LCS matrix for long
// transcripts; the trimmed middle can always be replaced as a single hunk.
export function lineDiff(before,after) {
  const a = before.split(/\r?\n/), b = after.split(/\r?\n/), lines = []
  const emit = (type,text) => lines.push({type,text})
  let start = 0, endA = a.length, endB = b.length
  while (start < endA && start < endB && a[start] === b[start]) emit('equal',a[start++])
  while (endA > start && endB > start && a[endA-1] === b[endB-1]) { endA--; endB-- }
  const m = endA-start, n = endB-start, width = n+1
  let i = 0, j = 0
  if (m && n && (m+1)*width <= 2_000_000) {
    const dp = new Uint32Array((m+1)*width)
    for (let r=m-1; r>=0; r--) for (let c=n-1; c>=0; c--) {
      const k = r*width+c
      dp[k] = a[start+r] === b[start+c] ? 1+dp[k+width+1] : Math.max(dp[k+width],dp[k+1])
    }
    while (i<m && j<n) {
      if (a[start+i] === b[start+j]) { emit('equal',a[start+i++]); j++ }
      else if (dp[(i+1)*width+j] >= dp[i*width+j+1]) emit('remove',a[start+i++])
      else emit('add',b[start+j++])
    }
  }
  while (i<m) emit('remove',a[start+i++])
  while (j<n) emit('add',b[start+j++])
  for (let k=endA; k<a.length; k++) emit('equal',a[k])
  return lines
}
