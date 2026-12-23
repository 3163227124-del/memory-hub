import test from 'node:test'
import assert from 'node:assert/strict'
import { redact } from '../server/redact.js'
import { bodyText } from '../server/adapters/common.js'
import { readSource } from '../server/adapters/index.js'
import { mkdtempSync,rmSync,writeFileSync } from 'node:fs'
import { join } from 'node:path'

test('脱敏在去除 NUL 后执行，兼容驼峰名称、引号和超长输入',()=>{
  const value='synthetic'+String.fromCharCode(34)+'tail-value'
  for(const name of ['password','clientSecret','refreshToken','access_token','apiKey','private_key','token']){
    const result=redact(JSON.stringify({[name]:value}))
    assert.ok(!result.includes('tail-value') && result.includes('[REDACTED]'))
    assert.equal(redact(result),result)
  }
  assert.equal(redact('s\0k-'+'z'.repeat(30)),'[REDACTED]')
  assert.equal(redact('a'.repeat(33000)),'[REDACTED]')
  const id='rollout-2026-01-01T01-00-01-00000000-0000-0000-0000-000000000000.jsonl'
  assert.equal(redact(id),id)
})
test('只移除机器上下文，保留同条消息中的正文',()=>{
  const content=bodyText('开始<system-reminder>临时指令</system-reminder>正文<environment_context>内部</environment_context>结束')
  assert.equal(content.replaceAll('\n',''),'开始正文结束')
})
test('本地目录的非会话 jsonl 一律跳过',async t=>{
  const dir=mkdtempSync(join(import.meta.dirname,'.test-privacy-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  for(const name of ['unrelated','.env','rollout-a'])writeFileSync(join(dir,name+'.jsonl'),JSON.stringify({type:'session_meta',payload:{id:name}}))
  const ids=[]
  for await(const row of readSource('codex',dir))ids.push(row.external_id)
  assert.deepEqual(ids,['rollout-a'])
})
