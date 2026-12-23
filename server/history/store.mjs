import { randomUUID } from 'node:crypto'
import { hostname } from 'node:os'
import { now } from '../db.js'
import { check, required } from '../util.js'
import { redact, sanitize } from '../redact.js'

export const categories = ['project','personal','task','workflow','failure']
export const statuses = ['active','candidate','superseded','forgotten']
export const origins = ['manual','heuristic','llm','imported','demo']
export const actions = ['create','edit','approve','supersede','revert','forget','restore','merge','move','sync_import']
export const metaFields = ['topic_key','category','agent_tag','superseded_by_id','source_session_id','source_message_id','source_excerpt','origin_flag']
export const valueFields = ['title','content','status',...metaFields]
export const memoryFields = ['id','project_id','scope',...valueFields,'device_name','created_at','updated_at','current_rev_id','rev_count']
export const revisionFields = ['id','memory_id','rev_no','parent_rev_id','action','title','content','status','reason','author_agent','device_name','created_at']
export const conflictFields = ['id','project_id','topic_key','memory_a_id','memory_b_id','reason','severity','status','resolution','created_at','resolved_at']
export const UNEDITED_AT = '1970-01-01T00:00:00.000Z'
export const MERGE_KEY_PREFIX = 'project-merge:'
const MOVE_SUFFIX = /\n\[project-move:(\[[^\n]+\])\]$/
const revisionProjectKey = Symbol('revisionProject')
export const pick = (obj,fields) => Object.fromEntries(fields.map(key => [key,obj[key] ?? null]))
export const text = (value,max=500) => redact(required(value,max))
export const device = () => redact(hostname())

export function nextTimestamp(previous) {
  const current = now()
  if (!previous || current > previous) return current
  const parsed = Date.parse(previous)
  return Number.isFinite(parsed) ? new Date(parsed + 1).toISOString() : current
}
export function loadProjectMerges(db) {
  const merges = new Map()
  for (const row of db.prepare('SELECT key,value_json FROM sync_settings WHERE key LIKE ?').all(`${MERGE_KEY_PREFIX}%`)) {
    const id = row.key.slice(MERGE_KEY_PREFIX.length)
    const data = JSON.parse(row.value_json)
    if (data && typeof data.target_id === 'string' && data.target_id) merges.set(id, data)
  }
  return merges
}
export function resolveMergeTarget(merges, id) {
  let cur = id
  const seen = new Set()
  while (merges.has(cur)) {
    if (seen.has(cur)) return null
    seen.add(cur)
    cur = merges.get(cur).target_id
  }
  return cur
}
export function saveProjectMerge(db, id, entry) {
  db.prepare(`INSERT INTO sync_settings(key,value_json,updated_at) VALUES(?,?,?)
    ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json,updated_at=excluded.updated_at
    WHERE value_json<>excluded.value_json`).run(MERGE_KEY_PREFIX + id, JSON.stringify(entry), now())
}
export function deleteProjectMerge(db, id) {
  db.prepare('DELETE FROM sync_settings WHERE key=?').run(MERGE_KEY_PREFIX + id)
}
export function stripMoveSuffix(value) {
  let cleaned = value
  while (MOVE_SUFFIX.test(cleaned)) cleaned = cleaned.replace(MOVE_SUFFIX, '')
  return cleaned
}
export function formatMoveReason(label, fromId, toId) {
  const prefix = stripMoveSuffix(redact(String(label || '移动项目'))).replace(/\s+$/u, '').slice(0, 2000) || '移动项目'
  return redact(`${prefix}\n[project-move:${JSON.stringify([fromId, toId])}]`)
}
export function parseMoveReason(rev) {
  if (!rev || (rev.action !== 'move' && !(rev.action === 'merge' && rev.merge_parent_id))) return null
  if (typeof rev.reason !== 'string') return null
  const match = MOVE_SUFFIX.exec(rev.reason)
  if (!match) return null
  try {
    const pair = JSON.parse(match[1])
    if (!Array.isArray(pair) || pair.length !== 2) return null
    const [from, to] = pair
    if (typeof from !== 'string' || typeof to !== 'string' || !from || !to || from === to) return null
    return { from, to }
  } catch {
    return null
  }
}
export function resolveRevisionProjects(history, anchorRevId, anchorProjectId, isValidId = id => typeof id === 'string' && id.length > 0) {
  const map = new Map()
  const parsed = new Map()
  let hasMove = false
  for (const rev of history) {
    if (rev.action === 'move') {
      const move = parseMoveReason(rev)
      if (!move || !rev.parent_rev_id || !isValidId(move.from) || !isValidId(move.to)) return null
      parsed.set(rev.id, move)
      hasMove = true
    } else if (rev.action === 'merge' && rev.merge_parent_id) {
      const move = parseMoveReason(rev)
      if (move) {
        if (!isValidId(move.from) || !isValidId(move.to)) return null
        parsed.set(rev.id, move)
        hasMove = true
      }
    }
  }
  if (!hasMove) {
    for (const rev of history) map.set(rev.id, anchorProjectId)
    return { map, hasMove: false }
  }
  if (anchorProjectId === null) return null
  const bind = (id, projectId) => {
    if (!isValidId(projectId)) return false
    if (map.has(id)) return map.get(id) === projectId
    map.set(id, projectId)
    return true
  }
  if (!bind(anchorRevId, anchorProjectId)) return null
  for (const rev of history) {
    const move = parsed.get(rev.id)
    if (!move) continue
    if (rev.action === 'move') {
      if (!bind(rev.id, move.to) || !bind(rev.parent_rev_id, move.from)) return null
    } else if (!bind(rev.id, move.to)) return null
  }
  let progressed = true
  while (progressed) {
    progressed = false
    for (const rev of history) {
      const before = map.size
      const move = parsed.get(rev.id)
      if (rev.action === 'move') continue
      if (rev.action === 'merge' && rev.merge_parent_id) {
        if (move) {
          const pp = map.get(rev.parent_rev_id)
          const mp = map.get(rev.merge_parent_id)
          if (pp && mp) {
            if (!((pp === move.from && mp === move.to) || (pp === move.to && mp === move.from))) return null
          } else if (pp) {
            if (pp !== move.from && pp !== move.to) return null
            if (!bind(rev.merge_parent_id, pp === move.from ? move.to : move.from)) return null
          } else if (mp) {
            if (mp !== move.from && mp !== move.to) return null
            if (!bind(rev.parent_rev_id, mp === move.from ? move.to : move.from)) return null
          }
        } else {
          const known = map.get(rev.id) ?? map.get(rev.parent_rev_id) ?? map.get(rev.merge_parent_id)
          if (known) {
            if (!bind(rev.id, known) || !bind(rev.parent_rev_id, known) || !bind(rev.merge_parent_id, known)) return null
          }
        }
      } else if (rev.parent_rev_id) {
        const known = map.get(rev.id) ?? map.get(rev.parent_rev_id)
        if (known) {
          if (!bind(rev.id, known) || !bind(rev.parent_rev_id, known)) return null
        }
      }
      if (map.size !== before) progressed = true
    }
  }
  for (const rev of history) if (!map.has(rev.id)) return null
  return { map, hasMove: true }
}

// SQL identifiers in these two helpers are always compile-time allowlists.
export function insert(db,table,fields,data) {
  db.prepare(`INSERT INTO ${table} (${fields.join(',')}) VALUES (${fields.map(()=>'?')})`)
    .run(...fields.map(k => data[k] ?? null))
}
export function updateHead(db,row) {
  const fields = [...valueFields,'current_rev_id','rev_count','updated_at','device_name']
  db.prepare(`UPDATE memories SET ${fields.map(k=>`${k}=?`)} WHERE id=?`).run(...fields.map(k=>row[k] ?? null),row.id)
}

// Keep extra parents and old source links out of the mutable projection.
// Existing v1 databases can be opened without rewriting historical rows.
export function installHistory(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS revision_details (
    rev_id TEXT PRIMARY KEY REFERENCES memory_revisions(id), metadata TEXT NOT NULL,
    merge_parent_id TEXT, reverted_from TEXT);
    CREATE TRIGGER IF NOT EXISTS revision_details_no_update BEFORE UPDATE ON revision_details
      BEGIN SELECT RAISE(ABORT, 'append-only revision metadata'); END;
    CREATE TRIGGER IF NOT EXISTS revision_details_no_delete BEFORE DELETE ON revision_details
      BEGIN SELECT RAISE(ABORT, 'append-only revision metadata'); END;
    CREATE TABLE IF NOT EXISTS conflict_revisions (
      conflict_id TEXT PRIMARY KEY REFERENCES memory_conflicts(id),
      rev_a TEXT NOT NULL REFERENCES memory_revisions(id), rev_b TEXT NOT NULL REFERENCES memory_revisions(id));
    CREATE INDEX IF NOT EXISTS conflicts_pair ON memory_conflicts(memory_a_id,memory_b_id,status);`)
}

export function memory(db,id) {
  const row = db.prepare('SELECT * FROM memories WHERE id=?').get(text(id))
  check(row,'记忆不存在',404)
  return row
}
export const revisionQuery = `SELECT r.*,d.metadata,d.merge_parent_id,d.reverted_from FROM memory_revisions r
  LEFT JOIN revision_details d ON d.rev_id=r.id`
export function expandRevision({metadata,...row}) {
  return {...row,metadata:metadata ? JSON.parse(metadata) : null}
}
export function revision(db,memoryId,revId) {
  const row = db.prepare(`${revisionQuery} WHERE r.memory_id=? AND r.id=?`).get(memoryId,text(revId))
  check(row,'版本不属于该记忆',404)
  const expanded = expandRevision(row)
  if (db.prepare("SELECT 1 FROM memory_revisions WHERE memory_id=? AND action='move' LIMIT 1").get(memoryId)) {
    const current = db.prepare('SELECT project_id,current_rev_id FROM memories WHERE id=?').get(memoryId)
    if (current && current.project_id !== null) {
      const history = db.prepare(`${revisionQuery} WHERE r.memory_id=? ORDER BY r.rev_no`).all(memoryId).map(expandRevision)
      const resolved = resolveRevisionProjects(history, current.current_rev_id, current.project_id)
      if (resolved?.map.has(expanded.id)) {
        const rawProject = resolved.map.get(expanded.id)
        const target = resolveMergeTarget(loadProjectMerges(db), rawProject) || rawProject
        Object.defineProperty(expanded, revisionProjectKey, { value: target })
      }
    }
  }
  return expanded
}
export function snapshot(row,rev) {
  const project_id = rev[revisionProjectKey] ?? row.project_id
  return {...row,...rev.metadata,project_id,title:rev.title,content:rev.content,status:rev.status,
    superseded_by_id:rev.status==='superseded' ? rev.metadata?.superseded_by_id ?? row.superseded_by_id : null,
    current_rev_id:rev.id,device_name:rev.device_name,updated_at:rev.created_at}
}
export function storeRevision(db,rev) {
  insert(db,'memory_revisions',revisionFields,rev)
  if (rev.metadata || rev.merge_parent_id || rev.reverted_from) {
    db.prepare('INSERT INTO revision_details VALUES(?,?,?,?)').run(rev.id,JSON.stringify(rev.metadata ?? null),rev.merge_parent_id ?? null,rev.reverted_from ?? null)
  }
}
export function append(db,row,action,input,reason,links={}) {
  const rawReason = stripMoveSuffix(text(input.reason?.trim() || reason,4000)) || text(reason,4000)
  let finalReason = rawReason
  let nextProjectId = null
  let followUpProjectId = null
  if (action==='merge' && links.merge_parent_id && row.scope==='project' && row.current_rev_id &&
      db.prepare("SELECT 1 FROM memory_revisions WHERE memory_id=? AND action='move' LIMIT 1").get(row.id)) {
    const current = db.prepare('SELECT project_id,current_rev_id FROM memories WHERE id=?').get(row.id)
    if (current && current.project_id !== null) {
      const history = db.prepare(`${revisionQuery} WHERE r.memory_id=? ORDER BY r.rev_no`).all(row.id).map(expandRevision)
      const resolved = resolveRevisionProjects(history, current.current_rev_id, current.project_id)
      const parentProj = resolved?.map.get(row.current_rev_id)
      const mergeProj = resolved?.map.get(links.merge_parent_id)
      if (parentProj && mergeProj && parentProj !== mergeProj) {
        const merges = loadProjectMerges(db)
        const requested = row.project_id || parentProj
        if (requested === parentProj || requested === mergeProj) {
          nextProjectId = requested
        } else if (resolveMergeTarget(merges, mergeProj) === requested) {
          nextProjectId = mergeProj
          followUpProjectId = requested
        } else {
          nextProjectId = parentProj
          if (resolveMergeTarget(merges, parentProj) === requested) followUpProjectId = requested
        }
        const fromProj = nextProjectId === parentProj ? mergeProj : parentProj
        finalReason = formatMoveReason(rawReason, fromProj, nextProjectId)
      }
    }
  }
  const rev = {
    id:randomUUID(),memory_id:row.id,rev_no:row.rev_count+1,parent_rev_id:row.current_rev_id,action,
    title:row.title,content:row.content,status:row.status,reason:finalReason,
    author_agent:text(input.author_agent || 'user'),device_name:device(),created_at:now(),
    metadata:pick(row,metaFields),...links
  }
  storeRevision(db,rev)
  updateHead(db,{...row,current_rev_id:rev.id,rev_count:rev.rev_no,device_name:rev.device_name,updated_at:rev.created_at})
  if (nextProjectId && !followUpProjectId) db.prepare('UPDATE memories SET project_id=? WHERE id=?').run(nextProjectId,row.id)
  if (followUpProjectId) {
    const updated = {...row,project_id:nextProjectId,current_rev_id:rev.id,rev_count:rev.rev_no,device_name:rev.device_name,updated_at:rev.created_at}
    return moveMemoryProject(db,updated,followUpProjectId,{author_agent:input.author_agent || 'sync'},rawReason)
  }
  return memory(db,row.id)
}
export function moveMemoryProject(db,row,toProjectId,input={},label='移动项目') {
  if (!row || row.scope!=='project' || !row.project_id || !toProjectId || row.project_id===toProjectId) return row
  installHistory(db)
  if (!row.current_rev_id) {
    db.prepare('UPDATE memories SET project_id=?,updated_at=? WHERE id=?').run(toProjectId,now(),row.id)
    return memory(db,row.id)
  }
  const rev = {
    id:randomUUID(),memory_id:row.id,rev_no:row.rev_count+1,parent_rev_id:row.current_rev_id,action:'move',
    title:row.title,content:row.content,status:row.status,
    reason:formatMoveReason(input.reason?.trim() || label,row.project_id,toProjectId),
    author_agent:text(input.author_agent || 'user'),device_name:device(),created_at:now(),
    metadata:pick(row,metaFields),
  }
  storeRevision(db,rev)
  updateHead(db,{...row,current_rev_id:rev.id,rev_count:rev.rev_no,device_name:rev.device_name,updated_at:rev.created_at})
  db.prepare('UPDATE memories SET project_id=? WHERE id=?').run(toProjectId,row.id)
  return memory(db,row.id)
}

export function provenance(db,input) {
  let source_session_id = input.source_session_id ? text(input.source_session_id) : null
  const source_message_id = input.source_message_id ? text(input.source_message_id) : null
  let source_excerpt = input.source_excerpt ? text(input.source_excerpt,10000).slice(0,500) : null
  if (source_message_id) {
    const msg = db.prepare('SELECT session_id,content FROM messages WHERE id=?').get(source_message_id)
    check(msg && (!source_session_id || msg.session_id===source_session_id),'来源消息不存在或会话不匹配')
    source_session_id = msg.session_id
    source_excerpt = redact(msg.content).slice(0,500)
  }
  if (source_session_id) check(db.prepare('SELECT id FROM sessions WHERE id=?').get(source_session_id),'来源会话不存在')
  return {source_session_id,source_message_id,source_excerpt}
}
export function source(db,id) {
  const row = memory(db,id)
  const session = db.prepare('SELECT id,title,source,project_id,updated_at FROM sessions WHERE id=?').get(row.source_session_id)
  const message = db.prepare('SELECT id,session_id,seq,role,content,timestamp FROM messages WHERE id=? AND session_id=?')
    .get(row.source_message_id,row.source_session_id)
  return sanitize({session:session ?? null,message:message ?? null,excerpt:row.source_excerpt,
    source_session_id:row.source_session_id,source_message_id:row.source_message_id})
}
