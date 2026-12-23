// Compare facts only after establishing a shared topic. Ignore case and value
// placeholders when measuring how much of a sentence the two memories share.
const location = /(?:[a-z]:[\\/]|(?:^|[\s=：:「`'"(])(?:~|\.{1,2})?\/)[^\s,，。；;」`'")]+/giu
const number = /\d+(?:\.\d+)*/gu
const negative = /不要使用|不允许|不建议|不得|禁用|禁止|关闭|停用|避免|无需|不再|不使用|不用|不能|不启用|不可|\b(?:no|not|never|off|false|disable[d]?|avoid|deny)\b/giu
const positive = /启用|使用|需要|必须|默认|开启|允许|应当|建议|采用|\b(?:use|must|on|true|enable[d]?|allow)\b/giu
function facts(text) {
  const paths = Array.from(text.matchAll(location), ([p]) => p.trim().replace(/^[=：:「`'"(]/u, '').replaceAll('\\', '/'))
  const lower = text.replace(location, ' PATH ').normalize('NFKC').toLowerCase()
  const numbers = lower.match(number) || []
  const polarity = lower.match(negative) ? -1 : lower.match(positive) ? 1 : 0
  const skeleton = lower.replace(negative, '').replace(positive, '').replace(number, '#').replace(/[^\p{L}#]/gu, '')
  return { paths, numbers, polarity, skeleton }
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
  const same = a.topic_key && a.topic_key.toLowerCase() === b.topic_key.toLowerCase()
  if (!same && !similar(x.skeleton,y.skeleton) && !similar(facts(a.title).skeleton,facts(b.title).skeleton)) return null
  const differs = (p,q) => p.length && q.length && JSON.stringify(p) !== JSON.stringify(q)
  const tags = []
  if (differs(x.numbers,y.numbers)) tags.push(/port|端口/i.test(a.content+b.content) ? '端口不同' : '数值不同')
  if (differs(x.paths,y.paths)) tags.push('路径不同')
  if (x.polarity*y.polarity < 0) tags.push('肯定与否定相反')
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
