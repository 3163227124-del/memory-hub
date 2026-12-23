import assert from 'node:assert/strict'
import test from 'node:test'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { createApp } from '../server/app.js'
import { openDb } from '../server/db.js'
import { createVersioning } from '../server/versioning.mjs'
import { createSummaries } from '../server/summaries.mjs'
import { checkMcp } from '../server/mcp/diagnostics.mjs'
import { fileURLToPath } from 'node:url'

test('订阅关闭时零请求，Cursor 增量只发送新片段并生成可追溯候选，MCP 读同一份库',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'hub-stages-'))
  const db=openDb(join(dir,'library.db'))
  const cursor=join(dir,'projects')
  const root=join(cursor,'local','agent-transcripts')
  mkdirSync(root,{recursive:true})
  const fixture=rows=>writeFileSync(join(root,'demo.jsonl'),rows.map(text=>JSON.stringify({
    role:'user',message:{content:[{type:'text',text}]}
  })).join('\n')+'\n')
  const calls=[]
  const llm=createServer(async(req,res)=>{
    let body=''
    for await(const buf of req)body+=buf
    calls.push({path:req.url,body:JSON.parse(body)})
    res.writeHead(200,{'Content-Type':'application/json'})
    res.end(JSON.stringify({choices:[{message:{content:JSON.stringify({
      title:'冰湖版本交付方案',content:'将导出文件放入验收目录。',category:'workflow',evidence:0
    })}}]}))
  })
  llm.listen(0,'127.0.0.1')
  await once(llm,'listening')
  const app=createApp({db,paths:{cursor},peerOptions:{stateFile:join(dir,'peers.json'),loopback:true}})
  const server=app.listen(0,'127.0.0.1')
  await once(server,'listening')
  t.after(async()=>{
    server.closeAllConnections()
    llm.closeAllConnections()
    llm.close()
    server.close()
    await app.locals.summaries.stop()
    await app.locals.continuity.stop()
    await app.locals.peers.stop()
    db.close()
    rmSync(dir,{recursive:true,force:true,maxRetries:4})
  })
  const api=async(path,body,expected=200)=>{
    const response=await fetch('http://127.0.0.1:'+server.address().port+'/api/'+path,body?{
      method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)
    }:{})
    assert.equal(response.status,expected)
    return response.json()
  }
  const messages=['已有数据不进入模型']
  fixture(messages)
  await api('continuity',{sources:['cursor'],enabled:true,idleMinutes:1})
  const process=async text=>{
    messages.push(text)
    fixture(messages)
    await api('continuity',{action:'scan'})
    await api('continuity',{action:'organize'})
    await app.locals.summaries.tick()
  }
  await process('已采集但没开模型的内容')
  assert.equal(calls.length,0)
  await api('settings',{gateway:'http://127.0.0.1:'+llm.address().port+'/v1',model:'test-model'})
  await api('summaries',{provider:'gateway',dailyLimit:1},400)
  await api('summaries',{provider:'gateway',dailyLimit:1,confirm:true})
  await process('把文件放入冰湖版本验收目录')
  assert.equal(calls.length,1)
  assert.equal(calls[0].path,'/v1/chat/completions')
  assert.equal(JSON.parse(calls[0].body.messages[1].content).length,1)
  assert.match(calls[0].body.messages[1].content,/冰湖版本/)
  const state=await api('state')
  const candidate=state.memories.find(row=>row.origin_flag==='llm')
  assert.equal(candidate.status,'candidate')
  assert.equal(candidate.source,'cursor')
  assert.match((await api('memories/'+candidate.id+'/source')).message.content,/冰湖版本/)
  assert.equal(state.mcp.mcpServers['memory-hub'].env.MEMORY_HUB_DB,db.location())
  const check=await api('mcp/check',{})
  assert.equal(check.tools,10)
  assert.equal(check.active,0)
  assert.equal((await api('state')).logs[0].client,'本机自检')
  await process('这是超过今日次数的内容')
  assert.equal(calls.length,1)
  assert.equal((await api('continuity')).summaries.pending,1)
  await api('summaries',{provider:'off'})
  assert.equal((await api('continuity')).summaries.pending,0)
})

test('摘要任务持久化与互斥，登录失败、重新授权、暂停、跨日与来源移除',async t=>{
  const db=openDb(':memory:')
  t.after(()=>db.close())
  let now=Date.parse('2026-01-07T02:00:00Z')
  const settings={gateway:'https://test.invalid/v1',model:'a',key:'mock'}
  const cfg={enabled:true,sources:['codex']}
  const service=createVersioning(db)
  let attempts=0
  let block=false
  const queue=()=>createSummaries({db,service,collection:()=>cfg,gateway:()=>settings,clock:()=>now,
    loginStatus:async()=>'signed-out',
    generate:async({signal})=>{
      attempts++
      if(block)await once(signal,'abort')
      if(attempts===1)throw Error('private')
      return {title:'检查',content:'已核对',evidence:0,category:'project'}
    }})
  db.prepare("INSERT INTO sessions(id,source,external_id,project_id,title,message_count,content_hash) VALUES('codex:1','codex','1','inbox','demo',1,'test')").run()
  db.prepare("INSERT INTO messages(id,session_id,seq,role,content,token_estimate) VALUES('msg','codex:1',0,'user','测试',2)").run()
  const config={provider:'gateway',dailyLimit:1,confirm:true}
  const send=q=>q.enqueue({sessionId:'codex:1',messageIds:['msg']})
  const q=queue()
  await assert.rejects(q.configure({...config,provider:'codex'}))
  await q.configure(config)
  send(q)
  send(q)
  assert.equal(q.status().pending,1)
  const q2=queue()
  await Promise.all([q.tick(),q2.tick(),q.tick()])
  assert.equal(attempts,1)
  assert.ok(!q2.status().lastResult.includes('private'))
  now+=86400000
  settings.gateway='https://new.invalid'
  await q2.tick()
  assert.equal(attempts,1)
  await q2.configure(config)
  assert.equal(q2.status().pending,0)
  send(q2)
  await q2.tick()
  assert.equal(attempts,2)
  assert.equal(q.status().revision,1)
  assert.equal(q.status().pending,0)
  now+=86400000
  send(q)
  block=true
  const processing=q.tick()
  cfg.enabled=false
  q.selectionChanged()
  await processing
  await q.tick()
  assert.equal(q.status().pending,1)
  cfg.sources=[]
  q.selectionChanged()
  assert.equal(q.status().pending,0)
  assert.equal(q.status().revision,1)
  await assert.rejects(checkMcp(db,fileURLToPath(new URL('../server/mcp.ts',import.meta.url))))
})
