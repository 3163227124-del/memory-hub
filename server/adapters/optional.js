import { createReadStream } from 'node:fs';
import { lstat, readdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, posix, resolve, win32 } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { localPath } from '../projects.js';
import { redact } from '../redact.js';
import { bodyText, iso, privateSession, session } from './common.js';

export const optionalSources = ['claude-code', 'opencode', 'gemini-native', 'pi'];

export function optionalPaths({ home = homedir(), platform = process.platform, env = home === homedir() ? process.env : {} } = {}) {
  const paths = platform === 'win32' ? win32 : posix;
  return {
    'claude-code': paths.join(env.CLAUDE_CONFIG_DIR || paths.join(home, '.claude'), 'projects'),
    opencode: paths.join(home, '.local', 'share', 'opencode', 'opencode.db'),
    'gemini-native': paths.join(env.GEMINI_CLI_HOME || home, '.gemini', 'tmp'),
    pi: paths.join(home, '.pi', 'agent', 'sessions'),
  };
}

const sensitive = /(?:^|[. _-])(?:o?auth(?:2|tokens?)?|secrets?|creds?|credentials?|providers?|tokens?|keys?|api[_-]?keys?|passwords?|pem|pfx|p12|jks)(?:[. _-]|$)/i;
const injected = /^(?:#\s*AGENTS\.md instructions\b|\[Request interrupted by user\b|<(?:command-(?:name|message|args)|local-command-[\w-]+|bash-[\w-]+|task-notification|teammate-message|ide_[\w-]+|skill|context|instructions|untrusted_text)\b)/i;
const privateFields = ['private', 'is_private', 'isPrivate'];
const string = value => typeof value === 'string' ? value.trim() : '';
const object = value => value && typeof value === 'object' && !Array.isArray(value);

const confidential = privateSession;

function hidden(row) {
  return row?.hidden || row?.isHidden || row?.isMeta || row?.isSynthetic || row?.synthetic || row?.ignored ||
    row?.isSystem || row?.isThinking || row?.thought || row?.isVisible === false;
}

function prose(value, gemini = false) {
  if (Array.isArray(value)) {
    value = value.flatMap(part => {
      if (gemini && typeof part === 'string') return [part];
      if (!object(part) || hidden(part) || confidential(part) || part.thought || part.thinking ||
          part.functionCall || part.functionResponse || part.inlineData || part.fileData) return [];
      if (part.type !== 'text' && !(gemini && part.type === undefined)) return [];
      return typeof part.text === 'string' ? [part.text] : [];
    }).join('\n');
  }
  const content = bodyText(value).replace(/<(system|developer|thinking|think|reasoning|tool_result|tool_use|hook_context|session_context)\b[^>]*>[\s\S]*?(?:<\/\1>|$)/gi, '\n').trim();
  return injected.test(content) ? '' : content;
}

function add(messages, role, content, time, id) {
  if (!content || !['user', 'assistant'].includes(role)) return;
  messages.push({ ...(string(id) ? { id } : {}), role, content, timestamp: iso(time) });
}

// Check ancestors as well as the supplied root (including Windows junctions).
async function checkRoot(path, database) {
  if (!path || typeof path !== 'string' || sensitive.test(basename(path))) throw new Error();
  const parents = [];
  for (let p = dirname(resolve(path)); p !== dirname(p); p = dirname(p)) parents.push(p);
  for (const p of parents.reverse()) if (!(await lstat(p)).isDirectory()) throw new Error();
  const stat = await lstat(path);
  if (database ? !stat.isFile() || stat.nlink !== 1 : !stat.isDirectory()) throw new Error();
}

async function entries(dir, warn) {
  try { return await readdir(dir, { withFileTypes: true }); }
  catch { warn('部分会话目录无法读取', true); return []; }
}

async function readProjectRoot(dir) {
  const path = join(dir, '.project_root');
  try {
    const stat = await lstat(path);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size === 0 || stat.size > 4096) return null;
    const value = (await readFile(path, 'utf8')).replace(/^\uFEFF/, '').trim();
    if (!value || /[\r\n\0]/.test(value) || !localPath(value) || redact(value) !== value) return null;
    return value;
  } catch {
    return null;
  }
}

// Only one project directory, then (for Gemini only) chats/. Never recurse into subagents.
async function* files(source, root, warn) {
  const gemini = source === 'gemini-native';
  const pattern = gemini ? /^session-[\w.-]+\.jsonl?$/i : /^[\w-]+\.jsonl$/i;
  for (const project of await entries(root, warn)) {
    if (!project.isDirectory() || sensitive.test(project.name)) continue;
    let dir = join(root, project.name);
    let projectRoot = null;
    if (gemini) {
      const base = dir;
      dir = join(dir, 'chats');
      try { if (!(await lstat(dir)).isDirectory()) continue; }
      catch (err) {
        if (err.code !== 'ENOENT') warn('部分会话目录无法读取', true);
        continue;
      }
      projectRoot = await readProjectRoot(base);
    }
    const listing = await entries(dir, warn);
    // Gemini migrates session-x.json to session-x.jsonl. The old snapshot can contain deleted turns.
    const names = gemini && new Set(listing.map(file => file.name.toLowerCase()));
    for (const file of listing) {
      if (!file.isFile() || !pattern.test(file.name) || sensitive.test(file.name) || /^agent-/i.test(file.name)) continue;
      if (gemini && /\.json$/i.test(file.name) && names.has(file.name.toLowerCase() + 'l')) continue;
      const path = join(dir, file.name);
      try {
        const stat = await lstat(path);
        if (stat.isFile() && stat.nlink === 1) yield { path, projectRoot };
      } catch { warn('部分会话文件无法读取', true); }
    }
  }
}

function parse(data, warn) {
  try {
    const row = JSON.parse(data);
    if (object(row)) return row;
  } catch {}
  warn('部分会话记录损坏，已跳过', true);
}

async function* lines(path, warn) {
  const input = createReadStream(path, { encoding: 'utf8' });
  try {
    for await (const line of createInterface({ input, crlfDelay: Infinity })) {
      if (!line.trim()) continue;
      const row = parse(line.trim(), warn);
      if (row) yield row;
    }
  } finally { input.destroy(); }
}

// Claude Code transcript entries and Pi SessionMessageEntry both wrap a message.
async function transcript(source, path, warn) {
  const pi = source === 'pi';
  let id, cwd, model, start;
  const messages = [];
  for await (const row of lines(path, warn)) {
    const m = row.message;
    if (confidential(row) || confidential(m)) return;
    if (hidden(row) || hidden(m)) continue;
    if (pi) {
      if (row.type === 'session') {
        if (id) throw new Error();
        id = string(row.id);
        cwd = string(row.cwd);
        start = row.timestamp;
      } else if (row.type === 'model_change') model = string(row.modelId) || model;
      if (!id || row.type !== 'message') continue;
    } else {
      if (!['user', 'assistant'].includes(row.type) || row.isSidechain || row.isCompactSummary ||
          row.isApiErrorMessage || row.toolUseResult || row.parent_tool_use_id || row.agentId) continue;
      if (m?.role && m.role !== row.type) continue;
      const sessionId = string(row.sessionId);
      if (id && sessionId && id !== sessionId) throw new Error();
      id ||= sessionId;
      cwd ||= string(row.cwd);
    }
    if (!object(m) || m.model === '<synthetic>') continue;
    const role = m.role ?? row.type;
    if (role === 'assistant') model = string(m.model) || model;
    add(messages, role, prose(m.content), row.timestamp ?? m.timestamp, (pi ? row.id : row.uuid) || m.id);
  }
  if (messages.length) return session(path, id || basename(path, '.jsonl'), null, cwd, model, start, null, messages);
}

// Gemini ConversationRecord (.json) and append-only MessageRecord streams (.jsonl).
async function gemini(path, warn, projectRoot = null) {
  let meta = {};
  const rows = new Map();
  if (/\.json$/i.test(path)) {
    meta = parse((await readFile(path, 'utf8')).trim(), warn);
    if (!meta) return;
    if (!Array.isArray(meta.messages)) throw new Error();
    for (const m of meta.messages) rows.set(m?.id || Symbol(), m);
  } else {
    for await (const row of lines(path, warn)) {
      if (confidential(row) || confidential(row.$set)) return;
      if (row.$rewindTo !== undefined) {
        const ids = [...rows.keys()];
        for (const id of ids.slice(Math.max(0, ids.indexOf(row.$rewindTo)))) rows.delete(id);
      } else if (row.$patch) {
        const patch = row.$patch;
        for (const change of [patch, ...(patch.updates || [])]) {
          if (rows.has(change.id) && 'content' in change) rows.get(change.id).content = change.content;
        }
        for (const id of patch.removeIds || []) rows.delete(id);
        for (const id of patch.orderIds || []) {
          const message = rows.get(id);
          if (rows.delete(id)) rows.set(id, message);
        }
      } else if (row.$set || row.sessionId && !row.id) {
        const update = row.$set || row;
        if (meta.sessionId && update.sessionId && meta.sessionId !== update.sessionId) throw new Error();
        meta = { ...meta, ...update };
        if (Array.isArray(update.messages)) {
          rows.clear();
          for (const m of update.messages) rows.set(m?.id || Symbol(), m);
        }
      } else if (string(row.id)) rows.set(row.id, row);
    }
  }
  if (confidential(meta) || meta.kind === 'subagent' || meta.subagentMetadata) return;
  if (!string(meta.sessionId)) throw new Error();
  const messages = [];
  let model = string(meta.model);
  for (const m of rows.values()) {
    if (confidential(m)) return;
    if (hidden(m) || !['user', 'gemini'].includes(m?.type)) continue;
    const role = m.type === 'gemini' ? 'assistant' : 'user';
    if (role === 'assistant') model = string(m.model) || model;
    const value = role === 'user' ? m.displayContent ?? m.content : m.content;
    add(messages, role, prose(value, true), m.timestamp, m.id);
  }
  if (messages.length) return session(path, meta.sessionId, null, string(meta.cwd) || projectRoot, model, meta.startTime, meta.lastUpdated, messages);
}

function* opencode(db, path, warn) {
  db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF');
  const columns = table => new Set(db.prepare(`PRAGMA table_info(${table})`).all().map(c => c.name));
  const fields = columns('session');
  const projection = ['id', 'title', 'directory', 'time_created', 'time_updated', 'parent_id', 'visibility',
    'incognito', 'is_incognito', 'isIncognito', ...privateFields]
    .filter(name => fields.has(name)).join(', ');
  const bySession = db.prepare('SELECT id, time_created, data FROM message WHERE session_id = ? ORDER BY time_created, id');
  const parts = columns('part');
  const scoped = parts.has('session_id');
  const byMessage = db.prepare(`SELECT data FROM part WHERE message_id = ? ${scoped ? 'AND session_id = ?' : ''}
    ORDER BY ${parts.has('time_created') ? 'time_created, ' : ''}id`);
  for (const s of db.prepare(`SELECT ${projection} FROM session`).iterate()) {
    if (!string(s.id) || s.parent_id || confidential(s)) continue;
    const messages = [];
    let model, cwd = string(s.directory);
    for (const row of bySession.iterate(s.id)) {
      const m = parse(row.data, warn);
      if (!m || hidden(m) || confidential(m) || !['user', 'assistant'].includes(m.role) || m.summary === true) continue;
      const blocks = [];
      for (const part of byMessage.iterate(...(scoped ? [row.id, s.id] : [row.id]))) {
        const block = parse(part.data, warn);
        if (block?.type === 'text') blocks.push(block);
      }
      cwd ||= string(m.path?.cwd);
      model = string(m.modelID) || string(m.model?.modelID) || model;
      add(messages, m.role, prose(blocks), m.time?.created ?? row.time_created, row.id);
    }
    if (messages.length) yield session(path, s.id, string(s.title), cwd, model, s.time_created, s.time_updated, messages);
  }
}

export async function* readOptional(source, path, warn = () => {}) {
  if (!optionalSources.includes(source)) throw new Error('未知来源');
  const database = source === 'opencode';
  let db;
  try {
    await checkRoot(path, database);
    if (database) {
      if (!/\.(?:db|sqlite3?)$/i.test(path)) throw new Error();
      for (const suffix of ['-journal', '-wal', '-shm']) {
        try { await checkRoot(path + suffix, true); }
        catch (err) { if (err.code !== 'ENOENT') throw err; }
      }
      db = new DatabaseSync(path, { readOnly: true });
      return yield* opencode(db, path, warn);
    }
  } catch {
    warn('来源路径不安全、无法读取或数据库结构不兼容', true);
    return;
  } finally { db?.close(); }

  const seen = new Set();
  for await (const { path: file, projectRoot } of files(source, path, warn)) {
    let item;
    try { item = source === 'gemini-native' ? await gemini(file, warn, projectRoot) : await transcript(source, file, warn); }
    catch { warn('部分会话文件无法读取或格式不兼容', true); continue; }
    if (!item || seen.has(item.external_id)) continue;
    seen.add(item.external_id);
    yield item;
  }
}
