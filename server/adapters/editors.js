import { constants } from 'node:fs';
import { lstat, open, readdir } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { bodyText, iso, privateSession, session } from './common.js';

const editorSources = new Set(['vscode-copilot', 'cline', 'roo-code']);
const MAX_FILE_BYTES = 16 * 1024 * 1024;
const MAX_META_BYTES = 64 * 1024;
const MAX_READ_CHUNK = 64 * 1024;
const MAX_JSONL_LINES = 50_000;
const MAX_PATH_DEPTH = 16;
const MAX_ARRAY_LEN = 100_000;

const sensitive = /(?:^|[. _-])(?:o?auth(?:2|tokens?)?|secrets?|creds?|credentials?|providers?|tokens?|keys?|api[_-]?keys?|passwords?|pem|pfx|p12|jks)(?:[. _-]|$)/i;
const sessionFilePattern = /^[a-z0-9][\w.-]*\.jsonl?$/i;
const injected = /^(?:#\s*AGENTS\.md instructions\b|\[Request interrupted by user\b|<(?:command-(?:name|message|args)|local-command-[\w-]+|bash-[\w-]+|task-notification|teammate-message|ide_[\w-]+|skill|context|instructions|untrusted_text)\b)/i;
const strippedBlocks = /<(system|system_reminder|developer|thinking|think|reasoning|tool_call|tool_calls|tool_use|tool_result|hook_context|session_context)\b[^>]*>[\s\S]*?(?:<\/\1>|$)/gi;
const privateFields = ['private', 'is_private', 'isPrivate'];
const forbiddenKeys = new Set(['__proto__', 'constructor', 'prototype']);
const completionChangesFlag = 'HAS_CHANGES';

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
  const content = bodyText(value).replace(strippedBlocks, '\n').trim();
  return injected.test(content) ? '' : content;
}

function timestamp(value) {
  if (typeof value === 'number') return Number.isFinite(value) && value > 0 ? iso(value) : null;
  return typeof value === 'string' && value.trim() ? iso(value.trim()) : null;
}

function add(messages, role, content, time, id) {
  if (!content || (role !== 'user' && role !== 'assistant')) return;
  messages.push({ ...(string(id) ? { id: string(id) } : {}), role, content, timestamp: timestamp(time) });
}

function safeEntryName(name) {
  return Boolean(name) && !name.startsWith('.') && !sensitive.test(name);
}

function uriToPath(value) {
  const raw = string(value);
  if (!raw) return '';
  if (!/^[a-z][a-z0-9+.-]+:/i.test(raw)) return raw;
  if (!/^file:\/\//i.test(raw)) return '';
  try {
    return fileURLToPath(raw);
  } catch {
    try {
      return decodeURIComponent(new URL(raw).pathname) || '';
    } catch {
      return '';
    }
  }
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

async function openSafeFile(filePath, maxBytes, warn, allowMissing = false) {
  let info;
  try { info = await lstat(filePath, { bigint: true }); }
  catch (err) {
    if (!(allowMissing && err.code === 'ENOENT')) warn('部分会话文件无法读取', true);
    return null;
  }
  if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1n) return null;
  if (info.size > BigInt(maxBytes)) {
    warn('部分会话文件超过大小上限，已跳过', true);
    return null;
  }
  let handle;
  try {
    handle = await open(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const opened = await handle.stat({ bigint: true });
    if (!opened.isFile() || opened.isSymbolicLink() || opened.nlink !== 1n || opened.ino !== info.ino || opened.dev !== info.dev) {
      await handle.close().catch(() => {});
      return null;
    }
    if (opened.size > BigInt(maxBytes)) {
      await handle.close().catch(() => {});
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

async function readUtf8Bounded(handle, maxBytes) {
  const chunks = [];
  let total = 0;
  while (true) {
    const chunk = Buffer.allocUnsafe(Math.min(MAX_READ_CHUNK, maxBytes - total + 1));
    const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
    if (bytesRead === 0) break;
    total += bytesRead;
    if (total > maxBytes) throw Object.assign(new Error(), { code: 'EFILETOOLARGE' });
    chunks.push(chunk.subarray(0, bytesRead));
  }
  const content = Buffer.concat(chunks, total).toString('utf8');
  return content.charCodeAt(0) === 0xFEFF ? content.slice(1) : content;
}

function parseJson(raw) {
  try { return { ok: true, value: JSON.parse(raw) }; }
  catch { return { ok: false, value: undefined }; }
}

function navigateParent(state, path) {
  if (!Array.isArray(path) || path.length === 0 || path.length > MAX_PATH_DEPTH) return null;
  let current = state;
  for (let index = 0; index < path.length - 1; index++) {
    const key = path[index];
    if (Array.isArray(current)) {
      if (typeof key !== 'number' || !Number.isInteger(key) || key < 0 || key >= current.length) return null;
      current = current[key];
    } else if (object(current)) {
      if (typeof key !== 'string' || !key || forbiddenKeys.has(key) || !Object.hasOwn(current, key)) return null;
      current = current[key];
    } else {
      return null;
    }
  }
  return { parent: current, key: path[path.length - 1] };
}

function applyCopilotMutation(state, entry) {
  const target = navigateParent(state, entry.k);
  if (!target) return false;
  const { parent, key } = target;
  if (entry.kind === 1 || entry.kind === 3) {
    if (Array.isArray(parent)) {
      const limit = entry.kind === 3 ? parent.length : parent.length + 1;
      if (typeof key !== 'number' || !Number.isInteger(key) || key < 0 || key >= limit || key >= MAX_ARRAY_LEN) return false;
      parent[key] = entry.kind === 3 ? undefined : entry.v;
      return true;
    }
    if (!object(parent) || typeof key !== 'string' || !key || forbiddenKeys.has(key)) return false;
    if (entry.kind === 3) delete parent[key];
    else parent[key] = entry.v;
    return true;
  }
  if (entry.kind === 2) {
    let current;
    if (Array.isArray(parent)) {
      if (typeof key !== 'number' || !Number.isInteger(key) || key < 0 || key >= parent.length) return false;
      current = parent[key];
    } else if (object(parent)) {
      if (typeof key !== 'string' || !key || forbiddenKeys.has(key)) return false;
      current = Object.hasOwn(parent, key) ? parent[key] : undefined;
    } else {
      return false;
    }
    if (current !== undefined && !Array.isArray(current)) return false;
    const list = current || [];
    let nextLen = list.length;
    if (entry.i !== undefined) {
      if (typeof entry.i !== 'number' || !Number.isInteger(entry.i) || entry.i < 0 || entry.i > list.length) return false;
      nextLen = entry.i;
    }
    if (entry.v !== undefined) {
      if (!Array.isArray(entry.v) || nextLen + entry.v.length > MAX_ARRAY_LEN) return false;
    }
    if (entry.i !== undefined) list.length = nextLen;
    if (entry.v !== undefined) {
      for (const item of entry.v) list.push(item);
    }
    parent[key] = list;
    return true;
  }
  return false;
}

function replayCopilotJsonl(content, warn) {
  const lines = content.split('\n');
  if (lines.length > MAX_JSONL_LINES) throw Object.assign(new Error(), { code: 'EFILETOOLARGE' });
  let state;
  let sawBroken = false;
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    const parsed = parseJson(trimmed);
    if (!parsed.ok || !object(parsed.value)) {
      sawBroken = true;
      continue;
    }
    const entry = parsed.value;
    if (entry.kind === 0) {
      if (!object(entry.v)) {
        sawBroken = true;
        continue;
      }
      state = entry.v;
    } else if (entry.kind === 1 || entry.kind === 2 || entry.kind === 3) {
      if (state === undefined || !applyCopilotMutation(state, entry)) sawBroken = true;
    } else {
      sawBroken = true;
    }
  }
  if (sawBroken) warn('部分会话记录损坏，已跳过', true);
  return state;
}

function extractCopilotRequestText(message) {
  if (typeof message === 'string') return prose(message);
  if (!object(message)) return '';
  if (typeof message.text === 'string') return prose(message.text);
  if (Array.isArray(message.parts)) {
    return prose(message.parts.flatMap(part => object(part) && typeof part.text === 'string' ? [part.text] : []).join(''));
  }
  return '';
}

function extractCopilotResponsePart(part) {
  if (!object(part) || hidden(part) || confidential(part)) return null;
  if (part.kind === undefined) return typeof part.value === 'string' ? part.value : null;
  if (part.kind === 'markdownContent' || part.kind === 'markdownVuln') {
    if (typeof part.content === 'string') return part.content;
    if (object(part.content) && typeof part.content.value === 'string') return part.content.value;
    if (part.kind === 'markdownContent' && typeof part.value === 'string') return part.value;
  }
  return null;
}

function extractCopilotResponseText(parts) {
  if (!Array.isArray(parts)) return '';
  const chunks = [];
  let sawBreak = false;
  for (const part of parts) {
    const value = extractCopilotResponsePart(part);
    if (value === null) {
      if (chunks.length) sawBreak = true;
      continue;
    }
    if (!value) continue;
    const blockBreak = part.kind === 'markdownVuln';
    if ((sawBreak || blockBreak) && chunks.length) {
      const prev = chunks[chunks.length - 1];
      if (!prev.endsWith('\n') && !value.startsWith('\n')) chunks.push('\n');
    }
    sawBreak = blockBreak;
    chunks.push(value);
  }
  return prose(chunks.join(''));
}

function parseCopilotSession(state, path, stem, fallbackCwd) {
  if (!object(state) || confidential(state) || !Array.isArray(state.requests)) throw new Error();
  const messages = [];
  let model = null;
  let lastTime = state.lastMessageDate;
  for (const req of state.requests) {
    if (!object(req) || confidential(req)) continue;
    if (req.isHidden || req.hiddenFromTranscript || req.isCanceled || req.shouldBeRemovedOnSend) continue;
    const requestId = string(req.requestId);
    const reqTime = req.timestamp;
    const resTime = req.responseTimestamp ?? req.modelState?.completedAt ?? reqTime;
    if (timestamp(resTime)) lastTime = resTime;
    else if (timestamp(reqTime)) lastTime = reqTime;
    if (!req.isSystemInitiated && !req.requestHiddenFromTranscript) {
      const userContent = extractCopilotRequestText(req.message);
      add(messages, 'user', userContent, reqTime, requestId);
    }
    const assistantContent = extractCopilotResponseText(req.response);
    if (assistantContent) {
      model = string(req.modelId) || model;
      const responseId = string(req.responseId) || (requestId ? `${requestId}:assistant` : '');
      add(messages, 'assistant', assistantContent, resTime, responseId);
    }
  }
  if (!messages.length) return null;
  const id = string(state.sessionId) || stem;
  const title = string(state.customTitle) || string(state.computedTitle) || null;
  const cwd = uriToPath(state.workingDirectory) || fallbackCwd || null;
  return session(path, id, title, cwd, model, state.creationDate, lastTime, messages);
}

async function readWorkspaceCwd(workspaceDir) {
  const handle = await openSafeFile(join(workspaceDir, 'workspace.json'), MAX_META_BYTES, () => {}, true);
  if (!handle) return null;
  try {
    const parsed = parseJson(await readUtf8Bounded(handle, MAX_META_BYTES));
    if (!parsed.ok || !object(parsed.value)) return null;
    const folder = string(parsed.value.folder);
    return /^file:\/\//i.test(folder) ? uriToPath(folder) || null : null;
  } catch {
    return null;
  } finally {
    await handle.close().catch(() => {});
  }
}

async function* copilotFiles(root, warn) {
  for (const workspace of await listEntries(root, warn)) {
    if (!workspace.isDirectory() || workspace.isSymbolicLink() || !safeEntryName(workspace.name)) continue;
    const workspaceDir = join(root, workspace.name);
    if (!(await isSafeDirectory(workspaceDir, warn))) continue;
    const sessionsDir = join(workspaceDir, 'chatSessions');
    if (!(await isSafeDirectory(sessionsDir, warn))) continue;
    const listing = await listEntries(sessionsDir, warn);
    const lowerNames = new Set(
      listing.filter(entry => entry.isFile() && !entry.isSymbolicLink() && safeEntryName(entry.name) && sessionFilePattern.test(entry.name))
        .map(entry => entry.name.toLowerCase()),
    );
    let cwd;
    let cwdLoaded = false;
    for (const entry of listing) {
      if (!entry.isFile() || entry.isSymbolicLink() || !safeEntryName(entry.name) || !sessionFilePattern.test(entry.name)) continue;
      const lower = entry.name.toLowerCase();
      if (lower.endsWith('.json') && lowerNames.has(`${lower}l`)) continue;
      const isJsonl = lower.endsWith('.jsonl');
      const stem = entry.name.slice(0, isJsonl ? -6 : -5);
      if (!cwdLoaded) {
        cwd = await readWorkspaceCwd(workspaceDir);
        cwdLoaded = true;
      }
      yield { path: join(sessionsDir, entry.name), stem, isJsonl, cwd };
    }
  }
}

function parseJsonField(raw, field) {
  const text = typeof raw === 'string' ? raw : '';
  if (!text.trim()) return '';
  const parsed = parseJson(text);
  if (!parsed.ok) return text;
  if (typeof parsed.value === 'string') return parsed.value;
  if (object(parsed.value) && typeof parsed.value[field] === 'string') return parsed.value[field];
  return '';
}

function stripCompletionFlag(raw, source) {
  if (source === 'cline' && typeof raw === 'string' && raw.endsWith(completionChangesFlag)) {
    return raw.slice(0, -completionChangesFlag.length);
  }
  return raw;
}

function extractUiMessage(source, row, index) {
  if (row.type === 'say') {
    if ((source === 'cline' && row.say === 'task') || (index === 0 && row.say === 'text')) {
      return { role: 'user', subtype: row.say, content: prose(row.text) };
    }
    if (row.say === 'user_feedback') {
      return { role: 'user', subtype: 'user_feedback', content: prose(row.text) };
    }
    if (row.say === 'text') {
      return { role: 'assistant', subtype: 'text', content: prose(row.text) };
    }
    if (row.say === 'completion_result') {
      return { role: 'assistant', subtype: 'completion_result', content: prose(stripCompletionFlag(row.text, source)) };
    }
    if (source === 'cline' && row.say === 'plan_completion_result') {
      return { role: 'assistant', subtype: 'plan_completion_result', content: prose(row.text) };
    }
    return null;
  }
  if (row.type === 'ask') {
    if (row.ask === 'completion_result') {
      return { role: 'assistant', subtype: 'completion_result', content: prose(stripCompletionFlag(row.text, source)) };
    }
    if (row.ask === 'followup') {
      return { role: 'assistant', subtype: 'followup', content: prose(parseJsonField(row.text, 'question')) };
    }
    if (source === 'cline' && row.ask === 'plan_mode_respond') {
      return { role: 'assistant', subtype: 'plan_mode_respond', content: prose(parseJsonField(row.text, 'response')) };
    }
  }
  return null;
}

function parseUiMessages(source, data, path, taskId, warn) {
  if (!Array.isArray(data)) throw new Error();
  const messages = [];
  const idCounts = new Map();
  let model = null;
  let sawBroken = false;
  let lastSubtype = null;
  for (let index = 0; index < data.length; index++) {
    const row = data[index];
    if (!object(row)) {
      sawBroken = true;
      continue;
    }
    if (confidential(row)) return null;
    if (hidden(row) || row.partial === true) continue;
    if (source === 'cline') model = string(row.modelInfo?.modelId) || model;
    const item = extractUiMessage(source, row, index);
    if (!item || !item.content) continue;
    const previous = messages[messages.length - 1];
    if (item.subtype === 'completion_result' && lastSubtype === 'completion_result' && previous?.role === 'assistant' && previous.content === item.content) {
      continue;
    }
    const validTs = timestamp(row.ts);
    const baseId = validTs ? `${taskId}:${row.ts}:${row.type}:${item.subtype}` : `${taskId}:${index}`;
    const count = (idCounts.get(baseId) ?? 0) + 1;
    idCounts.set(baseId, count);
    const id = count === 1 ? baseId : `${baseId}:${count}`;
    add(messages, item.role, item.content, row.ts, id);
    lastSubtype = item.subtype;
  }
  if (sawBroken) warn('部分会话记录损坏，已跳过', true);
  if (!messages.length) return null;
  return session(path, taskId, null, null, model, null, null, messages);
}

async function* taskFiles(root, warn) {
  for (const task of await listEntries(root, warn)) {
    if (!task.isDirectory() || task.isSymbolicLink() || !safeEntryName(task.name)) continue;
    const taskDir = join(root, task.name);
    if (!(await isSafeDirectory(taskDir, warn))) continue;
    const listing = await listEntries(taskDir, warn);
    if (!listing.some(entry => entry.isFile() && !entry.isSymbolicLink() && entry.name === 'ui_messages.json')) continue;
    yield { path: join(taskDir, 'ui_messages.json'), taskId: task.name };
  }
}

export async function* readEditor(source, dir, warn = () => {}) {
  if (!editorSources.has(source)) throw new Error('未知来源');
  try { await checkRoot(dir); }
  catch {
    warn('来源路径不安全或无法读取', true);
    return;
  }
  const seen = new Set();
  const list = source === 'vscode-copilot' ? copilotFiles(dir, warn) : taskFiles(dir, warn);
  for await (const candidate of list) {
    const handle = await openSafeFile(candidate.path, MAX_FILE_BYTES, warn);
    if (!handle) continue;
    let item = null;
    try {
      const content = await readUtf8Bounded(handle, MAX_FILE_BYTES);
      if (source === 'vscode-copilot') {
        const state = candidate.isJsonl
          ? replayCopilotJsonl(content, warn)
          : (() => {
              const parsed = parseJson(content);
              if (!parsed.ok) throw new Error();
              return parsed.value;
            })();
        if (state !== undefined) item = parseCopilotSession(state, candidate.path, candidate.stem, candidate.cwd);
      } else {
        const parsed = parseJson(content);
        if (!parsed.ok) throw new Error();
        item = parseUiMessages(source, parsed.value, candidate.path, candidate.taskId, warn);
      }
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
