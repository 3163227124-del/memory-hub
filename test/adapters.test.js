import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { sourcePaths, readSource } from '../server/adapters/index.js';

const time = '2025-01-01T00:00:00.000Z';
function fixture(t) {
  const root = mkdtempSync(join(import.meta.dirname, 'adapter-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

async function read(source, path) {
  const warnings = [];
  const sessions = await Array.fromAsync(readSource(source, path, (message, partial) => warnings.push({ message, partial })));
  return { warnings, sessions };
}

async function database(t, source, setup) {
  const path = join(fixture(t), 'fixture.db');
  const db = new DatabaseSync(path);
  try { setup(db); } finally { db.close(); }
  const bytes = readFileSync(path);
  const modified = statSync(path).mtimeMs;
  const result = await read(source, path);
  assert.deepEqual(readFileSync(path), bytes);
  assert.equal(statSync(path).mtimeMs, modified);
  return result;
}

test('静止的 SQLite WAL 来源读取两次后，主文件与已提交日志逐字节、时间戳均不变', async t => {
  const root = fixture(t);
  for (const source of ['alma', 'orca', 'gemini-antigravity', 'gemini-cli']) {
    const path = join(root, source + '.db');
    const owner = new DatabaseSync(path);
    try {
      owner.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0');
      if (source === 'alma') owner.exec(`
        CREATE TABLE workspaces(id,path); INSERT INTO workspaces VALUES('w','demo');
        CREATE TABLE memories(id); CREATE TABLE chat_threads(id,workspace_id,is_incognito,created_at);
        INSERT INTO chat_threads VALUES('s','w',0,'${time}'); CREATE TABLE chat_messages(id,thread_id,timestamp,message);
        INSERT INTO chat_messages VALUES('m','s','${time}','{"role":"user","parts":[{"type":"text","text":"只读样例"}]}')`);
      else if (source === 'orca') owner.exec(`
        CREATE TABLE agent_session_records(session_id,record_json);
        INSERT INTO agent_session_records VALUES('s','{"sessionId":"s","createdAt":1735689600000}');
        CREATE TABLE journal_items(session_id,ordinal,hidden,kind,message_role,prompt,assistant_prose,payload_json);
        INSERT INTO journal_items VALUES('s',1,0,'message','user',1,0,'{"body":{"blocks":[{"type":"text","text":"只读样例"}]}}')`);
      else owner.exec(`CREATE TABLE conversation_summaries(conversation_id,title,preview);
        INSERT INTO conversation_summaries VALUES('s','示例','只读样例')`);
      const fingerprint = () => [path, path + '-wal'].map(file => ({
        bytes: readFileSync(file), mtime: statSync(file, {bigint:true}).mtimeNs,
      }));
      const before = fingerprint();
      assert.ok(before[1].bytes.length > 32);
      for (let i = 0; i < 2; i++) {
        const {sessions} = await read(source, path);
        assert.equal(sessions[0]?.messages[0]?.content, '只读样例', source);
        assert.deepEqual(fingerprint(), before, source);
      }
    } finally { owner.close(); }
  }
});

test('六个来源路径', () => {
  assert.deepEqual(sourcePaths({ home: 'h', appData: 'r' }), {
    alma: join('r', 'alma', 'chat_threads.db'),
    'alma-md': join('h', '.config', 'alma'),
    codex: join('h', '.codex', 'sessions'),
    orca: join('r', 'orca', 'agent-session-domain.db'),
    'gemini-antigravity': join('h', '.gemini', 'antigravity', 'conversation_summaries.db'),
    'gemini-cli': join('h', '.gemini', 'antigravity-cli', 'conversation_summaries.db'),
  });
});

test('Markdown 只读指定文件，缺少一个时部分成功', async t => {
  const dir = fixture(t);
  writeFileSync(join(dir, 'MEMORY.md'), '# 合成记忆');
  writeFileSync(join(dir, 'extra.md'), '忽略');
  const result = await read('alma-md', dir);
  assert.deepEqual(result.sessions.map(s => s.external_id), ['MEMORY.md']);
  assert.deepEqual(result.warnings.map(w => w.partial), [true]);
  writeFileSync(join(dir, 'USER.md'), '合成偏好');
  assert.equal((await read('alma-md', dir)).sessions.length, 2);
});

test('Alma 跳过隐身和工具内容，区分空表和坏消息', async t => {
  const { sessions, warnings } = await database(t, 'alma', db => db.exec(`
    CREATE TABLE workspaces(id,path); INSERT INTO workspaces VALUES ('w','demo');
    CREATE TABLE memories(id);
    CREATE TABLE chat_threads(id,workspace_id,is_incognito,created_at);
    INSERT INTO chat_threads VALUES ('t','w',0,'${time}'),('i','w',1,'${time}');
    CREATE TABLE chat_messages(id,thread_id,timestamp,message);
    INSERT INTO chat_messages VALUES ('m','t','${time}','{"role":"user","parts":[{"type":"text","text":"合成问题"},{"type":"tool-result","text":"忽略"}]}'),
      ('bad','t','${time}','invalid-sentinel'),('p','i','${time}','invalid-sentinel');`));
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].cwd, 'demo');
  assert.deepEqual(sessions[0].messages, [{ id: 'm', role: 'user', content: '合成问题', timestamp: time }]);
  assert.deepEqual(warnings.map(w => w.partial), [false, true]);
  assert.doesNotMatch(JSON.stringify(warnings), /sentinel/);
});

test('Codex 流式跳过坏行、注入和工具，合并双份消息，保留有意重复', async t => {
  const root = fixture(t);
  const dir = join(root, '2025', '01');
  mkdirSync(dir, { recursive: true });
  const line = (type, payload) => JSON.stringify({ type, payload, timestamp: time });
  const user = value => line('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: value }] });
  writeFileSync(join(dir, 'rollout-a.jsonl'), [
    line('session_meta', { session_id: 's', cwd: 'demo' }),
    line('turn_context', { model: 'm' }), user('<environment_context>忽略'), user('# AGENTS.md instructions for demo'),
    line('response_item', { type: 'function_call_output', output: '忽略' }),
    user('问题'), line('event_msg', { type: 'user_message', message: '问题' }), 'bad-sentinel',
    line('event_msg', { type: 'agent_message', message: '回答' }),
    line('response_item', { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '回答' }] }),
    user('重复'), user('重复'),
  ].join('\r\n'));
  writeFileSync(join(root, 'rollout-b.jsonl'), line('session_meta', { id: 'hidden', incognito: true }));
  const { sessions, warnings } = await read('codex', root);
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].model, 'm');
  assert.equal(sessions[0].external_id, 's');
  assert.deepEqual(sessions[0].messages.map(m => m.content), ['问题', '回答', '重复', '重复']);
  assert.deepEqual(warnings.map(w => w.partial), [true]);
  assert.doesNotMatch(JSON.stringify(warnings), /sentinel/);
});

test('Orca 读取嵌套块，按 ordinal 排序并排除隐藏项', async t => {
  const { sessions, warnings } = await database(t, 'orca', db => {
    db.exec(`CREATE TABLE agent_session_records(session_id,record_json);
      INSERT INTO agent_session_records VALUES ('s','{"sessionId":"s","location":{"workspaceId":"demo"},"options":{"model":"m"},"createdAt":1735689600000}');
      CREATE TABLE journal_items(session_id,ordinal,hidden,kind,message_role,prompt,assistant_prose,payload_json);`);
    for (const [i, role] of [[2, 'assistant'], [1, 'user'], [3, 'user']]) {
      db.prepare("INSERT INTO journal_items VALUES ('s',?,?,'message',?,?,?,?)").run(i, +(i === 3), role, +(i === 1), +(i === 2),
        JSON.stringify({ observedAt: 1735689600, body: { blocks: [{ type: 'text', text: `合成${i}` }] } }));
    }
  });
  assert.deepEqual(warnings, []);
  assert.equal(sessions[0].cwd, 'demo');
  assert.equal(sessions[0].started_at, time);
  assert.deepEqual(sessions[0].messages.map(m => [m.content, m.timestamp]), [['合成1', time], ['合成2', time]]);
});

for (const source of ['gemini-antigravity', 'gemini-cli']) {
  test(`${source} 合并分块或回退到摘要`, async t => {
    const { sessions, warnings } = await database(t, source, db => {
      db.exec(`CREATE TABLE conversation_summaries(conversation_id,title,preview,workspace_uris,last_modified_time);
        INSERT INTO conversation_summaries VALUES ('s','合成','摘要','','2025-01-01 00:00:00.0000000+00:00');
        CREATE VIRTUAL TABLE conversations_fts USING fts5(conversation_id,chunk_index,title,workspace,project,user_body,agent_body,last_step_created_at);`);
      if (source === 'gemini-antigravity') db.exec(`INSERT INTO conversations_fts VALUES
        ('s',1,'','','','追问','',0),('s',-1,'','demo','','','',1735689600000000000),('s',0,'','','','提问','回答',0);`);
    });
    if (source === 'gemini-cli') {
      assert.equal(warnings.length, 1);
      assert.match(warnings[0].message, /全文索引.*回退.*摘要/);
      assert.equal(warnings[0].partial, false);
    } else {
      assert.deepEqual(warnings, []);
    }
    assert.equal(sessions[0].updated_at, time);
    assert.deepEqual(sessions[0].messages.map(m => m.content), source === 'gemini-cli' ? ['摘要'] : ['提问', '回答', '追问']);
  });
}

test('Gemini 全文索引缺表时只告警一次，摘要与标题仍可用', async t => {
  const { sessions, warnings } = await database(t, 'gemini-antigravity', db => {
    db.exec(`CREATE TABLE conversation_summaries(conversation_id,title,preview);
      INSERT INTO conversation_summaries VALUES ('a','标题一','摘要一'), ('b','标题二',NULL);`);
  });
  assert.deepEqual(sessions.map(s => s.messages[0].content), ['摘要一', '标题二']);
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].partial, true);
  assert.match(warnings[0].message, /全文索引.*回退.*摘要/);
});

test('坏库仅返回固定告警', async t => {
  const path = join(fixture(t), 'bad.db');
  writeFileSync(path, 'broken-sentinel');
  const { sessions, warnings } = await read('alma', path);
  assert.deepEqual(sessions, []);
  assert.ok(warnings.some(w => w.partial));
  assert.doesNotMatch(JSON.stringify(warnings), /sentinel|bad\.db/);
});
