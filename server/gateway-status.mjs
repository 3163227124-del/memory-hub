// Deliberately separate from the user-supplied completion URL. No secrets are
// accepted, forwarded, persisted or echoed. Never follow a redirect off loopback.
const names = new Map(Object.entries({codex:'ChatGPT / Codex', 'agy-cli':'Antigravity CLI',antigravity:'Antigravity',gemini:'Gemini',copilot:'Copilot',claude:'Claude',grok:'Grok',cursor:'Cursor',openai:'OpenAI'}))
const stamp = s => typeof s === 'string' && Number.isFinite(Date.parse(s)) ? new Date(s).toISOString() : null
const count = n => Number.isSafeInteger(n) && n>=0 ? n : null
function windowInfo(w) {
  if (!w || !Number.isFinite(w.used) || !Number.isFinite(w.remaining) || w.used<0 || w.remaining<0 || Math.abs(w.used+w.remaining-100) > .1) return null
  return { remaining: Math.round(w.remaining * 10)/10, resetsAt:stamp(w.resetsAt) }
}
export function summarizeQuotas(payload) {
  if (!Array.isArray(payload?.data)) throw new Error('format')
  return payload.data.filter(x=>x?.kind==='subscription').slice(0,200).map(x=>{
    const windows=Array.isArray(x.windows) ? x.windows.map(windowInfo).filter(Boolean).slice(0,20) : []
    const status = x.error || x.readError ? (windows.length ? 'stale':'error') : windows.length ? 'reported':'unknown'
    return {provider:names.get(x.provider) || '其他订阅', status, readAt:stamp(x.readAt), windows}
  })
}
async function readLocal(fetcher,resource) {
  const response=await fetcher('http://127.0.0.1:3425/v1/magpie/'+resource,{
    method:'GET',redirect:'error',signal:AbortSignal.timeout(4500),headers:{Accept:'application/json'}
  })
  if (!response.ok) { await response.body?.cancel(); return {error:[401,403].includes(response.status)?'denied':'unavailable'} }
  let size=0
  const chunks=[]
  for await (const chunk of response.body) {
    size+=chunk.length
    if (size>2*1024*1024) throw new Error('size')
    chunks.push(chunk)
  }
  const data=JSON.parse(Buffer.concat(chunks).toString('utf8'))
  if (resource==='quotas') return {subscriptions:summarizeQuotas(data)}
  if (count(data?.calls)===null || count(data?.errors)===null) throw new Error('usage')
  return {usage:{calls:data.calls,errors:data.errors,retried:count(data.retried),since:stamp(data.since)}}
}
export async function gatewayStatus(fetcher=fetch) {
  const [quota,usage]=await Promise.all(['quotas','usage'].map(resource=>readLocal(fetcher,resource).catch(()=>({error:'unavailable'}))))
  return {checkedAt:new Date().toISOString(),subscriptions:quota.subscriptions ?? [],quotaError:quota.error ?? null,
    usage:usage.usage ?? null,usageError:usage.error ?? null}
}
