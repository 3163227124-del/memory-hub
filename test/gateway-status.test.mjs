import test from 'node:test'
import assert from 'node:assert/strict'
import {gatewayStatus} from '../server/gateway-status.mjs'

test('网关检查仅读取本机，逐账号区分旧额度和失败，去除账号、供应商自定义字段和报错正文',async()=>{
  const calls=[]
  const r=await gatewayStatus(async (url,init)=>{
    calls.push(url); assert.equal(init.method,'GET');assert.equal(init.redirect,'error');assert.deepEqual(init.headers,{Accept:'application/json'})
    const w={name:'PRIVATE',used:20,remaining:80,resetsAt:'2026-12-25T00:00:00Z'}
    const item={kind:'subscription',provider:'codex',user:'PRIVATE',pin:'PRIVATE',windows:[w]}
    return Response.json(url.endsWith('/usage')?{calls:10,errors:2,detail:'PRIVATE'}:{data:[item,{...item,readError:'PRIVATE'},{...item,provider:'PRIVATE',error:'PRIVATE',windows:null},{...item,windows:[{remaining:10,used:0}]},{...item,kind:'key'}]})
  })
  assert.deepEqual(calls,['http://127.0.0.1:3425/v1/magpie/quotas','http://127.0.0.1:3425/v1/magpie/usage'])
  assert.deepEqual(r.subscriptions.map(s=>s.status),['reported','stale','error','unknown'])
  assert.equal(r.subscriptions[0].windows[0].remaining,80);assert.equal(r.usage.errors,2)
  assert.ok(!JSON.stringify(r).includes('PRIVATE'))
})
test('网关拒绝权限、内容过大或不可达时不能显示为正常或泄漏错误', async()=>{
  const result=await gatewayStatus(async url=>url.endsWith('usage')?new Response('private',{status:403}):new Response('x'.repeat(2100000)))
  assert.equal(result.usageError,'denied');assert.equal(result.quotaError,'unavailable')
  const down=await gatewayStatus(async()=>{throw Error('private')})
  assert.equal(down.usage,null);assert.equal(down.quotaError,'unavailable');assert.ok(!JSON.stringify(down).includes('private'))
})
