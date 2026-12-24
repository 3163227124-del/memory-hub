import React, { useState } from 'react'
import { AudioLines, Copy, Plug, RefreshCw } from 'lucide-react'
import { api, copy, time, useHub } from './shared.jsx'
import { useCollection } from './Continuity.jsx'

const logins = {
  chatgpt: '已通过 ChatGPT 登录',
  other: '当前 CLI 使用其他认证方式。可切换到兼容网关。',
  'signed-out': '尚未登录',
  unavailable: '未找到可用的 Codex CLI。请先安装，或选择兼容网关。',
  pending:'等待浏览器授权'
}

export function ModelSettings({ gatewayDirty }) {
  const { settings, go } = useHub()
  const collection = useCollection()
  const current = collection.data?.summaries
  const [draft, edit] = useState(null)
  const [login, setLogin] = useState('')
  const [busy, setBusy] = useState('')
  const [error, fail] = useState('')
  if (!current) return null
  const { provider, dailyLimit } = draft || current
  const gateway = provider === 'gateway'
  const ready = gateway ? settings.gateway && settings.model && !gatewayDirty : login === 'chatgpt'
  function change(fields) {
    fail('')
    edit({provider,dailyLimit,...fields})
  }
  async function run(action) {
    if (busy) return
    setBusy(action)
    fail('')
    try {
      if (action === 'check' || action === 'login') {
        const result = action === 'login' ? await api('/subscription','POST',{action}) : await api('/subscription')
        setLogin(result.status)
      } else {
        await api('/summaries','POST',{provider: action === 'off' ? 'off' : provider, dailyLimit:Number(dailyLimit), confirm:true})
        await collection.read()
        edit(null)
      }
    } catch (err) { fail(err.message) }
    finally { setBusy('') }
  }

  return <section className="mh-group" aria-label="后台摘要" data-editing={!!draft || !!busy}>
    <h2 className="row self-start"><AudioLines size={17}/>后台摘要</h2>
    <div>
      <div className="row">
        <strong>{current.provider === 'off' ? '仅本地整理' : current.provider === 'codex' ? 'ChatGPT 订阅' : '兼容网关'}</strong>
        {current.provider !== 'off' && <>
          <span className="muted">今日已调用 {current.used} / {current.dailyLimit} 次</span>
          <span className="muted">{current.running ? '正在总结…' : current.pending + ' 批待处理'}</span>
          <button className="btn sm" disabled={!!busy} onClick={()=>run('off')}>关闭并清空队列</button>
        </>}
      </div>
      {current.provider !== 'off' && <div className="small muted" role="status">
        {current.lastAt && time(current.lastAt) + ' · '}{current.lastResult}
        {current.used >= current.dailyLimit && ' 今日次数已用完，明天继续。'}
      </div>}
      <p className="small muted">自动导入的会话空闲 {collection.data.idleMinutes} 分钟后，在离线提炼之外生成带出处的待审摘要。每日次数只限制模型摘要。</p>
      <div className="row">
        <select aria-label="摘要模型来源" disabled={!!busy} value={provider} onChange={event=>change({provider:event.target.value})}>
          <option value="off">仅本地整理</option>
          <option value="codex">ChatGPT 订阅 · Codex CLI</option>
          <option value="gateway">Magpie 或兼容网关</option>
        </select>
        {provider !== 'off' && <label className="row">每日最多
          <input aria-label="每日摘要次数" className="w-20" type="number" min="1" max="100"
            value={dailyLimit} onChange={e=>change({dailyLimit:e.target.value})}/>次
        </label>}
      </div>
      {provider === 'codex' && <div className="row small">
        <button className="btn sm" disabled={!!busy} onClick={()=>run('check')}>检查登录</button>
        {login === 'signed-out' && <button className="btn sm primary" disabled={!!busy} onClick={()=>run('login')}>使用 ChatGPT 登录</button>}
        <span role="status">{busy === 'login' ? '请在浏览器中完成登录' : logins[login] || '通过已安装的 Codex CLI 使用订阅。'}</span>
      </div>}
      {gateway && <p className="small">{ready ? settings.gateway + ' · ' + settings.model : '请先在下方保存网关地址和模型。'}</p>}
      {provider !== 'off' && !collection.data.enabled && <button className="settings-link self-start" onClick={()=>go('settings',{section:'devices'})}>
        自动导入未开启，前往选择来源
      </button>}
      {provider !== 'off' && <p className="small muted">
        启用后会将所选来源中待整理的新增消息发送给该模型，每批最多 24 段、8,000 字符。文本经过脱敏，仍可能含私人内容。调用会消耗额度，失败重试计入每日次数。
      </p>}
      {provider !== current.provider && current.pending > 0 && <p className="small muted">
        切换后将清空现有 {current.pending} 批待发送摘要任务。
      </p>}
      {(draft || gateway) && <div className="row">
        <button type="button" className="btn primary" disabled={!!busy || (provider !== 'off' &&
          (!ready || !Number.isInteger(+dailyLimit) || +dailyLimit < 1 || +dailyLimit > 100))}
          onClick={()=>run(provider)}>{provider === 'off' ? '确认停用' : '确认使用此模型'}</button>
        {draft && <button className="btn" disabled={!!busy} onClick={()=>{edit(null);fail('')}}>取消</button>}
      </div>}
      {error && <span className="sync-error" role="alert">{error}</span>}
    </div>
  </section>
}

const targets = {
  codex: ['Codex', '~/.codex/config.toml'],
  claude: ['Claude Code', '.mcp.json'],
  cursor: ['Cursor', '~/.cursor/mcp.json'],
  vscode: ['Copilot Chat · VS Code', '.vscode/mcp.json'],
  copilot: ['Copilot CLI', '~/.copilot/mcp-config.json'],
  gemini: ['Gemini CLI', '~/.gemini/settings.json'],
  opencode: ['OpenCode', 'opencode.json'],
  json: ['通用 JSON', 'mcpServers']
}

export function configFor(target, mcp) {
  const server = mcp?.mcpServers?.['memory-hub']
  if (!server) return ''
  const {command,args,env} = server
  if (target === 'codex') {
    return ['[mcp_servers.memory-hub]','command = ' + JSON.stringify(command),'args = ' + JSON.stringify(args),
      ...(env ? ['[mcp_servers.memory-hub.env]','MEMORY_HUB_DB = ' + JSON.stringify(env.MEMORY_HUB_DB)] : [])].join('\n')
  }
  if (target === 'opencode') return JSON.stringify({mcp:{'memory-hub':{type:'local',command:[command,...args],environment:env,enabled:true}}},null,2)
  if (target === 'vscode') return JSON.stringify({servers:{'memory-hub':{type:'stdio',...server}}},null,2)
  if (target === 'copilot') return JSON.stringify({mcpServers:{'memory-hub':{type:'local',...server}}},null,2)
  return JSON.stringify(mcp,null,2)
}

export function McpSetup() {
  const { mcp, stats, toast, refresh, go } = useHub()
  const [client, setClient] = useState('codex')
  const [result, setResult] = useState('')
  const [busy, setBusy] = useState(false)
  const code = configFor(client, mcp)
  async function check() {
    setBusy(true)
    try {
      const report = await api('/mcp/check','POST',{})
      setResult('本机握手成功 · ' + report.tools + ' 个工具 · ' + report.active + ' 条正式记忆')
      await refresh()
    } catch (err) { setResult(err.message) }
    finally { setBusy(false) }
  }
  return <div className="stack">
    <div className="row">
      <strong>可检索 {stats.active} 条已生效记忆</strong>
      {stats.candidates > 0 && <button className="settings-link" onClick={()=>go('memories',{status:'candidate'})}>
        审核 {stats.candidates} 条候选
      </button>}
    </div>
    <p className="small muted">将配置合入客户端设置并重载一次。客户端可通过 MCP 读写记忆，调用时机由客户端决定。</p>
    <button className="settings-link self-start" onClick={()=>go('settings',{section:'agents'})}>设置新对话自动读取</button>
    <div className="row">
      <select aria-label="MCP 客户端" value={client} onChange={event=>setClient(event.target.value)}>
        {Object.entries(targets).map(([key,[name]])=><option value={key} key={key}>{name}</option>)}
      </select>
      <code>{targets[client][1]}</code>
      <button className="btn sm ml-auto" disabled={!code} onClick={()=>copy(code,toast)}><Copy/>复制配置</button>
    </div>
    {code && <pre className="code-block">{code}</pre>}
    <div className="row">
      <button className="btn" onClick={check} disabled={busy}><Plug/>{busy?'检查中…':'本机自检'}</button>
      <button className="btn ghost" onClick={()=>refresh()}><RefreshCw/>刷新调用记录</button>
      {result && <span className="muted small" role="status">{result}</span>}
    </div>
  </div>
}
