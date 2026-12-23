import React, {useEffect, useRef, useState, useSyncExternalStore} from 'react'
import {CalendarClock, CircleAlert, CircleCheck, Copy, DatabaseBackup, FolderOpen, RefreshCw} from 'lucide-react'
import {api, enc, ErrorBox, Loading, time} from './shared.jsx'
import './backups.css'

const frequencies={1:'每小时',6:'每 6 小时',24:'每天',168:'每周'}
const kinds={manual:'手动',scheduled:'定时',catchup:'补跑'}
const results={ok:'校验通过',failed:'备份失败',invalid:'校验失效'}
const scope='本机 SQLite 明文快照，包含已入库的脱敏消息正文、会话索引、记忆、版本、来源、项目和冲突。'
const exclusions='不含项目源文件、客户端、外部凭据和其他应用数据库。请限制目录访问权限，同盘备份无法防范磁盘损坏。'
const localDate=new Intl.DateTimeFormat('sv-SE',{dateStyle:'short',timeStyle:'short',hour12:false})
const date=value=>value && Number.isFinite(Date.parse(value))?localDate.format(new Date(value)):'未知时间'
function size(bytes){
  if(!Number.isFinite(bytes) || bytes<0)return '—'
  const unit=Math.min(3,Math.floor(Math.log2(Math.max(1,bytes))/10))
  return `${(bytes/1024**unit).toFixed(unit?1:0)} ${['B','KiB','MiB','GiB'][unit]}`
}

// One non-blocking poll for the sidebar and page. Discard reads started before a mutation.
let snapshot={blocked:new Set()}, pending, timer
const listeners=new Set()
const read=()=>snapshot
function publish(change){
  snapshot={...snapshot,...change}
  listeners.forEach(notify=>notify())
}
async function refresh(force=false){
  if(pending && !force)return
  clearTimeout(timer)
  pending?.abort()
  const controller=pending=new AbortController()
  const timeout=setTimeout(()=>controller.abort(),15000)
  try{
    const data=await api('/backups','GET',undefined,controller.signal)
    if(typeof data?.enabled!=='boolean' || typeof data.running!=='boolean' || !Array.isArray(data.history))throw new Error('备份状态不完整')
    if(pending===controller)publish({data,error:null})
  }catch(error){
    if(pending===controller)publish({error:controller.signal.aborted?new Error('读取超时'):error})
  }finally{
    clearTimeout(timeout)
    if(pending===controller){
      pending=null
      if(listeners.size)timer=setTimeout(refresh,snapshot.data?.running?3000:30000)
    }
  }
}
function subscribe(notify){
  listeners.add(notify)
  if(listeners.size===1)refresh()
  return ()=>{
    listeners.delete(notify)
    if(!listeners.size)clearTimeout(timer)
  }
}
function useBackups(){
  const state=useSyncExternalStore(subscribe,read,read)
  const {data,blocked}=state
  const latest=data?.history[0]
  const status=item=>item.status==='ok' && blocked.has(item.id)?'待复核':results[item.status]
  const last=data?.lastSuccess
  const available=last && !data.history.some(item=>item.at===last && (item.status!=='ok'||blocked.has(item.id)))
    ?last:data?.history.find(item=>item.status==='ok' && !blocked.has(item.id))?.at
  return {...state,latest,available,status}
}
export function BackupStatus(){
  const {data,error,latest,available,status}=useBackups()
  return <a className="bk-link" href="#backups" aria-live="polite"><DatabaseBackup size={17}/><span>
    {error?'无法读取备份状态':!data?'正在读取备份状态':<>
      {data.running?'备份执行中':data.enabled?'自动备份已开启':'自动备份未开启'}
      <small>{latest && status(latest)!==results.ok?status(latest)+' · ':''}{available?`可用 ${time(available)}`:'暂无可用副本'}</small>
    </>}
  </span></a>
}

function CopyButton({value}){
  const [label,set]=useState('')
  useEffect(()=>{
    if(!label)return
    const timer=setTimeout(()=>set(''),label==='已复制'?1500:5000)
    return ()=>clearTimeout(timer)
  },[label])
  async function copy(){
    try{await navigator.clipboard.writeText(value);set('已复制')}
    catch{set('请选中文字复制')}
  }
  return <button onClick={copy} aria-live="polite"><Copy size={15}/>{label||'复制路径'}</button>
}
function Confirm({title,children,action,close,accept,disabled}){
  const ref=useRef(null)
  useEffect(()=>{
    const dialog=ref.current
    dialog.showModal()
    return ()=>dialog.close()
  },[])
  return <dialog ref={ref} aria-labelledby="bk-confirm" onCancel={close} onKeyDown={e=>e.stopPropagation()}>
    <h2 id="bk-confirm">{title}</h2>{children}
    <div className="bk-actions"><button onClick={close}>取消</button><button className="bk-primary" disabled={disabled} onClick={accept}>{action}</button></div>
  </dialog>
}

const taskLabels={enabled:'已启用',disabled:'已禁用',missing:'未安装',unknown:'状态未知',unsupported:'系统不支持'}
const taskActions={install:'安装任务',enable:'启用任务',disable:'禁用任务',remove:'移除任务'}
const choices={missing:['install'],disabled:['enable','remove'],enabled:['disable','remove']}
function WindowsTask({data}){
  const [task,setTask]=useState(null),[action,setAction]=useState(''),[busy,setBusy]=useState(false)
  const checking=useRef(false)
  async function check(change){
    if(checking.current)return
    checking.current=true
    setBusy(true);setAction('')
    try{
      const result=change?await api('/backups/task','POST',{action:change,confirm:true}):await api('/backups/task')
      if(!Object.hasOwn(taskLabels,result?.status))throw new Error('无法确认任务状态')
      setTask(result)
    }catch(error){setTask({status:'unknown',detail:error.message})}
    finally{checking.current=false;setBusy(false)}
  }
  useEffect(()=>{check()},[])
  return <section className="bk-section">
    <div className="bk-line"><h2>Windows 后台任务</h2><strong aria-live="polite">{task?taskLabels[task.status]:'正在检查…'}</strong></div>
    <p>关闭网页后，本机服务仍可执行计划。退出服务后，需安装并启用后台任务、开启备份计划，且当前用户保持登录。重启或唤醒后，错过的计划只补一次。</p>
    {task?.detail && <p className={task.status==='unknown'?'bk-bad':''}>{task.detail}</p>}
    <div className="bk-actions">
      {choices[task?.status]?.map(key=><button key={key} disabled={busy} onClick={()=>setAction(key)}>{taskActions[key]}</button>)}
      <button disabled={busy} onClick={()=>check()}>{busy?'处理中…':'重新检查'}</button>
    </div>
    {action && <Confirm title={`${taskActions[action]}？`} action={taskActions[action]} close={()=>setAction('')} accept={()=>check(action)}>
      <p>此操作会修改 Windows 任务计划程序，需要相应的系统权限。备份计划开关保持不变。</p>
      <p>{['install','enable'].includes(action)?'任务启用后可在本机服务退出时按计划执行本地数据库备份，需要读取数据库并写入备份目录。':'本机服务退出后，任务将无法继续执行备份。'}</p>
      <p>当前备份计划{data.enabled?'已开启':'未开启'} · {frequencies[data.intervalHours]} · 保留 {data.keep} 份</p><code>{data.directory}</code>
      {task.detail && <p>系统反馈 · {task.detail}</p>}
      {['install','enable'].includes(action) && <p>任务使用当前 Windows 用户的普通权限，在该用户登录期间每 5 分钟检查一次。仅在计划到期时创建快照。</p>}
    </Confirm>}
  </section>
}

function Plan({data,busy,submit}){
  const [draft,set]=useState(null),[confirm,show]=useState(false)
  const {enabled,intervalHours,keep}=draft||data
  const edit=change=>set({enabled,intervalHours,keep,...change})
  const valid=Number.isInteger(+keep) && +keep>=1 && +keep<=100
  return <section className="bk-section">
    <div className="bk-line"><h2>计划设置</h2><span>{data.enabled?'自动备份已开启':'自动备份未开启'}</span></div>
    <label>启用自动备份<input type="checkbox" role="switch" checked={enabled} disabled={busy} onChange={e=>edit({enabled:e.target.checked})}/></label>
    <label>执行频率<select value={intervalHours} disabled={busy} onChange={e=>edit({intervalHours:+e.target.value})}>{Object.entries(frequencies).map(([key,text])=><option key={key} value={key}>{text}</option>)}</select></label>
    <label>保留份数<input type="number" min="1" max="100" value={keep} disabled={busy} onChange={e=>edit({keep:e.target.value})}/></label>
    <p className={!valid?'bk-bad':''}>保留最近 1–100 份，建议 14 份。手动备份可单独执行。</p>
    {draft && <div className="bk-actions"><button className="bk-primary" disabled={!valid||busy} onClick={()=>show(true)}>保存计划</button><button disabled={busy} onClick={()=>set(null)}>取消更改</button></div>}
    {confirm && <Confirm title={enabled?'确认启用并保存计划？':'确认关闭自动备份并保存？'} action="确认保存" disabled={busy} close={()=>show(false)} accept={async()=>{
      show(false)
      if(await submit('plan',{enabled,intervalHours,keep:+keep}))set(null)
    }}>
      <strong>{frequencies[intervalHours]} · 保留最近 {keep} 份</strong><code>{data.directory}</code>
      <p>{scope}{exclusions}</p><p>保存不会安装 Windows 任务、读取外部记录、上传或触发付费调用。</p>
    </Confirm>}
  </section>
}

function Recovery({path}){
  return <section className="bk-section" role="status"><h2>已恢复独立副本，原库保留</h2>
    <code>{path}</code><CopyButton value={path}/>
    <ol><li>复制上方路径，在本机资源管理器中定位副本。在隔离环境用 SQLite 工具只读打开数据库，核对会话索引、记忆和版本。</li>
      <li>仅需查阅时可继续使用独立副本。当前服务仍使用原库，页面不会切换数据库。</li>
      <li>如需替换，先停止本机服务，保留原库及 WAL、SHM 等相关文件。</li>
      <li>按维护流程另行确认替换，再重启服务并核对数据。</li></ol>
  </section>
}

export function Backups(){
  const {data,error,latest,available,status,blocked,operation}=useBackups()
  const [target,select]=useState(null),[notice,setNotice]=useState(null),[path,setPath]=useState('')
  useEffect(()=>{refresh()},[])
  const busy=Boolean(operation||data?.running||error)
  async function submit(action,body={},item){
    if(snapshot.operation)return false
    publish({operation:action});setNotice(null)
    const id=item && enc(item.id)
    const verifying=action==='verify'||action==='restore'
    let verified=false
    try{
      if(verifying){
        await api(`/backups/${id}/verify`,'POST',{})
        verified=true
        const next=new Set(snapshot.blocked);next.delete(item.id);publish({blocked:next})
      }
      if(action==='restore'){
        const result=await api(`/backups/${id}/restore`,'POST',{confirm:true})
        if(!result?.path)throw new Error('未返回独立副本位置，请核对后再操作')
        setPath(result.path)
      }else if(action!=='verify')await api('/backups/'+action,'POST',body)
      setNotice({text:{verify:`${date(item?.at)} 校验通过`,plan:'已提交计划设置',run:'已提交备份请求，请查看最近执行结果',open:'已请求打开备份目录',restore:'已生成独立副本'}[action]})
      return true
    }catch(err){
      if(verifying && !verified)publish({blocked:new Set(snapshot.blocked).add(item.id)})
      const label=verifying && !verified?'校验未通过，已阻止恢复':{restore:'恢复失败',open:'打开目录失败',run:'备份请求失败',plan:'保存失败'}[action]
      setNotice({bad:true,text:`${label} · ${err.message}`,retry:['open','run'].includes(action)?action:null})
      return false
    }finally{
      if(action!=='open')await refresh(true)
      publish({operation:null})
    }
  }
  const run=<button className="bk-primary" disabled={busy||!data} onClick={()=>submit('run')}>{data?.running?'正在备份…':'立即备份'}</button>
  const canRestore=item=>item.status==='ok' && !blocked.has(item.id)
  return <div className="bk-page">
    <div className="bk-main">
      <header className="bk-line"><h1>备份与恢复</h1><div className="bk-actions"><button onClick={()=>refresh()} aria-label="刷新备份状态"><RefreshCw size={16}/></button>{run}</div></header>
      {error && <ErrorBox error={`无法读取备份状态 · ${error.message}`} retry={()=>refresh()}/>}
      {!error && !data && <Loading/>}
      <div aria-live="polite">{operation && <p>{{run:'正在请求备份…',plan:'正在保存计划…',verify:'正在校验…',restore:'正在校验并恢复独立副本…',open:'正在打开目录…'}[operation]}</p>}
        {notice && <div className={'bk-notice '+(notice.bad?'bk-bad':'')}>{notice.text} {notice.retry && <button disabled={busy} onClick={()=>submit(notice.retry)}>重试</button>}</div>}
      </div>
      {path && <Recovery path={path}/>}
      {data && !error && <>
        <div className="bk-summary" aria-live="polite">
          <div><span>最近执行</span><strong className={latest&&!canRestore(latest)?'bk-bad':''}>{latest?`${kinds[latest.kind]} · ${status(latest)}`:'暂无记录'}</strong>{latest && <time>{date(latest.at)}</time>}</div>
          <div><span>最近可用</span><strong>{available?<time>{date(available)}</time>:'暂无可用副本'}</strong></div>
          <div><span><CalendarClock size={15}/>下次计划</span><strong>{!data.enabled?'未安排':data.nextAt?<time>{date(data.nextAt)}</time>:'暂时无法确定'}</strong></div>
        </div>
        <div className="bk-location"><strong>保存位置</strong><code>{data.directory||'暂时无法确定'}</code>
          {data.directory && <div className="bk-actions"><button disabled={!!operation} onClick={()=>submit('open')}><FolderOpen size={16}/>打开目录</button><CopyButton value={data.directory}/></div>}
        </div>
      </>}
    </div>
    {data && !error && <>
      <aside className="bk-side">
        <Plan data={data} busy={busy} submit={submit}/>
        {navigator.platform.startsWith('Win') && <WindowsTask data={data}/>}
        <section className="bk-section"><h2>备份范围</h2><p>{scope}</p><p>{exclusions}</p></section>
      </aside>
      <section className="bk-history">
        <div className="bk-line"><h2>备份历史</h2><span>{data.history.length} 条 · 本机 SQLite 明文快照</span></div>
        {!data.history.length?<div className="bk-empty"><p>暂无备份记录。点击页头的“立即备份”创建首份副本。</p></div>:<>
          <div className="bk-row bk-columns"><span>时间</span><span>方式</span><span>大小</span><span>状态</span><span>操作</span></div>
          {data.history.map(item=><article key={item.id}>
            <div className="bk-row">
              <time>{date(item.at)}</time><span>{kinds[item.kind]}</span><span>{size(item.bytes)}</span>
              <span className={canRestore(item)?'bk-ok':'bk-bad'}>{canRestore(item)?<CircleCheck size={15}/>:<CircleAlert size={15}/>}{status(item)}</span>
              <div className="bk-actions">
                {item.status==='ok' && <button disabled={busy} onClick={()=>submit('verify',{},item)}>{blocked.has(item.id)?'重试校验':'校验'}</button>}
                {canRestore(item)?<button disabled={busy} onClick={()=>select(item)}>恢复副本</button>:<button disabled={busy} onClick={()=>submit('run')}>重新备份</button>}
              </div>
            </div>
            {item.error && <p className="bk-bad">{item.error}</p>}
            {item.sha256 && <details><summary>SHA-256 摘要</summary><code>{item.sha256}</code></details>}
          </article>)}
        </>}
      </section>
    </>}
    {target && <Confirm title="恢复到独立副本？" action="确认校验并恢复" close={()=>select(null)} disabled={busy||!data.history.some(row=>row.id===target.id && row.sha256===target.sha256 && canRestore(row))} accept={()=>{select(null);submit('restore',{},target)}}>
      <strong>{date(target.at)} · {kinds[target.kind]} · {size(target.bytes)}</strong><p>{scope}</p>
      <code>SHA-256 · {target.sha256}</code><p>将重新校验副本，校验通过后导出到新的隔离空目录。原库保留，在线数据库不会被覆盖。</p>
    </Confirm>}
  </div>
}
