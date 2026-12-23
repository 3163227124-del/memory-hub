import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { mkdtempSync, rmSync, writeFileSync, readFileSync, statSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { openDb } from '../server/db.js'
import { syncSources } from '../server/import.mjs'
import { scanStrings } from '../server/audit.mjs'

function tmp(t){
  const path=mkdtempSync(join(import.meta.dirname,'.test-import-'))
  t.after(()=>rmSync(path,{recursive:true,force:true}))
  return path
}
test('Codex 子线程与父会话的 session_id 相同仍要逐条导入，二次同步不重复',async t=>{
  const root=tmp(t),db=openDb(':memory:')
  t.after(()=>db.close())
  for(const id of ['parent','child-1','child-2']){
    const meta={id,session_id:'parent',cwd:'studio',parent_thread_id:id==='parent'?null:'parent'}
    writeFileSync(join(root,'rollout-'+id+'.jsonl'),[
      {type:'session_meta',payload:meta},
      {type:'event_msg',payload:{type:'user_message',message:'输出背景透明 '+id}},
    ].map(x=>JSON.stringify(x)).join('\n'))
  }
  const sync = async()=> (await syncSources(db,{paths:{codex:root},selected:['codex']}))[0]
  const first=await sync()
  assert.equal(first.added,3)
  assert.deepEqual(db.prepare('select external_id from sessions order by external_id').all().map(r=>r.external_id),['child-1','child-2','parent'])
  const second=await sync()
  assert.equal(second.added+second.updated,0)
  assert.equal(db.prepare('select count(*) n from messages').get().n,3)
})
test('Alma 外部库和消息原文在采集前后逐字节一致，入库消息已脱敏',async t=>{
  const root=tmp(t),path=join(root,'chat_threads.db'),src=new DatabaseSync(path)
  src.exec(`CREATE TABLE memories(id);CREATE TABLE workspaces(id,path);
    CREATE TABLE chat_threads(id,title,workspace_id,created_at,updated_at,model);
    INSERT INTO chat_threads VALUES('demo','来源核对',null,null,null,null);
    CREATE TABLE chat_messages(id,thread_id,timestamp,message);`)
  const fake='sk-'+'a'.repeat(26)
  src.prepare('INSERT INTO chat_messages VALUES(?,?,?,?)').run('a','demo','2026-12-01',JSON.stringify({role:'user',parts:[{type:'text',text:'记录 '+fake}]}))
  src.close()
  const before=readFileSync(path),mtime=statSync(path).mtimeMs
  const db=openDb(':memory:');t.after(()=>db.close())
  await syncSources(db,{paths:{alma:path},selected:['alma']})
  assert.deepEqual(readFileSync(path),before)
  assert.equal(statSync(path).mtimeMs,mtime)
  const {content}=db.prepare('SELECT content FROM messages').get()
  assert.match(content,/\[REDACTED\]/)
  assert.equal(scanStrings([content]).keys,0)
  assert.equal(scanStrings([fake]).keys,1)
  assert.match(db.prepare('select warnings_json from source_status').get().warnings_json,/memories/)
})
