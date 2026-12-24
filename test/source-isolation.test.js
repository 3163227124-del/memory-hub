import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync, statSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { openDb } from '../server/db.js'
import { syncSources } from '../server/import.mjs'
import { createContinuity } from '../server/continuity.mjs'
import { createVersioning } from '../server/versioning.mjs'
import { sourcePaths } from '../server/adapters/index.js'
import { bodyText } from '../server/adapters/common.js'
import { scanStrings } from '../server/audit.mjs'

function tmp(t){
  const path=mkdtempSync(join(import.meta.dirname,'.test-import-'))
  t.after(()=>rmSync(path,{recursive:true,force:true}))
  return path
}
test('自定义客户端目录用于接入和导入，过滤已带入的上下文', () => {
  const sources = sourcePaths({platform:'linux', home:'/home/test', includeOptional:true,
    env:{ CODEX_HOME:'/profiles/dev', CLAUDE_CONFIG_DIR:'/profiles/claude', GEMINI_CLI_HOME:'/profiles/gemini' }})
  assert.equal(sources.codex,'/profiles/dev/sessions')
  assert.equal(sources['claude-code'],'/profiles/claude/projects')
  assert.equal(sources['gemini-native'],'/profiles/gemini/.gemini/tmp')
  const task = '图片统一导出为透明 PNG。'
  const prefix = 'Memory Hub · 项目上下文。\n{"global":[{"content":"个人偏好"}],"project":[]}\n\n用户本次消息\n'
  assert.equal(bodyText(prefix + task),task)
  assert.equal(bodyText('<hook_context>Memory Hub · 旧数据</hook_context>\n' + task), task)
})

test('明确决定和来源一起提交，单次写入失败后原始记录可重试，子线程和隐私内容不自动生效',async t=>{
  const root=tmp(t),db=openDb(':memory:')
  mkdirSync(join(root,'.git'))
  const service=createVersioning(db)
  const c=createContinuity({db,paths:{codex:root},service})
  t.after(async()=>{await c.stop();db.close()})
  const config={enabled:true,sources:['codex'],autoRemember:true}
  await assert.rejects(c.configure({...config,autoRemember:'yes'}))
  await c.configure(config)
  for (const [id,extra] of [['user',{}],['agent',{source:{subagent:{}}}],['private',{is_private:true}]]) {
    writeFileSync(join(root,'rollout-'+id+'.jsonl'),[
      {type:'session_meta',payload:{id,cwd:root,...extra}},
      {type:'event_msg',payload:{type:'user_message',message:id+' 商品图统一导出为透明 PNG。'}},
    ].map(row=>JSON.stringify(row)).join('\n'))
  }
  const create=service.create
  service.create=input=>{create(input); throw new Error('模拟写入失败')}
  await c.refreshForAgent()
  assert.ok(c.status().lastError)
  assert.equal(c.status().rememberedDecisions,0)
  assert.equal(db.prepare('SELECT count(*) n FROM memories').get().n,0)
  assert.equal(db.prepare("SELECT count(*) n FROM sessions WHERE id='codex:user'").get().n,0)
  service.create=create
  await Promise.all([c.refreshForAgent(),c.refreshForAgent()])
  assert.equal(c.status().lastError,null)
  assert.equal(c.status().rememberedDecisions,1)
  assert.deepEqual(db.prepare('SELECT source_session_id FROM memories').all().map(m=>m.source_session_id),['codex:user'])
  assert.equal(db.prepare("SELECT count(*) n FROM sessions WHERE id='codex:private'").get().n,0)
  assert.equal((await c.configure({enabled:false,sources:['codex']})).autoRemember,true)
})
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
