import React, {useState} from 'react'
import {api,num,time} from './shared.jsx'

const labels={reported:'已读到额度',stale:'读取失败，显示旧值',error:'读取失败',unknown:'未提供额度'}
const tones={reported:'var(--green)',stale:'var(--amber)',error:'var(--rose)',unknown:'var(--muted)'}
const issue=e=>e==='denied'?'本机网关未授权读取':'本机网关未运行、超时或未返回可识别的数据'
export default function GatewayStatus() {
  const [result,setResult]=useState(null), [busy,setBusy]=useState(false), [error,setError]=useState('')
  async function inspect() {
    setBusy(true); setError(''); setResult(null)
    try {setResult(await api('/gateway/status','POST',{}))}
    catch {setError('无法读取本机网关状态')}
    finally {setBusy(false)}
  }
  const rows=result?.subscriptions||[]
  return <section className="grid gap-2 min-w-0 pb-3 mb-1 border-b border-[var(--line)]" aria-label="本机订阅概况">
    <div className="between gap-2 flex-wrap"><strong>本机 Magpie</strong>
      <button type="button" className="btn sm" disabled={busy} onClick={inspect}>{busy?'正在读取…':result?'刷新订阅状态':'检查订阅状态'}</button></div>
    <p className="small muted">只读本机 3425 端口的额度与用量。登录、切换和预算在 Magpie 管理。检查不会调用模型。</p>
    <div aria-live="polite" className="grid gap-2 min-w-0 text-[12px]">
      {error && <span role="alert" className="sync-error">{error}</span>}
      {result && <>
        <span className="muted">{time(result.checkedAt)} · {result.quotaError?issue(result.quotaError):`${rows.length} 条订阅，${rows.filter(x=>x.status==='error'||x.status==='stale').length} 条读取异常`}</span>
        {rows.map((row,i)=><details key={i} className="min-w-0">
          <summary className="cursor-pointer break-words">
            <span>{row.provider} · {i+1}</span>{' '}
            <span style={{color:tones[row.status]||tones.unknown}}>{labels[row.status]||labels.unknown}</span>
            {row.windows.length?<span className="muted"> · {row.windows.length} 个窗口</span>:null}
          </summary>
          <div className="grid gap-1 ml-3 mt-1 muted tabular">{row.readAt && <span>数据时间 {time(row.readAt)}</span>}
          {row.windows.map((w,j)=><span key={j}>窗口 {j+1} · 剩余 {w.remaining}%{w.resetsAt?` · ${time(w.resetsAt)} 重置`:''}</span>)}
          {!row.windows.length && <span>请在 Magpie 核对订阅状态和授权。</span>}</div>
        </details>)}
        <span className="muted">{result.usage?`网关合计${result.usage.since?'（自 '+time(result.usage.since)+'）':''} · ${num(result.usage.calls)} 次请求，${num(result.usage.errors)} 次错误`:`用量不可用 · ${issue(result.usageError)}`}</span>
        <span className="muted">编号仅用于区分本次结果。读到额度不保证当前请求能成功。</span>
      </>}
    </div>
  </section>
}
