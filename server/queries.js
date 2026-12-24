import { existsSync } from 'node:fs'
import { allSources, sources, transaction, now } from './db.js'
import { check, page, required } from './util.js'
import { localPath } from './projects.js'
import { sanitize } from './redact.js'

// A paired device receives evidence IDs, not the original sessions. Resolve
// only an allowlisted namespace and never present it as a local file.
const names = allSources.map(s=>"'"+s+"'").join(',')
const prefix = "substr(m.source_session_id,1,instr(m.source_session_id,':')-1)"
export const memorySourceSQL = `coalesce(s.source,case when ${prefix} in (${names}) then ${prefix} end)`

const like = text => '%' + text.replace(/[!%_]/g, c=>'!'+c) + '%'
function excerpt(text,q) {
  const at = Math.max(0,text.toLowerCase().indexOf(q.toLowerCase()))
  const start = Math.max(0,at-65), end = at+q.length+95
  return (start?'…':'')+text.slice(start,end)+(end<text.length?'…':'')
}

export function search(db,options={}) {
  const { source,project_id,type } = options
  const q = required(options.q,256)
  check(!q.includes('\0') && (!type || ['all','message','memory','project'].includes(type)))
  check(!source || allSources.includes(source))
  const [limit,offset] = page(options)
  const full = [...q].length>=3
  const needle = full ? '"'+q.replaceAll('"','""')+'"' : like(q)
  const queries = [], params = []
  // All predicates, including scope and source, apply before UNION pagination.
  function add(kind,sql,values,projectColumn,sourceColumn) {
    if (type && type!=='all' && type!==kind) return
    params.push(...values)
    if (project_id) { sql+=` AND ${projectColumn}=?`; params.push(project_id) }
    if (source) { sql+=` AND ${sourceColumn}`; params.push(source) }
    queries.push(sql)
  }
  add('memory',`SELECT 'memory' type,m.id,m.title,m.content,m.project_id,m.source_session_id session_id,${memorySourceSQL} source,
    m.updated_at stamp,${full?'memories_fts.rank':'0'} score FROM memories m
    ${full?'JOIN memories_fts ON memories_fts.rowid=m.rowid':''} LEFT JOIN sessions s ON s.id=m.source_session_id
    WHERE m.status IN ('active','candidate') AND ${full?'memories_fts MATCH ?':"(m.title LIKE ? ESCAPE '!' OR m.content LIKE ? ESCAPE '!')"}`,
    full?[needle]:[needle,needle],'m.project_id',memorySourceSQL+'=?')
  add('message',`SELECT 'message' type,m.id,s.title,m.content,s.project_id,m.session_id,s.source,
    coalesce(m.timestamp,s.updated_at) stamp,${full?'messages_fts.rank':'0'} score FROM messages m
    ${full?'JOIN messages_fts ON messages_fts.rowid=m.rowid':''} JOIN sessions s ON s.id=m.session_id
    WHERE ${full?'messages_fts MATCH ?':"m.content LIKE ? ESCAPE '!'"}`,[needle],'s.project_id','s.source=?')
  add('project',`SELECT 'project' type,p.id,p.name title,p.description || ' ' || p.aliases_json || ' ' || p.root_paths_json content,
    p.id project_id,NULL session_id,NULL source,p.updated_at stamp,0 score FROM projects p
    WHERE (p.name LIKE ? ESCAPE '!' OR p.description LIKE ? ESCAPE '!' OR p.aliases_json LIKE ? ESCAPE '!' OR p.root_paths_json LIKE ? ESCAPE '!')`,
    Array(4).fill(like(q)),'p.id','EXISTS(SELECT 1 FROM sessions s WHERE s.project_id=p.id AND s.source=?)')
  const sql = `SELECT * FROM (${queries.join(' UNION ALL ')}) ORDER BY score,stamp DESC,id LIMIT ? OFFSET ?`
  return transaction(db,()=>{
    const rows = db.prepare(sql).all(...params,limit,offset)
    const hit = db.prepare('UPDATE memories SET hit_count=hit_count+1,last_accessed_at=? WHERE id=?')
    const at = now()
    return sanitize(rows.map(({content,stamp,score,...row})=>{
      if (row.type==='memory') hit.run(at,row.id)
      const snippet = excerpt(content.toLowerCase().includes(q.toLowerCase()) ? content : row.title,q)
      return {...row,snippet}
    }))
  })
}

export function sessions(db,{project_id,source,limit,offset}={}) {
  const sql = `SELECT id,source,external_id,project_id,title,cwd,device_name,model,message_count,started_at,updated_at,pinned
    FROM sessions WHERE (? IS NULL OR project_id=?) AND (? IS NULL OR source=?) ORDER BY updated_at DESC,id LIMIT ? OFFSET ?`
  return db.prepare(sql).all(project_id || null,project_id || null,source || null,source || null,...page({limit:limit??500,offset}))
}
export function timeline(db,id) {
  const row = db.prepare('SELECT * FROM sessions WHERE id=?').get(id)
  check(row,'会话不存在',404)
  delete row.content_hash
  return {...row, messages:db.prepare('SELECT * FROM messages WHERE session_id=? ORDER BY seq').all(id)}
}
export function memories(db,filters={}) {
  let sql = `SELECT m.*,${memorySourceSQL} source,
    EXISTS(SELECT 1 FROM memory_revisions r WHERE r.memory_id=m.id AND r.rev_no=1
      AND r.author_agent='memory-hub:auto') AS auto_remembered
    FROM memories m LEFT JOIN sessions s ON s.id=m.source_session_id WHERE 1=1`
  const params = []
  for (const key of ['project_id','category','scope','status','source','id']) {
    if (!filters[key]) continue
    sql += key==='source' ? ` AND ${memorySourceSQL}=?` : ` AND m.${key}=?`
    params.push(required(filters[key],500))
  }
  sql+=' ORDER BY m.updated_at DESC,m.id'
  if (filters.limit || filters.offset) { sql+=' LIMIT ? OFFSET ?'; params.push(...page(filters)) }
  return db.prepare(sql).all(...params)
}

export function coverage(db) {
  const current = db.prepare(`SELECT latest.*, (SELECT r.synced_at FROM source_sync_runs r
    WHERE r.source=latest.source AND r.status='healthy' ORDER BY r.id DESC LIMIT 1) last_success
    FROM source_status latest`).all()
  const totals = db.prepare(`SELECT source,count(*) session_count,sum(message_count) message_count,sum(redactions) redactions
    FROM sessions GROUP BY source`).all()
  const yields = db.prepare(`SELECT ${memorySourceSQL} source,count(*) FILTER(WHERE m.status='active') active_count,
    count(*) FILTER(WHERE m.status='candidate') candidate_count FROM memories m LEFT JOIN sessions s ON s.id=m.source_session_id GROUP BY ${memorySourceSQL}`).all()
  const alerts = []
  const rows = allSources.filter(s=>sources.includes(s) || current.some(r=>r.source===s) || totals.some(r=>r.source===s) || yields.some(r=>r.source===s)).map(source=>{
    const run = current.find(x=>x.source===source)
    const {warnings_json,...rest} = run ?? {}
    const warnings = warnings_json ? JSON.parse(warnings_json) : []
    if (run && run.status!=='healthy') alerts.push(`${source} 同步状态为 ${run.status}`)
    for (const msg of warnings) alerts.push(`${source} · ${msg}`)
    return {source,status:'missing',scanned:0,added:0,updated:0,duration_ms:0,...rest, last_sync:run?.synced_at ?? null,
      warnings,session_count:0,message_count:0,redactions:0,candidate_count:0,active_count:0,
      ...totals.find(x=>x.source===source),...yields.find(x=>x.source===source)}
  })
  const stats = db.prepare(`SELECT (SELECT count(*) FROM projects WHERE id!='inbox') projects,
    (SELECT count(*) FROM sessions) sessions,(SELECT count(*) FROM messages) messages,
    (SELECT coalesce(sum(redactions),0) FROM sessions) redactions,
    (SELECT count(*) FROM memories WHERE status='active') active,
    (SELECT count(*) FROM memories WHERE status='candidate') candidates,
    (SELECT count(*) FROM memories WHERE status='active' AND hit_count=0) cold,
    (SELECT count(*) FROM memory_conflicts WHERE status='open') conflicts`).get()
  stats.healthy = rows.filter(x=>x.status==='healthy').length
  const trend = db.prepare(`WITH RECURSIVE days(d) AS (SELECT date('now','localtime','-6 days') UNION ALL
    SELECT date(d,'+1 day') FROM days WHERE d<date('now','localtime')) SELECT d date,count(m.id) count
    FROM days LEFT JOIN memories m ON date(m.created_at,'localtime')=d AND m.status IN ('active','candidate') GROUP BY d ORDER BY d`).all()
  if (stats.sessions && !trend.some(x=>x.count)) alerts.push('最近 7 天未新增候选或正式记忆，可运行离线提炼')
  if (stats.cold) alerts.push(`${stats.cold} 条正式记忆从未被检索`)
  if (stats.conflicts) alerts.push(`${stats.conflicts} 处冲突待处理`)
  const stale = db.prepare(`SELECT count(*) n FROM projects WHERE id!='inbox' AND status='active'
    AND datetime(updated_at)<datetime('now','-30 days')`).get().n
  if (stale) alerts.push(`${stale} 个活跃项目超过 30 天未更新`)
  let missing = 0
  for (const p of db.prepare('SELECT root_paths_json FROM projects').iterate()) {
    for (const path of JSON.parse(p.root_paths_json)) if (localPath(path) && !existsSync(path)) missing++
  }
  if (missing) alerts.push(`${missing} 个项目路径在本机不可用`)
  return sanitize({sources:rows,alerts,trend,stats})
}
