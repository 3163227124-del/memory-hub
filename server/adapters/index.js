import os from 'node:os';
import { join, posix, win32 } from 'node:path';
import { lstat, readFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { codex } from './codex.js';
import { alma, orca, gemini } from './databases.js';
import { optionalPaths, optionalSources, readOptional } from './optional.js';
import { readEditor } from './editors.js';
import { readTranscript } from './transcripts.js';

export function sourcePaths({ platform = process.platform, home = os.homedir(), appData,
  env = home === os.homedir() ? process.env : {}, includeOptional = false } = {}) {
  const { join } = platform === 'win32' ? win32 : posix;
  const roaming = appData || (platform === 'win32' ? env.APPDATA || join(home, 'AppData', 'Roaming')
    : platform === 'darwin' ? join(home, 'Library', 'Application Support')
    : posix.isAbsolute(env.XDG_CONFIG_HOME || '') ? env.XDG_CONFIG_HOME : join(home, '.config'));
  return {
    alma: join(roaming, 'alma', 'chat_threads.db'),
    'alma-md': join(home, '.config', 'alma'),
    codex: join(env.CODEX_HOME || join(home, '.codex'), 'sessions'),
    orca: join(roaming, 'orca', 'agent-session-domain.db'),
    'gemini-antigravity': join(home, '.gemini', 'antigravity', 'conversation_summaries.db'),
    'gemini-cli': join(home, '.gemini', 'antigravity-cli', 'conversation_summaries.db'),
    ...(includeOptional ? {
      ...optionalPaths({home, platform, env}),
      cursor: join(home, '.cursor', 'projects'),
      'vscode-copilot': join(roaming, 'Code', 'User', 'workspaceStorage'),
      'copilot-cli': join(home, '.copilot', 'session-state'),
      cline: join(roaming, 'Code', 'User', 'globalStorage', 'saoudrizwan.claude-dev', 'tasks'),
      'roo-code': join(roaming, 'Code', 'User', 'globalStorage', 'rooveterinaryinc.roo-cline', 'tasks'),
    } : {}),
  };
}

async function* markdown(dir, warn) {
  for (const name of ['MEMORY.md', 'USER.md']) {
    const raw_path = join(dir, name);
    try {
      const info = await lstat(raw_path);
      if (!info.isFile()) throw new Error();
      const content = (await readFile(raw_path, 'utf8')).trim();
      const updated_at = info.mtime.toISOString();
      yield { external_id: name, title: name, cwd: null, model: null, raw_path,
        started_at: info.birthtime.toISOString(), updated_at,
        messages: content ? [{ role: 'user', content, timestamp: updated_at }] : [] };
    } catch {
      warn(`${name} 缺失或无法读取`, true);
    }
  }
}

export async function* readSource(source, path, warn = () => {}) {
  if (source === 'cursor' || source === 'copilot-cli') return yield* readTranscript(source, path, warn);
  if (['vscode-copilot','cline','roo-code'].includes(source)) return yield* readEditor(source, path, warn);
  if (optionalSources.includes(source)) return yield* readOptional(source,path,warn);
  if (source === 'alma-md') return yield* markdown(path, warn);
  if (source === 'codex') return yield* codex(path, warn);
  const readers = { alma, orca, 'gemini-antigravity': gemini, 'gemini-cli': gemini };
  if (!Object.hasOwn(readers, source)) throw new Error('未知来源');
  let db;
  try {
    if (!(await lstat(path)).isFile()) throw new Error();
    db = new DatabaseSync(path, { readOnly: true });
    yield* readers[source](db, path, warn);
  } catch {
    warn('来源数据库无法读取或表结构不兼容', true);
  } finally {
    db?.close();
  }
}
