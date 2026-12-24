import express from 'express'
import { fileURLToPath } from 'node:url'
import { openDb, now, transaction } from './db.js'
import { redact, sanitize } from './redact.js'
import { check, required } from './util.js'
import { listProjects, saveProject, moveSession } from './projects.js'
import { search, coverage, sessions, timeline, memories } from './queries.js'
import { syncSources } from './import.mjs'
import { extract, refine } from './extract.js'
import { createVersioning } from './versioning.mjs'
import { createBackups } from './backup.mjs'
import { registerBackupRoutes } from './backup-routes.mjs'
import { registerLocations } from './locations.mjs'
import { tools } from './mcp/tools.ts'
import { checkMcp, ensureCallLog } from './mcp/diagnostics.mjs'
import { registerAgents } from './agents/setup.mjs'
import { registerRefreshPort } from './agents/refresh.mjs'
import { createSummaries } from './summaries.mjs'
import { codexLoginStatus, codexLogin } from './stage-model.mjs'
import { gatewayStatus } from './gateway-status.mjs'
import { createContinuity } from './continuity.mjs'
import { createPeers } from './peers.mjs'
import manifest from '../package.json' with { type: 'json' }

const mcpEntry = fileURLToPath(new URL('./mcp.ts',import.meta.url))
function settingsFor(db,v) {
  let config = {gateway:'',model:'',webdav_url:'',webdav_path:'',webdav_user:'',key:''}
  const stored = db.prepare("SELECT value_json FROM sync_settings WHERE key='endpoints'").get()
  if (stored) {
    const {gateway='',model='',webdav_url='',webdav_path='',webdav_user=''} = JSON.parse(stored.value_json)
    Object.assign(config,{gateway,model,webdav_url,webdav_path,webdav_user})
    if (webdav_url) {
      try {
        v.webdav.configure({url:webdav_url,path:webdav_path,...(webdav_user?{username:webdav_user}:{})})
      } catch { /* ignore invalid stored endpoint so server stays usable */ }
    }
  }
  function visible() {
    const {key,...rest} = config
    return {...rest,has_key:Boolean(key),...v.webdav.status()}
  }
  function update(body) {
    const next = {...config}
    for (const field of ['gateway','model','webdav_url','webdav_user','webdav_path']) {
      if (!(field in body)) continue
      const value = body[field]
      check(typeof value==='string' && value.length<=1000 && value===redact(value) && !value.includes('[REDACTED]'),'请勿在地址、路径或模型名内填写凭据')
      next[field] = value.trim()
    }
    if (next.gateway) {
      const url = URL.parse(next.gateway)
      check(url && !url.username && !url.password && !url.search && !url.hash && (url.protocol==='https:' ||
        (url.protocol==='http:' && ['127.0.0.1','localhost','[::1]'].includes(url.hostname))),'网关需使用 HTTPS 或本机 HTTP，地址不能带凭据或查询参数')
    }
    if (next.gateway!==config.gateway || body.clear_key) next.key=''
    if (body.key) next.key = required(body.key,8192)
    if (Object.keys(body).some(k=>k.startsWith('webdav_') || k==='password' || k==='clear_password')) {
      v.webdav.configure({url:next.webdav_url,path:next.webdav_path,username:next.webdav_user,
        password:body.clear_password?'':(body.password || undefined)})
    }
    const {gateway,model,webdav_url,webdav_path,webdav_user} = next
    db.prepare(`INSERT INTO sync_settings(key,value_json,updated_at) VALUES('endpoints',?,?)
      ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json,updated_at=excluded.updated_at`)
      .run(JSON.stringify({gateway,model,webdav_url,webdav_path,webdav_user}),now())
    config=next
    return visible()
  }
  return {visible,update,refine:()=>refine(db,v,config),
    modelSettings:()=>({gateway:config.gateway,model:config.model,key:config.key})}
}

function guard(req,res,next) {
  res.set({'Cache-Control':'no-store','X-Content-Type-Options':'nosniff','Cross-Origin-Resource-Policy':'same-origin'})
  const host = req.headers.host
  const origin = req.headers.origin
  if (!/^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?$/i.test(host) ||
      (origin !== undefined && origin!==`http://${host}`) || req.headers['sec-fetch-site']==='cross-site') {
    return res.status(403).json({error:'仅允许本机同源访问'})
  }
  if (!['GET','HEAD'].includes(req.method) && !req.is('application/json')) return res.status(415).json({error:'请提交 JSON'})
  next()
}
export function createApp({filename,db=openDb(filename),paths,backupOptions,peerOptions,continuityOptions,agentHome}={}) {
  const app=express()
  app.disable('x-powered-by')
  app.locals.db=db
  const backups=createBackups(db,backupOptions)
  app.locals.backups=backups
  ensureCallLog(db)
  const mcp = {mcpServers:{'memory-hub':{command:process.execPath,args:[mcpEntry],
    ...(db.location() ? {env:{MEMORY_HUB_DB:db.location()}} : {})}}}
  const v=createVersioning(db)
  const settings=settingsFor(db,v)
  const api=express.Router()
  app.use('/api',guard,express.json({limit:'16mb',inflate:false}),api)
  const route=(method,path,handler,{publicResult=false}={})=>api[method](path,async(req,res)=>{
    if (method!=='get') check(req.body && typeof req.body==='object' && !Array.isArray(req.body),'请求体必须是 JSON 对象')
    const result=await handler(req,res)
    res.json(publicResult?result:sanitize(result))
  })
  const get=(path,fn,options)=>route('get',path,fn,options)
  const post=(path,fn,options)=>route('post',path,fn,options)
  let peers
  const notifyPeers = () => peers?.notify?.()
  registerLocations({db,v,get,post,onMutate:notifyPeers})
  registerBackupRoutes({backups,get,post,windows:backupOptions?.windows})
  peers=app.locals.peers=createPeers({...peerOptions,db,service:v})
  const summaries=app.locals.summaries=createSummaries({db,service:v,gateway:settings.modelSettings,
    collection:()=>continuity.status(),onChange:notifyPeers})
  const continuity=app.locals.continuity=createContinuity({...continuityOptions,db,paths,service:v,
    onChange:notifyPeers,onStage:summaries.enqueue})
  const lastCall=db.prepare('SELECT max(id) AS id FROM mcp_calls')
  const collectionStatus=()=>({...continuity.status(),summaries:summaries.status(),lastMcpCall:lastCall.get().id})
  get('/continuity',collectionStatus)
  post('/continuity',async({body,socket})=>{
    if (Object.hasOwn(body,'action')) {
      check(['scan','organize'].includes(body.action),'不支持的采集操作')
      await continuity.run({action:body.action})
    } else {
      await continuity.configure(body)
      if (body.enabled && continuity.status().autoRemember) registerRefreshPort(db,socket.localPort)
      summaries.selectionChanged()
    }
    return collectionStatus()
  })
  post('/mcp/check',()=>checkMcp(db,mcpEntry))
  post('/agents/refresh',async()=>{
    await continuity.refreshForAgent()
    return {ok:true}
  })
  registerAgents({get,post,db,home:agentHome,refresh:continuity.refreshForAgent})
  post('/summaries',({body})=>summaries.configure(body))
  let login
  get('/subscription',async()=>({status:login?'pending':await codexLoginStatus()}))
  post('/subscription',async({body})=>{
    check(body.action==='login','登录请求无效')
    check(!login,'正在登录，请在浏览器中完成授权',409)
    login=new AbortController()
    try {
      return {status:await codexLogin({signal:login.signal})}
    } finally {login=null}
  })
  app.locals.cancelLogin=()=>login?.abort()
  get('/peers',()=>peers.status())
  post('/peers',async({body})=>{
    const {action,id,invitation}=body
    check(['invite','join','approve','reject','revoke','disable','sync'].includes(action),'不支持的设备操作')
    if (['approve','reject','revoke'].includes(action)) required(id,128)
    if (action==='join') required(invitation,8192)
    const result=await peers.run({action,id,invitation})
    const state=sanitize(await peers.status())
    // Only the explicit local invite response may return this one-time value.
    if (action==='invite') return {...state,invitation:result.invitation,expiresAt:result.expiresAt}
    return state
  },{publicResult:true})
  post('/gateway/status',()=>gatewayStatus())
  get('/health',()=>({ok:true,app:manifest.name,version:manifest.version}))
  get('/state',()=>({projects:listProjects(db,{activity:true}),memories:memories(db),conflicts:v.conflicts('open'),...coverage(db),
    settings:settings.visible(),tools:tools.map(t=>t.name),mcp,
    logs:db.prepare('SELECT tool,ok,created_at,client FROM mcp_calls ORDER BY id DESC LIMIT 100').all(),
    call_count:db.prepare('SELECT count(*) n FROM mcp_calls').get().n}))
  get('/coverage',()=>coverage(db))
  get('/sources',()=>coverage(db).sources)
  get('/projects',()=>listProjects(db))
  get('/projects/:id',({params})=>{
    const p=listProjects(db).find(x=>x.id===params.id)
    check(p,'项目不存在',404)
    return p
  })
  post('/projects',({body})=>{const r=saveProject(db,body);notifyPeers();return r})
  const changeProject=({body,params})=>transaction(db,()=>{
    const result=saveProject(db,body,params.id)
    if (body.action==='merge') v.detect()
    notifyPeers()
    return result
  })
  post('/projects/:id',changeProject)
  route('patch','/projects/:id',changeProject)
  get('/sessions',({query})=>sessions(db,query))
  get('/sessions/:id',({params})=>timeline(db,params.id))
  post('/sessions/:id',({params,body})=>{
    const moved=moveSession(db,params.id,body.project_id)
    notifyPeers()
    return moved
  })
  get('/search',({query})=>search(db,query))
  post('/sync',async({body})=>{
    const selected=body.source?[body.source]:body.sources
    const runs=await syncSources(db,{paths,selected})
    if (runs.some(run=>run.added || run.updated)) notifyPeers()
    return {runs,...coverage(db)}
  })
  post('/extract',async({body})=>{
    check(!body.mode || ['offline','gateway'].includes(body.mode))
    const result=body.mode==='gateway'?await settings.refine():extract(db,{service:v})
    if(result.added) notifyPeers()
    return result
  })
  get('/memories',({query})=>memories(db,query))
  get('/memories/:id',({params})=>({...memories(db,{id:params.id})[0],revisions:v.revisions(params.id)}))
  get('/memories/:id/revisions',({params})=>v.revisions(params.id))
  get('/memories/:id/source',({params})=>v.source(params.id))
  get('/memories/:id/diff',({params,query})=>v.diff(params.id,query.from,query.to))
  post('/memories',({body})=>{const r=v.create(body);notifyPeers();return r})
  post('/memories/:id',({params,body})=>{const r=v.action(params.id,body.action || 'edit',body);notifyPeers();return r})
  route('patch','/memories/:id',({params,body})=>{const r=v.edit(params.id,body);notifyPeers();return r})
  post('/memories/:id/:action',({params,body})=>{const r=v.action(params.id,params.action,body);notifyPeers();return r})
  get('/conflicts',({query})=>v.conflicts(query.status || 'open'))
  post('/conflicts/:id',({params,body})=>{const r=v.resolve(params.id,body);notifyPeers();return r})
  get(['/resume/:id','/projects/:id/resume'],({params})=>v.resume(params.id))
  get('/bundle',(_req,res)=>{res.attachment('memory-hub.bundle.json'); return v.exportBundle()})
  post('/bundle',({body})=>{
    check(typeof body.preview==='boolean','请指定预览或确认导入')
    const r=v.importBundle(body.bundle,{preview:body.preview})
    if (!body.preview) notifyPeers()
    return r
  })
  get('/settings',()=>settings.visible())
  post('/settings',({body})=>settings.update(body))
  post('/webdav',({body})=>{
    check(['test','push','pull'].includes(body.action))
    return v.webdav[body.action]()
  })
  app.use('/api',(_req,res)=>res.status(404).json({error:'接口不存在'}))
  app.use('/api',(err,_req,res,_next)=>{
    const dav=String(err.code).startsWith('WEBDAV_')
    const status=err.code==='WEBDAV_CONFLICT'?409:dav?400:(err.statusCode || err.status || 500)
    const davErrors={
      WEBDAV_CONFLICT:'远端文件已存在或已更新，本次未覆盖。请先拉取并合入，处理冲突后再次拉取。若仍无法推送，请使用新文件名。',
      WEBDAV_UNCONFIGURED:'请先保存 WebDAV 目录地址。',
      WEBDAV_INVALID_CONFIG:'请检查 WebDAV 地址和文件名。地址需使用 HTTPS 或本机回环 HTTP，且不能含登录信息。',
      WEBDAV_DOWNLOAD_LIMIT:'同步包超过 16 MiB，无法从 WebDAV 导入。',
      WEBDAV_TIMEOUT:'WebDAV 连接超时，请检查网络后再试。',
      WEBDAV_PREVIEW_FAILED:'远端包未通过完整性校验，本机数据未更改。',
      WEBDAV_REDIRECT:'连接地址发生跳转。请填写最终目录地址，登录信息不会转发。'
    }
    const message=err.publicMessage || (dav?(davErrors[err.code] || ([401,403].includes(err.http_status)?'WebDAV 拒绝访问，请核对用户名、应用口令和目录权限。':'请检查 WebDAV 配置、连接或远端文件状态')):
      status===413?'请求体过大':status>=500?'本机服务无法完成请求':'请求格式错误')
    res.status(status).json({error:redact(message)})
  })
  return app
}
