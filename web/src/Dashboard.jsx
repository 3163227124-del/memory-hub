import React, { useMemo, useState } from 'react'
import { AlertTriangle, RefreshCw, Sparkles } from 'lucide-react'
import { SourceIcon } from './Sources.jsx'
import { api, Badge, Empty, Heading, num, hasRecords, sourceOrder, sourceName, time, useHub } from './shared.jsx'
import './modules.css'

const statusMeta = {
  healthy: ['导入成功', 'green'], partial: ['部分导入', 'amber'],
  missing: ['未发现', 'slate'], error: ['读取失败', 'rose'],
}
const count = value => value == null ? '—' : num(value)

function alertTarget(text) {
  if (/冲突/.test(text)) return ['conflicts', '查看冲突']
  if (/记忆|提炼|候选|从未被检索/.test(text)) return ['memories', '打开记忆库']
  if (/路径|项目|未更新/.test(text)) return ['projects', '查看项目']
}

export function Coverage() {
  const { sources = [], alerts = [], stats = {}, memories = [], go, open, syncing, refresh, toast, extractHistory, extracting } = useHub()
  const skipped = sources.filter(row => row.status === 'missing' && row.last_sync &&
    !row.session_count && !row.active_count && !row.candidate_count)
  const tracked = sources.filter(row => hasRecords(row) && !skipped.includes(row))
  const [pending, setPending] = useState('')
  const busy = Boolean(pending || syncing || extracting)
  const hasBody = (stats.messages ?? sources.reduce((n, s) => n + (s.message_count || 0), 0)) > 0
  const totals = useMemo(() => {
    const bySource = new Map(), statuses = new Map()
    for (const m of new Map(memories.map(item => [item.id, item])).values()) {
      const source = m.source
      bySource.set(source, (bySource.get(source) || 0) + 1)
      statuses.set(m.status, (statuses.get(m.status) || 0) + 1)
    }
    return { bySource, statuses }
  }, [memories])
  const matchesAlert = (text, source) => text === `${source.source} 同步状态为 ${source.status}` ||
    source.warnings?.some(w => text === `${source.source} · ${w}`)
  const relevantAlerts = alerts.filter(text => !skipped.some(s => matchesAlert(text, s)))
  const otherAlerts = relevantAlerts.filter(text => !tracked.some(s => matchesAlert(text, s)))

  async function retrySource(source) {
    if (busy) return
    setPending(source)
    try {
      const result = await api('/sync', 'POST', { source })
      const status = result.sources?.find(s => s.source === source)?.status
      toast(sourceName(source) + ' · ' + (statusMeta[status]?.[0] || '状态未知'), status === 'error' ? 'error' : 'ok')
      await refresh()
    } catch (error) {
      toast(error.message, 'error')
    } finally {
      setPending('')
    }
  }

  return <div className="mh-tools mh-coverage">
    <Heading title="数据来源">
      <button className="btn" disabled={busy || !hasBody} onClick={extractHistory}><Sparkles />{extracting ? '提炼中…' : '从已导入会话提炼候选记忆'}</button>
      <button className="btn primary" disabled={busy} onClick={() => open('import')}><RefreshCw />{syncing ? '导入中…' : '导入本机历史'}</button>
    </Heading>
    <p className="small muted"><button className="settings-link" onClick={()=>go('settings')}>管理自动导入</button></p>
    <div className="row mh-stats" role="status">
      <span>健康来源 {count(stats.healthy)} / {tracked.length || '—'}</span>
      <span>会话 {count(stats.sessions)}</span><span>消息 {count(stats.messages)}</span>
      <span>脱敏拦截 {count(stats.redactions)}</span><span title="从未被检索的正式记忆">冷记忆 {count(stats.cold)}</span>
      {!hasBody && <span>导入正文后可离线提炼</span>}
    </div>
    <section aria-label="来源导入记录" aria-busy={busy}>
      <div className="mh-source-grid mh-columns" aria-hidden="true">
        <span>来源</span><span>最近成功导入</span><span>会话</span><span>消息</span><span>记忆</span><span>诊断</span><span>操作</span>
      </div>
      {!tracked.length && <Empty title="尚未导入会话" text="使用所选工具产生本机记录后，就可以在这里查看。"/>}
      {sourceOrder.map(source => {
        const s = tracked.find(item => item.source === source)
        if (!s) return null
        const name = sourceName(source)
        const [label, tone] = statusMeta[s?.status] || ['状态未知', 'slate']
        const success = s?.last_success || (s?.status === 'healthy' && s.last_sync)
        const total = totals.bySource.get(source) || 0
        const summaryOnly = s?.session_count > 0 && s.message_count === 0
        return <article className="mh-source-grid" key={source} aria-label={name}>
          <h3><SourceIcon id={source}/>{name}</h3>
          <span className="mh-time" data-label="最近成功导入">{success ? time(success) : '—'}</span>
          <span data-label="会话">{count(s?.session_count)}</span>
          <span data-label="消息">{count(s?.message_count)}</span>
          <span data-label="记忆">{num(total)}</span>
          <div className="mh-status"><Badge tone={tone}>{pending === source ? '读取中…' : label}</Badge></div>
          <div className="row mh-source-actions">
            <button className="btn sm" aria-label={`查看${name}的会话`} onClick={() => go('projects', { source })}>查看会话</button>
            {total > 0 && <button className="btn ghost sm" onClick={() => go('memories', { source })}>记忆</button>}
          </div>
          <div className="row small muted mh-span">
            <span>扫描 {count(s?.scanned)}</span><span>新增 {count(s?.added)} · 更新 {count(s?.updated)}</span>
            <span>正式 {count(s?.active_count)} · 候选 {count(s?.candidate_count)}</span>
            <span>脱敏 {count(s?.redactions)}</span>
            {s?.last_sync && <span>{s.status !== 'healthy' && `最近尝试 ${time(s.last_sync)} · `}{count(s.duration_ms)} ms</span>}
          </div>
          {summaryOnly && <p className="mh-span small">仅有摘要，可查看会话，暂无正文可提炼。</p>}
          {s?.status === 'missing' && <p className="mh-span small muted">{s.last_sync ? '未发现本机记录，请检查客户端安装和数据目录。' : '暂无导入记录，请先导入本机历史。'}</p>}
          {s?.warnings?.map((warning, i) => <p key={i} className="mh-span mh-warning">{warning}</p>)}
          {['error', 'partial'].includes(s?.status) && <div className="row mh-span mh-warning">
            {!s.warnings?.length && <span>{label}，请检查本机来源目录和访问权限。</span>}
            <button className="btn sm" disabled={busy} onClick={() => retrySource(source)}>重试 {name}</button>
          </div>}
        </article>
      })}
    </section>
    {skipped.length > 0 && <details className="small muted">
      <summary>已跳过 {skipped.length} 个未找到本机记录的来源</summary>
      <p>{skipped.map(row => sourceName(row.source)).join('、')}</p>
    </details>}
    <div className="row mh-stats">
      {Object.entries({ active: '正式', candidate: '待审', superseded: '已替代', forgotten: '已遗忘' }).map(([key, label]) =>
        <button key={key} className="btn ghost sm" onClick={() => go('memories', { status: key })}>{label} {num(totals.statuses.get(key))}</button>)}
    </div>
    <section className="mh-rules">
      <h2>诊断</h2>
      <p className="small muted">共 {relevantAlerts.length} 条告警，来源告警列在对应行。</p>
      {otherAlerts.map((text, i) => {
        const target = alertTarget(text)
        return <div key={i} className="row mh-warning"><AlertTriangle size={16} /><span className="flex-1">{text}</span>
          {target && <button className="btn sm" onClick={() => go(target[0])}>{target[1]}</button>}
        </div>
      })}
    </section>
  </div>
}
