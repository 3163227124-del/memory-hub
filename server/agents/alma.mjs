// Installed as a standalone Alma transform plugin. Only the workspace path goes
// to the local service. Keep the user's original message and other transforms.
const header = 'Memory Hub · 项目上下文。'

export function activate({ events, chat, workspace }) {
  const subscription = events.on('chat.message.willSend', async (input, output) => {
    const initial = output?.content ?? input?.content
    if (!output || output.cancel || !input?.threadId || typeof initial !== 'string' || !initial.trim()) return
    if (initial.startsWith(header)) return
    try {
      const active = await chat.getActiveThread()
      if (active?.id !== input.threadId) return
      const cwd = workspace?.rootPath || ''
      const messages = await chat.getMessages(input.threadId)
      if (!Array.isArray(messages) || messages.filter(message => message?.role === 'user').length !== 1) return
      const response = await fetch('http://127.0.0.1:4177/api/agents/context', {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(2500),
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cwd, client: 'alma' })
      })
      if (!response.ok) return
      const { context } = await response.json()
      if (typeof context !== 'string' || !context || context.length > 5000 || output.cancel) return
      if ((await chat.getActiveThread())?.id !== input.threadId || (workspace?.rootPath || '') !== cwd) return
      const latest = output.content ?? input.content
      if (typeof latest !== 'string' || !latest.trim() || latest.startsWith(header)) return
      output.content = context + '\n\n用户本次消息\n' + latest
    } catch {
      // The user's message still goes through if the local library is offline.
    }
  })
  return { dispose: () => subscription.dispose() }
}
