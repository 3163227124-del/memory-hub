import test from 'node:test'
import assert from 'node:assert/strict'
import {openDb,allSources,sources} from '../server/db.js'
import {createVersioning} from '../server/versioning.mjs'
import {memories,search,coverage} from '../server/queries.js'
import {sourcePaths} from '../server/adapters/index.js'
import {parseCall} from '../server/mcp/tools.ts'

test('新来源须显式选择，跨机摘录可检索，远端未导入会话不能伪装为本机原文',()=>{
  const a=openDb(':memory:'), b=openDb(':memory:')
  try {
    const va=createVersioning(a),vb=createVersioning(b)
    assert.deepEqual(Object.keys(sourcePaths()),sources)
    assert.deepEqual(Object.keys(sourcePaths({includeOptional:true})),allSources)
    assert.equal(coverage(a).sources.length,6)
    for(const s of allSources){
      const session=s+':remote'
      a.prepare(`INSERT INTO sessions (id,source,external_id,project_id,title,message_count,content_hash) VALUES(?,?,?,'inbox','SOURCE LOCAL ONLY',0,'empty')`).run(session,s,'remote')
      va.create({title:'跨端来源 '+s,content:'检查来源显示 '+s,source_session_id:session,source_excerpt:'portable evidence'})
      assert.equal(parseCall({name:'memory_list',arguments:{source:s}})?.name,'memory_list')
    }
    const bundle=va.exportBundle()
    assert.equal(JSON.stringify(bundle).includes('SOURCE LOCAL ONLY'),false)
    assert.equal(vb.importBundle(bundle,{preview:false}).added,allSources.length)
    assert.equal(b.prepare('SELECT count(*) n FROM sessions').get().n,0)
    for(const s of allSources){
      const result=memories(b,{source:s})
      assert.equal(result.length,1)
      assert.equal(result[0].source,s)
      assert.equal(search(b,{q:'检查来源',type:'memory',source:s})[0].id,result[0].id)
      assert.equal(coverage(b).sources.find(x=>x.source===s).active_count,1)
      assert.ok(!vb.source(result[0].id).session)
    }
    assert.equal(vb.importBundle(bundle,{preview:false}).skipped,allSources.length)
  }finally{a.close();b.close()}
})
