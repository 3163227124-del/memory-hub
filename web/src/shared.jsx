import React, {createContext, useContext, useEffect, useState} from 'react'
import {AlertCircle, Inbox, X} from 'lucide-react'

export const Hub=createContext(null)
export const useHub=()=>useContext(Hub)
export const cx=(...args)=>args.filter(Boolean).join(' ')
export const enc=encodeURIComponent
export const editorSources = ['cursor','vscode-copilot','copilot-cli','cline','roo-code']
export const optionalSources = ['claude-code', 'opencode', 'gemini-native', 'pi', ...editorSources]
export const sourceLabels = {
  alma: 'Alma 对话', 'alma-md': 'Alma 文档', codex: 'Codex', orca: 'Orca',
  'gemini-antigravity': 'Gemini · Antigravity', 'gemini-cli': 'Antigravity CLI',
  'claude-code': 'Claude Code', opencode: 'OpenCode', 'gemini-native': 'Gemini CLI', pi: 'Pi',
  cursor:'Cursor', 'vscode-copilot':'Copilot Chat', 'copilot-cli':'Copilot CLI', cline:'Cline', 'roo-code':'Roo Code',
}
export const sourceOrder = ['codex','claude-code','cursor','gemini-native','vscode-copilot','copilot-cli','opencode','cline','roo-code','gemini-antigravity','gemini-cli','pi','alma','alma-md','orca']
export const hasRecords = row => Boolean(row.last_sync || row.message_count || row.session_count || row.active_count || row.candidate_count)
export const sourceName=s=>sourceLabels[s]||s||'本机'
export const num=n=>Number(n||0).toLocaleString('zh-CN')
export function time(value){
  if(!value) return '暂无记录'
  const date=new Date(typeof value==='number' && value<1e11?value*1000:value)
  return Number.isNaN(+date)?'未知时间':date.toLocaleString('zh-CN',{month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hour12:false})
}
export async function api(path,method='GET',data,signal){
  const res=await fetch('/api'+path,{method,signal,cache:'no-store',headers:data===undefined?{}:{'Content-Type':'application/json'},body:data===undefined?undefined:JSON.stringify(data)})
  if(res.status===204)return null
  let body
  try {body=await res.json()} catch {throw new Error(`本机服务返回异常 (${res.status})，请检查服务是否启动`)}
  if(!res.ok)throw new Error(body?.error?.message || body?.message || body?.detail || body?.error || `请求失败 (${res.status})`)
  return body
}
export function useLoad(path,version,delay=0){
  const [retry,again]=useState(0),[result,set]=useState({})
  useEffect(()=>{
    if(!path){set({});return}
    const controller=new AbortController()
    const timer=setTimeout(async()=>{
      try {
        const data=await api(path,'GET',undefined,controller.signal)
        if(!controller.signal.aborted)set({path,version,retry,data})
      }catch(error){if(!controller.signal.aborted)set({path,version,retry,error})}
    },delay)
    return ()=>{clearTimeout(timer);controller.abort()}
  },[path,version,retry,delay])
  const ready=result.path===path && result.version===version && result.retry===retry
  return {data:ready?result.data:null,error:ready?result.error:null,loading:Boolean(path && !ready),retry:()=>again(v=>v+1)}
}
export function Empty({title='这里还没有内容',text,children}){return <div className="empty"><Inbox/><strong>{title}</strong>{text && <p>{text}</p>}{children}</div>}
export function Loading(){return <div className="stack skeleton" role="status" aria-label="正在加载"><span className="sr-only">正在加载</span><i/><i/><i/></div>}
export function ErrorBox({error,retry}){return <div className="error row" role="alert"><AlertCircle size={18}/><span className="flex-1">{error?.message || String(error)}</span>{retry && <button className="btn" onClick={retry}>重试</button>}</div>}
export function Badge({tone='slate',children}){return <span className={'badge '+tone}>{children}</span>}
export function Heading({title,description,children}){
  if (typeof title === 'string') title=({'总览':'工作台','覆盖率诊断':'数据来源','同步与 MCP':'连接设置'})[title] || title
  return <div className="between heading"><div className="min-w-0"><h1>{title}</h1>{description && <p className="muted">{description}</p>}</div>{children && <div className="row min-w-0 max-w-full">{children}</div>}</div>}
export function DrawerHead({title,children}){const {close}=useHub();return <div className="drawer-head"><div className="flex-1 min-w-0"><h2>{title}</h2>{children}</div><button className="icon-btn" aria-label="关闭" onClick={close}><X/></button></div>}
export function Highlight({text='',query=''}){
  if(!query.trim()||!text) return text
  const pattern=new RegExp('('+query.trim().replace(/[.*+?^${}()|[\]\\]/g,'\\$&')+')','ig')
  return String(text).split(pattern).map((t,i)=>i%2?<mark key={i}>{t}</mark>:t)
}
export function download(name,content,type='text/markdown'){
  const link=document.createElement('a')
  link.href=URL.createObjectURL(new Blob([content],{type:type+';charset=utf-8'}))
  link.download=name.replace(/[\\/:*?"<>|]/g,'_');link.click();setTimeout(()=>URL.revokeObjectURL(link.href),1500)
}
export async function copy(text,toast){
  try{await navigator.clipboard.writeText(text);toast('已复制到剪贴板')}
  catch{toast('浏览器未授权剪贴板，请选中文字复制','error')}
}
