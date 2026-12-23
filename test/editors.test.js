import test from 'node:test';
import assert from 'node:assert/strict';
import { closeSync, ftruncateSync, linkSync, mkdirSync, mkdtempSync, openSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { readEditor } from '../server/adapters/editors.js';

const start = '2025-01-01T00:00:00.000Z';
const end = '2025-01-01T00:00:01.000Z';
const startMs = Date.parse(start);
const endMs = Date.parse(end);
const sentinel = 'FORBIDDEN_SENTINEL';

function tempDir(t) {
  const root = mkdtempSync(join(import.meta.dirname, 'editors-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function save(filePath, data) {
  mkdirSync(dirname(filePath), { recursive: true });
  const encode = row => typeof row === 'string' ? row : JSON.stringify(row);
  const isJsonl = filePath.toLowerCase().endsWith('.jsonl');
  writeFileSync(filePath, isJsonl && Array.isArray(data) ? data.map(encode).join('\r\n') : encode(data));
  return filePath;
}

async function readAll(source, dir) {
  const warnings = [];
  const sessions = await Array.fromAsync(readEditor(source, dir, (message, partial) => warnings.push({ message, partial })));
  assert.doesNotMatch(JSON.stringify({ sessions, warnings }), /FORBIDDEN_SENTINEL/);
  for (const warning of warnings) {
    assert.equal(warning.partial, true);
    assert.ok(warning.message && !warning.message.includes(dir));
  }
  return { sessions, warnings };
}

test('未知来源直接抛错，不回退', async () => {
  await assert.rejects(Array.fromAsync(readEditor('unknown-editor', 'unused')), /未知来源/);
});

// https://github.com/microsoft/vscode/blob/main/src/vs/workbench/contrib/chat/common/model/objectMutationLog.ts
// https://github.com/microsoft/vscode/blob/main/src/vs/workbench/contrib/chat/common/model/chatSessionOperationLog.ts
test('vscode-copilot 回放 JSONL 增量日志，准确提取正文、归属、模型和 cwd，跳过思考和工具', async t => {
  const root = tempDir(t);
  const wsDir = join(root, 'ws-1');
  const projectPath = join(root, 'demo-project');
  save(join(wsDir, 'workspace.json'), { folder: pathToFileURL(projectPath).href, secret: sentinel });
  save(join(wsDir, 'state.vscdb'), sentinel);
  save(join(wsDir, 'other.json'), { requests: [{ message: sentinel }] });
  save(join(wsDir, 'chatSessions', 'notes.txt'), sentinel);
  save(join(wsDir, 'chatSessions', '.env.json'), { requests: [{ message: sentinel }] });
  save(join(wsDir, 'chatSessions', 'sub', 'nested.json'), { requests: [{ message: sentinel }] });
  save(join(wsDir, 'chatSessions', 's1.json'), {
    sessionId: 's1',
    requests: [{ requestId: 'stale', message: sentinel, response: [{ value: sentinel }] }],
  });

  const jsonlPath = join(wsDir, 'chatSessions', 's1.jsonl');
  const lines = [
    {
      kind: 0,
      v: {
        version: 3,
        sessionId: 's1',
        creationDate: startMs,
        staleField: sentinel,
        requests: [
          {
            requestId: 'r1',
            timestamp: startMs,
            modelId: 'old-model',
            message: { text: `<system-reminder>${sentinel}</system-reminder>你好`, parts: [{ text: '你好' }] },
            response: [{ value: sentinel }],
          },
        ],
      },
    },
    { kind: 1, k: ['customTitle'], v: '修复解析' },
    { kind: 1, k: ['requests', 0, 'modelId'], v: 'copilot/gpt-5' },
    { kind: 1, k: ['requests', 0, 'responseTimestamp'], v: endMs },
    { kind: 3, k: ['staleField'] },
    {
      kind: 2,
      k: ['requests', 0, 'response'],
      i: 0,
      v: [
        { kind: 'thinking', value: sentinel },
        { value: '第一' },
        { value: '句' },
        { kind: 'toolInvocationSerialized', invocationMessage: sentinel },
        { kind: 'inlineReference', name: sentinel },
        { kind: 'markdownContent', content: { value: '第二句' } },
        { kind: 'markdownVuln', content: { value: '第三句' }, vulnerabilities: [] },
      ],
    },
    {
      kind: 2,
      k: ['requests'],
      v: [
        { requestId: 'r-hidden', isHidden: true, message: sentinel, response: [{ value: sentinel }] },
        { requestId: 'r-transcript', hiddenFromTranscript: true, message: sentinel, response: [{ value: sentinel }] },
        { requestId: 'r-cancel', isCanceled: true, message: sentinel, response: [{ value: sentinel }] },
        { requestId: 'r-removed', shouldBeRemovedOnSend: { kind: 1 }, message: sentinel, response: [{ value: sentinel }] },
        { requestId: 'r-sys', isSystemInitiated: true, timestamp: endMs, message: sentinel, response: [{ value: '系统后回复' }] },
        { requestId: 'r-req-hidden', requestHiddenFromTranscript: true, timestamp: endMs, message: sentinel, response: [{ value: '隐藏提问的回复' }] },
        { requestId: 'r-old', timestamp: endMs, message: '旧版字符串问题', response: [] },
        { requestId: 'r-parts', timestamp: endMs, message: { parts: [{ text: '片段A' }, { text: '片段B' }] }, response: [{ kind: 'progressMessage', content: sentinel }] },
      ],
    },
    { kind: 1, k: ['__proto__', 'polluted'], v: sentinel },
    { kind: 2, k: ['requests'], i: 0, v: 'invalid-non-array' },
    { kind: 2, k: ['requests'], i: 9999, v: [] },
    '{"kind":1,"k":["truncated"',
  ];
  writeFileSync(jsonlPath, '\uFEFF' + lines.map(item => typeof item === 'string' ? item : JSON.stringify(item)).join('\r\n'));

  save(join(wsDir, 'chatSessions', 'private.json'), {
    sessionId: 'private',
    isPrivate: true,
    requests: [{ message: sentinel, response: [{ value: sentinel }] }],
  });
  save(join(wsDir, 'chatSessions', 'no-initial.jsonl'), [
    { kind: 1, k: ['customTitle'], v: sentinel },
    { kind: 2, k: ['requests'], v: [{ message: sentinel }] },
  ]);

  const result = await readAll('vscode-copilot', root);
  assert.equal(({}).polluted, undefined);
  assert.equal(result.sessions.length, 1);
  assert.deepEqual(result.sessions[0], {
    external_id: 's1',
    title: '修复解析',
    cwd: projectPath,
    model: 'copilot/gpt-5',
    started_at: start,
    updated_at: end,
    raw_path: jsonlPath,
    messages: [
      { id: 'r1', role: 'user', content: '你好', timestamp: start },
      { id: 'r1:assistant', role: 'assistant', content: '第一句\n第二句\n第三句', timestamp: end },
      { id: 'r-sys:assistant', role: 'assistant', content: '系统后回复', timestamp: end },
      { id: 'r-req-hidden:assistant', role: 'assistant', content: '隐藏提问的回复', timestamp: end },
      { id: 'r-old', role: 'user', content: '旧版字符串问题', timestamp: end },
      { id: 'r-parts', role: 'user', content: '片段A片段B', timestamp: end },
    ],
  });
  assert.ok(result.warnings.length >= 2);
  assert.deepEqual(await readAll('vscode-copilot', root), result);
});

test('vscode-copilot 兼容旧版 JSON、workingDirectory 优先级、可空模型，且链接不遮蔽合法 JSON', async t => {
  const root = tempDir(t);
  const wsDir = join(root, 'ws-2');
  save(join(wsDir, 'workspace.json'), { folder: 'file:///fallback' });
  const jsonPath = save(join(wsDir, 'chatSessions', 'legacy.json'), {
    sessionId: 'legacy',
    creationDate: startMs,
    workingDirectory: 'file:///override',
    requests: [
      { requestId: 'q1', timestamp: startMs, message: '问题', response: [{ value: '回答' }] },
    ],
  });
  const outsideTarget = save(join(root, 'outside.jsonl'), [{ kind: 0, v: { sessionId: 'bad', requests: [{ message: sentinel }] } }]);
  symlinkSync(outsideTarget, join(wsDir, 'chatSessions', 'legacy.jsonl'));

  const result = await readAll('vscode-copilot', root);
  assert.equal(result.sessions.length, 1);
  assert.equal(result.sessions[0].raw_path, jsonPath);
  assert.equal(result.sessions[0].model, null);
  assert.equal(result.sessions[0].cwd, '/override');
  assert.equal(result.sessions[0].title, '问题');
});

// https://github.com/cline/cline/blob/main/apps/vscode/src/shared/ExtensionMessage.ts
// https://github.com/cline/cline/blob/main/apps/vscode/webview-ui/src/components/chat/ChatRow.tsx
test('cline 仅读取 ui_messages.json，覆盖 task/text/followup/plan_mode_respond/completion_result 并过滤思考工具', async t => {
  const root = tempDir(t);
  const taskDir = join(root, '1735689600000');
  save(join(taskDir, 'api_conversation_history.json'), [{ role: 'user', content: sentinel }]);
  save(join(taskDir, 'task_metadata.json'), { secret: sentinel });
  save(join(taskDir, 'sub', 'ui_messages.json'), [{ ts: startMs, type: 'say', say: 'task', text: sentinel }]);
  const uiPath = save(join(taskDir, 'ui_messages.json'), [
    { ts: startMs, type: 'say', say: 'text', text: sentinel, partial: true },
    { ts: startMs, type: 'say', say: 'text', text: '助理首段', reasoning: sentinel, modelInfo: { modelId: 'claude-sonnet' } },
    { ts: startMs + 1, type: 'say', say: 'task', text: '初始任务' },
    { ts: startMs + 2, type: 'say', say: 'reasoning', text: sentinel },
    { ts: startMs + 3, type: 'say', say: 'api_req_started', text: sentinel },
    { ts: startMs + 4, type: 'say', say: 'command', text: sentinel },
    { ts: startMs + 5, type: 'say', say: 'command_output', text: sentinel },
    { ts: startMs + 6, type: 'say', say: 'tool', text: sentinel },
    { ts: startMs + 7, type: 'say', say: 'user_feedback_diff', text: sentinel },
    { ts: startMs + 8, type: 'ask', ask: 'command', text: sentinel },
    { ts: startMs + 9, type: 'ask', ask: 'tool', text: sentinel },
    { ts: startMs + 10, type: 'ask', ask: 'plan_mode_respond', text: JSON.stringify({ response: '执行计划', options: [sentinel] }) },
    { ts: startMs + 11, type: 'ask', ask: 'plan_mode_respond', text: JSON.stringify({}) },
    { ts: startMs + 12, type: 'ask', ask: 'followup', text: JSON.stringify({ question: '是否继续？', options: [sentinel] }) },
    { ts: startMs + 13, type: 'say', say: 'user_feedback', text: `<thinking>${sentinel}</thinking>继续` },
    { ts: startMs + 14, type: 'say', say: 'plan_completion_result', text: '计划完成' },
    { ts: startMs + 15, type: 'say', say: 'completion_result', text: '已完成HAS_CHANGES' },
    { ts: startMs + 16, type: 'ask', ask: 'completion_result', text: '已完成HAS_CHANGES' },
    { ts: startMs + 17, type: 'say', say: 'completion_result', text: '补充结果' },
    { ts: startMs + 17, type: 'say', say: 'completion_result', text: '不同结果' },
    'broken-row',
  ]);
  save(join(root, '1735689600001', 'ui_messages.json'), [
    { ts: startMs, type: 'say', say: 'task', text: '私有', isPrivate: true },
    { ts: endMs, type: 'say', say: 'text', text: sentinel },
  ]);
  save(join(root, '1735689600002', 'ui_messages.json'), { bad: sentinel });

  const result = await readAll('cline', root);
  assert.equal(result.sessions.length, 1);
  const s = result.sessions[0];
  assert.equal(s.external_id, '1735689600000');
  assert.equal(s.raw_path, uiPath);
  assert.equal(s.cwd, null);
  assert.equal(s.model, 'claude-sonnet');
  assert.equal(s.title, '初始任务');
  assert.deepEqual(
    s.messages.map(m => [m.role, m.content]),
    [
      ['assistant', '助理首段'],
      ['user', '初始任务'],
      ['assistant', '执行计划'],
      ['assistant', '是否继续？'],
      ['user', '继续'],
      ['assistant', '计划完成'],
      ['assistant', '已完成'],
      ['assistant', '补充结果'],
      ['assistant', '不同结果'],
    ],
  );
  assert.equal(s.messages.at(-2).id, `1735689600000:${startMs + 17}:say:completion_result`);
  assert.equal(s.messages.at(-1).id, `1735689600000:${startMs + 17}:say:completion_result:2`);
  assert.equal(result.warnings.length, 2);
  assert.deepEqual(await readAll('cline', root), result);
});

// https://github.com/RooCodeInc/Roo-Code/blob/main/packages/types/src/message.ts
// https://github.com/RooCodeInc/Roo-Code/blob/main/src/core/task/Task.ts
test('roo-code 仅将首条 say:text 视为用户输入，处理 suggest followup 且模型可空', async t => {
  const root = tempDir(t);
  const taskDir = join(root, 'roo-task-1');
  const uiPath = save(join(taskDir, 'ui_messages.json'), [
    { ts: startMs, type: 'say', say: 'text', text: '重构模块' },
    { ts: startMs + 1, type: 'say', say: 'task', text: sentinel },
    { ts: startMs + 2, type: 'say', say: 'reasoning', text: sentinel },
    { ts: startMs + 3, type: 'say', say: 'plan_completion_result', text: sentinel },
    { ts: startMs + 4, type: 'ask', ask: 'plan_mode_respond', text: sentinel },
    { ts: startMs + 5, type: 'say', say: 'text', text: '开始分析' },
    { ts: startMs + 6, type: 'ask', ask: 'followup', text: JSON.stringify({ question: '保留兼容层？', suggest: [{ answer: sentinel }] }) },
    { ts: startMs + 7, type: 'ask', ask: 'followup', text: '旧版纯文本追问？' },
    { ts: startMs + 8, type: 'say', say: 'user_feedback', text: '保留' },
    { ts: startMs + 9, type: 'say', say: 'condense_context', text: sentinel },
    { ts: startMs + 10, type: 'say', say: 'sliding_window_truncation', text: sentinel },
    { ts: startMs + 11, type: 'say', say: 'completion_result', text: '完成HAS_CHANGES' },
    { ts: endMs, type: 'ask', ask: 'completion_result', text: '完成HAS_CHANGES' },
  ]);

  const result = await readAll('roo-code', root);
  assert.equal(result.sessions.length, 1);
  assert.deepEqual(result.sessions[0], {
    external_id: 'roo-task-1',
    title: '重构模块',
    cwd: null,
    model: null,
    started_at: start,
    updated_at: new Date(startMs + 11).toISOString(),
    raw_path: uiPath,
    messages: [
      { id: `roo-task-1:${startMs}:say:text`, role: 'user', content: '重构模块', timestamp: start },
      { id: `roo-task-1:${startMs + 5}:say:text`, role: 'assistant', content: '开始分析', timestamp: new Date(startMs + 5).toISOString() },
      { id: `roo-task-1:${startMs + 6}:ask:followup`, role: 'assistant', content: '保留兼容层？', timestamp: new Date(startMs + 6).toISOString() },
      { id: `roo-task-1:${startMs + 7}:ask:followup`, role: 'assistant', content: '旧版纯文本追问？', timestamp: new Date(startMs + 7).toISOString() },
      { id: `roo-task-1:${startMs + 8}:say:user_feedback`, role: 'user', content: '保留', timestamp: new Date(startMs + 8).toISOString() },
      { id: `roo-task-1:${startMs + 11}:say:completion_result`, role: 'assistant', content: '完成HAS_CHANGES', timestamp: new Date(startMs + 11).toISOString() },
    ],
  });
  assert.deepEqual(result.warnings, []);
});

test('凭据命名、硬链接、junction、超大文件和缺失目录均被拦截并降级', async t => {
  const root = tempDir(t);
  const tasksRoot = join(root, 'tasks');
  const outside = join(root, 'outside');
  const badPayload = [{ ts: startMs, type: 'say', say: 'text', text: sentinel }];
  const target = save(join(outside, 'ui_messages.json'), badPayload);

  for (const name of ['auth', 'oauth_creds', 'credentials', 'providers', 'api-key', 'secrets']) {
    save(join(tasksRoot, name, 'ui_messages.json'), badPayload);
  }
  mkdirSync(join(tasksRoot, 'hard-task'), { recursive: true });
  linkSync(target, join(tasksRoot, 'hard-task', 'ui_messages.json'));
  symlinkSync(outside, join(tasksRoot, 'link-task'), 'junction');

  const hugeFile = join(tasksRoot, 'huge-task', 'ui_messages.json');
  mkdirSync(dirname(hugeFile), { recursive: true });
  const fd = openSync(hugeFile, 'w');
  ftruncateSync(fd, 17 * 1024 * 1024);
  closeSync(fd);

  const result = await readAll('roo-code', tasksRoot);
  assert.deepEqual(result.sessions, []);
  assert.equal(result.warnings.length, 1);
  assert.match(result.warnings[0].message, /大小上限/);

  const rootLink = join(root, 'root-link');
  symlinkSync(tasksRoot, rootLink, 'junction');
  assert.equal((await readAll('cline', rootLink)).warnings.length, 1);
  assert.equal((await readAll('vscode-copilot', join(root, 'missing'))).warnings.length, 1);
});
