import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { sandbox, seed } from '../scripts/flows.mjs'

async function local(t, handler) {
  const ctx=await sandbox()
  const remote=createServer(handler).listen(0,'127.0.0.1')
  await once(remote,'listening')
  t.after(async()=>{
    remote.closeAllConnections()
    await new Promise(resolve=>remote.close(resolve))
    await ctx.close()
  })
  return {...ctx,remote:'http://127.0.0.1:'+remote.address().port}
}

test('可选网关仅在主动提炼时接收候选文本，标题需审核，原文可溯源', async t=>{
  const calls=[]
  const ctx=await local(t,async(req,res)=>{
    let body=''
    for await (const chunk of req) body+=chunk
    calls.push({path:req.url,body:JSON.parse(body)})
    res.setHeader('content-type','application/json')
    res.end(JSON.stringify({choices:[{message:{content:JSON.stringify([{i:0,title:'预览图宽度规范'}])}}]}))
  })
  const {project}=await seed(ctx)
  await ctx.api('/settings',{gateway:ctx.remote+'/v1',model:'local-fixture'})
  assert.equal(calls.length,0)
  assert.equal((await ctx.api('/extract',{mode:'gateway'})).added,1)
  const input=JSON.parse(calls[0].body.messages[1].content)
  assert.equal(calls[0].path,'/v1/chat/completions')
  assert.deepEqual(input,[{i:0,content:'最终确认输出宽度 1200px，保留透明背景。'}])
  const row=(await ctx.api('/memories')).find(m=>m.origin_flag==='llm')
  assert.equal(row.title,'预览图宽度规范')
  assert.equal(row.status,'candidate')
  assert.equal(row.project_id,project.id)
  assert.equal((await ctx.api('/memories/'+row.id+'/source')).message.content,input[0].content)
  assert.equal((await ctx.api('/extract',{mode:'gateway'})).added,0)
  assert.equal(calls.length,1)
})

test('远端 WebDAV 文件冲突返回可操作的 409 提示，不重试或显示远端正文', async t=>{
  const methods=[]
  const ctx=await local(t,(req,res)=>{
    methods.push(req.method)
    res.writeHead(412).end('private-diagnostic-marker')
  })
  await ctx.api('/settings',{webdav_url:ctx.remote+'/dav/'})
  const response=await fetch(ctx.url+'/api/webdav',{method:'POST',headers:{'Content-Type':'application/json',Origin:ctx.url},body:JSON.stringify({action:'push'})})
  const {error}=await response.json()
  assert.equal(response.status,409)
  assert.match(error,/未覆盖.*拉取.*新文件名/)
  assert.doesNotMatch(error,/private-diagnostic-marker/)
  assert.deepEqual(methods,['PUT'])
})
