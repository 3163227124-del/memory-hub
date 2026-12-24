import test from 'node:test';
import assert from 'node:assert/strict';
import { linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { optionalPaths, optionalSources, readOptional } from '../server/adapters/optional.js';

const start = '2025-01-01T00:00:00.000Z';
const end = '2025-01-01T00:00:01.000Z';
const sentinel = 'FORBIDDEN';
const text = value => ({ type: 'text', text: value });
const question = { role: 'user', content: '问题', timestamp: start, id: 'u' };
const answer = { role: 'assistant', content: '回答', timestamp: end, id: 'a' };

function fixture(t) {
  const home = mkdtempSync(join(import.meta.dirname, 'optional-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return optionalPaths({ home });
}

function save(path, data) {
  mkdirSync(dirname(path), { recursive: true });
  const encode = row => typeof row === 'string' ? row : JSON.stringify(row);
  writeFileSync(path, Array.isArray(data) ? data.map(encode).join('\r\n') : encode(data));
  return path;
}

async function read(source, path) {
  const warnings = [];
  const sessions = await Array.fromAsync(readOptional(source, path, (message, partial) => warnings.push({ message, partial })));
  assert.doesNotMatch(JSON.stringify({ sessions, warnings }), /FORBIDDEN/);
  for (const warning of warnings) {
    assert.equal(warning.partial, true);
    assert.ok(warning.message && !warning.message.includes(path));
  }
  return { sessions, warnings };
}

function expected(path, id, model) {
  return { external_id: id, raw_path: path, title: '问题', cwd: '/demo', model, started_at: start,
    updated_at: end, messages: [question, answer] };
}

test('四个可选 ID 和默认路径独立于已有来源，未知来源不回退', async () => {
  assert.deepEqual(optionalSources, ['claude-code', 'opencode', 'gemini-native', 'pi']);
  assert.deepEqual(optionalPaths({ home: '/sandbox', platform: 'linux' }), {
    'claude-code': '/sandbox/.claude/projects', opencode: '/sandbox/.local/share/opencode/opencode.db',
    'gemini-native': '/sandbox/.gemini/tmp', pi: '/sandbox/.pi/agent/sessions',
  });
  assert.equal(optionalPaths({ home: 'D:\\demo', platform: 'win32' }).opencode, 'D:\\demo\\.local\\share\\opencode\\opencode.db');
  await assert.rejects(Array.fromAsync(readOptional('gemini-cli', 'unused')), /未知来源/);
});

// https://github.com/anthropics/claude-agent-sdk-python/blob/main/src/claude_agent_sdk/_internal/sessions.py
test('Claude Code 保留 uuid 和消息正文，跳过工具、注入、边链、私密会话和坏行', async t => {
  const root = fixture(t)['claude-code'];
  const dir = join(root, '-demo');
  const user = { type: 'user', uuid: 'u', sessionId: 'c', timestamp: start, cwd: '/demo',
    message: { role: 'user', content: `<system-reminder>${sentinel}</system-reminder>问题` } };
  const bad = { ...user, message: { role: 'user', content: sentinel } };
  const file = save(join(dir, 'c.jsonl'), [
    user, sentinel, { ...bad, type: 'system' }, { ...bad, isMeta: true }, { ...bad, isSidechain: true },
    { ...bad, isCompactSummary: true }, { ...bad, type: 'assistant' }, { ...bad, toolUseResult: sentinel },
    { ...bad, message: { role: 'user', content: `<local-command-stdout>${sentinel}` } },
    { ...bad, message: { role: 'user', content: [{ type: 'tool_result', content: sentinel }] } },
    { type: 'assistant', uuid: 'a', sessionId: 'c', timestamp: end, message: { id: 'api-id', role: 'assistant',
      model: 'claude', content: [{ type: 'thinking', text: sentinel }, text('回答'), { type: 'tool_use', text: sentinel }] } },
  ]);
  save(join(dir, 'private.jsonl'), [{ ...bad, sessionId: 'other' }, { isIncognito: true }]);
  save(join(dir, 'subagents', 'side.jsonl'), [{ ...bad, sessionId: 'side' }]);
  const result = await read('claude-code', root);
  assert.deepEqual(result.sessions, [expected(file, 'c', 'claude')]);
  assert.equal(result.warnings.length, 1);
  assert.deepEqual(await read('claude-code', root), result);
});

// https://github.com/badlogic/pi-mono/blob/v0.55.0/packages/coding-agent/docs/session.md
test('Pi 只接受会话头后的 message，忽略扩展、压缩、思考、工具与系统角色', async t => {
  const root = fixture(t).pi;
  const dir = join(root, '--demo--');
  const header = { type: 'session', version: 3, id: 'pi-id', cwd: '/demo', timestamp: start };
  const extra = { type: 'message', message: { role: 'user', content: sentinel } };
  const file = save(join(dir, '2025-01-01T00-00-00-000Z_pi-id.jsonl'), [
    header, { type: 'model_change', modelId: 'first' }, { type: 'message', id: 'u', timestamp: start,
      message: { role: 'user', content: [text('问题'), { type: 'image', text: sentinel }] } },
    { ...extra, type: 'custom_message' }, { type: 'compaction', summary: sentinel }, sentinel,
    ...['toolResult', 'system', 'bashExecution', 'custom', 'branchSummary'].map(role => ({ type: 'message', message: { role, content: sentinel } })),
    { type: 'message', id: 'a', parentId: 'u', message: { role: 'assistant', model: 'second', timestamp: Date.parse(end),
      content: [{ type: 'thinking', thinking: sentinel }, { type: 'toolCall', text: sentinel }, text('回答')] } },
  ]);
  save(join(dir, 'other.jsonl'), [{ ...header, id: 'other', is_private: 1 }, extra]);
  save(join(dir, 'missing-header.jsonl'), [extra]);
  const result = await read('pi', root);
  assert.deepEqual(result.sessions, [expected(file, 'pi-id', 'second')]);
  assert.equal(result.warnings.length, 1);
});

// https://github.com/google-gemini/gemini-cli/blob/v0.20.0/packages/core/src/services/chatRecordingService.ts
test('Gemini 原生 JSON 仅读取各项目 chats/session-*，过滤 thought、工具和系统记录', async t => {
  const root = fixture(t)['gemini-native'];
  const dir = join(root, 'project', 'chats');
  const meta = { sessionId: 'g', projectHash: sentinel, startTime: start, lastUpdated: end, summary: sentinel };
  const file = save(join(dir, 'session-2025-01-01T00-00-abc.json'), { ...meta, messages: [
    { type: 'user', id: 'u', content: [{ text: '问题' }, { functionResponse: {}, text: sentinel }], timestamp: start },
    { type: 'info', content: sentinel }, { type: 'system', content: sentinel }, { type: 'error', content: sentinel },
    { type: 'user', content: `<hook_context>${sentinel}</hook_context>` },
    { type: 'gemini', id: 'a', timestamp: end, model: 'gemini', thoughts: [sentinel], toolCalls: [sentinel],
      content: [{ text: sentinel, thought: true }, { text: '回答' }, { functionCall: {}, text: sentinel }] },
  ] });
  const bad = { sessionId: 'other', messages: [{ type: 'user', content: sentinel }] };
  save(join(dir, 'session-private.json'), { ...bad, incognito: true });
  save(join(dir, 'session-sub.json'), { ...bad, kind: 'subagent' });
  save(join(dir, 'session-broken.json'), sentinel);
  save(join(dir, 'other.json'), bad);
  save(join(root, 'project', 'session-other.json'), bad);
  const result = await read('gemini-native', root);
  assert.deepEqual(result.sessions, [{ ...expected(file, 'g', 'gemini'), cwd: null }]);
  assert.equal(result.warnings.length, 1);
});

// https://github.com/google-gemini/gemini-cli/blob/main/packages/core/src/services/chatRecordingTypes.ts
test('Gemini JSONL 应用更新与撤回，优先用户可见内容，私密标记可在末尾出现', async t => {
  const root = fixture(t)['gemini-native'];
  const dir = join(root, 'p', 'chats');
  const header = { sessionId: 'stream', projectHash: 'p', cwd: '/demo', startTime: start };
  const removed = { id: 'old', type: 'gemini', content: sentinel };
  const file = save(join(dir, 'session-main.jsonl'), [header,
    { id: 'u', type: 'user', content: sentinel, displayContent: [{ text: '问题' }], timestamp: start },
    removed, { $rewindTo: 'old' }, { ...removed, id: 'delete' }, { ...removed, id: 'a', timestamp: end, model: 'gemini' },
    { $patch: { updates: [{ id: 'a', content: '回答' }], removeIds: ['delete'] } }, { $set: { lastUpdated: end } },
  ]);
  save(join(dir, 'session-hidden.jsonl'), [{ ...header, sessionId: 'secret' }, removed, { $set: { isPrivate: true } }]);
  assert.deepEqual(await read('gemini-native', root), { sessions: [expected(file, 'stream', 'gemini')], warnings: [] });
});

test('Gemini 原生会话无 cwd 时读取安全 .project_root，拒绝链接、异常和含凭据路径', async t => {
  const root = fixture(t)['gemini-native'];
  const sandbox = dirname(dirname(root));
  const proj = join(sandbox, "p dir's");
  const other = join(sandbox, 'other');
  mkdirSync(proj, { recursive: true });
  const writeCase = (slug, id, headerExtra = {}) => {
    const dir = join(root, slug, 'chats');
    const file = save(join(dir, 'session-' + id + '.jsonl'), [
      { sessionId: id, projectHash: 'hash', kind: 'main', startTime: start, lastUpdated: end, ...headerExtra },
      { id: 'u', type: 'user', content: [{ text: '问题' }], timestamp: start },
      { id: 'a', type: 'gemini', content: '回答', model: 'gemini', timestamp: end },
    ]);
    return { dir, base: join(root, slug), file };
  };

  const matched = writeCase('matched', 'm1');
  writeFileSync(join(matched.base, '.project_root'), '\uFEFF' + proj + '\r\n');
  const preferMeta = writeCase('prefer', 'm2', { cwd: other });
  writeFileSync(join(preferMeta.base, '.project_root'), proj);
  writeCase('missing', 'm3');

  const hardTarget = save(join(sandbox, 'root-target.txt'), proj);
  const hardCase = writeCase('hardlink', 'm4');
  linkSync(hardTarget, join(hardCase.base, '.project_root'));

  const badContents = [
    ['rel', 'relative/proj'],
    ['unc', '\\\\server\\share\\proj'],
    ['dotdot', proj + (process.platform === 'win32' ? '\\..\\other' : '/../other')],
    ['multi', proj + '\n' + sentinel],
    ['masked', join(proj, 'sk-1234567890abcdef')],
    ['over', proj + 'a'.repeat(4200)],
  ];
  for (const [slug, value] of badContents) {
    const c = writeCase(slug, slug);
    writeFileSync(join(c.base, '.project_root'), value);
  }
  const symlinkTarget = save(join(sandbox, 'sym-target.txt'), sentinel);
  const symCase = writeCase('symlink', 'm5');
  try {
    symlinkSync(symlinkTarget, join(symCase.base, '.project_root'), 'file');
  } catch {
    // Windows without symlink privilege may skip creating file symlinks.
  }

  const result = await read('gemini-native', root);
  const byId = new Map(result.sessions.map(s => [s.external_id, s.cwd]));
  assert.equal(result.warnings.length, 0);
  assert.equal(byId.get('m1'), proj);
  assert.equal(byId.get('m2'), other);
  assert.equal(byId.get('m3'), null);
  assert.equal(byId.get('m4'), null);
  assert.equal(byId.get('m5'), null);
  for (const [slug] of badContents) assert.equal(byId.get(slug), null, slug);
});

// https://github.com/anomalyco/opencode/blob/v1.2.10/packages/opencode/src/session/session.sql.ts
function opencode(path) {
  mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;
    CREATE TABLE session(id TEXT PRIMARY KEY, directory, title, time_created, time_updated, parent_id, is_incognito);
    CREATE TABLE message(id TEXT PRIMARY KEY, session_id, time_created, data);
    CREATE TABLE part(id TEXT PRIMARY KEY, message_id, session_id, time_created, data);
    INSERT INTO session VALUES('s','/demo','问题',1735689600000,1735689601000,NULL,0),
      ('private',NULL,'FORBIDDEN',0,0,NULL,1),('child',NULL,'FORBIDDEN',0,0,'s',0);
    INSERT INTO message VALUES('a','s',2,'{"role":"assistant","modelID":"oc","time":{"created":1735689601000}}'),
      ('u','s',1,'{"role":"user","model":{"modelID":"old"},"time":{"created":1735689600000}}'),
      ('bad','s',3,'FORBIDDEN'),('system','s',4,'{"role":"system"}'),('sum','s',5,'{"role":"assistant","summary":true}');
    INSERT INTO part VALUES('b','a','s',2,'{"type":"text","text":"答"}'),('a','a','s',1,'{"type":"text","text":"回"}'),
      ('q','u','s',1,'{"type":"text","text":"问题"}'),('broken','u','s',2,'FORBIDDEN');`);
  for (const id of ['private', 'child']) db.prepare('INSERT INTO message VALUES(?,?,0,?)').run(id, id, '{"role":"user"}');
  const put = db.prepare('INSERT INTO part VALUES(?,?,?,3,?)');
  for (const id of ['private', 'child', 'system', 'sum']) put.run(id, id, ['private', 'child'].includes(id) ? id : 's', JSON.stringify(text(sentinel)));
  put.run('cross', 'u', 'private', JSON.stringify(text(sentinel)));
  for (const type of ['reasoning', 'tool', 'file', 'step-start', 'ignored', 'synthetic']) {
    const part = ['ignored', 'synthetic'].includes(type) ? { ...text(sentinel), [type]: true } : { type, text: sentinel };
    put.run(type, 'a', 's', JSON.stringify(part));
  }
  return db;
}

test('OpenCode 只读 WAL，按会话和消息关联，按时间拼接正文，隔离坏数据', async t => {
  const { opencode: path } = fixture(t);
  using owner = opencode(path);
  const snapshot = () => [path, path + '-wal'].map(file => [readFileSync(file), statSync(file, { bigint: true }).mtimeNs]);
  const before = snapshot();
  assert.ok(before[1][0].length > 32);
  for (let i = 0; i < 2; i++) {
    const result = await read('opencode', path);
    assert.deepEqual(result.sessions, [{ ...expected(path, 's', 'oc'), messages: [question, { ...answer, content: '回\n答' }] }]);
    assert.equal(result.warnings.length, 2);
    assert.deepEqual(snapshot(), before);
  }
});

test('认证文件和目录、硬链接、目录链接和链接来源均不读取', async t => {
  const paths = fixture(t);
  const root = paths['claude-code'];
  const dir = join(root, 'demo');
  const outside = join(dirname(root), 'outside');
  const bad = { type: 'user', sessionId: 'bad', message: { role: 'user', content: sentinel } };
  const target = save(join(outside, 's.jsonl'), bad);
  for (const name of ['auth', 'oauth_creds', 'credentials', 'providers', 'mcp_oauth_tokens', 'api-key', 'secrets']) {
    save(join(dir, name + '.jsonl'), sentinel);
    save(join(root, name, 's.jsonl'), bad);
  }
  linkSync(target, join(dir, 'hard.jsonl'));
  symlinkSync(outside, join(root, 'project-link'), 'junction');
  const link = join(dirname(root), 'link');
  symlinkSync(root, link, 'junction');
  assert.deepEqual(await read('claude-code', root), { sessions: [], warnings: [] });
  assert.equal((await read('claude-code', link)).warnings.length, 1);
  assert.equal((await read('pi', join(link, 'demo'))).warnings.length, 1);
  save(join(paths['gemini-native'], 'p', 'chats', 'session-credentials.json'), sentinel);
  assert.deepEqual(await read('gemini-native', paths['gemini-native']), { sessions: [], warnings: [] });
  const auth = join(dirname(paths.opencode), 'auth.db');
  using owner = opencode(auth);
  assert.deepEqual((await read('opencode', auth)).sessions, []);
});

test('缺失目录、坏库和不兼容表只给出固定告警', async t => {
  const paths = fixture(t);
  for (const source of optionalSources) assert.equal((await read(source, paths[source])).warnings.length, 1);
  const path = save(paths.opencode, sentinel);
  const result = await read('opencode', path);
  assert.equal(result.warnings.length, 1);
  assert.deepEqual(result.sessions, []);
  const empty = join(dirname(path), 'empty.db');
  new DatabaseSync(empty).close();
  assert.deepEqual(await read('opencode', empty), result);
});
