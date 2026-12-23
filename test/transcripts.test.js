import test from 'node:test';
import assert from 'node:assert/strict';
import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { readTranscript } from '../server/adapters/transcripts.js';

const start = '2026-01-01T00:00:00.000Z';
const end = '2026-01-01T00:00:05.000Z';
const sentinel = 'FORBIDDEN_SENTINEL';
const linkType = process.platform === 'win32' ? 'junction' : 'dir';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'memory-hub-transcripts-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return {
    root,
    cursor: join(root, '.cursor', 'projects'),
    copilot: join(root, '.copilot', 'session-state'),
  };
}

function save(path, data) {
  mkdirSync(dirname(path), { recursive: true });
  const encode = row => typeof row === 'string' ? row : JSON.stringify(row);
  writeFileSync(path, Array.isArray(data) ? data.map(encode).join('\r\n') : encode(data), 'utf8');
  return path;
}

async function read(source, dir) {
  const warnings = [];
  const sessions = await Array.fromAsync(
    readTranscript(source, dir, (message, partial) => warnings.push({ message, partial })),
  );
  assert.doesNotMatch(JSON.stringify({ sessions, warnings }), /FORBIDDEN_SENTINEL/);
  for (const warning of warnings) {
    assert.equal(warning.partial, true);
    assert.ok(warning.message && !warning.message.includes(dir));
  }
  return { sessions, warnings };
}

test('未知来源直接拒绝，缺失或不安全根目录仅返回固定告警', async t => {
  await assert.rejects(Array.fromAsync(readTranscript('unknown', 'unused')), /未知来源/);
  const dirs = fixture(t);
  for (const source of ['cursor', 'copilot-cli']) {
    const target = source === 'cursor' ? dirs.cursor : dirs.copilot;
    const missing = await read(source, target);
    assert.deepEqual(missing.sessions, []);
    assert.equal(missing.warnings.length, 1);
    mkdirSync(target, { recursive: true });
    const link = join(dirs.root, `${source}-link`);
    symlinkSync(target, link, linkType);
    assert.equal((await read(source, link)).warnings.length, 1);
    const authDir = join(dirs.root, 'auth');
    mkdirSync(authDir, { recursive: true });
    assert.equal((await read(source, authDir)).warnings.length, 1);
  }
});

// Cursor agent-transcripts JSONL layout and message blocks
test('Cursor 嵌套 JSONL 保留人类和助理文字，跳过思维、工具、注入、subagents 和坏行', async t => {
  const dirs = fixture(t);
  const transcripts = join(dirs.cursor, 'demo-project', 'agent-transcripts');
  const file = save(join(transcripts, 'sess-1', 'sess-1.jsonl'), [
    '\uFEFF' + JSON.stringify({
      role: 'user',
      message: {
        content: [
          { type: 'text', text: `<user_info>${sentinel}</user_info>\n<user_query>\n排查登录\n</user_query>` },
          { type: 'image', text: sentinel },
        ],
      },
    }),
    sentinel,
    JSON.stringify({
      role: 'assistant',
      message: {
        content: [
          { type: 'thinking', thinking: sentinel },
          { type: 'redacted_thinking', data: sentinel },
          { type: 'text', text: '先检查中间件。' },
          { type: 'tool_use', name: 'Read', input: { path: sentinel } },
          { type: 'tool_result', content: sentinel },
        ],
      },
    }),
    JSON.stringify({ role: 'tool', message: { content: sentinel } }),
    JSON.stringify({ role: 'user', message: { content: `<system-reminder>${sentinel}</system-reminder>` } }),
    JSON.stringify({ role: 'assistant', message: { model: '<synthetic>', content: sentinel } }),
    JSON.stringify({ role: 'user', isSidechain: true, message: { content: sentinel } }),
  ]);
  save(join(transcripts, 'sess-1', 'subagents', 'child.jsonl'), [
    { role: 'user', message: { content: sentinel } },
  ]);
  save(join(transcripts, 'sess-1', 'ignored.jsonl'), [
    { role: 'user', message: { content: sentinel } },
  ]);
  save(join(transcripts, 'subagents', 'sub.jsonl'), [
    { role: 'user', message: { content: sentinel } },
  ]);
  save(join(transcripts, 'sess-private', 'sess-private.jsonl'), [
    { role: 'user', message: { content: sentinel } },
    { isIncognito: true },
  ]);
  // Same stem legacy .txt must not override or duplicate .jsonl, including when .jsonl is private.
  save(join(transcripts, 'sess-private.jsonl'), [{ role: 'user', message: { content: sentinel } }]);
  save(join(transcripts, 'sess-1.txt'), `user:\n${sentinel}\n`);
  save(join(transcripts, 'sess-private.txt'), `user:\n${sentinel}\n`);

  const result = await read('cursor', dirs.cursor);
  assert.equal(result.warnings.length, 1);
  assert.deepEqual(result.sessions, [{
    external_id: 'sess-1',
    title: '排查登录',
    cwd: null,
    model: null,
    started_at: null,
    updated_at: null,
    raw_path: file,
    messages: [
      { role: 'user', content: '排查登录', timestamp: null },
      { role: 'assistant', content: '先检查中间件。', timestamp: null },
    ],
  }]);
  assert.deepEqual(await read('cursor', dirs.cursor), result);
});

test('Cursor 旧版 .txt 仅提取用户与助理正文，跳过思考和工具块，并对无角色文本告警', async t => {
  const dirs = fixture(t);
  const transcripts = join(dirs.cursor, 'legacy-project', 'agent-transcripts');
  const file = save(join(transcripts, 'legacy-1.txt'), [
    'user:',
    '<user_query>',
    '解释 A: 选项与 [Tool call] 字面文本',
    '</user_query>',
    '',
    'assistant:',
    '[Thinking]',
    sentinel,
    '',
    'assistant:',
    '开始处理。',
    `A: [Tool call] Read ${sentinel}`,
    '[Tool result]',
    sentinel,
    'A:',
    '已完成。',
    'system:',
    sentinel,
  ].join('\r\n'));
  save(join(transcripts, 'broken.txt'), `plain text without markers ${sentinel}`);
  save(join(transcripts, 'notes.md'), sentinel);

  const result = await read('cursor', dirs.cursor);
  assert.equal(result.warnings.length, 1);
  assert.deepEqual(result.sessions, [{
    external_id: 'legacy-1',
    title: '解释 A: 选项与 [Tool call] 字面文本',
    cwd: null,
    model: null,
    started_at: null,
    updated_at: null,
    raw_path: file,
    messages: [
      { role: 'user', content: '解释 A: 选项与 [Tool call] 字面文本', timestamp: null },
      { role: 'assistant', content: '开始处理。', timestamp: null },
      { role: 'assistant', content: '已完成。', timestamp: null },
    ],
  }]);
});

test('Cursor 支持扁平 .jsonl、显式元数据和跨 64KB UTF-8 分块', async t => {
  const dirs = fixture(t);
  const transcripts = join(dirs.cursor, 'flat-project', 'agent-transcripts');
  const longText = '中文边界'.repeat(18000);
  const file = save(join(transcripts, 'flat-name.jsonl'), [
    {
      sessionId: 'cursor-explicit-id',
      cwd: '/repo/demo',
      role: 'user',
      uuid: 'u1',
      timestamp: start,
      content: longText,
    },
    {
      sessionId: 'cursor-explicit-id',
      role: 'assistant',
      uuid: 'a1',
      timestamp: end,
      message: { model: 'composer-2', content: [{ type: 'text', text: '收到' }] },
    },
  ]);
  const result = await read('cursor', dirs.cursor);
  assert.deepEqual(result.warnings, []);
  assert.equal(result.sessions.length, 1);
  assert.equal(result.sessions[0].external_id, 'cursor-explicit-id');
  assert.equal(result.sessions[0].raw_path, file);
  assert.equal(result.sessions[0].cwd, '/repo/demo');
  assert.equal(result.sessions[0].model, 'composer-2');
  assert.equal(result.sessions[0].started_at, start);
  assert.equal(result.sessions[0].updated_at, end);
  assert.equal(result.sessions[0].messages[0].content, longText);
  assert.ok(!result.sessions[0].messages[0].content.includes('\uFFFD'));
  assert.equal(result.sessions[0].messages[0].id, 'u1');
  assert.equal(result.sessions[0].messages[1].id, 'a1');
});

// GitHub Copilot CLI session-state/<id>/events.jsonl event envelope
test('Copilot CLI 仅读取 events.jsonl，跟踪模型变化，过滤工具、思维、子代理和注入', async t => {
  const dirs = fixture(t);
  const sessionDir = join(dirs.copilot, 'copilot-dir');
  const file = save(join(sessionDir, 'events.jsonl'), [
    {
      type: 'session.start',
      timestamp: start,
      data: {
        sessionId: 'copilot-1',
        startTime: start,
        selectedModel: 'gpt-initial',
        context: { cwd: '/repo/copilot' },
      },
    },
    {
      type: 'user.message',
      id: 'evt-u1',
      timestamp: start,
      data: { content: '修复构建', transformedContent: sentinel, attachments: [{ path: sentinel }] },
    },
    {
      type: 'user.message',
      id: 'evt-skill',
      timestamp: start,
      data: { source: 'skill-loader', content: sentinel },
    },
    {
      type: 'user.message',
      id: 'evt-sub',
      parentToolCallId: 'tc-1',
      timestamp: start,
      data: { content: sentinel },
    },
    sentinel,
    {
      type: 'session.model_change',
      timestamp: end,
      data: { newModel: 'claude-next' },
    },
    {
      type: 'assistant.message',
      id: 'evt-a-tool-only',
      timestamp: end,
      data: {
        content: '',
        reasoningText: sentinel,
        toolRequests: [{ toolCallId: 'tc-2', name: 'shell', arguments: { cmd: sentinel } }],
      },
    },
    {
      type: 'tool.execution_complete',
      timestamp: end,
      data: { toolCallId: 'tc-2', result: { content: sentinel } },
    },
    {
      type: 'assistant.message',
      id: 'evt-a1',
      timestamp: end,
      data: { content: '已完成构建修复。', reasoningText: sentinel, toolRequests: [{ name: 'view' }] },
    },
    {
      type: 'assistant.message',
      id: 'evt-a-sub',
      timestamp: end,
      data: { parentToolCallId: 'tc-2', content: sentinel },
    },
    { type: 'session.task_complete', timestamp: end, data: { summary: sentinel } },
  ]);
  save(join(sessionDir, 'workspace.yaml'), `cwd: ${sentinel}\n`);
  save(join(sessionDir, 'plan.md'), sentinel);
  save(join(sessionDir, 'other.jsonl'), [{ type: 'user.message', data: { content: sentinel } }]);
  // Empty session folder without events.jsonl is ignored silently.
  mkdirSync(join(dirs.copilot, 'empty-session'), { recursive: true });
  // Trailing private flag drops the entire session.
  save(join(dirs.copilot, 'private-session', 'events.jsonl'), [
    { type: 'user.message', timestamp: start, data: { content: sentinel } },
    { type: 'session.shutdown', timestamp: end, data: { isPrivate: true } },
  ]);

  const result = await read('copilot-cli', dirs.copilot);
  assert.equal(result.warnings.length, 1);
  assert.deepEqual(result.sessions, [{
    external_id: 'copilot-1',
    title: '修复构建',
    cwd: '/repo/copilot',
    model: 'claude-next',
    started_at: start,
    updated_at: end,
    raw_path: file,
    messages: [
      { id: 'evt-u1', role: 'user', content: '修复构建', timestamp: start },
      { id: 'evt-a1', role: 'assistant', content: '已完成构建修复。', timestamp: end },
    ],
  }]);
  assert.deepEqual(await read('copilot-cli', dirs.copilot), result);
});

test('Copilot CLI 缺少 session.start 时以目录名为稳定 ID 且模型可空', async t => {
  const dirs = fixture(t);
  const file = save(join(dirs.copilot, 'fallback-id', 'events.jsonl'), [
    { type: 'user.message', timestamp: start, data: { content: '你好' } },
  ]);
  const result = await read('copilot-cli', dirs.copilot);
  assert.deepEqual(result.warnings, []);
  assert.deepEqual(result.sessions, [{
    external_id: 'fallback-id',
    title: '你好',
    cwd: null,
    model: null,
    started_at: start,
    updated_at: start,
    raw_path: file,
    messages: [{ role: 'user', content: '你好', timestamp: start }],
  }]);
});

test('敏感名、硬链接、目录链接与超限文件/超长行均被拦截或降级', async t => {
  const dirs = fixture(t);
  const outside = join(dirs.root, 'outside');
  const target = save(join(outside, 'secret.jsonl'), [
    { role: 'user', message: { content: sentinel } },
  ]);
  const transcripts = join(dirs.cursor, 'demo', 'agent-transcripts');
  mkdirSync(transcripts, { recursive: true });
  for (const name of ['auth', 'oauth_creds', 'credentials', 'providers', 'tokens', 'api-key', 'secrets']) {
    save(join(transcripts, `${name}.jsonl`), [{ role: 'user', message: { content: sentinel } }]);
    save(join(dirs.cursor, name, 'agent-transcripts', 's.jsonl'), [{ role: 'user', message: { content: sentinel } }]);
    save(join(dirs.copilot, name, 'events.jsonl'), [{ type: 'user.message', data: { content: sentinel } }]);
  }
  linkSync(target, join(transcripts, 'hard.jsonl'));
  symlinkSync(outside, join(dirs.cursor, 'project-link'), linkType);
  symlinkSync(outside, join(transcripts, 'sess-link'), linkType);
  symlinkSync(outside, join(dirs.copilot, 'copilot-link'), linkType);
  const copilotHard = join(dirs.copilot, 'hard-session');
  mkdirSync(copilotHard, { recursive: true });
  linkSync(target, join(copilotHard, 'events.jsonl'));

  // Oversized file (> 16 MiB) is skipped with warning.
  save(join(transcripts, 'huge.jsonl'), 'x'.repeat(16 * 1024 * 1024 + 1));
  // Oversized single line (> 2 MiB) inside normal file is skipped while valid lines survive.
  const partialFile = save(join(transcripts, 'long-line.jsonl'), [
    { role: 'user', message: { content: '保留前' } },
    JSON.stringify({ role: 'assistant', message: { content: 'a'.repeat(2 * 1024 * 1024 + 100) } }),
    { role: 'assistant', message: { content: '保留后' } },
  ]);
  // Oversized Copilot file (> 16 MiB) is skipped with warning.
  save(join(dirs.copilot, 'huge-copilot', 'events.jsonl'), 'x'.repeat(16 * 1024 * 1024 + 1));

  const cursorResult = await read('cursor', dirs.cursor);
  assert.equal(cursorResult.warnings.length, 2);
  assert.deepEqual(cursorResult.sessions, [{
    external_id: 'long-line',
    title: '保留前',
    cwd: null,
    model: null,
    started_at: null,
    updated_at: null,
    raw_path: partialFile,
    messages: [
      { role: 'user', content: '保留前', timestamp: null },
      { role: 'assistant', content: '保留后', timestamp: null },
    ],
  }]);

  const copilotResult = await read('copilot-cli', dirs.copilot);
  assert.deepEqual(copilotResult.sessions, []);
  assert.equal(copilotResult.warnings.length, 1);
});
