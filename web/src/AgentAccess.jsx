import React, { useState } from 'react'
import { ArrowRight, RefreshCw } from 'lucide-react'
import { api, Badge, ErrorBox, Loading, useHub } from './shared.jsx'
import { SourceIcon } from './Sources.jsx'
import { agentState, summarizeAgents, useAgents } from './Continuity.jsx'

const clients = {
  codex: { name: 'Codex', icon: 'codex', target: 'Codex 的 hooks.json', next: '在 Codex 的 Hooks 设置或 /hooks 中审核并信任此项，再开新对话。' },
  gemini: { name: 'Gemini CLI', icon: 'gemini-native', target: 'Gemini CLI 的 settings.json', next: '重启 Gemini CLI，在已信任的项目目录开始新会话。' },
  claude: { name: 'Claude Code', icon: 'claude-code', target: 'Claude Code 的 settings.json', next: '重新启动 Claude Code，在项目目录开始新会话。' },
  alma: { name: 'Alma', icon: 'alma', target: 'Alma 的本机插件目录', next: '在 Alma 设置的插件页启用 Memory Hub。保持本机服务运行，新对话首条消息将带入记忆。' }
}

function Preview() {
  const { projects, params, go, version } = useHub()
  const project = projects.find(p => p.id === params.project)
  const [cwd, setCwd] = useState(project?.paths.find(path => !path.includes('[REDACTED]')) || project?.paths[0] || '')
  const [preview, setPreview] = useState(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  async function check(event) {
    event.preventDefault()
    setBusy(true)
    setError('')
    try {
      const result = await api('/agents/context', 'POST', { cwd: cwd.trim() })
      setPreview({ ...result, version })
    } catch (err) { setError(err.message) }
    finally { setBusy(false) }
  }
  return <section className="mh-group">
    <h2>预览共享内容</h2>
    <div>
      <p className="small muted">输入 Agent 的本机工作目录，查看它开新对话时能读到什么。留空只看全局记忆。手动预览不会改变客户端的「已读取」状态。</p>
      <form className="row" onSubmit={check}>
        <input className="flex-1" aria-label="本机工作目录" placeholder="本机工作目录" value={cwd} disabled={busy}
          onChange={e => {setCwd(e.target.value); setPreview(null); setError('')}}/>
        <button className="btn" disabled={busy}>{busy ? '读取中…' : '预览记忆'}</button>
      </form>
      {error && <p role="alert">{error}</p>}
      {preview && preview.version === version && <div className="stack" role="status">
        {preview.masked && <p className="small muted">目录含脱敏片段，无法识别项目。可在项目设置中添加可识别的本机路径。</p>}
        <div className="row"><strong>{preview.projectName ? '匹配项目 · ' + preview.projectName : '仅全局记忆'}</strong>
          {!preview.projectName && cwd.trim() && <button className="settings-link" onClick={()=>go('projects',project ? {id:project.id,tab:'rules'} : {})}>检查项目路径</button>}
        </div>
        {preview.memories.length === 0 && <p className="small muted">此范围暂无可共享的记忆。</p>}
        {preview.memories.map((m,i) => <div key={i} className="agent-memory">
          <small>{m.project_id ? '项目' : '全局'}</small>
          <div><strong>{m.title}</strong>{m.title !== m.content && <p>{m.content}</p>}</div>
        </div>)}
      </div>}
    </div>
  </section>
}

export function AgentAccess() {
  const { go, stats, toast } = useHub()
  const status = useAgents()
  const [pending, setPending] = useState(null)
  const [busy, setBusy] = useState(false)
  const summary = summarizeAgents(status)
  async function apply() {
    setBusy(true)
    const current = pending
    try {
      const { client, installed } = await api('/agents', 'POST', { client: current.client, action: current.action, confirm: true })
      const suffix = !installed
        ? ' 已移除接入配置'
        : current.mode === 'update'
          ? ' 已更新配置，等待客户端下次启动读取'
          : ' 已写入配置，等待首次读取'
      toast(clients[client].name + suffix)
      setPending(null)
      await status.read()
    } catch (err) { toast(err.message, 'error') }
    finally { setBusy(false) }
  }
  return <div className="agent-access-settings" data-editing={Boolean(pending)}>
    <section className="mh-group">
      <h2>新对话自动读记忆</h2>
      <div>
        <p>选中常用的 Agent，接入一次。以后在同一项目目录打开新对话，它就能读取全局偏好和项目记忆。</p>
        <p className="small muted">每次最多取最近 4 条全局和 8 条项目记忆的摘要。只共享已生效且无冲突的内容。「已读取」仅记录客户端启动时的实际读取，无法证明模型是否采纳，手动预览不会改变该状态。</p>
        <div className="row agent-access-summary" role="status">
          {summary.label && <Badge tone={summary.tone}>{summary.label}</Badge>}
          <button className="settings-link" onClick={()=>go('settings',{section:'devices'})}>设置自动导入</button>
          {stats.candidates > 0 && <button className="settings-link" onClick={()=>go('memories',{status:'candidate'})}>审核 {stats.candidates} 条记忆</button>}
          <button className="btn ghost sm ml-auto" disabled={!!pending} onClick={status.read}><RefreshCw/>刷新配置</button>
        </div>
        {!status.data && !status.unavailable ? <Loading/> : status.unavailable ? <ErrorBox error={status.unavailable} retry={status.read}/> :
          status.data.map(item => {
            const { client, installed, foreign, outdated, error } = item
            const {name, icon, target, next} = clients[client]
            const state = agentState(item)
            const isOutdated = Boolean(installed && outdated)
            const confirmMode = pending?.client === client ? pending.mode : null
            return <div className="agent-config" key={client}>
              <div className="between">
                <strong className="row"><SourceIcon id={icon}/>{name}</strong>
                <div className="row">
                  <Badge tone={state.tone}>{state.label}</Badge>
                  {isOutdated && <button className="btn sm primary" disabled={!!pending || !!error}
                    aria-label={'更新 ' + name} onClick={()=>setPending({client, action:'enable', mode:'update'})}>更新</button>}
                  <button className={'btn sm ' + (installed ? '' : 'primary')} disabled={!!pending || !!error || (foreign && !installed)}
                    aria-label={(installed ? '移除 ' : '接入 ') + name}
                    onClick={()=>setPending({client, action: installed ? 'disable' : 'enable', mode: installed ? 'remove' : 'enable'})}>
                    {installed ? '移除' : '接入'}
                  </button>
                </div>
              </div>
              {(error || installed || foreign) && <p className="small muted">
                {error || (state.key === 'read' ? state.detail : installed ? `${state.detail}${next}` : state.detail)}
              </p>}
              {confirmMode && <div className="mh-review stack" role="group" aria-label={'确认配置 ' + name}>
                <p>{confirmMode === 'remove'
                  ? `将从 ${target} 移除 Memory Hub 的接入配置，重启客户端后生效。`
                  : confirmMode === 'update'
                    ? `将更新 ${target} 中的 Memory Hub 接入配置，并保留其他配置。重启或重新信任后生效。`
                    : `将在 ${target} 中${client === 'alma' ? '安装插件' : '添加会话启动命令'}。共享记忆会随对话交给该客户端使用的模型。`}</p>
                {confirmMode !== 'remove' && <p className="small muted">{next}</p>}
                <div className="row">
                  <button className="btn primary" disabled={busy} onClick={apply}>
                    {busy ? '处理中…' : confirmMode === 'remove' ? '确认移除' : confirmMode === 'update' ? '确认更新' : '确认接入'}
                  </button>
                  <button className="btn" disabled={busy} onClick={()=>setPending(null)}>取消</button>
                </div>
              </div>}
            </div>
          })}
        <button className="settings-link row self-start" onClick={()=>go('settings',{section:'mcp'})}>其他客户端可通过 MCP 按需查询<ArrowRight size={14}/></button>
      </div>
    </section>
    <Preview/>
  </div>
}
