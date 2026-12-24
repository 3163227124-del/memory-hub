export function iso(value) {
  if (typeof value === 'string' && /^\d+$/.test(value)) value = Number(value);
  if (typeof value === 'number') {
    if (value >= 1e17) value /= 1e6;
    else if (value >= 1e14) value /= 1e3;
    else if (value < 1e11) value *= 1000;
  } else if (typeof value !== 'string' || !value) return null;
  const date = new Date(value);
  return Number.isFinite(date.valueOf()) ? date.toISOString() : null;
}

export function text(value) {
  if (typeof value === 'string') return value.trim();
  if (!Array.isArray(value)) return '';
  return value.filter(p => ['text', 'input_text', 'output_text'].includes(p?.type) && typeof p.text === 'string')
    .map(p => p.text).join('\n').trim();
}

// Remove known machine-injected blocks while retaining surrounding human text.
export function bodyText(value) {
  const body = text(value).replace(/<(system-reminder|environment_context|user_instructions|developer_instructions|collaboration_mode|turn_aborted|subagent_notification|app-context|permissions instructions|hook_context|session_context)\b[^>]*>[\s\S]*?(?:<\/\1>|$)/gi, '\n').trim();
  return stripSharedContext(body);
}

// Alma can store the transformed turn. Strip the generated context before
// indexing, so it never becomes evidence or a fresh decision on another device.
export function stripSharedContext(body) {
  if (!body.startsWith('Memory Hub ·')) return body;
  const match = /^Memory Hub ·[^\r\n]*\r?\n(\{[^\r\n]+\})\r?\n\r?\n用户本次消息\r?\n/.exec(body);
  if (!match || match[0].length > 5000) return body;
  try {
    const data = JSON.parse(match[1]);
    if (Array.isArray(data.global) && Array.isArray(data.project)) return body.slice(match[0].length);
  } catch { /* Preserve user text that happens to start with the product name. */ }
  return body;
}

export function privateSession(row) {
  return row?.visibility === 'private' ||
    [row?.is_incognito, row?.incognito, row?.isIncognito, row?.private, row?.is_private, row?.isPrivate]
      .some(v => [true, 1, '1', 'true'].includes(v));
}

export function session(raw_path, id, title, cwd, model, start, end, messages) {
  const started_at = iso(start) || messages.find(m => m.timestamp)?.timestamp || iso(end);
  return {
    external_id: String(id), title: text(title) || messages.find(m => m.role === 'user')?.content.slice(0, 80) || '未命名会话',
    cwd: text(cwd) || null, model: text(model) || null, started_at,
    updated_at: iso(end) || messages.findLast(m => m.timestamp)?.timestamp || started_at,
    raw_path, messages,
  };
}
