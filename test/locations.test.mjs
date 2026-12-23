import test from 'node:test'
import assert from 'node:assert/strict'
import { openDb } from '../server/db.js'
import { createVersioning } from '../server/versioning.mjs'
import { registerLocations } from '../server/locations.mjs'

function setup(t) {
  const db=openDb(':memory:')
  t.after(()=>db.close())
  const v=createVersioning(db), routes={}, calls=[], stats=[]
  const system={supported:true,drives:()=>new Set(['C:\\']),
    stat(path) {
      stats.push(path)
      const file=path.endsWith('.jsonl')
      return {isSymbolicLink:()=>false,isFile:()=>file,isDirectory:()=>!file}
    },launch:args=>calls.push(args)}
  registerLocations({db,v,system,get:(path,fn)=>routes[path]=fn,post:(path,fn)=>routes[path]=fn})
  db.exec(`INSERT INTO sessions(id,source,external_id,project_id,title,cwd,message_count,content_hash,raw_path)
    VALUES('codex:s','codex','s','inbox','private title','C:/工作 区',1,'h','C:/工作 区/a.jsonl');
    INSERT INTO messages(id,session_id,seq,role,content,token_estimate) VALUES('m','codex:s',1,'user','private text',1)`)
  return {db,v,calls,stats,system,
    batch:(items,category='task',extra)=>routes['/memory-categories']({body:{items,category,...extra}}),
    list:(type='session',id='codex:s',extra)=>routes['/locations']({query:{type,id,...extra}}),
    open:({index,token},extra)=>routes['/locations/open']({body:{type:'session',id:'codex:s',index,token,...extra}}),
    path:value=>db.prepare('UPDATE sessions SET raw_path=?,cwd=NULL').run(value)}
}
const item=({id,current_rev_id})=>({id,expected_rev_id:current_rev_id})
const create=(v,title='a')=>v.create({title,content:'text',source_message_id:'m',status:title==='a'?'candidate':'active'})

test('batch appends one edit per head, preserves provenance, old versions and review state',t=>{
  const {v,batch}=setup(t)
  const rows=[create(v),create(v,'b')], before=rows.map(r=>v.revisions(r.id)[0])
  assert.deepEqual(batch(rows.map(item)),{updated:2})
  rows.forEach((r,i)=>{
    const [next,first]=v.revisions(r.id)
    assert.deepEqual(first,before[i])
    assert.equal(next.action,'edit')
    assert.equal(next.parent_rev_id,first.id)
    assert.equal(next.status,r.status)
    assert.deepEqual(next.metadata,{...first.metadata,category:'task'})
    assert.equal(v.source(r.id).message.id,'m')
    assert.equal(v.action(r.id,'revert',{rev_id:first.id}).category,r.category)
  })
})

test('invalid shape, repeated, stale, missing and forgotten items cannot partially write',t=>{
  const {v,batch,db}=setup(t)
  const a=item(create(v)), b=item(create(v,'b'))
  for (const items of [null,[],{},[a,a],[null],[a,{id:b.id}],[{...a,id:' '+a.id}],[{...a,id:3}],
    [{...a,expected_rev_id:null}],[{...a,category:'task'}]]) assert.throws(()=>batch(items),{statusCode:400})
  assert.throws(()=>batch([a],'invalid'),{statusCode:400})
  assert.throws(()=>batch([a],'task',{extra:1}),{statusCode:400})
  assert.throws(()=>batch([a,{...b,id:'missing'}]),{statusCode:404})
  const changed=v.edit(b.id,{title:'changed elsewhere'})
  assert.throws(()=>batch([a,b]),{statusCode:409})
  assert.equal(v.revisions(b.id)[0].id,changed.current_rev_id)
  assert.throws(()=>batch([a,item(v.action(b.id,'forget'))]),{statusCode:409})
  assert.equal(v.revisions(a.id).length,1)
  assert.equal(db.prepare('SELECT current_rev_id FROM memories WHERE id=?').get(a.id).current_rev_id,a.expected_rev_id)
  assert.equal(db.isTransaction,false)
})

test('competing submissions against the same heads have a single winner',async t=>{
  const {v,batch}=setup(t)
  const rows=[create(v),create(v,'b')].map(item)
  const results=await Promise.allSettled(['task','failure'].map(async category=>batch(rows,category)))
  assert.deepEqual(results.map(r=>r.status),['fulfilled','rejected'])
  assert.equal(results[1].reason.statusCode,409)
  for (const r of rows) assert.equal(v.revisions(r.id).length,2)
})

test('real metadata across all three entity types, explicit launch only, fixed slots and separate arguments',async t=>{
  const {db,v,list,open,calls}=setup(t)
  const root='C:/'+('中文路径/'.repeat(65))+'project'
  db.prepare('UPDATE projects SET root_paths_json=?').run(JSON.stringify([root]))
  const memory=create(v)
  const data=await list('memory',memory.id)
  assert.equal(data.source,'codex')
  assert.doesNotMatch(JSON.stringify(data),/private/)
  assert.deepEqual(data.entries.map(e=>e.path),['C:/工作 区/a.jsonl','C:/工作 区',root])
  const [file,cwd]= (await list()).entries
  const [project]=(await list('project','inbox')).entries
  assert.equal(project.index,2)
  assert.equal(project.available,true)
  assert.deepEqual(calls,[])
  assert.deepEqual(await open(file),{requested:true})
  await open(cwd)
  assert.deepEqual(calls,[['/select,','C:\\工作 区\\a.jsonl'],['C:\\工作 区']])
})

test('reject extra paths, malformed slots, unknown entities and stale target even after a successful check',async t=>{
  const {list,open,path,calls}=setup(t)
  await assert.rejects(list('session','missing'),{statusCode:404})
  await assert.rejects(list('session','codex:s',{path:'C:/'}),{statusCode:400})
  const [file]=(await list()).entries
  for (const extra of [{path:'C:/'},{command:'x'},{index:-1},{index:'0'},{index:1},{index:345},{type:'other'}]) await assert.rejects(open(file,extra))
  path('C:/replacement.jsonl')
  await assert.rejects(open(file),{statusCode:409})
  assert.deepEqual(calls,[])
})

test('block network, namespaces, protocols, credentials and executable targets before filesystem access',async t=>{
  const {list,open,path,stats,calls}=setup(t)
  for (const value of ['//server/share/x.jsonl','\\\\?\\C:\\x.jsonl','\\\\.\\disk','Z:/mapped.jsonl',
    'https://u:private@host/x.jsonl','file:///C:/x.jsonl','C:/token=private/a.jsonl','C:/[REDACTED]/a.jsonl',
    'C:/../x.jsonl','C:/a:stream.jsonl','C:/NUL.txt','C:/bad./x.jsonl','C:/x.LnK','C:/x.exe','C:/a.bat.jsonl',
    'C:/a,cmd.jsonl','C:/%TEMP%/a.jsonl','C:/a & calc.jsonl','C:/a.url','C:/x.ps1','C:/a\n.jsonl']) {
    path(value)
    const [entry]=(await list()).entries
    assert.equal(entry.available,false,value)
    assert.doesNotMatch(JSON.stringify(entry),/private|REDACTED/)
    await assert.rejects(open(entry))
  }
  assert.deepEqual(stats,[])
  assert.deepEqual(calls,[])
})

test('recheck every ancestor, missing paths remain copyable, failures never echo system diagnostics',async t=>{
  const {system,list,open,calls,path}=setup(t)
  path('C:/dir/file.jsonl')
  const [file]=(await list()).entries
  const stat=system.stat
  system.stat=p=>({...stat(p),isSymbolicLink:()=>p.endsWith('dir')})
  await assert.rejects(open(file),/链接/)
  system.stat=()=>{throw Object.assign(new Error('private'),{code:'ENOENT'})}
  const [missing]=(await list()).entries
  assert.equal(missing.path,file.path)
  assert.match(missing.status,/本机未找到/)
  await assert.rejects(open(file),/未找到/)
  assert.deepEqual(calls,[])
  system.stat=stat
  system.launch=()=>{throw new Error('private')}
  await assert.rejects(open(file),e=>e.statusCode===502 && !e.message.includes('private'))
  system.drives=()=>{throw new Error('private')}
  await assert.rejects(open(file),/无法检查/)
})

test('manual, excerpt only, missing session, other device and unsupported system do not probe files',async t=>{
  const {db,v,list,system,stats}=setup(t)
  const manual=v.create({title:'manual',content:'text'})
  assert.match((await list('memory',manual.id)).notice,/手动创建/)
  const memory=create(v)
  db.exec("UPDATE sessions SET device_name='foreign-device'")
  assert.match((await list()).entries[0].status,/其他设备/)
  db.exec('UPDATE sessions SET device_name=NULL')
  system.supported=false
  assert.match((await list()).entries[0].status,/系统不支持/)
  db.exec('DELETE FROM sessions')
  const result=await list('memory',memory.id)
  assert.match(result.notice,/仅有摘录/)
  assert.deepEqual(result.entries,[])
  assert.doesNotMatch(JSON.stringify(result),/private/)
  assert.deepEqual(stats,[])
})
