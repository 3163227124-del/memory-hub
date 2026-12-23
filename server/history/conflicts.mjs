import { hash, check } from '../util.js'
import { now } from '../db.js'
import { sanitize } from '../redact.js'
import { contradiction } from './compare.mjs'
import { memory, revision, snapshot, append, text, insert, conflictFields } from './store.mjs'

export const conflictQuery = `SELECT c.*,r.rev_a,r.rev_b FROM memory_conflicts c
  LEFT JOIN conflict_revisions r ON c.id=r.conflict_id`
export function conflictKey(a,b) {
  return 'c_'+hash(JSON.stringify([a,b].sort())).slice(0,32)
}
export function addConflict(db,row) {
  insert(db,'memory_conflicts',conflictFields,row)
  db.prepare('INSERT INTO conflict_revisions VALUES(?,?,?)').run(row.id,row.rev_a,row.rev_b)
}
function report(db,a,b,issue) {
  const rev_a = a.current_rev_id, rev_b = b.current_rev_id, id = conflictKey(rev_a,rev_b)
  if (db.prepare('SELECT 1 FROM memory_conflicts WHERE id=?').get(id)) return
  addConflict(db,{id,rev_a,rev_b,memory_a_id:a.id,memory_b_id:b.id,topic_key:a.topic_key,
    project_id:a.project_id,...issue,status:'open',created_at:now()})
}
function finish(db,id,status,resolution) {
  db.prepare('UPDATE memory_conflicts SET status=?,resolution=?,resolved_at=? WHERE id=? AND status=\'open\'')
    .run(status,resolution,now(),id)
}
function sides(db,row) {
  const a = memory(db,row.memory_a_id), b = memory(db,row.memory_b_id)
  return {...row,a:row.rev_a ? snapshot(a,revision(db,a.id,row.rev_a)) : a,
    b:row.rev_b ? snapshot(b,revision(db,b.id,row.rev_b)) : b}
}
export function listConflicts(db,status='open') {
  check(['open','resolved','dismissed','all'].includes(status),'无效的冲突状态')
  return sanitize(db.prepare(`${conflictQuery} WHERE (?='all' OR c.status=?) ORDER BY c.created_at DESC,c.id`)
    .all(status,status).map(row=>sides(db,row)))
}

// A divergent revision remains a tip until a two-parent merge consumes it.
// Use the actual tips so that a third edit refreshes the question, and an
// older bundle can never reopen an already merged branch.
function tips(db,id) {
  const rows = db.prepare(`SELECT r.id,r.parent_rev_id,d.merge_parent_id FROM memory_revisions r
    LEFT JOIN revision_details d ON d.rev_id=r.id WHERE r.memory_id=?`).all(id)
  const result = new Set(rows.map(r=>r.id))
  for (const r of rows) { result.delete(r.parent_rev_id); result.delete(r.merge_parent_id) }
  return result
}
export function detect(db,ids) {
  const changed = ids ? [...new Set(ids)].map(id=>memory(db,id)) : db.prepare('SELECT * FROM memories').all()
  const seen = new Set()
  for (const row of changed) {
    const heads = row.rev_count>1 ? tips(db,row.id) : new Set([row.current_rev_id])
    const open = db.prepare(`${conflictQuery} WHERE (c.memory_a_id=? OR c.memory_b_id=?) AND c.status='open'`).all(row.id,row.id)
    for (const c of open) {
      if (c.memory_a_id===c.memory_b_id) {
        if (heads.has(c.rev_a) && heads.has(c.rev_b) && [c.rev_a,c.rev_b].includes(row.current_rev_id)) continue
      } else if (row.status==='active' && (row.id===c.memory_a_id ? c.rev_a : c.rev_b)===row.current_rev_id && c.project_id===row.project_id) continue
      finish(db,c.id,'resolved','记忆版本已更新')
    }
    for (const rev of heads) if (rev !== row.current_rev_id) {
      report(db,row,{...row,current_rev_id:rev},{severity:'high',reason:'同一记忆在不同设备上产生了分叉'})
    }
    seen.add(row.id)
    if (row.status!=='active') continue
    for (const other of db.prepare(`SELECT * FROM memories WHERE project_id IS ? AND status='active' AND id<>?`).iterate(row.project_id,row.id)) {
      if (seen.has(other.id)) continue
      const issue = contradiction(row,other)
      if (issue) report(db,other,row,issue)
    }
  }
  return db.prepare(`SELECT count(*) n FROM memory_conflicts WHERE status='open'`).get().n
}

export function replace(db,old,next,input) {
  check(old.id!==next.id && old.project_id===next.project_id && old.status==='active' && next.status==='active',
    '替代项必须是同一范围内的另一条正式记忆',409)
  return append(db,{...old,status:'superseded',superseded_by_id:next.id},'supersede',input,`由「${next.title}」替代`)
}
export function resolveConflict(db,id,input,create) {
  const row = db.prepare(`${conflictQuery} WHERE c.id=?`).get(text(id))
  check(row,'冲突不存在',404)
  check(row.status==='open','冲突已经处理',409)
  const {action} = input
  const labels = {keep_a:'保留 A',keep_b:'保留 B',merge:'合并新结论',dismiss:'忽略'}
  check(Object.hasOwn(labels,action),'无效的裁决方式')
  const {a,b} = sides(db,row), current = memory(db,a.id), fork = a.id===b.id
  check(fork ? [row.rev_a,row.rev_b].includes(current.current_rev_id) :
    current.current_rev_id===a.current_rev_id && memory(db,b.id).current_rev_id===b.current_rev_id,'记忆已更新，请刷新后重试',409)
  const reason = text(input.reason?.trim() || labels[action],4000)
  const opts = {...input,reason}
  const selected = action==='keep_b' ? b : a
  const merged = action==='merge' ? {title:text(input.title || a.title),content:text(input.content,250000)} : null
  finish(db,id,action==='dismiss' ? 'dismissed' : 'resolved',`${action} · ${reason}`)
  let result = null
  if (fork) {
    const value = merged ? {...current,...merged,status:'active',superseded_by_id:null} : action==='dismiss' ? current : selected
    if (value.status==='superseded' && value.superseded_by_id!==current.superseded_by_id) {
      const target = memory(db,value.superseded_by_id)
      check(target.id!==current.id && target.project_id===current.project_id && target.status==='active',
        '请先在对应记忆的分叉中确认要保留的正式版本，再应用此替代关系',409)
    }
    result = append(db,{...value,current_rev_id:current.current_rev_id,rev_count:current.rev_count},'merge',opts,reason,
      {merge_parent_id:current.current_rev_id===a.current_rev_id ? b.current_rev_id : a.current_rev_id})
  } else if (merged) {
    result = create({project_id:a.project_id,topic_key:a.topic_key,category:a.category,...merged,reason,author_agent:input.author_agent},'merge')
    replace(db,a,result,opts)
    replace(db,b,result,opts)
  } else if (action!=='dismiss') {
    replace(db,selected===a ? b : a,selected,opts)
    // Record the winning decision too. Otherwise opposite decisions on two
    // devices look like two independent fast-forwards and form a cycle.
    result = append(db,selected,'merge',opts,reason)
  }
  detect(db,[a.id,b.id,...(result ? [result.id] : [])])
  return {...sides(db,db.prepare(`${conflictQuery} WHERE c.id=?`).get(id)),memory:result}
}
