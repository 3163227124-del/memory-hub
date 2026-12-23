import React, { useState } from 'react'
import { Check, FileText, MessagesSquare, SquareTerminal, Terminal, Waves, X } from 'lucide-react'
import { hasRecords, num, sourceName, sourceOrder, useHub } from './shared.jsx'

const marks = {
  codex: 'codex-color', 'claude-code': 'claudecode-color', cursor: 'cursor',
  'vscode-copilot': 'githubcopilot', 'gemini-native': 'gemini-color',
  'gemini-antigravity': 'antigravity-color', opencode: 'opencode',
  cline: 'cline', 'roo-code': 'roocode', pi: 'pi'
}
const symbols = { 'copilot-cli': Terminal, 'gemini-cli': SquareTerminal, orca: Waves, alma: MessagesSquare }
export function SourceIcon({ id }) {
  const mark = marks[id]
  if (mark) return <img className={mark.endsWith('-color') ? 'source-mark' : 'source-mark mono'}
    alt="" width="17" height="17" src={'/sources/' + mark + '.svg'}/>
  const Icon = symbols[id] || FileText
  return <Icon size={16} aria-hidden="true"/>
}

export function ImportDialog() {
  const { sources, close, sync, syncing } = useHub()
  const [chosen, select] = useState(() => new Set(sources.filter(row => hasRecords(row) && row.status === 'healthy' && row.last_sync).map(s => s.source)))
  function toggle(key) {
    const next = new Set(chosen)
    if (chosen.has(key)) next.delete(key)
    else next.add(key)
    select(next)
  }
  return <div className="source-picker">
    <div className="between"><h2>从哪里导入会话？</h2>
      <button className="icon-btn" onClick={close} aria-label="关闭"><X/></button>
    </div>
    <p className="muted">只读取勾选的本机历史。自动采集可在连接设置中单独开启。</p>
    <div className="source-options">
      {sourceOrder.map(id => {
        const source = sources.find(row => row.source === id)
        return <label key={id}>
          <SourceIcon id={id}/>
          <span>{sourceName(id)}{id === 'vscode-copilot' && ' · VS Code'}
            {!!source?.session_count && <small>已导入 {num(source.session_count)} 个会话</small>}
          </span>
          <input type="checkbox" checked={chosen.has(id)} onChange={() => toggle(id)}/>
          <Check size={13}/>
        </label>
      })}
    </div>
    <div className="between">
      <button className="btn ghost" disabled={!chosen.size} onClick={() => select(new Set())}>清空选择</button>
      <button className="btn primary" disabled={!chosen.size || syncing} onClick={() => { close(); sync([...chosen]) }}>
        {syncing ? '导入中…' : '导入所选来源' + (chosen.size ? ' · ' + chosen.size : '')}
      </button>
    </div>
  </div>
}
