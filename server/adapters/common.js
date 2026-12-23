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
  return text(value).replace(/<(system-reminder|environment_context|user_instructions|developer_instructions|collaboration_mode|turn_aborted|subagent_notification|app-context|permissions instructions)\b[^>]*>[\s\S]*?(?:<\/\1>|$)/gi, '\n').trim();
}

export function privateSession(row) {
  return [row?.is_incognito, row?.incognito, row?.isIncognito].some(v => [true, 1, '1', 'true'].includes(v));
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
