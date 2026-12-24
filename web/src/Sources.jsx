import React, { useRef, useState } from 'react'
import { FileText, MessagesSquare, SquareTerminal, Terminal, Waves, X } from 'lucide-react'
import { num, sourceName, sourceOrder, useHub } from './shared.jsx'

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

export function defaultSelection(data) {
  return data?.sources.length ? data.sources : sourceOrder
}

export function supportsAutoRemember(data) {
  return typeof data?.autoRemember === 'boolean'
}

export function isFirstAutoConfig(data) {
  return Boolean(data && !data.enabled && !data.sources?.length && !data.lastScanAt && !data.lastOrganizedAt)
}

export function defaultAutoRemember(data) {
  if (!supportsAutoRemember(data)) return false
  return isFirstAutoConfig(data) ? true : data.autoRemember
}

export function AutoRememberField({ checked, disabled, onChange }) {
  return <label className="auto-remember-field">
    <input type="checkbox" name="autoRemember" aria-label="自动记住明确的项目决定"
      checked={checked} disabled={disabled} onChange={event => onChange(event.target.checked)}/>
    <span>
      <strong>自动记住明确的项目决定</strong>
      <small>{checked
        ? '明确的项目决定直接写入可共享的项目记忆，其余候选和模型结果仍待审核，可随时编辑、遗忘或关闭。'
        : '关闭后，新增消息仅生成待审核候选。'}</small>
    </span>
  </label>
}

export function SourceChoices({ chosen, change, disabled }) {
  const { sources } = useHub()
  const counts = new Map(sources.map(row => [row.source, row.session_count]))
  const recorded = sourceOrder.filter(id => counts.get(id) > 0)
  const all = chosen.length === sourceOrder.length
  return <>
    <div className="source-actions between">
      <strong aria-live="polite">{all ? '已全选' : '已选'} {chosen.length} 个来源</strong>
      <div className="row">
        {recorded.length > 0 && recorded.length < sourceOrder.length &&
          <button disabled={disabled} onClick={() => change(recorded)}>仅选有记录的 {recorded.length} 个</button>}
        <button disabled={disabled || all} onClick={() => change(sourceOrder)}>全选</button>
        <button disabled={disabled || !chosen.length} onClick={() => change([])}>清空</button>
      </div>
    </div>
    <div className="source-options" role="group" aria-label="本机来源">
      {sourceOrder.map(id => <label key={id}>
        <SourceIcon id={id}/>
        <span>{sourceName(id)}
          {counts.get(id) > 0 && <small>{num(counts.get(id))} 个会话</small>}
        </span>
        <input type="checkbox" value={id} aria-label={sourceName(id)} disabled={disabled} checked={chosen.includes(id)}
          onChange={event => change(event.target.checked ? [...chosen, id] : chosen.filter(item => item !== id))}/>
      </label>)}
    </div>
  </>
}

export function ImportDialog({ automatic, collection, onEnabled }) {
  const { close, sync, syncing, go, toast } = useHub()
  const { data, busy, post, failure, unavailable } = collection
  const [draft, select] = useState(null)
  const [rememberDraft, setRememberDraft] = useState(null)
  const chosen = draft ?? defaultSelection(data)
  const hasAutoRemember = automatic && supportsAutoRemember(data)
  const remember = rememberDraft ?? defaultAutoRemember(data)
  const firstConfig = automatic && isFirstAutoConfig(data)
  const panel = useRef(null)
  const locked = Boolean(busy || syncing)
  async function submit() {
    if (!automatic) {
      close()
      return sync(chosen)
    }
    const body = { enabled:true, sources:chosen, idleMinutes:data.idleMinutes,
      ...(hasAutoRemember ? { autoRemember: remember } : {}) }
    const result = await post(body)
    if (!result?.enabled || !panel.current) return
    if (result.lastError) {
      close()
      toast(result.lastError,'error')
      go('settings',{section:'devices'})
      return
    }
    if (firstConfig && onEnabled) {
      onEnabled({ sources: result.sources, autoRemember: result.autoRemember, hasAutoRemember })
      return
    }
    close()
    toast('自动导入已开启，今后有新对话会自动更新')
  }
  return <div className="source-picker" ref={panel}>
    <div className="between"><h2>{automatic ? (data.sources.length ? '恢复自动导入' : '自动导入本机对话') : '导入本机历史'}</h2>
      <button className="icon-btn" onClick={close} aria-label="关闭"><X/></button>
    </div>
    {automatic ? <p className="muted">{hasAutoRemember
      ? `已有会话可立即搜索。新对话自动导入，空闲 ${data.idleMinutes} 分钟后整理待审核内容。`
      : `先导入已有会话，之后有变化就更新。对话空闲 ${data.idleMinutes} 分钟后，新消息会整理成待审核记忆。已生效的记忆可被已接入的 Agent 在新对话中读取。`}</p>
      : <p className="muted">仅读取一次所选来源的本机历史。<button className="settings-link" onClick={()=>go('settings',{section:'devices'})}>设置自动导入</button></p>}
    {automatic && data.summaries?.provider && data.summaries.provider !== 'off' &&
      <p className="sync-error">后台模型摘要已开启，所选来源的新增消息片段会发送给已配置的模型。</p>}
    <SourceChoices chosen={chosen} change={select} disabled={locked}/>
    {hasAutoRemember && <AutoRememberField checked={remember} disabled={locked} onChange={setRememberDraft}/>}
    {automatic && (failure || unavailable) && <p role="alert">{failure || unavailable}</p>}
    <div className="between source-submit">
      <span className="small muted">{chosen.length ? '自动跳过本机未找到的来源' : '请至少选择一个来源'}</span>
      <button className="btn primary" disabled={!chosen.length || locked || (automatic && !!unavailable)} onClick={submit}>
        {locked ? '导入中…' : automatic ? (data.sources.length ? '确认恢复' : '确认开启') : '导入所选来源'}
      </button>
    </div>
  </div>
}
