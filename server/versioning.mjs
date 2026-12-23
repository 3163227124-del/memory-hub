import { randomUUID } from 'node:crypto'
import { now, transaction } from './db.js'
import { check } from './util.js'
import { sanitize } from './redact.js'
import { lineDiff } from './history/compare.mjs'
import { detect, listConflicts, replace, resolveConflict } from './history/conflicts.mjs'
import { installHistory, memory, revision, snapshot, append, insert, text, device, categories, origins,
  memoryFields, expandRevision, revisionQuery, provenance, source } from './history/store.mjs'
import { resumePack } from './history/resume.mjs'
import { exportBundle, importBundle } from './history/bundle.mjs'
import { createWebDAV } from './history/webdav.mjs'

function fields(input,base={}) {
  const title = text(input.title ?? base.title), content = text(input.content ?? base.content,250000)
  const category = input.category ?? base.category ?? (input.project_id ? 'project' : 'personal')
  check(categories.includes(category),'无效的记忆分类')
  const topic_key = text(input.topic_key || base.topic_key || title.normalize('NFKC').toLowerCase().replace(/\s+/g,'.'))
  const agent_tag = input.agent_tag===undefined ? base.agent_tag ?? null : input.agent_tag ? text(input.agent_tag) : null
  return {title,content,category,topic_key,agent_tag}
}
function create(db,input,action='create',inherited=null) {
  const project_id = input.project_id ? text(input.project_id) : null
  const scope = project_id ? 'project' : 'global'
  check(!input.scope || input.scope===scope,'记忆范围与项目不匹配')
  if (project_id) check(db.prepare('SELECT id FROM projects WHERE id=?').get(project_id),'项目不存在',404)
  const status = input.status ?? 'active', origin_flag = input.origin_flag ?? 'manual'
  check(['candidate','active'].includes(status) && origins.includes(origin_flag),'新记忆的状态或来源无效')
  const created_at = now()
  const row = {id:randomUUID(),project_id,scope,...fields(input),status,superseded_by_id:null,
    ...(inherited ?? provenance(db,input)),origin_flag,current_rev_id:null,rev_count:0,device_name:device(),created_at,updated_at:created_at}
  insert(db,'memories',memoryFields,row)
  return append(db,row,action,input,action==='merge' ? '合并冲突结论' : '创建记忆')
}
function mutate(db,row,action,input) {
  check(input.expected_rev_id===undefined || input.expected_rev_id===row.current_rev_id,'记忆已更新，请刷新后重试',409)
  const allow = (...statuses) => check(statuses.includes(row.status),'当前记忆状态不允许此操作',409)
  switch (action) {
    case 'edit': {
      allow('active','candidate')
      check((input.status===undefined || input.status===row.status) && (input.project_id===undefined || (input.project_id || null)===row.project_id),'编辑不能改变记忆范围或审核状态')
      const refs = 'source_message_id' in input || 'source_session_id' in input ? provenance(db,input) : {}
      return append(db,{...row,...fields(input,row),...refs},action,input,'编辑记忆')
    }
    case 'approve':
      allow('candidate')
      return append(db,{...row,status:'active'},action,input,'审核通过')
    case 'reject':
    case 'forget':
      if (action==='reject') allow('candidate')
      else allow('active','candidate','superseded')
      return append(db,{...row,status:'forgotten',superseded_by_id:null},'forget',input,action==='reject' ? '拒绝候选' : '遗忘记忆')
    case 'restore':
    case 'revert': {
      if (action==='restore') allow('forgotten')
      let target = input.rev_id
      if (action==='restore') {
        let rev = revision(db,row.id,row.current_rev_id)
        while (rev.status==='forgotten' && rev.parent_rev_id) rev = revision(db,row.id,rev.parent_rev_id)
        check(rev.status!=='forgotten','没有可恢复的版本',409)
        target = rev.id
      }
      const rev = revision(db,row.id,target)
      check(rev.id!==row.current_rev_id,'已经是当前版本',409)
      const restored = snapshot(row,rev)
      if (restored.status==='superseded') {
        const next = memory(db,restored.superseded_by_id)
        check(next.status==='active' && next.project_id===row.project_id && next.id!==row.id,'历史替代项已失效',409)
      }
      return append(db,{...restored,project_id:row.project_id,current_rev_id:row.current_rev_id},action,input,
        `${action==='restore' ? '恢复' : '回滚至'} v${rev.rev_no}`,{reverted_from:rev.id})
    }
    case 'supersede': {
      allow('active')
      const source = {source_session_id:row.source_session_id,source_message_id:row.source_message_id,source_excerpt:row.source_excerpt}
      const next = input.replacement_id ? memory(db,input.replacement_id) : create(db,{
        ...input,title:input.title || row.title,topic_key:input.topic_key || row.topic_key,category:input.category || row.category,
        project_id:row.project_id,scope:row.scope,status:'active',agent_tag:input.agent_tag ?? row.agent_tag
      },'create',input.source_message_id || input.source_session_id ? null : source)
      replace(db,row,next,input)
      return input.replacement_id ? append(db,next,'merge',input,'确认作为替代项') : next
    }
    default: check(false,'无效的版本操作')
  }
}

export function createVersioning(db) {
  installHistory(db)
  const write = fn => transaction(db,()=>sanitize(fn()))
  const service = {
    create:input=>write(()=>{
      const row = create(db,input)
      if (row.status==='active') detect(db,[row.id])
      return row
    }),
    edit:(id,input)=>service.action(id,'edit',input),
    action:(id,action,input={})=>write(()=>{
      const row = mutate(db,memory(db,id),action,input)
      detect(db,[id,row.id])
      return row
    }),
    revisions:id=>{
      const row = memory(db,id)
      return sanitize(db.prepare(`${revisionQuery} WHERE r.memory_id=? ORDER BY r.rev_no DESC`).all(row.id).map(expandRevision))
    },
    diff:(id,from,to)=>{
      const a = revision(db,id,from), b = revision(db,id,to)
      return sanitize({from:a,to:b,lines:lineDiff(a.content,b.content),title:lineDiff(a.title,b.title),
        status:{from:a.status,to:b.status}})
    },
    source:id=>source(db,id),
    detect:()=>write(()=>detect(db)),
    conflicts:status=>listConflicts(db,status),
    resolve:(id,input)=>write(()=>resolveConflict(db,id,input,(value,action)=>create(db,value,action))),
    resume:id=>resumePack(db,id),
    exportBundle:()=>exportBundle(db),
    importBundle:(bundle,options)=>importBundle(db,bundle,options),
  }
  service.webdav = createWebDAV({exportBundle:service.exportBundle,previewBundle:bundle=>service.importBundle(bundle,{preview:true})})
  return service
}
