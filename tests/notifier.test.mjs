import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { createWecomNotifier } from '../src/notifier.mjs';
import { testHub, until } from './fixtures/hub.mjs';

async function mockWebhook(t, sendResponse = response => response.end('{"errcode":0}')) {
  const messages = [];
  const server = createServer(async (request, response) => {
    assert.equal(request.method, 'POST');
    assert.equal(request.headers['content-type'], 'application/json');
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    messages.push(JSON.parse(Buffer.concat(chunks)));
    sendResponse(response);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    const closed = new Promise(resolve => server.close(resolve));
    server.closeAllConnections();
    return closed;
  });
  return {
    messages, webhook: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=test',
    fetchImpl: (url, options) => {
      assert.equal(url.protocol, 'https:');
      assert.equal(options.redirect, 'error');
      assert.ok(options.signal instanceof AbortSignal);
      return fetch('http://127.0.0.1:' + server.address().port, options);
    },
  };
}

test('WeCom sends terminal Markdown and chain warnings through the scheduler', async t => {
  const webhook = await mockWebhook(t);
  const hub = await testHub(t, { maxChainDepth: 0, wecom: webhook });
  const [gm] = hub.db.listAgents();
  const worker = hub.db.createAgent({
    role: 'worker', name: '远端员工', engine: 'opencode-ssh', cwd: '/srv/project', auto_report_to: gm.id,
    extra_config_json: '{"sshHost":"test"}',
  });
  const { run: gmRun } = hub.scheduler.sendTask(gm.id, 'dispatch');
  const { context } = await until(() => hub.turns.get(gm.id));
  const dispatch = await fetch(hub.url + '/api/internal/mcp', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-hub-token': context.token, 'x-hub-caller-id': gm.id,
      'x-hub-caller-run-id': gmRun.id },
    body: JSON.stringify({ name: 'send_task', arguments: { agentId: worker.id, prompt: 'blocked' } }),
  });
  assert.equal(dispatch.status, 409);
  const { run } = hub.scheduler.sendTask(worker.id, 'run manually');
  await until(() => hub.turns.get(worker.id));
  hub.finish(worker.id, { text: '验证完成\n第二行 <@all>' });
  await until(() => webhook.messages.length === 3);
  assert.ok(webhook.messages.every(message => message.msgtype === 'markdown'));
  const content = webhook.messages.map(message => message.markdown.content);
  assert.ok(content.some(message => /链深熔断[\s\S]+总经理[\s\S]+超过上限 0/.test(message)));
  assert.ok(content.some(message => /链深熔断[\s\S]+远端员工[\s\S]+超过上限 0/.test(message)));
  assert.ok(content.some(message => /已完成[\s\S]+远端员工 · opencode-ssh · \d\.\d 秒[\s\S]+验证完成 第二行 &lt;@all&gt;/.test(message)));
  assert.ok(hub.db.listEvents(run.id).some(event => JSON.parse(event.payload_json).code === 'CHAIN_DEPTH_EXCEEDED'));
  assert.equal(hub.db.listRuns(gm.id).length, 1);
});

test('WeCom is disabled for empty, invalid or non-HTTPS webhook values', async t => {
  let requests = 0;
  const fetchImpl = () => { requests++; };
  for (const webhook of ['', ' ', 'invalid', 'http://127.0.0.1/', 'https:example.test', 'https://user:pass@example.test']) {
    assert.equal(createWecomNotifier({ webhook, fetchImpl }), undefined);
  }
  const hub = await testHub(t, { wecom: { webhook: '', fetchImpl } });
  const [agent] = hub.db.listAgents();
  const { run } = hub.scheduler.sendTask(agent.id, 'done');
  await until(() => hub.turns.get(agent.id));
  hub.finish(agent.id);
  await until(() => hub.db.getRun(run.id).status === 'completed');
  assert.equal(requests, 0);
});

test('a failing webhook logs the error and cannot hold up another queued turn', async t => {
  const held = [];
  const webhook = await mockWebhook(t, response => held.push(response));
  const errors = t.mock.method(console, 'error', () => {});
  const hub = await testHub(t, { wecom: webhook });
  const [agent] = hub.db.listAgents();
  const first = hub.scheduler.sendTask(agent.id, 'first').run;
  const second = hub.scheduler.sendTask(agent.id, 'second', { queue: true }).run;
  await until(() => hub.turns.get(agent.id));
  hub.finish(agent.id, { error: 'CLI error detail' });
  await until(() => held.length === 1);
  assert.equal(hub.db.getRun(first.id).status, 'failed');
  assert.equal(hub.db.getRun(second.id).status, 'running');
  assert.match(webhook.messages[0].markdown.content, /失败[\s\S]+CLI error detail/);
  held[0].destroy();
  await until(() => errors.mock.callCount() === 1);
  assert.match(errors.mock.calls[0].arguments.join(' '), /企微通知发送失败/);
  hub.finish(agent.id);
  await until(() => held.length === 2);
  held[1].writeHead(200).end('{"errcode":93000}');
  await until(() => errors.mock.callCount() === 2);
  assert.equal(hub.db.getRun(second.id).status, 'completed');
  assert.match(errors.mock.calls[1].arguments.join(' '), /93000/);
});
