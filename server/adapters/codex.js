import { createReadStream } from 'node:fs';
import { lstat, readdir } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { createInterface } from 'node:readline';
import { iso, privateSession, session, bodyText as text } from './common.js';

async function* files(dir, warn) {
  let entries;
  try { entries = await readdir(dir, { withFileTypes: true }); }
  catch { warn('Codex 部分会话目录无法读取', true); return; }
  for (const entry of entries) {
    if (/^(?:secrets?|auth|providers|credentials?|mcp_oauth_tokens|caller-keys|.*[.-]key)(?:\.|$)/i.test(entry.name)) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) yield* files(path, warn);
    else if (entry.isFile() && /^rollout-[\w.-]+\.jsonl$/i.test(entry.name)) yield path;
  }
}

const injected = /^(?:#\s*AGENTS\.md instructions\b|<(?:environment_context|permissions instructions|instructions|user_instructions|developer_instructions|turn_aborted|collaboration_mode|skill|subagent_notification|system-reminder|app-context|context|untrusted_text)\b)/i;

async function rollout(root, path, warn) {
  let meta = {}, cwd, model, first, last, broken = false;
  const messages = [];
  const input = createReadStream(path, { encoding: 'utf8' });
  try {
    for await (const line of createInterface({ input, crlfDelay: Infinity })) {
      if (!line.trim()) continue;
      let record;
      try { record = JSON.parse(line.trim()); }
      catch { broken = true; continue; }
      const p = record?.payload;
      if (!p || typeof p !== 'object') continue;
      const timestamp = iso(record.timestamp || p.timestamp);
      first ||= timestamp;
      last = timestamp || last;
      if (record.type === 'session_meta') {
        if (privateSession(p)) return;
        meta = p;
        cwd ||= p.cwd;
        model ||= p.model;
      } else if (record.type === 'turn_context') {
        cwd ||= p.cwd;
        model = p.model || model;
      } else {
        let role, content;
        const event = record.type === 'event_msg';
        if (event && ['user_message', 'agent_message'].includes(p.type)) {
          role = p.type === 'user_message' ? 'user' : 'assistant';
          content = text(p.message);
        } else if (record.type === 'response_item' && p.type === 'message') {
          role = p.role;
          content = text(p.content);
        }
        if (privateSession(p) || p.isSynthetic || p.isMeta || p.hidden) continue;
        if (!['user', 'assistant'].includes(role) || !content || (role === 'user' && injected.test(content))) continue;
        // Codex often emits both an event and a response item for the same utterance.
        const previous = messages.at(-1);
        if (previous && previous.event === !event && previous.role === role && previous.content === content) {
          previous.event = null;
          previous.id ||= p.id;
          continue;
        }
        messages.push({ role, content, timestamp, id: p.id, event });
      }
    }
  } finally { input.destroy(); }
  if (broken) warn('Codex 会话中有损坏的行，已跳过', true);
  if (!messages.length && !meta.id && !meta.session_id) return;
  for (const m of messages) delete m.event;
  // Child threads share session_id with the parent, but each rollout has its own id.
  // Older exports only include session_id.
  const record = session(path, meta.id || meta.session_id || relative(root, path), meta.title,
    cwd, model, meta.timestamp || first, last, messages);
  // Delegated tasks appear as user turns in a child rollout. Retain them for
  // local history, but never infer the user's decisions from them.
  if (meta.parent_thread_id || meta.source?.subagent || meta.source === 'subagent') record.delegated = true;
  return record;
}

export async function* codex(root, warn, cache) {
  const seen = new Set();
  for await (const path of files(root, warn)) {
    let result, stamp;
    try {
      if (cache) {
        const info = await lstat(path, { bigint: true });
        if (!info.isFile()) continue;
        stamp = [info.ino, info.size, info.mtimeNs, info.ctimeNs].join(':');
        const prior = cache.previous.get(path);
        if (prior?.stamp === stamp && !seen.has(prior.id)) {
          // Preserve the same first-file-wins rule as a full import.
          seen.add(prior.id);
          cache.next.set(path, prior);
          continue;
        }
      }
      result = await rollout(root, path, warn);
    }
    catch { warn('Codex 部分会话文件无法读取', true); continue; }
    if (!result || seen.has(result.external_id)) continue;
    seen.add(result.external_id);
    if (cache) cache.next.set(path, { stamp, id: result.external_id });
    yield result;
  }
}
