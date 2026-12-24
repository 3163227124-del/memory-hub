import { fileURLToPath } from 'node:url';
import { iso, privateSession, session, text, bodyText } from './common.js';

function parse(value, warn) {
  try {
    const data = JSON.parse(value);
    if (data && typeof data === 'object') return data;
  } catch {}
  warn('部分记录格式异常，已跳过', true);
  return null;
}

function projection(db, table, names) {
  const columns = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map(c => c.name));
  return names.filter(name => columns.has(name)).join(', ');
}

function add(messages, role, body, time, id) {
  const content = bodyText(body);
  if (content && ['user', 'assistant'].includes(role)) {
    messages.push({ ...(id ? { id } : {}), role, content, timestamp: iso(time) });
  }
}

export function* alma(db, path, warn) {
  try {
    if (!db.prepare('SELECT 1 FROM memories LIMIT 1').get()) {
      warn('Alma memories 表为空，已启用 chat_threads / chat_messages 只读采集', false);
    }
  } catch { warn('Alma 记忆表无法读取', true); }
  const workspaces = new Map();
  try {
    for (const w of db.prepare('SELECT id, path FROM workspaces').iterate()) workspaces.set(w.id, w.path);
  } catch { warn('Alma 工作区信息不可用', true); }
  const fields = projection(db, 'chat_messages', ['id', 'message', 'timestamp', 'created_at', 'parent_tool_call_id']);
  const order = fields.includes('timestamp') ? 'timestamp, rowid' : 'rowid';
  const rows = db.prepare(`SELECT ${fields} FROM chat_messages WHERE thread_id = ? ORDER BY ${order}`);
  const threads = projection(db, 'chat_threads', ['id', 'title', 'workspace_id', 'model', 'created_at', 'updated_at',
    'is_incognito', 'isIncognito', 'incognito', 'private', 'is_private', 'isPrivate', 'visibility']);
  for (const t of db.prepare(`SELECT ${threads} FROM chat_threads`).iterate()) {
    if (!t.id || privateSession(t)) continue;
    const messages = [];
    for (const row of rows.iterate(t.id)) {
      if (row.parent_tool_call_id) continue;
      const m = parse(row.message, warn);
      if (!m || privateSession(m) || m.isMeta || m.isSynthetic || m.hidden) continue;
      add(messages, m.role, m.parts ?? m.content, row.timestamp || row.created_at, row.id || m.id);
    }
    yield session(path, t.id, t.title, workspaces.get(t.workspace_id), t.model, t.created_at, t.updated_at, messages);
  }
}

export function* orca(db, path, warn) {
  const columns = new Set(db.prepare('PRAGMA table_info(journal_items)').all().map(c => c.name));
  const fields = ['item_id', 'hidden', 'subagent_row', 'kind', 'message_role', 'payload_json', 'detail_json', 'prompt', 'assistant_prose']
    .filter(key => columns.has(key));
  const order = ['ordinal', 'sequence', 'rowid'].find(k => columns.has(k)) || 'rowid';
  const rows = db.prepare(`SELECT ${fields.join(',')} FROM journal_items WHERE session_id = ? ORDER BY ${order}`);
  for (const row of db.prepare('SELECT session_id, record_json FROM agent_session_records').iterate()) {
    const r = parse(row.record_json, warn);
    if (!r) continue;
    const id = r.sessionId || row.session_id;
    if (!id || privateSession(r)) continue;
    const messages = [];
    for (const item of rows.iterate(id)) {
      if (item.hidden || item.subagent_row || item.kind !== 'message') continue;
      if (item.message_role && !['user','assistant'].includes(item.message_role)) continue;
      if (item.message_role === 'user' && item.prompt === 0) continue;
      if (item.message_role === 'assistant' && item.assistant_prose === 0) continue;
      const payload = parse(item.payload_json || item.detail_json, warn);
      if (!payload) continue;
      const body = payload.body || payload;
      add(messages, item.message_role || body.role, body.blocks ?? body.text ?? body.content,
        payload.observedAt ?? payload.timestamp, item.item_id || payload.itemId);
    }
    // Orca stores a host UUID and workspace path together. Keep only the path for matching.
    const cwd = text(r.launchDirectory || r.location?.cwd || r.location?.path || r.location?.workspaceId || r.location)
      .replace(/^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}::(?=[a-z]:[\\/]|\/)/i,'');
    yield session(path, id, r.conversationName || r.title, cwd, r.options?.model || r.model || r.provider,
      r.createdAt, r.updatedAt, messages);
  }
}

function workspace(value) {
  if (!value) return null;
  try {
    if (value.startsWith('[')) value = JSON.parse(value)[0];
    if (value?.startsWith('file:')) return fileURLToPath(value);
    return text(value);
  } catch { return null; }
}

export function* gemini(db, path, warn) {
  let chunks;
  let reportedEmpty = false;
  try {
    const fields = db.prepare('PRAGMA table_info(conversations_fts)').all();
    const order = fields.some(f => f.name === 'chunk_index') ? 'CAST(chunk_index AS INTEGER)' : 'rowid';
    // Avoid fetching nanosecond counters that exceed SQLite's JS safe integer range.
    const clock = fields.some(f=>f.name === 'last_step_created_at') ? 'CAST(last_step_created_at AS TEXT)' : 'NULL';
    chunks = db.prepare(`SELECT title, workspace, project, user_body, agent_body, ${clock} AS chunk_time
      FROM conversations_fts WHERE conversation_id = ? ORDER BY ${order}`);
  } catch { warn('Gemini 全文索引不可用，已回退到摘要', true); }
  const summary = projection(db, 'conversation_summaries', ['conversation_id', 'title', 'preview', 'workspace_uris',
    'model', 'agent_name', 'created_at', 'last_modified_time', 'is_incognito', 'isIncognito', 'incognito',
    'private', 'is_private', 'isPrivate', 'visibility']);
  for (const r of db.prepare(`SELECT ${summary} FROM conversation_summaries`).iterate()) {
    if (!r.conversation_id || privateSession(r)) continue;
    const messages = [];
    let title = r.title;
    let cwd = workspace(r.workspace_uris);
    let project;
    try {
      for (const chunk of chunks?.iterate(r.conversation_id) ?? []) {
        title ||= chunk.title;
        cwd ||= workspace(chunk.workspace);
        project ||= chunk.project;
        const chunkTime = chunk.chunk_time && chunk.chunk_time !== '0' ? chunk.chunk_time : r.last_modified_time;
        add(messages, 'user', chunk.user_body, chunkTime);
        add(messages, 'assistant', chunk.agent_body, chunkTime);
      }
    } catch { warn('Gemini 部分全文索引无法读取', true); }
    if (!messages.length) {
      if (chunks && !reportedEmpty) {
        warn('Gemini 部分会话的全文索引无正文，已回退到摘要', false);
        reportedEmpty = true;
      }
      add(messages, 'assistant', text(r.preview) || title, r.last_modified_time);
    }
    yield session(path, r.conversation_id, title, cwd || project, r.model || r.agent_name,
      r.created_at, r.last_modified_time, messages);
  }
}
