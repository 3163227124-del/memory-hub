// End-to-end integration test on the production router. No user DB or remote APIs.
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { openDb } from '../server/db.js'
import { createApp } from '../server/app.js'
import { audit } from '../server/audit.mjs'

export async function sandbox() {
  const db = openDb(':memory:')
  const app = await createApp({db,filename:':memory:'})
  const server = app.listen(0,'127.0.0.1')
  await once(server,'listening')
  const url = 'http://127.0.0.1:'+server.address().port
  async function api(path, body, expectedError) {
    const res = await fetch(url+'/api'+path, body===undefined ? {} : {method:'POST',headers:{'Content-Type':'application/json',Origin:url},body:JSON.stringify(body)})
    if (expectedError) { assert.ok(res.status>=400 && res.status<500,`${path} should be rejected with 4xx, got ${res.status}`); return }
    const response=await res.json()
    assert.ok(res.ok,`${path} returned ${res.status} ${response.error||''}`)
    return response
  }
  return {app,db,api,url, async close(){ server.closeAllConnections(); await new Promise(r=>server.close(r)); db.close() }}
}
export async function seed({db,api}) {
  const root=fileURLToPath(new URL('..',import.meta.url))
  const project = await api('/projects',{name:'商品图自动化',description:'为商城生成清晰的预览图',paths:[root,resolve(root,'missing-workspace-on-another-device')],aliases:['studio']})
  assert.ok(project.id)
  const session='codex:studio'
  const timestamp=new Date().toISOString()
  for(const source of ['codex','alma','orca','gemini-cli']) {
    const id=source+':studio'
    db.prepare(`INSERT INTO sessions (id,source,external_id,project_id,title,cwd,device_name,message_count,started_at,updated_at,content_hash)
      VALUES(?,?,?,?,?,?,?,1,?,?,?)`).run(id,source,'studio',project.id,'检查商品图输出',root,source==='orca'?'Home':'Work',timestamp,timestamp,'fixture')
    db.prepare('INSERT INTO messages(id,session_id,seq,role,content,timestamp,token_estimate) VALUES(?,?,0,?,?,?,15)').run(id+'-msg',id,'user','最终确认输出宽度 1200px，保留透明背景。',timestamp)
  }
  const input = {title:'预览图尺寸',category:'project',scope:'project',project_id:project.id,status:'active',topic_key:'image.size',content:'商品图输出宽度 1200px',source_session_id:session,source_message_id:session+'-msg',reason:'首版验收'}
  const memory = await api('/memories',input)
  return {session,project,memory,input}
}
async function run() {
  const ctx=await sandbox()
  const {api,db,url}=ctx
  try {
    const {session,project,memory,input}=await seed(ctx)
    const state=()=>api('/state')
    const detail=id=>api('/memories/'+id)
    const change=(id,action,fields={})=>api('/memories/'+id,{action,reason:'验收回归',...fields})
    const first=await state()
    const p=first.projects.find(p=>p.id===project.id)
    assert.equal(p.session_count,4)
    for(const s of ['codex','alma','orca','gemini-cli']) assert.equal(p.by_source[s],1)
    assert.equal((await api('/sessions?project_id='+project.id)).length,4)
    assert.equal((await api('/sessions/'+encodeURIComponent(session))).messages[0].id,memory.source_message_id)
    assert.match(memory.source_excerpt,/透明/)
    console.log('✓ 项目聚合、四客户端与精确消息溯源')
    for(const q of ['图','商品','商品图输出','1200PX']) {
      const hits=await api('/search?type=memory&q='+encodeURIComponent(q))
      assert.ok(hits.some(h=>h.id===memory.id),q)
    }
    assert.ok((await detail(memory.id)).hit_count>=4)
    assert.ok((await api('/search?type=message&source=codex&q='+encodeURIComponent('透明背景'))).some(h=>h.id===memory.source_message_id))
    console.log('✓ 中英文长短词、类型筛选、检索计数')
    const edit=await change(memory.id,'edit',{content:'商品图输出宽度 1200px，背景透明'})
    await api('/memories/'+memory.id,{action:'edit',content:'错误修改',expected_rev_id:memory.current_rev_id,reason:'陈旧版本'},true)
    assert.equal(edit.rev_count,2)
    const replacement=await change(memory.id,'supersede',{title:'新版预览图尺寸',content:'商品图输出宽度 1600px'})
    const old=await detail(memory.id)
    assert.equal(old.status,'superseded')
    assert.equal(old.superseded_by_id,replacement.id)
    assert.equal(old.revisions.length,3)
    assert.equal(replacement.status,'active')
    const reverted=await change(memory.id,'revert',{rev_id:memory.current_rev_id})
    assert.equal(reverted.rev_count,4)
    assert.equal(reverted.content,memory.content)
    const conflict=(await state()).conflicts.find(c=>[c.memory_a_id,c.memory_b_id].includes(memory.id))
    assert.ok(conflict,'1200px 与 1600px 应产生冲突')
    await api('/conflicts/'+conflict.id,{action:conflict.memory_a_id===replacement.id?'keep_a':'keep_b',reason:'新版已验证'})
    assert.equal((await state()).conflicts.length,0)
    assert.equal((await detail(memory.id)).status,'superseded')
    assert.equal((await detail(replacement.id)).status,'active')
    console.log('✓ 编辑、拒绝陈旧写入、替代、追加式回滚、冲突裁决')
    for (const [category,content] of [['workflow','验证成功：批量导出 WebP'],['failure','失败经验：禁用多次压缩'],['task','下一步完成透明度测试']]) {
      const row=await api('/memories',{...input,category,content,title:content,topic_key:'image.'+category,status:'candidate'})
      await change(row.id,'approve'); await change(row.id,'forget'); await change(row.id,'restore')
    }
    const pack=await api('/resume/'+project.id)
    for(const q of ['1600px','WebP','多次压缩','透明度','missing-workspace']) assert.ok(pack.markdown.includes(q),q)
    assert.ok(pack.paths.some(p=>p.exists===true) && pack.paths.some(p=>p.exists===false))
    const global=await api('/memories',{title:'跨项目偏好',category:'personal',scope:'global',content:'默认使用中文',status:'active',topic_key:'me.language'})
    assert.equal(global.project_id,null)
    const bucket=await api('/projects',{name:'隔离项目'})
    assert.ok(!(await api('/resume/'+bucket.id)).markdown.includes('1600px'))
    console.log('✓ 审核、遗忘、恢复、接续包、目录存在性与项目隔离')
    const bundle=await api('/bundle')
    const preview=await api('/bundle',{bundle,preview:true})
    assert.equal(preview.added+preview.updated+preview.conflicts,0)
    const replay=await api('/bundle',{bundle,preview:false})
    assert.equal(replay.added+replay.updated+replay.conflicts,0)
    assert.ok(audit(db,bundle).passed)
    const cross=await fetch(url+'/api/projects',{method:'POST',headers:{Origin:'https://other.invalid','Content-Type':'application/json'},body:JSON.stringify({name:'禁止跨站'})})
    assert.ok([400,403].includes(cross.status),'跨站写入必须拒绝')
    console.log('✓ 同步包预览与重放、数据库完整性和跨站写保护')
  } finally {await ctx.close()}
}
if(process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url)) await run()
