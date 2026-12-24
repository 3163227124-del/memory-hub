import { DatabaseSync } from 'node:sqlite'
import { sharedContext } from './context.mjs'
import { refreshBeforeRead, reportRead } from './refresh.mjs'

// SessionStart receives metadata only. Never read the transcript or create a missing DB.
async function start() {
  let text = ''
  process.stdin.setEncoding('utf8')
  for await (const chunk of process.stdin) {
    text += chunk
    if (text.length > 65536) return {}
  }
  const event = JSON.parse(text.replace(/^\uFEFF/, ''))
  if (!event || typeof event !== 'object' || event.hook_event_name !== 'SessionStart' || typeof event.cwd !== 'string') return {}
  // Codex and Claude retain the original context on resume. Gemini CLI
  // reconstructs a resumed conversation without its original hook context.
  const client = process.argv[3]
  if (event.source === 'fork' || (event.source === 'resume' && client !== 'gemini')) return {}
  const file = process.argv[2]
  if (!file) return {}
  const db = new DatabaseSync(file, { readOnly: true })
  try {
    db.exec('PRAGMA busy_timeout=250')
    await refreshBeforeRead(db)
    db.exec('BEGIN')
    const { context: additionalContext, memories } = sharedContext(db, event.cwd)
    db.exec('COMMIT')
    await reportRead(db, client, memories.length)
    if (additionalContext) return { hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext } }
    return {}
  } finally {
    db.close()
  }
}

const result = await start().catch(() => ({}))
process.stdout.write(JSON.stringify(result) + '\n')
