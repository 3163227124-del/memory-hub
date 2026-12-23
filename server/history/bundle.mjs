import { randomUUID } from 'node:crypto'
import { transaction, now } from '../db.js'
import { check, hash } from '../util.js'
import { redact, sanitize } from '../redact.js'
import { pathKey, projectLocal, remoteKey, saveLocal } from '../projects.js'
import { addConflict, conflictKey, conflictQuery, detect } from './conflicts.mjs'
import { actions, append, categories, conflictFields, deleteProjectMerge, device, expandRevision, insert,
  loadProjectMerges, memoryFields, metaFields, moveMemoryProject, origins, pick,
  resolveMergeTarget, resolveRevisionProjects, revisionFields, revisionQuery, saveProjectMerge, snapshot,
  statuses, storeRevision, UNEDITED_AT, updateHead } from './store.mjs'

const projectFields = ['id','name','slug','description','root_paths_json','git_remote','aliases_json','devices_json','status','created_at','updated_at']
const MERGE_PREFIX = 'merged:'
const lists = ['root_paths_json','aliases_json','devices_json']
const links = [...conflictFields,'rev_a','rev_b']
const revKeys = [...revisionFields,'merge_parent_id','reverted_from']
const format = 'memory-hub'
const invalid = (ok,message='无效的 Memory Hub 同步包') => check(ok,message,400)
const record = obj => obj && typeof obj==='object' && !Array.isArray(obj)
const isId = id => typeof id==='string' && id.length>0 && id.length<=500 && id.trim()===id && !id.includes('[REDACTED]') && redact(id)===id
function arrayOfStrings(value) {
  let items
  try { items = JSON.parse(value) } catch { invalid(false,'项目映射格式错误') }
  invalid(Array.isArray(items) && items.every(s=>typeof s==='string'))
  return items.map(s=>redact(s))
}
function log(db,direction,bundle,summary) {
  db.prepare('INSERT INTO sync_snapshots(id,direction,device_name,content_hash,summary_json,created_at) VALUES(?,?,?,?,?,?)')
    .run(randomUUID(),direction,bundle.device_name,hash(JSON.stringify(bundle)),JSON.stringify(summary),now())
}

// Only portable, allowlisted data goes on the wire. The time in the bundle is
// the last data change; the actual operation time is stored in sync_snapshots.
export function exportBundle(db) {
  return transaction(db,()=>{
    const localMeta = new Map()
    for (const row of db.prepare("SELECT key,value_json FROM sync_settings WHERE key LIKE 'project-local:%'").all()) {
      const parsed = JSON.parse(row.value_json)
      if (parsed?.meta) localMeta.set(row.key.slice('project-local:'.length), parsed.meta)
    }
    const projects = db.prepare(`SELECT ${projectFields} FROM projects ORDER BY id`).all()
    const liveIds = new Set(projects.map(row => row.id))
    for (const row of projects) {
      for (const key of lists) row[key] = JSON.stringify(arrayOfStrings(row[key]))
      if (row.id!=='inbox') row.updated_at = localMeta.get(row.id)?.updated_at || UNEDITED_AT
    }
    const merges = loadProjectMerges(db)
    for (const [id, entry] of merges) {
      if (liveIds.has(id)) continue
      const target = resolveMergeTarget(merges, entry.target_id)
      if (!target || !liveIds.has(target)) continue
      const tombstone = pick({ ...entry, id, status: MERGE_PREFIX + target }, projectFields)
      for (const key of lists) tombstone[key] = JSON.stringify(arrayOfStrings(tombstone[key]))
      projects.push(tombstone)
    }
    projects.sort((a,b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
    const memories = db.prepare(`SELECT ${memoryFields} FROM memories ORDER BY id`).all()
    const memory_revisions = db.prepare(`${revisionQuery} ORDER BY r.memory_id,r.rev_no`).all().map(expandRevision)
    const memory_conflicts = db.prepare(`${conflictQuery} ORDER BY c.id`).all().map(c=>pick(c,links))
    let snapshot_at = '1970-01-01T00:00:00.000Z'
    for (const list of [projects,memories,memory_revisions,memory_conflicts]) for (const r of list) {
      const date = r.resolved_at || r.updated_at || r.created_at
      if (date>snapshot_at) snapshot_at=date
    }
    const bundle = sanitize({format,version:1,device_name:device(),snapshot_at,projects,memories,memory_revisions,memory_conflicts})
    log(db,'export',bundle,{memories:memories.length,revisions:memory_revisions.length})
    return bundle
  })
}

// Validate scalar types before redaction so invalid nested objects cannot
// create unbounded recursion or add arbitrary columns to imported records.
function fields(row,names) {
  invalid(record(row))
  const clean = pick(row,names)
  for (const [k,v] of Object.entries(clean)) {
    if (k==='rev_no' || k==='rev_count') invalid(Number.isSafeInteger(v) && v>0)
    else if (v!==null) {
      invalid(typeof v==='string' && v.length<=1_000_000)
      if (k==='id' || k.endsWith('_id') || ['rev_a','rev_b','reverted_from'].includes(k)) invalid(isId(v))
      clean[k] = redact(v)
    }
  }
  return clean
}
function unique(rows,names) {
  invalid(Array.isArray(rows) && rows.length<=100_000)
  const map = new Map()
  for (const raw of rows) {
    const row = fields(raw,names)
    invalid(row.id && !map.has(row.id),'同步包包含重复或无效 ID')
    map.set(row.id,row)
  }
  return map
}
function validate(input) {
  invalid(record(input) && input.format===format && input.version===1 && typeof input.device_name==='string')
  const projects = unique(input.projects,projectFields), memories = unique(input.memories,memoryFields)
  const revisions = unique(input.memory_revisions,revKeys), conflicts = unique(input.memory_conflicts,links)
  const grouped = new Map()
  const tombstones = new Map()
  const revProjects = new Map()
  for (const p of projects.values()) {
    invalid(p.name && p.slug && p.status && p.created_at && p.updated_at && p.description!==null)
    for (const key of lists) p[key] = JSON.stringify(arrayOfStrings(p[key]))
    if (p.status.startsWith(MERGE_PREFIX)) {
      const targetId = p.status.slice(MERGE_PREFIX.length)
      invalid(p.id!=='inbox' && isId(targetId) && targetId!=='inbox' && targetId!==p.id && projects.has(targetId),'项目合并记录无效')
      tombstones.set(p.id, targetId)
    }
  }
  for (const id of tombstones.keys()) {
    const seen = new Set()
    let cur = id
    while (tombstones.has(cur)) {
      invalid(!seen.has(cur),'项目合并记录包含循环')
      seen.add(cur)
      cur = tombstones.get(cur)
    }
  }
  for (const raw of input.memory_revisions) {
    const r = revisions.get(raw.id)
    r.metadata = raw.metadata==null ? null : fields(raw.metadata,metaFields)
    invalid(memories.has(r.memory_id) && actions.includes(r.action) && statuses.includes(r.status) && r.title && r.content && r.reason && r.created_at)
    if (r.metadata) invalid(r.metadata.topic_key && categories.includes(r.metadata.category) && origins.includes(r.metadata.origin_flag))
    if (!grouped.has(r.memory_id)) grouped.set(r.memory_id,[])
    grouped.get(r.memory_id).push(r)
  }
  for (const m of memories.values()) {
    invalid(m.project_id===null ? m.scope==='global' : m.scope==='project' && projects.has(m.project_id) && !tombstones.has(m.project_id),'记忆的范围或项目映射无效')
    invalid(categories.includes(m.category) && origins.includes(m.origin_flag) && m.topic_key && m.created_at && m.updated_at)
    const history = grouped.get(m.id)?.sort((a,b)=>a.rev_no-b.rev_no)
    invalid(history?.length===m.rev_count,'同步包缺少完整版本历史')
    for (const [i,r] of history.entries()) {
      invalid(r.rev_no===i+1,'版本号必须连续')
      for (const parent of [r.parent_rev_id,r.merge_parent_id,r.reverted_from]) if (parent) {
        const prev = revisions.get(parent)
        invalid(prev?.memory_id===m.id && prev.rev_no<r.rev_no,'历史版本缺少祖先或包含循环')
      }
      invalid(!r.merge_parent_id || (r.action==='merge' && r.parent_rev_id && r.parent_rev_id!==r.merge_parent_id))
      invalid(r.parent_rev_id!==m.current_rev_id && r.merge_parent_id!==m.current_rev_id,'当前版本并非分支末端')
    }
    const head = revisions.get(m.current_rev_id)
    invalid(head?.memory_id===m.id && ['title','content','status'].every(k=>m[k]===head[k]) &&
      (!head.metadata || metaFields.every(k=>m[k]===head.metadata[k])),'当前记忆与版本快照不匹配')
    const resolved = resolveRevisionProjects(history, m.current_rev_id, m.project_id, isId)
    invalid(resolved,'记忆版本项目链不一致')
    revProjects.set(m.id, resolved)
    validateReplacement(m,memories)
  }
  checkReplacements(memories)
  for (const c of conflicts.values()) {
    invalid(['open','dismissed','resolved'].includes(c.status) && ['high','medium'].includes(c.severity) && c.topic_key && c.reason && c.created_at)
    invalid(c.project_id===null || (projects.has(c.project_id) && !tombstones.has(c.project_id)))
    invalid(revisions.get(c.rev_a)?.memory_id===c.memory_a_id && revisions.get(c.rev_b)?.memory_id===c.memory_b_id &&
      c.rev_a!==c.rev_b && c.id===conflictKey(c.rev_a,c.rev_b),'冲突引用了无效版本')
    const memA = memories.get(c.memory_a_id), memB = memories.get(c.memory_b_id)
    const projA = revProjects.get(c.memory_a_id), projB = revProjects.get(c.memory_b_id)
    if (!(projA?.hasMove || projB?.hasMove)) {
      invalid(memA?.project_id===c.project_id && memB?.project_id===c.project_id)
    } else if (c.memory_a_id===c.memory_b_id) {
      invalid(memA.project_id===c.project_id || projA.map.get(c.rev_a)===c.project_id || projA.map.get(c.rev_b)===c.project_id)
    } else {
      invalid((memA.project_id===c.project_id && memB.project_id===c.project_id) ||
        (projA.map.get(c.rev_a)===c.project_id && projB.map.get(c.rev_b)===c.project_id))
    }
  }
  return {projects,tombstones,memories,grouped,revProjects,conflicts}
}

function validateReplacement(row,memories) {
  const target = row.superseded_by_id
  invalid(row.status==='superseded' ? target!==row.id && memories.get(target)?.project_id===row.project_id : !target,'替代链无效')
}

function checkReplacements(memories) {
  const visited = new Set()
  for (const row of memories.values()) {
    let cur = row
    const path = new Set()
    while (cur && !visited.has(cur.id)) {
      invalid(!path.has(cur.id),'记忆替代链包含循环')
      path.add(cur.id)
      cur = memories.get(cur.superseded_by_id)
    }
    for (const id of path) visited.add(id)
  }
}

// Old automatic IDs may be just hash(basename). Neither an overlapping
// device list nor an overlapping path list alone identifies a checkout.
function sameCheckout(a,b) {
  const left = arrayOfStrings(a.devices_json), right = arrayOfStrings(b.devices_json)
  if (left.length!==1 || right.length!==1 || !left[0] || left[0]!==right[0] || left[0].includes('[REDACTED]')) return false
  const paths = new Set(arrayOfStrings(a.root_paths_json).map(pathKey))
  return arrayOfStrings(b.root_paths_json).some(path=>path && !path.includes('[REDACTED]') && paths.has(pathKey(path)))
}
function sameIdentity(local,incoming) {
  const known = remoteKey(local.git_remote)
  const remote = remoteKey(incoming.git_remote)
  const manual = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(incoming.id)
  return known && remote ? known===remote : manual || sameCheckout(local,incoming)
}
function unionLists(a,b,extra=[]) {
  return lists.map((k,i)=>JSON.stringify([...new Set([...arrayOfStrings(a[k]),...arrayOfStrings(b[k]),...(extra[i]||[])].filter(Boolean))]))
}
function dedupePairs(pairs) {
  const seen = new Set(), out = []
  for (const pair of pairs) {
    if (!Array.isArray(pair) || pair.length!==2) continue
    const tag = JSON.stringify(pair)
    if (!seen.has(tag)) { seen.add(tag); out.push(pair) }
  }
  return out
}
function mergeProjectMeta(local,evidence,incoming) {
  const meta = evidence.meta ? {
    updated_at: evidence.meta.updated_at || UNEDITED_AT,
    name_at: evidence.meta.name_at || UNEDITED_AT,
    desc_at: evidence.meta.desc_at || UNEDITED_AT,
    prev_names: Array.isArray(evidence.meta.prev_names) ? evidence.meta.prev_names : [],
    prev_descs: Array.isArray(evidence.meta.prev_descs) ? evidence.meta.prev_descs : [],
  } : { updated_at: UNEDITED_AT, name_at: UNEDITED_AT, desc_at: UNEDITED_AT, prev_names: [], prev_descs: [] }
  const nameChanged = incoming.name !== local.name
  const descChanged = incoming.description !== local.description
  if (!nameChanged && !descChanged) return { name: local.name, description: local.description, changed: false, meta: evidence.meta }
  const incomingAt = incoming.updated_at || UNEDITED_AT
  const senderNameStale = descChanged && meta.prev_names.includes(incoming.name)
  const senderDescStale = nameChanged && meta.prev_descs.includes(incoming.description)
  let nextName = local.name, nextDesc = local.description
  if (nameChanged && !senderNameStale &&
      (incomingAt > meta.name_at || (incomingAt === meta.name_at && incomingAt > UNEDITED_AT && incoming.name > local.name))) {
    nextName = incoming.name
    meta.name_at = incomingAt
  }
  if (descChanged && !senderDescStale &&
      (incomingAt > meta.desc_at || (incomingAt === meta.desc_at && incomingAt > UNEDITED_AT && incoming.description > local.description))) {
    nextDesc = incoming.description
    meta.desc_at = incomingAt
  }
  if (nextName === local.name && nextDesc === local.description) {
    return { name: local.name, description: local.description, changed: false, meta: evidence.meta }
  }
  if (incomingAt > meta.updated_at) meta.updated_at = incomingAt
  return { name: nextName, description: nextDesc, changed: true, meta }
}
function reachesTombstone(tombstones, sourceId, targetId) {
  let cur = sourceId
  const seen = new Set()
  while (tombstones.has(cur) && !seen.has(cur)) {
    seen.add(cur)
    cur = tombstones.get(cur)
    if (cur===targetId) return true
  }
  return false
}
function mapProjects(db,projects,tombstones,source,memories,grouped,changed) {
  const ids = new Map(), byRemote = new Map(), imports = new Map()
  const localMerges = loadProjectMerges(db)
  const cycleWinners = new Set()
  const deferredDeletes = []
  let localMoved = 0
  const remember = row => {
    const remote = remoteKey(row.git_remote)
    if (remote && row.id!=='inbox') byRemote.set(remote,byRemote.has(remote) ? null : row.id)
  }
  for (const row of db.prepare('SELECT id,git_remote FROM projects WHERE git_remote IS NOT NULL').iterate()) remember(row)
  for (const row of db.prepare("SELECT key,value_json FROM sync_settings WHERE key LIKE 'project-local:%'").iterate()) {
    for (const ref of JSON.parse(row.value_json).imports || []) imports.set(ref,row.key.slice('project-local:'.length))
  }
  const find = db.prepare('SELECT * FROM projects WHERE id=?')
  const refOf = p => hash(JSON.stringify([source,p.id,p.created_at]))
  for (const p of projects.values()) {
    if (tombstones.has(p.id) || !localMerges.has(p.id)) continue
    const seen = new Map()
    const order = []
    let cur = p.id
    while (cur && !seen.has(cur)) {
      seen.set(cur, order.length)
      order.push(cur)
      cur = localMerges.has(cur) ? localMerges.get(cur).target_id : tombstones.get(cur)
    }
    if (!cur || !seen.has(cur)) continue
    const cycle = order.slice(seen.get(cur))
    if (!cycle.length) continue
    let verified = true
    for (const cid of cycle) {
      const incoming = projects.get(cid)
      if (!incoming) { verified = false; break }
      const prior = imports.get(refOf(incoming))
      const existing = localMerges.get(cid) || find.get(cid)
      if (existing && cid!=='inbox' && !prior && !sameIdentity(existing,incoming)) { verified = false; break }
    }
    if (!verified) continue
    const winner = [...cycle].sort()[0]
    cycleWinners.add(winner)
    if (!find.get(winner) && localMerges.has(winner)) {
      const snap = localMerges.get(winner)
      const incoming = projects.get(winner)
      const mergedLists = unionLists(snap, incoming)
      const restored = pick({
        ...incoming,
        root_paths_json: mergedLists[0], aliases_json: mergedLists[1], devices_json: mergedLists[2],
        git_remote: incoming.git_remote || snap.git_remote,
        status: 'active',
      }, projectFields)
      if (db.prepare('SELECT 1 FROM projects WHERE slug=?').get(restored.slug)) restored.slug += '-'+hash(restored.id).slice(0,12)
      insert(db,'projects',projectFields,restored)
      remember(restored)
      deleteProjectMerge(db,winner)
      localMerges.delete(winner)
      saveLocal(db,winner,{
        observed:[],aliases:[],
        meta:{ updated_at: restored.updated_at, name_at: restored.updated_at, desc_at: restored.updated_at, prev_names: [], prev_descs: [] },
      })
    }
  }
  const mergedRefs = new Map()
  for (const [id,entry] of localMerges) for (const ref of entry.imports || []) mergedRefs.set(ref,id)
  for (const p of projects.values()) {
    if (tombstones.has(p.id)) continue
    const remote = remoteKey(p.git_remote)
    const ref = refOf(p)
    const prior = cycleWinners.has(p.id) && find.get(p.id) ? p.id : imports.get(ref)
    const lookupId = prior || p.id
    let local = find.get(lookupId)
    let redirectedFromMerge = false
    if (!local && localMerges.has(lookupId)) {
      const tombstone = localMerges.get(lookupId)
      if (p.id!=='inbox' && !prior) {
        invalid(sameIdentity(tombstone,p),'同步包中的项目 ID 存在歧义，请先核对设备、路径和 Git 远端')
      }
      const resolved = resolveMergeTarget(localMerges,lookupId)
      if (resolved) { local = find.get(resolved); redirectedFromMerge = Boolean(local) }
    } else if (local && p.id!=='inbox' && !prior) {
      invalid(sameIdentity(local,p),'同步包中的项目 ID 存在歧义，请先核对设备、路径和 Git 远端')
    }
    if (!local && remote && byRemote.has(remote)) {
      invalid(byRemote.get(remote),'同一 Git 远端对应多个项目，请先手动确认归属')
      const matched = find.get(byRemote.get(remote))
      if (!reachesTombstone(tombstones,matched.id,p.id) || !sameIdentity(matched,projects.get(matched.id) || p)) {
        local = matched
      }
    }
    // Freeze local evidence before unioning the portable lists. Imported
    // paths and aliases are for display, never new local mapping rules.
    const evidence = local ? projectLocal(db,local) : {observed:[],aliases:[]}
    if (!local) {
      if (db.prepare('SELECT 1 FROM projects WHERE slug=?').get(p.slug)) p.slug += '-'+hash(p.id).slice(0,12)
      insert(db,'projects',projectFields,p)
      if (remote && byRemote.get(remote) && reachesTombstone(tombstones,byRemote.get(remote),p.id)) byRemote.set(remote,p.id)
      else remember(p)
      if (p.id!=='inbox') {
        evidence.meta = { updated_at: p.updated_at || UNEDITED_AT, name_at: p.updated_at || UNEDITED_AT, desc_at: p.updated_at || UNEDITED_AT, prev_names: [], prev_descs: [] }
      }
    } else {
      const values = unionLists(local,p,redirectedFromMerge ? [[],[p.name],[]] : [])
      const listsChanged = lists.some((k,i)=>local[k]!==values[i])
      const metaResult = local.id!=='inbox' && !redirectedFromMerge
        ? mergeProjectMeta(local,evidence,p)
        : { name: local.name, description: local.description, changed: false, meta: evidence.meta }
      if (metaResult.meta) evidence.meta = metaResult.meta
      if (listsChanged || metaResult.changed) {
        const updatedAt = metaResult.changed && metaResult.meta.updated_at > local.updated_at ? metaResult.meta.updated_at : local.updated_at
        db.prepare('UPDATE projects SET name=?,description=?,root_paths_json=?,aliases_json=?,devices_json=?,updated_at=? WHERE id=?')
          .run(metaResult.name,metaResult.description,...values,updatedAt,local.id)
      }
    }
    const id = local?.id ?? p.id
    if (p.id!=='inbox' && !prior) (evidence.imports ??= []).push(ref)
    saveLocal(db,id,evidence)
    ids.set(p.id,id)
  }
  for (const p of projects.values()) {
    if (!tombstones.has(p.id)) continue
    const ref = refOf(p)
    const prior = imports.get(ref)
    if (cycleWinners.has(p.id)) {
      const winnerRow = find.get(p.id)
      invalid(winnerRow,'项目合并记录无效')
      if (!prior) invalid(sameIdentity(winnerRow,p),'同步包中的项目 ID 存在歧义，请先核对设备、路径和 Git 远端')
      const evidence = projectLocal(db,winnerRow)
      const values = unionLists(winnerRow,p)
      if (lists.some((k,i)=>winnerRow[k]!==values[i])) {
        db.prepare('UPDATE projects SET root_paths_json=?,aliases_json=?,devices_json=? WHERE id=?').run(...values,winnerRow.id)
      }
      if (!prior) (evidence.imports ??= []).push(ref)
      saveLocal(db,winnerRow.id,evidence)
      ids.set(p.id,winnerRow.id)
      continue
    }
    let activeTarget = tombstones.get(p.id)
    while (tombstones.has(activeTarget)) activeTarget = tombstones.get(activeTarget)
    const targetId = ids.get(activeTarget)
    invalid(targetId && targetId!=='inbox','项目合并目标无效')
    const knownMergeId = localMerges.has(p.id) ? p.id : mergedRefs.get(ref)
    if (knownMergeId) {
      const existingTargetId = resolveMergeTarget(localMerges,knownMergeId)
      const chosenTargetId = existingTargetId && find.get(existingTargetId) ? existingTargetId : targetId
      const chosenRow = find.get(chosenTargetId)
      if (chosenRow) {
        const evidence = projectLocal(db,chosenRow)
        const values = unionLists(chosenRow,p)
        if (lists.some((k,i)=>chosenRow[k]!==values[i])) {
          db.prepare('UPDATE projects SET root_paths_json=?,aliases_json=?,devices_json=? WHERE id=?').run(...values,chosenTargetId)
        }
        if (!prior) (evidence.imports ??= []).push(ref)
        saveLocal(db,chosenTargetId,evidence)
      }
      if (!localMerges.has(p.id)) {
        const entry = { ...pick(p,projectFields),status:MERGE_PREFIX+chosenTargetId,target_id:chosenTargetId }
        saveProjectMerge(db,p.id,entry)
        localMerges.set(p.id,entry)
      }
      ids.set(p.id,chosenTargetId)
      continue
    }
    let localS = find.get(prior || p.id)
    if (!localS && !prior) {
      const remote = remoteKey(p.git_remote)
      if (remote && byRemote.has(remote)) {
        invalid(byRemote.get(remote),'同一 Git 远端对应多个项目，请先手动确认归属')
        localS = find.get(byRemote.get(remote))
      }
    }
    if (localS && localS.id!==targetId) {
      invalid(localS.id!=='inbox','不能合并收件箱')
      if (!prior) invalid(sameIdentity(localS,p),'同步包中的项目 ID 存在歧义，请先核对设备、路径和 Git 远端')
      const targetRow = find.get(targetId)
      const targetEvidence = projectLocal(db,targetRow)
      const sourceEvidence = projectLocal(db,localS)
      targetEvidence.observed = dedupePairs([...targetEvidence.observed,...sourceEvidence.observed])
      targetEvidence.imports = [...new Set([...(targetEvidence.imports || []),...(sourceEvidence.imports || [])])]
      targetEvidence.aliases = [...new Set([...targetEvidence.aliases,...sourceEvidence.aliases])]
      if (!prior) (targetEvidence.imports ??= []).push(ref)
      saveLocal(db,targetId,targetEvidence)
      db.prepare('DELETE FROM sync_settings WHERE key=?').run('project-local:'+localS.id)
      const mergedFromLocal = unionLists(targetRow,localS,[[],[localS.name],[]])
      const mergedAll = unionLists({ root_paths_json: mergedFromLocal[0], aliases_json: mergedFromLocal[1], devices_json: mergedFromLocal[2] }, p)
      const nextRemote = targetRow.git_remote || localS.git_remote || p.git_remote
      db.prepare('UPDATE projects SET root_paths_json=?,aliases_json=?,devices_json=?,git_remote=? WHERE id=?')
        .run(...mergedAll,nextRemote,targetId)
      for (const table of ['sessions','memory_conflicts','project_path_rules']) {
        db.prepare(`UPDATE ${table} SET project_id=? WHERE project_id=?`).run(targetId,localS.id)
      }
      const sourceMemories = db.prepare('SELECT * FROM memories WHERE project_id=? ORDER BY id').all(localS.id)
      for (const row of sourceMemories) {
        const incoming = memories.get(row.id)
        const canDefer = incoming && ids.get(incoming.project_id)===targetId &&
          grouped.get(row.id).some(rev => rev.id===row.current_rev_id)
        if (canDefer) continue
        moveMemoryProject(db,row,targetId,{author_agent:'sync'},`项目「${localS.name}」已合并`)
        changed.add(row.id)
        localMoved++
      }
      const mergeLists = unionLists(localS,p)
      const mergeEntry = {
        id:localS.id,name:localS.name,slug:localS.slug,description:localS.description,
        root_paths_json:mergeLists[0],git_remote:localS.git_remote || p.git_remote,
        aliases_json:mergeLists[1],devices_json:mergeLists[2],
        status:MERGE_PREFIX+targetId,target_id:targetId,created_at:localS.created_at,updated_at:p.updated_at,
        imports:sourceEvidence.imports || [],
      }
      saveProjectMerge(db,localS.id,mergeEntry)
      localMerges.set(localS.id,mergeEntry)
      for (const sref of mergeEntry.imports) mergedRefs.set(sref,localS.id)
      if (localS.id!==p.id) {
        const remoteEntry = { ...pick(p,projectFields),status:MERGE_PREFIX+targetId,target_id:targetId }
        saveProjectMerge(db,p.id,remoteEntry)
        localMerges.set(p.id,remoteEntry)
      }
      deferredDeletes.push([localS.id,targetId])
      const localRemote = remoteKey(localS.git_remote)
      if (localRemote && byRemote.get(localRemote)===localS.id) byRemote.set(localRemote,targetId)
      const targetRemote = remoteKey(nextRemote)
      if (targetRemote && !byRemote.has(targetRemote)) byRemote.set(targetRemote,targetId)
      ids.set(p.id,targetId)
      continue
    }
    const entry = { ...pick(p,projectFields),status:MERGE_PREFIX+targetId,target_id:targetId }
    saveProjectMerge(db,p.id,entry)
    localMerges.set(p.id,entry)
    ids.set(p.id,targetId)
  }
  const mapProject = id => {
    if (id===null) return null
    if (ids.has(id)) return ids.get(id)
    return resolveMergeTarget(localMerges,id) || id
  }
  return { ids, deferredDeletes, localMerges, mapProject, localMoved }
}
function advanceHead(db,local,incoming,history,memories,revProject,mapProject) {
  // Validation orders both parents before their children. Keep reachability
  // separate from tips so a second child of the same parent is also visited.
  const reachable = new Set([local.current_rev_id])
  const tips = new Map()
  for (const rev of history) {
    if (!reachable.has(rev.parent_rev_id) && !reachable.has(rev.merge_parent_id)) continue
    reachable.add(rev.id)
    tips.delete(rev.parent_rev_id)
    tips.delete(rev.merge_parent_id)
    tips.set(rev.id,rev)
  }
  if (reachable.has(incoming.current_rev_id)) {
    updateHead(db,{...incoming,rev_count:local.rev_count})
    return { projectId: incoming.project_id, rawProjectId: revProject.hasMove ? revProject.map.get(incoming.current_rev_id) : null }
  } else if (tips.size===0) {
    updateHead(db,local)
    return { projectId: local.project_id, rawProjectId: null }
  } else if (tips.size===1) {
    const [tip] = tips.values()
    const next = snapshot(local,tip)
    const rawTarget = revProject.hasMove ? revProject.map.get(tip.id) : local.project_id
    next.project_id = revProject.hasMove ? mapProject(rawTarget) : local.project_id
    validateReplacement(next,memories)
    updateHead(db,next)
    return { projectId: next.project_id, rawProjectId: revProject.hasMove ? rawTarget : null }
  } else {
    // The previous head is now an ancestor. Retain its decision as a new
    // tip until the user resolves the competing descendants.
    append(db,local,'sync_import',{author_agent:'sync'},'多个分支延续本机版本，保留本机结论待裁决')
    return { projectId: local.project_id, rawProjectId: null }
  }
}
function sameRevision(a,b) {
  // rev_no is the local append order, never the identity of a branch.
  return revKeys.every(k=>k==='rev_no' || a[k]===b[k]) &&
    ((!a.metadata && !b.metadata) || (a.metadata && b.metadata && metaFields.every(k=>a.metadata[k]===b.metadata[k])))
}
function merge(db,bundle) {
  const {projects,tombstones,memories,grouped,revProjects,conflicts} = validate(bundle)
  const before = new Set(db.prepare("SELECT id FROM memory_conflicts WHERE status='open'").all().map(c=>c.id))
  const changed = new Set(), existing = new Map()
  const { ids, deferredDeletes, localMerges, mapProject, localMoved } = mapProjects(db,projects,tombstones,redact(bundle.device_name),memories,grouped,changed)
  const recordAliasMerge = (rawTarget, targetId) => {
    if (!rawTarget || rawTarget===targetId || rawTarget==='inbox' || targetId==='inbox') return
    if (localMerges.has(rawTarget) || !projects.has(rawTarget)) return
    const sourceProject = projects.get(rawTarget)
    const entry = { ...pick(sourceProject, projectFields), status: MERGE_PREFIX + targetId, target_id: targetId }
    saveProjectMerge(db, rawTarget, entry)
    localMerges.set(rawTarget, entry)
  }
  const result = {added:0,updated:0,skipped:0,conflicts:0}
  // Install all new memory IDs before wiring replacement pointers (immediate FKs).
  for (const m of memories.values()) {
    if (m.project_id!==null) m.project_id = ids.get(m.project_id)
    const row = db.prepare('SELECT * FROM memories WHERE id=?').get(m.id)
    if (row) {
      const incomingProj = revProjects.get(m.id)
      const localHistory = db.prepare(`${revisionQuery} WHERE r.memory_id=? ORDER BY r.rev_no`).all(row.id).map(expandRevision)
      const localProj = resolveRevisionProjects(localHistory, row.current_rev_id, row.project_id)
      invalid(localProj,'记忆版本项目链不一致')
      const history = grouped.get(m.id)
      if (incomingProj.map.has(row.current_rev_id)) {
        invalid(mapProject(incomingProj.map.get(row.current_rev_id))===mapProject(row.project_id),'记忆 ID 对应不同项目，请先核对项目映射')
        for (const rev of history) if (localProj.map.has(rev.id)) {
          invalid(mapProject(incomingProj.map.get(rev.id))===mapProject(localProj.map.get(rev.id)),'记忆 ID 对应不同项目，请先核对项目映射')
        }
      } else {
        const shared = history.filter(rev => localProj.map.has(rev.id))
        if (shared.length) {
          for (const rev of shared) {
            invalid(mapProject(incomingProj.map.get(rev.id))===mapProject(localProj.map.get(rev.id)),'记忆 ID 对应不同项目，请先核对项目映射')
          }
        } else {
          invalid(row.project_id===m.project_id,'记忆 ID 对应不同项目，请先核对项目映射')
        }
      }
      existing.set(m.id,row)
    } else insert(db,'memories',memoryFields,{...m,superseded_by_id:null})
  }
  const find = db.prepare(`${revisionQuery} WHERE r.id=?`)
  for (const m of memories.values()) {
    const row = existing.get(m.id), history = grouped.get(m.id)
    const revProject = revProjects.get(m.id)
    let count = row?.rev_count ?? 0
    for (const rev of history) {
      const known = find.get(rev.id)
      if (known) invalid(sameRevision(expandRevision(known),rev),'同一版本 ID 的不可变内容不同')
      else storeRevision(db,{...rev,rev_no:++count})
    }
    if (!row) {
      result.added++
      updateHead(db,m)
      if (revProject.hasMove) {
        const rawTarget = revProject.map.get(m.current_rev_id)
        if (rawTarget && rawTarget!==m.project_id) {
          moveMemoryProject(db,{...m,project_id:rawTarget},m.project_id,{author_agent:'sync'},'对齐项目映射')
          recordAliasMerge(rawTarget, m.project_id)
        }
      }
    } else if (count===row.rev_count) { result.skipped++; continue }
    else {
      const { projectId, rawProjectId } = advanceHead(db,{...row,rev_count:count},m,history,memories,revProject,mapProject)
      if (projectId!==row.project_id) db.prepare('UPDATE memories SET project_id=? WHERE id=?').run(projectId,row.id)
      if (rawProjectId && rawProjectId!==projectId) {
        const current = db.prepare('SELECT * FROM memories WHERE id=?').get(row.id)
        moveMemoryProject(db,{...current,project_id:rawProjectId},projectId,{author_agent:'sync'},'对齐项目映射')
        recordAliasMerge(rawProjectId, projectId)
      }
      result.updated++
    }
    changed.add(m.id)
  }
  let extraMoved = localMoved
  for (const [sourceId, targetId] of deferredDeletes) {
    for (const rem of db.prepare('SELECT * FROM memories WHERE project_id=? ORDER BY id').all(sourceId)) {
      moveMemoryProject(db,rem,targetId,{author_agent:'sync'},'项目已合并')
      changed.add(rem.id)
      extraMoved++
    }
    db.prepare('UPDATE memory_conflicts SET project_id=? WHERE project_id=?').run(targetId,sourceId)
    db.prepare('DELETE FROM projects WHERE id=?').run(sourceId)
  }
  result.updated += extraMoved
  for (const c of conflicts.values()) {
    if (c.project_id!==null) c.project_id = ids.get(c.project_id)
    const old = db.prepare('SELECT status FROM memory_conflicts WHERE id=?').get(c.id)
    if (!old) {
      addConflict(db,c)
      changed.add(c.memory_a_id); changed.add(c.memory_b_id)
    } else if (old.status==='open' && c.status!=='open') {
      db.prepare('UPDATE memory_conflicts SET status=?,resolution=?,resolved_at=? WHERE id=?').run(c.status,c.resolution,c.resolved_at,c.id)
    }
  }
  if (changed.size) {
    const pointers = db.prepare('SELECT id,project_id,superseded_by_id FROM memories WHERE superseded_by_id IS NOT NULL').all()
    const byId = new Map(db.prepare('SELECT id,project_id FROM memories').all().map(row=>[row.id,row]))
    for (const row of pointers) invalid(byId.get(row.superseded_by_id)?.project_id===row.project_id,'替代链无效')
    checkReplacements(new Map(pointers.map(row=>[row.id,row])))
  }
  detect(db,changed)
  for (const c of db.prepare("SELECT id FROM memory_conflicts WHERE status='open'").iterate()) if (!before.has(c.id)) result.conflicts++
  return result
}

export function importBundle(db,bundle,{preview=true}={}) {
  invalid(typeof preview==='boolean')
  return transaction(db,()=>{
    db.exec('SAVEPOINT bundle_import')
    try {
      const result = merge(db,bundle)
      if (preview) db.exec('ROLLBACK TO bundle_import')
      else log(db,'import',{...bundle,device_name:redact(bundle.device_name)},result)
      return result
    } catch (error) {
      db.exec('ROLLBACK TO bundle_import')
      throw error
    } finally {
      db.exec('RELEASE bundle_import')
    }
  })
}
