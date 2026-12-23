import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { lstatSync } from 'node:fs'
import { posix, win32 } from 'node:path'
import { localPath, localRoots, pathKey } from './projects.js'
import { transaction, allSources } from './db.js'
import { categories, device } from './history/store.mjs'
import { redact } from './redact.js'
import { check, hash } from './util.js'

function exact(value, fields) {
  check(value && typeof value==='object' && !Array.isArray(value) &&
    Object.keys(value).length===fields.length && fields.every(k=>Object.hasOwn(value,k)),'请求字段无效')
}
function identifier(id, max=500) {
  check(typeof id==='string' && id && id.length<=max && id.isWellFormed() && id.trim()===id && !/[\x00-\x1f\x7f]/.test(id) &&
    redact(id)===id && !id.includes('[REDACTED]'),'标识无效')
}
function categorize(db,v,body) {
  exact(body,['items','category'])
  const {items,category}=body
  check(categories.includes(category),'无效的记忆分类')
  check(Array.isArray(items) && items.length>0,'请选择记忆')
  const seen=new Set()
  for (const item of items) {
    exact(item,['id','expected_rev_id'])
    identifier(item.id)
    identifier(item.expected_rev_id)
    check(!seen.has(item.id),'记忆重复')
    seen.add(item.id)
  }
  return transaction(db,()=>{
    for (const {id,expected_rev_id} of items) v.edit(id,{expected_rev_id,category,reason:'批量修改分类'})
    return {updated:items.length}
  })
}

export function registerLocations({db,v,get,post,system=nativeSystem,onMutate=null}) {
  post('/memory-categories',req=>{
    exact(req.query ?? {},[])
    const result = categorize(db,v,req.body)
    onMutate?.()
    return result
  })
  get('/locations',req=>describe(db,req.query,system))
  post('/locations/open',req=>{
    exact(req.query ?? {},[])
    return openLocation(db,req.body,system)
  })
}

// Slots 0 and 1 are always the session file and working directory. Project
// roots retain their stored indices, even when another path is unavailable.
function resolveLocations(db,type,id) {
  check(['memory','session','project'].includes(type),'定位类型无效')
  identifier(id,4096)
  let memory,session,project,notice=''
  if (type==='memory') {
    memory=db.prepare(`SELECT project_id,source_session_id,origin_flag,length(source_excerpt)>0 AS excerpt
      FROM memories WHERE id=?`).get(id)
    check(memory,'记忆不存在',404)
  }
  const sid=type==='session' ? id : memory?.source_session_id
  if (sid) session=db.prepare('SELECT source,project_id,cwd,raw_path,device_name FROM sessions WHERE id=?').get(sid)
  if (type==='session') check(session,'会话不存在',404)
  const pid=type==='project' ? id : memory?.project_id ?? session?.project_id
  if (pid) project=db.prepare('SELECT id,root_paths_json,devices_json,aliases_json FROM projects WHERE id=?').get(pid)
  if (type==='project') check(project,'项目不存在',404)
  const entries=[]
  function add(index,label,path,foreign) {
    if (typeof path!=='string' || !path.trim()) return
    entries.push({index,label,path,foreign,token:hash(JSON.stringify([type,id,index,path])).slice(0,32)})
  }
  if (session) {
    const foreign=Boolean(session.device_name && session.device_name!==device())
    add(0,'来源数据文件',session.raw_path,foreign)
    add(1,'会话工作目录',session.cwd,foreign)
    if (!session.raw_path) notice='会话未记录来源文件路径'
  } else if (memory) {
    notice=memory.excerpt ? '仅有摘录，本机没有原会话' : sid ? '本机没有原会话' :
      memory.origin_flag==='manual' ? '手动创建，未关联会话' : '未关联来源会话'
  }
  if (project) {
    const roots=JSON.parse(project.root_paths_json), local=localRoots(db,project)
    roots.forEach((path,i)=>add(i+2,'项目目录',path,!local.has(pathKey(path))))
  }
  if (!entries.some(e=>e.index>=2)) notice=[notice,'未记录项目目录'].filter(Boolean).join(' · ')
  return {notice,source:allSources.includes(session?.source) ? session.source : null,entries}
}

const run=promisify(execFile)
const root=process.env.SystemRoot
const windows={
  supported:process.platform==='win32' && /^[a-z]:\\Windows$/i.test(root),
  async drives() {
    // Enumerate volume mount points without ever querying a supplied drive
    // letter (which could be a mapped share or a SUBST alias).
    const {stdout}=await run(win32.join(root,'System32','mountvol.exe'),[],{shell:false,windowsHide:true,timeout:4000})
    return new Set(stdout.split(/\r?\n/).map(line=>line.trim().toUpperCase()).filter(line=>/^[A-Z]:\\$/.test(line)))
  },
  stat:lstatSync,
  launch(args) {
    return run(win32.join(root,'explorer.exe'),args,{shell:false,timeout:10000})
  }
}
const nativeSystem=process.platform==='win32' ? windows : {
  platform:process.platform,
  supported:['darwin','linux'].includes(process.platform),
  stat:lstatSync,
  launch(args) {
    return run(process.platform==='darwin' ? '/usr/bin/open' : '/usr/bin/xdg-open',args,{shell:false,timeout:10000})
  }
}
const sensitive=/(?:\[REDACTED\]|@|[?=#]|[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]|(?:^|[\\/])(?:\.env(?:\..*)?|\.ssh|\.aws|auth\.json|providers\.json|caller-keys\.json|secrets?|mcp_oauth_tokens|credentials(?:\.json)?|id_(?:rsa|ed25519)|[^\\/]+\.(?:key|pem|p12|pfx|jks))(?:[\\/]|$))/i
const reserved=/^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[0-9¹²³]) *(?:\.|$)/i
const unsafe=/[<>:"|*%,;&`^!]|[. ]$|\.\{|\.(?:exe|com|cmd|bat|ps1|vbs|js|scr|lnk|url|hta|msi|scf|cpl|pif|library-ms|search-ms)(?:\.|$)/i
function inspect(entry,system,drives) {
  const {path,index,label,token,foreign}=entry
  const info={index,label,token,available:false}
  const stop=status=>({...info,status})
  if (/^[\\/]{2}/.test(path)) return stop('远程共享或设备路径已禁用')
  if (!path.isWellFormed() || sensitive.test(path) || redact(path)!==path ||
      path.replace(/^[a-z]:[\\/]/i,'').includes(':') || /[\\/](?:secrets?|credentials?|auth|providers|mcp_oauth_tokens|caller-keys)(?:\.|[\\/]|$)/i.test(path)) {
    return stop('敏感或非本地路径已隐藏')
  }
  info.path=path
  if (foreign) return stop('来自其他设备，仅可复制')
  const platform=system.platform ?? 'win32', win=platform==='win32'
  if (!system.supported || !['win32','darwin','linux'].includes(platform) || !localPath(path,platform)) return stop('当前系统不支持定位此路径')
  const style=win ? win32 : posix
  const local=win ? path.replaceAll('/','\\') : path
  const drive=win ? local.slice(0,3).toUpperCase() : '/'
  const parts=local.slice(drive.length).split(style.sep)
  const file=index===0
  if (!file && parts.at(-1)==='') parts.pop()
  if (!win && (!parts.length || /^\/(?:net|Network|Volumes|proc|dev|sys|mnt|media|run)(?:\/|$)/i.test(path))) return stop('不支持定位系统或挂载路径')
  if (parts.some(p=>!p || (win && reserved.test(p)) || unsafe.test(p) || (!win && /\.(?:app|bundle|command|desktop|pkg|workflow)$/i.test(p))) ||
      (file && !/\.(?:db|sqlite3?|jsonl?|md|txt|log)$/i.test(parts.at(-1)))) return stop('路径或文件类型不支持安全定位')
  if (win && !drives) return stop('无法检查本机磁盘')
  if (win && !drives.has(drive)) return stop('本机未找到此卷或为网络映射')
  let current=drive
  try {
    for (let i=-1;i<parts.length;i++) {
      if (i>=0) current=style.join(current,parts[i])
      const stat=system.stat(current)
      if (stat.isSymbolicLink()) return stop('不允许通过链接定位')
      if (file && i===parts.length-1 ? !stat.isFile() : !stat.isDirectory()) return stop('本机路径类型不符')
    }
  } catch (error) {
    return stop(['ENOENT','ENOTDIR'].includes(error.code) ? '本机未找到，可能已移动' : '本机无法检查路径，请检查权限')
  }
  return {...info,available:true,status:'本机可用'}
}
async function volumes(system) {
  if (system.supported && (system.platform ?? 'win32')==='win32') {
    try { return await system.drives() } catch { return null }
  }
}
async function describe(db,query,system) {
  exact(query,['type','id'])
  const {type,id}=query
  const {entries,...meta}=resolveLocations(db,type,id)
  const drives=entries.length ? await volumes(system) : null
  return {...meta,entries:entries.map(e=>inspect(e,system,drives))}
}
async function openLocation(db,body,system) {
  exact(body,['type','id','index','token'])
  const {type,id,index,token}=body
  check(Number.isSafeInteger(index) && index>=0 && typeof token==='string' && /^[a-f0-9]{32}$/.test(token),'定位参数无效')
  const drives=await volumes(system)
  const entry=resolveLocations(db,type,id).entries.find(e=>e.index===index)
  check(entry && entry.token===token,'路径已变化，请重新检查',409)
  const result=inspect(entry,system,drives)
  check(result.available,result.status,409)
  const {path}=result
  const args=system.platform==='darwin' ? (index===0 ? ['-R',path] : [path])
    : system.platform==='linux' ? [index===0 ? posix.dirname(path) : path]
    : [...(index===0 ? ['/select,'] : []),path.replaceAll('/','\\')]
  try {
    await system.launch(args)
    return {requested:true}
  } catch {
    check(false,'未能确认资源管理器请求，请检查本机权限或手动复制路径',502)
  }
}
