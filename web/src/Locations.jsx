import React, {useEffect, useState} from 'react'
import {api, ErrorBox, sourceName, useLoad} from './shared.jsx'
import './locations.css'

export function Locations({memoryId,sessionId,projectId}) {
  const targets=Object.entries({memory:memoryId,session:sessionId,project:projectId}).filter(([,id])=>id!==undefined)
  const [[type,id]=[]]=targets
  const valid=targets.length===1 && typeof id==='string' && id.trim()
  const path=valid ? '/locations?'+new URLSearchParams({type,id}) : null
  const {data,error,loading,retry}=useLoad(path,0)
  if (!valid) return <p role="alert">请选择一条记忆、会话或项目</p>
  if (error) return <ErrorBox error={error} retry={retry}/>
  if (loading) return <div role="status" className="hub-locations">正在检查本机路径…</div>
  return <section className="hub-locations" aria-label="来源与目录">
    {data.source && !memoryId && <strong>来源 · {sourceName(data.source)}</strong>}
    {data.notice && <div>{data.notice}</div>}
    {data.entries.map(item=><LocationRow key={item.token} item={item} target={{type,id}}/>)}
    {data.entries.length>0 && <button type="button" onClick={retry}>重新检查路径</button>}
  </section>
}

function LocationRow({item,target}) {
  const {index,label,path,status,available,token}=item
  const [pending,setPending]=useState(false), [feedback,setFeedback]=useState('')
  const [failure,setFailure]=useState('')
  useEffect(()=>{
    if (feedback!=='已复制') return
    const timer=setTimeout(()=>setFeedback(''),1500)
    return ()=>clearTimeout(timer)
  },[feedback])
  async function act(copy) {
    setPending(true)
    setFeedback('')
    try {
      if (copy) {
        await navigator.clipboard.writeText(path)
        setFeedback('已复制')
      } else {
        const result=await api('/locations/open','POST',{...target,index,token})
        if (result?.requested!==true) throw new Error('无法确认定位请求，请重新检查路径')
        setFeedback('已向资源管理器发送请求')
      }
    } catch (error) {
      if (copy) setFeedback('复制失败，请选中完整路径手动复制')
      else setFailure(error?.message || '定位失败，请重新检查路径')
    } finally {setPending(false)}
  }
  return <div className="hub-location">
    <div><strong>{label}</strong> · <span role="status">{failure || status}</span></div>
    {path && <><code dir="ltr">{path}</code>
      <div className="hub-location-actions">
        {available && !failure && <button type="button" disabled={pending} onClick={()=>act(false)}>{index===0?'定位文件':'打开目录'}</button>}
        <button type="button" disabled={pending} onClick={()=>act(true)}>{index===0?'复制路径':'复制目录'}</button>
      </div></>}
    <span role="status">{pending?'处理中…':feedback}</span>
  </div>
}
