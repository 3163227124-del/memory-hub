import { spawn } from 'node:child_process'
import { transaction } from '../db.js'
import { check } from '../util.js'

export function ensureCallLog(db) {
  transaction(db, () => {
    db.exec('CREATE TABLE IF NOT EXISTS mcp_calls (id INTEGER PRIMARY KEY,tool TEXT NOT NULL,ok INTEGER NOT NULL,created_at TEXT NOT NULL,client TEXT)')
    if (!db.prepare('PRAGMA table_info(mcp_calls)').all().some(row=>row.name==='client')) {
      db.exec('ALTER TABLE mcp_calls ADD COLUMN client TEXT')
    }
  })
}

// Only fixed client families are retained. The client-provided name can contain paths or account details.
export function clientFamily(name) {
  if (typeof name !== 'string') return null
  if (name === 'memory-hub-check') return '本机自检'
  for (const [pattern,label] of [
    [/codex/i,'Codex'], [/claude/i,'Claude'], [/cursor/i,'Cursor'], [/copilot/i,'GitHub Copilot'],
    [/vs[ -]?code|visual studio code/i,'VS Code'], [/gemini/i,'Gemini'], [/opencode/i,'OpenCode'],
    [/antigravity/i,'Antigravity'], [/cline/i,'Cline'], [/roo[- ]?code/i,'Roo Code'], [/alma/i,'Alma'], [/orca/i,'Orca']
  ]) if (pattern.test(name)) return label
  return '其他客户端'
}

export async function checkMcp(db, entry) {
  const file = db.location()
  check(file, '当前为临时内存库，无法由外部程序打开')
  const frames = [
    { id:1, method:'initialize', params:{protocolVersion:'2025-11-25',capabilities:{},clientInfo:{name:'memory-hub-check',version:'1'}} },
    { method:'notifications/initialized' },
    { id:2, method:'tools/list' },
    { id:3, method:'tools/call', params:{name:'coverage_report',arguments:{}} },
  ]
  const child = spawn(process.execPath,[entry],{ windowsHide:true, timeout:10000, stdio:['pipe','pipe','ignore'],
    env:{ ...process.env, MEMORY_HUB_DB:file } })
  const output = await new Promise(resolve => {
    const chunks = []
    child.stdout.on('data',chunk=>chunks.push(chunk))
    child.stdin.on('error',()=>{})
    child.once('error',()=>resolve(null))
    child.once('close',code=>resolve(code===0 ? Buffer.concat(chunks).toString('utf8') : null))
    child.stdin.end(frames.map(frame=>JSON.stringify({jsonrpc:'2.0',...frame})).join('\n')+'\n')
  })
  try {
    const [hello,list,report] = output.trim().split('\n').map(line=>JSON.parse(line).result)
    const stats = JSON.parse(report.content[0].text).stats
    if (!stats || hello.serverInfo.name !== 'memory-hub' || !list.tools.some(t=>t.name==='memory_search')) throw Error()
    return { tools:list.tools.length, active:stats.active, candidates:stats.candidates }
  } catch {
    check(false,'MCP 进程未完成握手，请检查运行时和本机数据库是否可用',503)
  }
}
