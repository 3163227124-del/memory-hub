import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const entry = fileURLToPath(new URL('../server/mcp.ts', import.meta.url));
const root = fileURLToPath(new URL('../', import.meta.url));
const version = '2025-06-18';

type ObjectValue = Record<string, unknown>;
function object(value: unknown): asserts value is ObjectValue {
  assert.ok(value !== null && typeof value === 'object' && !Array.isArray(value), '应为 JSON 对象');
}

function frame(method: string, params: ObjectValue, id?: number) {
  return JSON.stringify({ jsonrpc: '2.0', method, params, id }) + '\n';
}

async function bounded<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([promise, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('MCP 响应或退出超时')), ms);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

test('MCP stdio 握手、分块、工具调用与协议错误恢复', { timeout: 30000 }, async () => {
  const dir = await mkdtemp(join(root, '.test-mcp-stdio-'));
  try {
    const child = spawn(process.execPath, ['--experimental-strip-types', entry], {
      cwd: dir,
      env: { MEMORY_HUB_DB: join(dir, 'test.db'), MEMORY_HUB_DATA_DIR: dir },
      stdio: 'pipe',
      windowsHide: true,
    });
    const closed = new Promise<number | null>(resolve => child.once('close', resolve));
    let failed = false;
    for (const stream of [child, child.stdin, child.stdout, child.stderr]) {
      stream.on('error', () => { failed = true; });
    }
    const marker = `synthetic_${randomUUID().replaceAll('-', '')}`;
    let stderr = '';
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    const output = lines[Symbol.asyncIterator]();
    const deadline = Date.now() + 20000;

    async function response(id: number | null, errorCode?: number) {
      const line = await bounded(output.next(), Math.min(5000, deadline - Date.now()));
      assert.ok(!line.done, '收到响应前 stdout 已关闭');
      assert.ok(!line.value.includes(marker), 'stdout 回显了合成标记');
      let message: unknown;
      try {
        message = JSON.parse(line.value);
      } catch {
        assert.fail('stdout 存在非法 JSON 行');
      }
      object(message);
      assert.ok(!JSON.stringify(message).includes(marker), '响应含转义后的合成标记');
      assert.ok(message.jsonrpc === '2.0' && message.id === id, '协议版本或响应 ID 错误');
      if (errorCode !== undefined) {
        assert.ok(!('result' in message), '错误响应不应包含 result');
        object(message.error);
        assert.ok(message.error.code === errorCode, `预期错误码 ${errorCode}`);
        assert.ok(typeof message.error.message === 'string' && message.error.message.length > 0);
        return {} as ObjectValue;
      }
      assert.ok(!('error' in message), '成功请求返回错误');
      object(message.result);
      return message.result;
    }

    let id = 0;
    function request(method: string, params: ObjectValue, errorCode?: number) {
      child.stdin.write(frame(method, params, ++id));
      return response(id, errorCode);
    }

    try {
      await request('tools/list', {}, -32002);
      await request('initialize', { protocolVersion: 1 }, -32602);
      const init = Buffer.from(frame('initialize', {
        protocolVersion: version, capabilities: {}, clientInfo: { name: '协议测试', version: '1.0' },
      }, ++id));
      const split = init.indexOf('协') + 1;
      child.stdin.write(init.subarray(0, split));
      await delay(30);
      child.stdin.write(init.subarray(split));
      const hello = await response(id);
      assert.ok(hello.protocolVersion === version, '协议版本协商失败');
      object(hello.capabilities);
      object(hello.capabilities.tools);
      object(hello.serverInfo);
      assert.ok(typeof hello.serverInfo.name === 'string' && typeof hello.serverInfo.version === 'string');

      child.stdin.write(frame('notifications/initialized', {}) + frame('ping', {}, ++id));
      assert.ok(Object.keys(await response(id)).length === 0, 'ping 应返回空对象');
      child.stdin.write('{"jsonrpc":\n');
      await response(null, -32700);
      child.stdin.write('x'.repeat(1024 * 1024 + 1) + '\n');
      await response(null, -32600);
      child.stdin.write(frame('tools/call', { name: 'memory_add', arguments: { title: '通知', content: '不可写入' } }));
      await request('test/unsupported', {}, -32601);

      const { tools } = await request('tools/list', {});
      assert.ok(Array.isArray(tools) && tools.length === 10, '应列出 10 个工具');
      const names = new Set<string>();
      for (const tool of tools) {
        object(tool);
        assert.ok(typeof tool.name === 'string' && tool.name.length > 0);
        object(tool.inputSchema);
        assert.ok(tool.inputSchema.type === 'object');
        names.add(tool.name);
      }
      assert.ok(names.size === 10, '工具名称重复');
      await request('tools/call', { name: marker, arguments: {} }, -32602);
      await request('tools/call', { name: 'memory_list', arguments: { [marker]: marker } }, -32602);
      await request('tools/call', { name: 'memory_list', arguments: [marker] }, -32602);
      for (const name of ['memory_list', 'project_list', 'coverage_report']) {
        assert.ok(names.has(name), `缺少 ${name}`);
        const result = await request('tools/call', { name, arguments: {} });
        assert.ok(result.isError !== true && Array.isArray(result.content) && result.content.length > 0,
          `${name} 应接受空对象并返回内容`);
        if (name === 'memory_list') {
          const item = result.content[0];
          object(item);
          assert.ok(item.text === '[]', '通知不得触发记忆写入');
        }
      }
      await request('ping', {});
      child.stdin.end();
      assert.ok(await bounded(closed, 3000) === 0, 'EOF 后应正常退出');
      assert.ok((await bounded(output.next(), 1000)).done, 'stdout 有额外输出或通知被错误应答');
      assert.ok(!failed, '子进程或标准流出错');
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await bounded(closed, 2000);
      lines.close();
      assert.ok(!stderr.includes(marker), 'stderr 回显了合成标记');
    }
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  }
});
