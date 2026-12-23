import { constants } from 'node:fs';
import { lstat, open, readdir } from 'node:fs/promises';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { bodyText, iso, privateSession, session } from './common.js';

const MAX_FILE_BYTES = 16 * 1024 * 1024;
const MAX_LINE_BYTES = 2 * 1024 * 1024;
const MAX_READ_CHUNK = 64 * 1024;

const sensitive = /(?:^|[. _-])(?:o?auth(?:2|tokens?)?|secrets?|creds?|credentials?|providers?|tokens?|keys?|api[_-]?keys?|passwords?|pem|pfx|p12|jks)(?:[. _-]|$)/i;
const injected = /^(?:#\s*AGENTS\.md instructions\b|\[Request interrupted by user\b|<(?:command-(?:name|message|args)|local-command-[\w-]+|bash-[\w-]+|task-notification|teammate-message|ide_[\w-]+|skill|context|instructions|untrusted_text)\b)/i;
const strippedBlocks = /<(system|system_reminder|developer|thinking|think|reasoning|tool_call|tool_calls|tool_use|tool_result|hook_context|session_context|user_info|attached_files|open_and_recently_viewed_files|cursor_rules_context|rules|project_layout|git_status|manually_attached_skills|terminal_files_information|workspace_context)\b[^>]*>[\s\S]*?(?:<\/\1>|$)/gi;
const syntheticSource = /^(?:system|skill(?:[-_].*)?|hook|synthetic|internal|subagent|tool|cron|automation)$/i;
const txtUserMarker = /^user:(?:\s+(.*)|\s*)$/i;
const txtAssistantMarker = /^(?:assistant:(?:\s+(.*)|\s*)|A:(?:\s+(.*)|\s*))$/;
const txtSkipMarker = /^(?:\[(?:tool[ _-]?call|tool[ _-]?result|thinking|think|reasoning|redacted)\b[^\]]*\]|(?:system|tool|developer):(?:\s|$))/i;
const privateFields = ['private', 'is_private', 'isPrivate'];

const string = value => typeof value === 'string' ? value.trim() : '';
const object = value => Boolean(value && typeof value === 'object' && !Array.isArray(value));

function confidential(row) {
  return privateSession(row) || privateFields.some(key => [true, 1, '1', 'true'].includes(row?.[key])) ||
    row?.visibility === 'private';
}

function hidden(row) {
  return row?.hidden || row?.isHidden || row?.isMeta || row?.isSynthetic || row?.synthetic || row?.ignored ||
    row?.isSystem || row?.isThinking || row?.thought || row?.isVisible === false;
}

function prose(value) {
  if (Array.isArray(value)) {
    value = value.flatMap(part => {
      if (!object(part) || hidden(part) || confidential(part) || part.type !== 'text') return [];
      return typeof part.text === 'string' ? [part.text] : [];
    }).join('\n');
  }
  const content = bodyText(value)
    .replace(strippedBlocks, '\n')
    .replace(/<\/?user_query\b[^>]*>/gi, '\n')
    .trim();
  return injected.test(content) ? '' : content;
}

function add(messages, role, content, time, id) {
  if (!content || !['user', 'assistant'].includes(role)) return;
  messages.push({ ...(string(id) ? { id: string(id) } : {}), role, content, timestamp: iso(time) });
}

function parseObject(line, warn) {
  try {
    const row = JSON.parse(line);
    if (object(row)) return row;
  } catch {}
  warn('部分会话记录损坏，已跳过', true);
  return null;
}

async function checkRoot(dir) {
  if (!dir || typeof dir !== 'string') throw new Error();
  const target = resolve(dir);
  if (sensitive.test(basename(target))) throw new Error();
  const parents = [];
  for (let current = dirname(target); current !== dirname(current); current = dirname(current)) parents.push(current);
  for (const current of parents.reverse()) {
    const info = await lstat(current);
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error();
  }
  const stat = await lstat(target);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error();
}

async function isSafeDirectory(path, warn) {
  try {
    const stat = await lstat(path);
    return stat.isDirectory() && !stat.isSymbolicLink();
  } catch (err) {
    if (err.code !== 'ENOENT') warn('部分会话目录无法读取', true);
    return false;
  }
}

async function listEntries(dir, warn) {
  try { return await readdir(dir, { withFileTypes: true }); }
  catch { warn('部分会话目录无法读取', true); return []; }
}

async function openSafeFile(filePath, warn, allowMissing = false) {
  let info;
  try { info = await lstat(filePath, { bigint: true }); }
  catch (err) {
    if (!(allowMissing && err.code === 'ENOENT')) warn('部分会话文件无法读取', true);
    return null;
  }
  if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1n) return null;
  if (info.size > BigInt(MAX_FILE_BYTES)) {
    warn('部分会话文件超过大小上限，已跳过', true);
    return null;
  }
  let handle;
  try {
    handle = await open(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const opened = await handle.stat({ bigint: true });
    if (!opened.isFile() || opened.nlink !== 1n || opened.dev !== info.dev || opened.ino !== info.ino) {
      await handle.close();
      return null;
    }
    if (opened.size > BigInt(MAX_FILE_BYTES)) {
      await handle.close();
      warn('部分会话文件超过大小上限，已跳过', true);
      return null;
    }
    return handle;
  } catch {
    await handle?.close().catch(() => {});
    warn('部分会话文件无法读取', true);
    return null;
  }
}

async function* readLines(handle, warn) {
  const chunk = Buffer.allocUnsafe(MAX_READ_CHUNK);
  let totalBytes = 0;
  let lineParts = [];
  let lineBytes = 0;
  let droppingLine = false;
  let firstLine = true;
  let warnedLong = false;

  const emit = () => {
    const raw = lineParts.length === 1 ? lineParts[0] : Buffer.concat(lineParts, lineBytes);
    const text = raw.toString('utf8').replace(/\r$/, '');
    if (firstLine) {
      firstLine = false;
      return text.replace(/^\uFEFF/, '');
    }
    return text;
  };

  while (true) {
    const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
    if (!bytesRead) break;
    totalBytes += bytesRead;
    if (totalBytes > MAX_FILE_BYTES) {
      const error = new Error();
      error.code = 'EFILETOOLARGE';
      throw error;
    }
    const view = chunk.subarray(0, bytesRead);
    let start = 0;
    while (start < bytesRead) {
      const newline = view.indexOf(0x0a, start);
      const end = newline === -1 ? bytesRead : newline;
      if (!droppingLine && end > start) {
        const pieceBytes = end - start;
        if (lineBytes + pieceBytes > MAX_LINE_BYTES) {
          lineParts = [];
          lineBytes = 0;
          droppingLine = true;
          if (!warnedLong) {
            warn('部分会话记录过长，已跳过', true);
            warnedLong = true;
          }
        } else {
          lineParts.push(Buffer.from(view.subarray(start, end)));
          lineBytes += pieceBytes;
        }
      }
      if (newline === -1) break;
      if (!droppingLine) yield emit();
      lineParts = [];
      lineBytes = 0;
      droppingLine = false;
      start = newline + 1;
    }
  }
  if (!droppingLine && lineBytes > 0) yield emit();
}

async function* cursorFiles(root, warn) {
  for (const project of await listEntries(root, warn)) {
    if (!project.isDirectory() || project.isSymbolicLink() || project.name.startsWith('.') || sensitive.test(project.name)) continue;
    const projectDir = join(root, project.name);
    if (!await isSafeDirectory(projectDir, warn)) continue;
    const transcriptsDir = join(projectDir, 'agent-transcripts');
    if (!await isSafeDirectory(transcriptsDir, warn)) continue;
    const candidates = [];
    for (const entry of await listEntries(transcriptsDir, warn)) {
      if (entry.isSymbolicLink() || entry.name.startsWith('.') || sensitive.test(entry.name)) continue;
      if (entry.isFile() && /^[\w-]+\.(?:jsonl|txt)$/i.test(entry.name)) {
        const ext = extname(entry.name).toLowerCase();
        const stem = basename(entry.name, extname(entry.name));
        candidates.push({ path: join(transcriptsDir, entry.name), stem, ext, rank: ext === '.jsonl' ? 1 : 3 });
      } else if (entry.isDirectory() && /^[\w-]+$/i.test(entry.name) && entry.name.toLowerCase() !== 'subagents') {
        const sessionDir = join(transcriptsDir, entry.name);
        if (!await isSafeDirectory(sessionDir, warn)) continue;
        const expectedJsonl = `${entry.name.toLowerCase()}.jsonl`;
        const expectedTxt = `${entry.name.toLowerCase()}.txt`;
        for (const inner of await listEntries(sessionDir, warn)) {
          if (!inner.isFile() || inner.isSymbolicLink() || inner.name.startsWith('.') || sensitive.test(inner.name)) continue;
          const lower = inner.name.toLowerCase();
          if (lower === expectedJsonl) {
            candidates.push({ path: join(sessionDir, inner.name), stem: entry.name, ext: '.jsonl', rank: 0 });
          } else if (lower === expectedTxt) {
            candidates.push({ path: join(sessionDir, inner.name), stem: entry.name, ext: '.txt', rank: 2 });
          }
        }
      }
    }
    // Prefer .jsonl over legacy .txt for the same session stem, matching Gemini migration handling.
    const nestedJsonlStems = new Set(candidates.filter(item => item.rank === 0).map(item => item.stem.toLowerCase()));
    const jsonlStems = new Set(candidates.filter(item => item.ext === '.jsonl').map(item => item.stem.toLowerCase()));
    candidates.sort((a, b) => a.rank - b.rank || a.path.localeCompare(b.path));
    for (const item of candidates) {
      if (item.rank === 1 && nestedJsonlStems.has(item.stem.toLowerCase())) continue;
      if (item.ext === '.txt' && jsonlStems.has(item.stem.toLowerCase())) continue;
      yield item;
    }
  }
}

async function* copilotFiles(root, warn) {
  for (const entry of await listEntries(root, warn)) {
    if (!entry.isDirectory() || entry.isSymbolicLink() || !/^[a-zA-Z0-9][\w.-]*$/.test(entry.name) || sensitive.test(entry.name)) continue;
    const sessionDir = join(root, entry.name);
    if (!await isSafeDirectory(sessionDir, warn)) continue;
    yield { path: join(sessionDir, 'events.jsonl'), stem: entry.name, ext: '.jsonl', allowMissing: true };
  }
}

async function parseCursorJsonl(handle, path, stem, warn) {
  let id, cwd, model, start, end;
  const messages = [];
  for await (const rawLine of readLines(handle, warn)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    const row = parseObject(trimmed, warn);
    if (!row) continue;
    const m = object(row.message) ? row.message : null;
    if (confidential(row) || confidential(m)) return null;
    if (hidden(row) || hidden(m)) continue;
    if (row.isSidechain || row.isCompactSummary || row.isApiErrorMessage || row.toolUseResult ||
        row.parent_tool_use_id || row.parentToolCallId || row.agentId) continue;
    if (row.type && !['user', 'assistant', 'message'].includes(row.type)) continue;
    const rowSession = string(row.sessionId) || string(row.session_id);
    if (id && rowSession && id !== rowSession) throw new Error();
    id ||= rowSession;
    cwd ||= string(row.cwd) || string(m?.cwd);
    const role = string(row.role) || string(m?.role) || (['user', 'assistant'].includes(row.type) ? row.type : '');
    if (row.role && m?.role && row.role !== m.role) continue;
    if (!['user', 'assistant'].includes(role) || m?.model === '<synthetic>') continue;
    const body = m ? m.content : row.content;
    const content = prose(body);
    const time = row.timestamp ?? row.createdAt ?? row.created_at ?? m?.timestamp;
    if (role === 'assistant') model = string(m?.model) || string(row.model) || model;
    if (content) {
      const isoTime = iso(time);
      start ||= isoTime;
      end = isoTime || end;
      add(messages, role, content, time, string(row.uuid) || string(row.id) || string(m?.id));
    }
  }
  if (!messages.length) return null;
  return session(path, id || stem, null, cwd, model, start, end, messages);
}

async function parseCursorTxt(handle, path, stem, warn) {
  let role = null;
  let mode = 'skip';
  let inUserQuery = false;
  let sawContent = false;
  let sawRole = false;
  let buffer = [];
  const messages = [];

  const flush = () => {
    if (role && buffer.length) {
      add(messages, role, prose(buffer.join('\n')), null);
    }
    buffer = [];
  };

  const trackUserQuery = line => {
    const lower = line.toLowerCase();
    const openIndex = lower.lastIndexOf('<user_query');
    const closeIndex = lower.lastIndexOf('</user_query>');
    if (openIndex > closeIndex) inUserQuery = true;
    else if (closeIndex > openIndex) inUserQuery = false;
  };

  for await (const line of readLines(handle, warn)) {
    if (line.trim()) sawContent = true;
    if (inUserQuery) {
      buffer.push(line);
      trackUserQuery(line);
      continue;
    }
    const userMatch = line.match(txtUserMarker);
    if (userMatch) {
      flush();
      role = 'user';
      mode = 'text';
      sawRole = true;
      const rest = userMatch[1] ?? '';
      if (rest) {
        buffer.push(rest);
        trackUserQuery(rest);
      }
      continue;
    }
    const assistantMatch = line.match(txtAssistantMarker);
    if (assistantMatch) {
      flush();
      role = 'assistant';
      sawRole = true;
      const rest = (assistantMatch[1] ?? assistantMatch[2] ?? '').trim();
      if (rest && txtSkipMarker.test(rest)) {
        mode = 'skip';
      } else {
        mode = 'text';
        if (rest) buffer.push(rest);
      }
      continue;
    }
    if (txtSkipMarker.test(line.trim())) {
      flush();
      mode = 'skip';
      continue;
    }
    if (mode === 'text' && role) {
      buffer.push(line);
      if (role === 'user') trackUserQuery(line);
    }
  }
  flush();
  if (!sawRole && sawContent) {
    warn('部分文本会话格式不兼容，已跳过', true);
    return null;
  }
  if (!messages.length) return null;
  return session(path, stem, null, null, null, null, null, messages);
}

async function parseCopilot(handle, path, stem, warn) {
  let id, cwd, model, start, end;
  const messages = [];
  for await (const rawLine of readLines(handle, warn)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    const row = parseObject(trimmed, warn);
    if (!row) continue;
    const data = object(row.data) ? row.data : null;
    if (confidential(row) || confidential(data)) return null;
    const type = string(row.type);
    if (!type) {
      warn('部分会话记录损坏，已跳过', true);
      continue;
    }
    if (type === 'session.start') {
      const sessionId = string(data?.sessionId);
      if (id && sessionId && id !== sessionId) throw new Error();
      id ||= sessionId;
      cwd ||= string(data?.context?.cwd) || string(data?.cwd);
      model = string(data?.selectedModel) || string(data?.model) || model;
      start ||= iso(data?.startTime) || iso(row.timestamp);
      end = iso(row.timestamp) || end;
    } else if (type === 'session.resume') {
      cwd ||= string(data?.context?.cwd) || string(data?.cwd);
      model = string(data?.selectedModel) || string(data?.model) || model;
      end = iso(row.timestamp) || iso(data?.resumeTime) || end;
    } else if (type === 'session.model_change') {
      model = string(data?.newModel) || string(data?.model) || model;
    } else if (type === 'session.shutdown') {
      end = iso(row.timestamp) || end;
    } else if (type === 'user.message' || type === 'assistant.message') {
      if (!data) {
        warn('部分会话记录损坏，已跳过', true);
        continue;
      }
      if (hidden(row) || hidden(data) || row.parentToolCallId || data.parentToolCallId) continue;
      const role = type === 'user.message' ? 'user' : 'assistant';
      if (role === 'user' && syntheticSource.test(string(data.source))) continue;
      if (role === 'assistant') model = string(data.model) || model;
      const content = prose(data.content);
      if (!content) continue;
      const isoTime = iso(row.timestamp);
      start ||= isoTime;
      end = isoTime || end;
      add(messages, role, content, row.timestamp, string(row.id) || string(data.messageId));
    }
  }
  if (!messages.length) return null;
  return session(path, id || stem, null, cwd, model, start, end, messages);
}

export async function* readTranscript(source, dir, warn = () => {}) {
  if (source !== 'cursor' && source !== 'copilot-cli') throw new Error('未知来源');
  try { await checkRoot(dir); }
  catch {
    warn('来源路径不安全或无法读取', true);
    return;
  }
  const seen = new Set();
  const list = source === 'cursor' ? cursorFiles(dir, warn) : copilotFiles(dir, warn);
  for await (const candidate of list) {
    const handle = await openSafeFile(candidate.path, warn, Boolean(candidate.allowMissing));
    if (!handle) continue;
    let item = null;
    try {
      if (source === 'copilot-cli') item = await parseCopilot(handle, candidate.path, candidate.stem, warn);
      else if (candidate.ext === '.jsonl') item = await parseCursorJsonl(handle, candidate.path, candidate.stem, warn);
      else item = await parseCursorTxt(handle, candidate.path, candidate.stem, warn);
    } catch (err) {
      if (err?.code === 'EFILETOOLARGE') warn('部分会话文件超过大小上限，已跳过', true);
      else warn('部分会话文件无法读取或格式不兼容', true);
      continue;
    } finally {
      await handle.close().catch(() => {});
    }
    if (!item || seen.has(item.external_id)) continue;
    seen.add(item.external_id);
    yield item;
  }
}
