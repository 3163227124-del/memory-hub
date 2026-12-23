import { transaction } from './db.js'
import { hash, check } from './util.js'
import { memoryFields, revisionFields, metaFields, conflictFields } from './history/store.mjs'
import { exact, MAX_PACKET, fail } from './peer-transport.mjs'

const projectFields = ['id','name','slug','description','root_paths_json','git_remote','aliases_json','devices_json','status','created_at','updated_at']
const revFields = [...revisionFields, 'metadata','merge_parent_id','reverted_from']
const confFields = [...conflictFields,'rev_a','rev_b']
const envelope = ['format','version','device_name','snapshot_at','projects','memories','memory_revisions','memory_conflicts']
export const LOCAL_LIMIT = 16 * 1024 * 1024
const MAX_ROWS = 50000
export const digestValue = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)

// Validate the shape at the transport boundary. Bundle v1's importer performs
// all semantic validation (ancestry, project mapping, conflicts, redaction).
// Unknown fields, raw conversation records, and file payloads are rejected.
export function validateBundle(bundle) {
  exact(bundle, envelope)
  check(bundle.format==='memory-hub' && bundle.version===1 && typeof bundle.device_name==='string' &&
    bundle.device_name.length<=128 && typeof bundle.snapshot_at==='string' && bundle.snapshot_at.length<=64, '同步包格式无效')
  const scalar = value => value===null || typeof value==='string' || Number.isSafeInteger(value)
  function row(value, fields) {
    exact(value,fields)
    check(Object.values(value).every(scalar), '同步包字段无效')
  }
  for (const [key, fields] of [['projects',projectFields],['memories',memoryFields],['memory_conflicts',confFields]]) {
    check(Array.isArray(bundle[key]) && bundle[key].length<=MAX_ROWS,'同步包条目过多')
    for (const item of bundle[key]) row(item, fields)
  }
  check(Array.isArray(bundle.memory_revisions) && bundle.memory_revisions.length<=MAX_ROWS,'同步包版本过多')
  for (const rev of bundle.memory_revisions) {
    exact(rev,revFields)
    const {metadata,...rest} = rev
    check(Object.values(rest).every(scalar),'同步包版本字段无效')
    if (metadata!==null) row(metadata,metaFields)
  }
}

function index(bundle) {
  const histories = new Map()
  for (const rev of bundle.memory_revisions) {
    if (!histories.has(rev.memory_id)) histories.set(rev.memory_id, [])
    histories.get(rev.memory_id).push(rev)
  }
  return {
    projects:new Map(bundle.projects.map(row=>[row.id,hash(JSON.stringify({...row,updated_at:null}))])),
    memories:new Map(bundle.memories.map(row=>[row.id,hash(JSON.stringify([row,histories.get(row.id)]))])),
    conflicts:new Map(bundle.memory_conflicts.map(row=>[row.id,hash(JSON.stringify(row))])),
  }
}

const canonicalData = bundle => JSON.stringify({
  projects: bundle.projects.map(row => ({
    ...row,
    updated_at: null,
    ...(row.id === 'inbox' ? { created_at: null } : {}),
  })),
  memories: bundle.memories,
  memory_revisions: bundle.memory_revisions,
  memory_conflicts: bundle.memory_conflicts,
})

const estimate = (table, fields) => `SELECT count(*) AS n,coalesce(sum(${fields.map(k=>`coalesce(length(CAST(${k} AS BLOB)),0)`).join('+')}),0) AS bytes FROM ${table}`
export function snapshots(db, service) {
  let cache, stamp
  function get() {
    const current = () => `${db.prepare('PRAGMA data_version').get().data_version}:${db.prepare('SELECT total_changes() AS n').get().n}`
    if (cache && stamp===current()) return cache
    // Guard allocation before export and enforce an exact serialized limit too.
    let bytes=0, rows=0
    for (const query of [estimate('projects',projectFields),estimate('memories',memoryFields),estimate('memory_revisions',revisionFields),
      estimate('revision_details',['metadata','merge_parent_id','reverted_from']),estimate('memory_conflicts',conflictFields),estimate('conflict_revisions',['rev_a','rev_b'])]) {
      const result=db.prepare(query).get()
      bytes+=result.bytes; rows+=result.n
    }
    check(bytes<=LOCAL_LIMIT && rows<=MAX_ROWS,'本机记忆版本超过局域网同步处理上限',413)
    // The ordinary service records each export in sync_snapshots. Background
    // summary calculation is read-only from the user's perspective, with no
    // durable export log entries even after an unrelated database write.
    const bundle=transaction(db,()=>{
      db.exec('SAVEPOINT peer_summary')
      try { return service.exportBundle() }
      finally { db.exec('ROLLBACK TO peer_summary; RELEASE peer_summary') }
    })
    validateBundle(bundle)
    const serialized=JSON.stringify(bundle)
    check(Buffer.byteLength(serialized)<=LOCAL_LIMIT,'本机记忆版本超过局域网同步处理上限',413)
    // stateKey ignores per-DB synthetic inbox timestamps and device_name so two
    // idle peers initialized separately agree immediately without writing snapshots.
    cache={bundle,digest:hash(serialized),stateKey:hash(canonicalData(bundle)),index:index(bundle)}
    stamp=current()
    return cache
  }
  return {get}
}

export function packet(snapshot, baseline, { maxBytes = MAX_PACKET } = {}) {
  const {bundle,digest,index:next} = snapshot
  let selected=bundle
  if (baseline) {
    const previous=baseline.index
    const changed = key => new Set([...next[key]].filter(([id,value])=>previous[key].get(id)!==value).map(([id])=>id))
    const projects=changed('projects'), memories=changed('memories'), conflicts=changed('conflicts')
    // Each changed memory travels with its complete DAG because v1 requires
    // continuous numbering and all ancestors. Add reference closure so the
    // very same v1 importer can validate a subset without synthetic revisions.
    const byId=new Map(bundle.memories.map(row=>[row.id,row]))
    for (const c of bundle.memory_conflicts) if (conflicts.has(c.id)) {
      memories.add(c.memory_a_id); memories.add(c.memory_b_id)
    }
    for (const id of memories) {
      const row=byId.get(id)
      if (!row) continue
      if (row.superseded_by_id) memories.add(row.superseded_by_id)
      if (row.project_id) projects.add(row.project_id)
    }
    // A merge record refers to its surviving project even if no memory changed.
    for (const row of bundle.projects) {
      if (projects.has(row.id) && row.status.startsWith('merged:')) projects.add(row.status.slice(7))
    }
    selected={...bundle,projects:bundle.projects.filter(row=>projects.has(row.id)),memories:bundle.memories.filter(row=>memories.has(row.id)),
      memory_revisions:bundle.memory_revisions.filter(row=>memories.has(row.memory_id)),memory_conflicts:bundle.memory_conflicts.filter(row=>conflicts.has(row.id))}
  }
  const value={base:baseline?.digest ?? null,digest,bundle:selected}
  if (Buffer.byteLength(JSON.stringify(value))>maxBytes) fail(413)
  return value
}
export const baselineOf = ({digest,index}) => ({digest,index})

export function applyPacket(service, value, expected) {
  exact(value,['base','digest','bundle'])
  check((value.base===null || digestValue(value.base)) && digestValue(value.digest),'同步摘要格式无效')
  if (value.digest===expected) return expected
  check(value.base===null || value.base===expected,'同步增量基线已失效',409)
  validateBundle(value.bundle)
  if (value.base===null) check(hash(JSON.stringify(value.bundle))===value.digest,'同步摘要不匹配')
  try { service.importBundle(value.bundle,{preview:false}) }
  catch { fail(422) }
  return value.digest
}
