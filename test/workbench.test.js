import test from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

// Load the production JSX without writing generated code or starting a server.
const bundle = await build({
  entryPoints: [fileURLToPath(new URL('../web/src/Workbench.jsx', import.meta.url))],
  bundle: true, write: false, format: 'cjs', platform: 'node', packages: 'external', loader: { '.css': 'empty' },
})
const mod = { exports: {} }
new Function('module', 'require', bundle.outputFiles[0].text)(mod, createRequire(import.meta.url))
const { indexSources, filterRows } = mod.exports
const base = { id:'a', title:'长标题', content:'Output size', source:'codex', scope:'project', project_id:'p', category:'workflow', status:'active' }
const memories = [base, base, { ...base, id:'b', source:null }, { ...base, id:'c', source:null, source_session_id:'unknown:absent', source_excerpt:'外部摘录' }]
const sources = [{ source:'orca', session_count:20 }, { source:'codex', session_count:8 }]

test('来源按记忆 ID 去重，保留零记忆来源和手动、未关联记录', () => {
  const { counts, labels, rows } = indexSources(memories, sources)
  assert.equal(rows.length, 3)
  assert.equal(counts.get('codex'), 1)
  assert.equal(counts.get('manual'), 2)
  assert.equal(counts.get('orca') || 0, 0)
  assert.deepEqual(Object.keys(labels), ['alma','alma-md','codex','orca','gemini-antigravity','gemini-cli','manual'])
})

test('关键词、来源、分类、状态、范围和项目取交集，关联冲突单独筛选', () => {
  const { labels, rows } = indexSources(memories, sources)
  const match = filters => filterRows(rows, filters, {p:'图片项目'}, labels, new Set(['c'])).map(m => m.id)
  const filters = { source:'codex', category:'workflow', project:'p', scope:'project', status:'active', q:' OUTPUT ' }
  assert.deepEqual(match(filters), ['a'])
  for (const key of Object.keys(filters)) assert.deepEqual(match({...filters, [key]:'none'}), [])
  assert.deepEqual(match({source:'manual',status:'conflict',q:'图片项目'}), ['c'])
  assert.deepEqual(match({q:'摘录'}), ['c'])
  assert.deepEqual(match({q:''}), ['a','b','c'])
})
