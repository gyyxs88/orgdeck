import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { until } from './hub.mjs';

const script = fileURLToPath(new URL('../../src/mcp-server.mjs', import.meta.url));

export function client(t, { url, token, callerId, runId }) {
  const child = spawn(process.execPath, [script], {
    env: {
      ...process.env, AGENT_HUB_URL: url, AGENT_HUB_TOKEN: token,
      AGENT_HUB_CALLER_ID: callerId, AGENT_HUB_CALLER_RUN_ID: runId,
    },
    stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true,
  });
  const exited = once(child, 'close');
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const write = message => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  let id = 0;
  t.after(async () => { child.stdin.end(); assert.equal((await exited)[0], 0); });

  async function request(method, params) {
    write({ id: ++id, method, params });
    const next = await lines.next();
    assert.equal(next.done, false);
    const response = JSON.parse(next.value);
    assert.equal(response.jsonrpc, '2.0');
    assert.equal(response.id, id);
    assert.equal(response.error, undefined);
    return response.result;
  }

  return {
    request,
    notify: method => write({ method }),
    async tool(name, args) {
      const result = await request('tools/call', { name, arguments: args });
      assert.equal(result.content[0].type, 'text');
      return { isError: result.isError ?? false, value: JSON.parse(result.content[0].text) };
    },
  };
}

export async function turn(hub, agent, options) {
  const { run } = hub.scheduler.sendTask(agent.id, 'hold', options);
  const started = await until(() => hub.turns.get(agent.id));
  return { ...started, run };
}
