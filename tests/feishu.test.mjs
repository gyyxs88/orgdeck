import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { FeishuBridge } from '../src/feishu-bridge.mjs';
import { decodeFrame, encodeFrame } from '../src/feishu-ws.mjs';
import { createHubServer } from '../src/server.mjs';
import { until } from './fixtures/hub.mjs';

const png1x1 = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000000020001e221bc330000000049454e44ae426082',
  'hex'
);

class FakeWebSocket extends EventTarget {
  readyState = 0;
  sent = [];
  closed = false;

  constructor(url) {
    super();
    this.url = url;
    queueMicrotask(() => {
      if (this.closed) return;
      this.readyState = 1;
      this.dispatchEvent(new Event('open'));
    });
  }

  send(data) {
    this.sent.push(Buffer.from(data));
  }

  close() {
    this.closed = true;
    this.readyState = 3;
    this.dispatchEvent(new CloseEvent('close', { code: 1000, reason: 'closed' }));
  }

  deliverFrame(frame) {
    const encoded = encodeFrame(frame);
    const ev = new MessageEvent('message', {
      data: encoded.buffer.slice(encoded.byteOffset, encoded.byteOffset + encoded.byteLength),
    });
    this.dispatchEvent(ev);
  }
}

function createMockFeishuEnv() {
  const apiCalls = [];
  const sockets = [];

  const fetchImpl = async (url, init = {}) => {
    const href = String(url);
    const body = init.body ? JSON.parse(String(init.body)) : null;
    apiCalls.push({ url: href, method: init.method || 'GET', body });

    if (href.endsWith('/auth/v3/tenant_access_token/internal')) {
      return new Response(JSON.stringify({ code: 0, tenant_access_token: 't-mock-token', expire: 7200 }), { status: 200 });
    }
    if (href.endsWith('/callback/ws/endpoint')) {
      return new Response(JSON.stringify({
        code: 0,
        data: { URL: 'wss://mock-feishu.local/ws?service_id=42', ClientConfig: { PingInterval: 90, ReconnectInterval: 30 } },
      }), { status: 200 });
    }
    if (href.includes('/resources/')) {
      return new Response(png1x1, { status: 200, headers: { 'content-type': 'image/png' } });
    }
    if (href.includes('/im/v1/messages')) {
      return new Response(JSON.stringify({ code: 0, data: { message_id: 'om_mock_' + apiCalls.length } }), { status: 200 });
    }
    return new Response(JSON.stringify({ code: 0, data: {} }), { status: 200 });
  };

  const wsFactory = url => {
    const ws = new FakeWebSocket(url);
    sockets.push(ws);
    return ws;
  };

  return {
    apiCalls,
    sockets,
    fetchImpl,
    wsFactory,
    sentMessages: () => apiCalls.filter(c => c.method === 'POST' && c.url.includes('/im/v1/messages')),
    latestSocket: () => sockets[sockets.length - 1],
  };
}

async function setupFeishuHub(t) {
  const dataDir = mkdtempSync(join(tmpdir(), 'orgdeck-feishu-test-'));
  const env = createMockFeishuEnv();
  const turns = new Map();

  const { once } = await import('node:events');

  const fakeAdapter = {
    interactive: true,
    runTurn(agent, prompt, { attachments, onEvent, onInteraction }) {
      const { promise, resolve } = Promise.withResolvers();
      turns.set(agent.id, {
        prompt,
        attachments,
        onEvent,
        onInteraction,
        sessionId: agent.session_id ?? 'sess-' + agent.id,
        resolve,
      });
      return {
        done: promise,
        interrupt: async () => resolve({ exitCode: 1, interrupted: true }),
      };
    },
  };

  let bridge;
  const hub = createHubServer({
    dataDir,
    defaultCwd: dataDir,
    getAdapter: () => fakeAdapter,
    gmSystemPrompt: null,
    enableCron: false,
    enableFeishu: false,
  });
  hub.server.listen(0, '127.0.0.1');
  await once(hub.server, 'listening');

  // Replace default bridge with mock-network bridge bound to the same hub
  bridge = new FeishuBridge({
    dataDir,
    uploadDir: join(dataDir, 'uploads'),
    db: hub.db,
    scheduler: hub.scheduler,
    coordinator: hub.coordinator,
    decisions: hub.decisions,
    fetchImpl: env.fetchImpl,
    wsFactory: env.wsFactory,
  });
  bridge.start();

  // Also spin up a second lightweight server instance with injected feishuBridge for REST tests
  const restDir = mkdtempSync(join(tmpdir(), 'orgdeck-feishu-rest-'));
  const restEnv = createMockFeishuEnv();
  const restHub = createHubServer({
    dataDir: restDir,
    defaultCwd: restDir,
    getAdapter: () => fakeAdapter,
    gmSystemPrompt: null,
    enableCron: false,
    enableFeishu: false,
  });
  restHub.server.listen(0, '127.0.0.1');
  await once(restHub.server, 'listening');

  function finish(agentId, { text = '任务已完成', error } = {}) {
    const entry = turns.get(agentId);
    if (!entry) return;
    turns.delete(agentId);
    if (error) {
      entry.resolve({ exitCode: 1, failure: error, sessionId: entry.sessionId });
    } else {
      entry.resolve({ exitCode: 0, final: { text }, sessionId: entry.sessionId });
    }
  }

  t.after(async () => {
    bridge.close();
    for (const id of [...turns.keys()]) finish(id);
    await Promise.all([hub.close(), restHub.close()]);
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(restDir, { recursive: true, force: true });
  });

  return {
    hub: { ...hub, cwd: dataDir },
    bridge,
    env,
    turns,
    finish,
    restUrl: 'http://127.0.0.1:' + restHub.server.address().port,
    restHub,
    restEnv,
  };
}

function makeMessageEvent({ eventId, messageId, openId, msgType = 'text', content }) {
  return {
    schema: '2.0',
    header: { event_id: eventId, event_type: 'im.message.receive_v1' },
    event: {
      sender: { sender_type: 'user', sender_id: { open_id: openId } },
      message: {
        message_id: messageId,
        chat_type: 'p2p',
        message_type: msgType,
        content: typeof content === 'string' ? content : JSON.stringify(content),
      },
    },
  };
}

test('Feishu Protobuf pbbp2.Frame encode/decode round-trip', () => {
  const payload = Buffer.from(JSON.stringify({ hello: 'orgdeck', count: 42 }), 'utf8');
  const original = {
    seqId: 1234567890123n,
    logId: 9876543210n,
    service: 42,
    method: 1,
    headers: [
      { key: 'type', value: 'event' },
      { key: 'message_id', value: 'msg_abc_123' },
      { key: 'sum', value: '1' },
      { key: 'seq', value: '0' },
    ],
    payloadEncoding: 'utf-8',
    payloadType: 'json',
    payload,
    logIdNew: 'log-new-001',
  };

  const encoded = encodeFrame(original);
  const decoded = decodeFrame(encoded);
  assert.equal(decoded.seqId, original.seqId);
  assert.equal(decoded.logId, original.logId);
  assert.equal(decoded.service, original.service);
  assert.equal(decoded.method, original.method);
  assert.deepEqual(decoded.headers, original.headers);
  assert.equal(decoded.payloadEncoding, original.payloadEncoding);
  assert.equal(decoded.payloadType, original.payloadType);
  assert.deepEqual(decoded.payload, original.payload);
  assert.equal(decoded.logIdNew, original.logIdNew);
});

test('FeishuBridge pairing, whitelist, slash commands, attachments and completion notifications', async t => {
  const { hub, bridge, env, turns, finish } = await setupFeishuHub(t);
  const gm = hub.db.listAgents(false).find(a => a.role === 'gm');
  assert.ok(gm);
  const worker = hub.db.createAgent({ name: '后端开发', role: 'worker', engine: 'codex', cwd: hub.cwd, parent_agent_id: gm.id });

  // Enable Feishu bridge and wait for mock WebSocket to connect
  const status0 = bridge.saveConfig({ enabled: true, appId: 'cli_test_app', appSecret: 'sec_very_secret_9876' });
  assert.equal(status0.maskedSecret, '****9876');
  assert.ok(status0.pairingCode && status0.pairingCode.length === 6);
  await until(() => bridge.getStatus().state === 'connected');

  const ws = env.latestSocket();
  assert.ok(ws);

  // 1. Wrong bind command replies with guidance
  const evt1 = makeMessageEvent({ eventId: 'ev1', messageId: 'om1', openId: 'ou_boss_123456', content: { text: 'hello' } });
  ws.deliverFrame({
    seqId: 1n, logId: 1n, service: 42, method: 1,
    headers: [{ key: 'type', value: 'event' }, { key: 'message_id', value: 'f1' }],
    payload: Buffer.from(JSON.stringify(evt1)),
  });
  await until(() => env.sentMessages().length === 1);
  assert.match(env.sentMessages()[0].body.content, /尚未绑定老板账号/);
  // ACK frame should be sent back with code 200
  const ackFrame = ws.sent.map(decodeFrame).find(f => f.method === 1 && f.seqId === 1n);
  assert.ok(ackFrame);
  assert.equal(JSON.parse(ackFrame.payload.toString('utf8')).code, 200);

  // 2. Correct /bind <CODE> locks whitelist to ou_boss_123456
  const evtBind = makeMessageEvent({
    eventId: 'ev2', messageId: 'om2', openId: 'ou_boss_123456',
    content: { text: `/bind ${status0.pairingCode}` },
  });
  ws.deliverFrame({
    seqId: 2n, logId: 2n, service: 42, method: 1,
    headers: [{ key: 'type', value: 'event' }, { key: 'message_id', value: 'f2' }],
    payload: Buffer.from(JSON.stringify(evtBind)),
  });
  await until(() => bridge.getStatus().allowedOpenId === 'ou_boss_123456');
  assert.equal(bridge.getStatus().pairingCode, null);

  // 3. Unauthorized user is silently ignored
  const sentBeforeIntruder = env.sentMessages().length;
  const evtIntruder = makeMessageEvent({
    eventId: 'ev3', messageId: 'om3', openId: 'ou_stranger_999999',
    content: { text: '/status' },
  });
  ws.deliverFrame({
    seqId: 3n, logId: 3n, service: 42, method: 1,
    headers: [{ key: 'type', value: 'event' }, { key: 'message_id', value: 'f3' }],
    payload: Buffer.from(JSON.stringify(evtIntruder)),
  });
  await new Promise(r => setTimeout(r, 40));
  assert.equal(env.sentMessages().length, sentBeforeIntruder);

  // 4. /status and /agents commands send interactive cards
  const evtStatus = makeMessageEvent({ eventId: 'ev4', messageId: 'om4', openId: 'ou_boss_123456', content: { text: '/status' } });
  ws.deliverFrame({
    seqId: 4n, logId: 4n, service: 42, method: 1,
    headers: [{ key: 'type', value: 'event' }, { key: 'message_id', value: 'f4' }],
    payload: Buffer.from(JSON.stringify(evtStatus)),
  });
  await until(() => env.sentMessages().some(m => m.body.msg_type === 'interactive' && m.body.content.includes('全公司运行状态')));

  // 5. Normal text dispatches to GM with priority 5 and pushes completion card
  const evtTask = makeMessageEvent({ eventId: 'ev5', messageId: 'om5', openId: 'ou_boss_123456', content: { text: '梳理本周重点' } });
  ws.deliverFrame({
    seqId: 5n, logId: 5n, service: 42, method: 1,
    headers: [{ key: 'type', value: 'event' }, { key: 'message_id', value: 'f5' }],
    payload: Buffer.from(JSON.stringify(evtTask)),
  });
  await until(() => turns.has(gm.id));
  assert.equal(turns.get(gm.id).prompt, '梳理本周重点');
  finish(gm.id, { text: '本周三项核心目标已整理完毕' });
  await until(() => env.sentMessages().some(m => m.body.content.includes('本周三项核心目标已整理完毕')));

  // 6. Image message downloads attachment and sends to target
  const evtImg = makeMessageEvent({
    eventId: 'ev6', messageId: 'om6', openId: 'ou_boss_123456',
    msgType: 'image', content: { image_key: 'img_v3_mock' },
  });
  ws.deliverFrame({
    seqId: 6n, logId: 6n, service: 42, method: 1,
    headers: [{ key: 'type', value: 'event' }, { key: 'message_id', value: 'f6' }],
    payload: Buffer.from(JSON.stringify(evtImg)),
  });
  await until(() => turns.has(gm.id));
  assert.equal(turns.get(gm.id).attachments.length, 1);
  finish(gm.id, { text: '已看完附图' });

  // 7. Non-Feishu worker completion is NOT pushed when notifyAllAgents is false, but failure IS pushed
  const beforeWorker = env.sentMessages().length;
  hub.scheduler.sendTask(worker.id, '后台自检', { source: 'user' });
  await until(() => turns.has(worker.id));
  finish(worker.id, { text: '静默完成' });
  await new Promise(r => setTimeout(r, 60));
  assert.equal(env.sentMessages().filter(m => m.body.content.includes('静默完成')).length, 0);
  assert.ok(env.sentMessages().length >= beforeWorker);

  hub.scheduler.sendTask(worker.id, '触发异常任务', { source: 'user' });
  await until(() => turns.has(worker.id));
  finish(worker.id, { error: '数据库连接超时' });
  await until(() => env.sentMessages().some(m => m.body.content.includes('数据库连接超时')));

  // 8. /to worker dispatches directly to worker AND pushes completion because it was Feishu-initiated
  const evtTo = makeMessageEvent({
    eventId: 'ev7', messageId: 'om7', openId: 'ou_boss_123456',
    content: { text: '/to 后端开发 检查接口延迟' },
  });
  ws.deliverFrame({
    seqId: 7n, logId: 7n, service: 42, method: 1,
    headers: [{ key: 'type', value: 'event' }, { key: 'message_id', value: 'f7' }],
    payload: Buffer.from(JSON.stringify(evtTo)),
  });
  await until(() => turns.has(worker.id));
  assert.equal(turns.get(worker.id).prompt, '检查接口延迟');
  finish(worker.id, { text: 'P99 延迟 38ms，正常' });
  await until(() => env.sentMessages().some(m => m.body.content.includes('P99 延迟 38ms')));
});

test('FeishuBridge pushes human approval card and processes card.action.trigger', async t => {
  const { hub, bridge, env, turns, finish } = await setupFeishuHub(t);
  const gm = hub.db.listAgents(false).find(a => a.role === 'gm');
  assert.ok(gm);
  const guarded = hub.db.createAgent({
    name: '生产发布官', role: 'worker', engine: 'codex', cwd: hub.cwd,
    parent_agent_id: gm.id, require_approval: 1,
  });

  bridge.saveConfig({
    enabled: true,
    appId: 'cli_test_app',
    appSecret: 'sec_approval_1234',
    allowedOpenId: 'ou_boss_approve',
  });
  await until(() => bridge.getStatus().state === 'connected');
  const ws = env.latestSocket();

  // GM sends task to guarded worker -> requires human approval (since GM is initiator & top level)
  hub.scheduler.sendTask(gm.id, '准备发布', { source: 'user' });
  await until(() => turns.has(gm.id));
  const gmRun = hub.db.listRuns(gm.id)[0];

  const { run: guardedRun } = hub.scheduler.sendTask(guarded.id, '发布到生产环境', {
    source: 'gm',
    parentRunId: gmRun.id,
  });
  assert.equal(guardedRun.status, 'pending_approval');

  // Verify approval card was pushed to boss
  await until(() => env.sentMessages().some(m => m.body.content.includes('待你批准派发') && m.body.content.includes(guardedRun.id)));

  // Simulate boss clicking "✓ 批准放行" on Feishu card
  const cardPayload = {
    schema: '2.0',
    header: { event_type: 'card.action.trigger' },
    event: {
      operator: { open_id: 'ou_boss_approve' },
      action: { value: { orgdeckAction: 'approve_run', id: guardedRun.id } },
    },
  };
  ws.deliverFrame({
    seqId: 99n, logId: 99n, service: 42, method: 1,
    headers: [{ key: 'type', value: 'card' }, { key: 'message_id', value: 'card_1' }],
    payload: Buffer.from(JSON.stringify(cardPayload)),
  });

  await until(() => turns.has(guarded.id));
  const cardAck = await until(() => ws.sent.map(decodeFrame).find(f => f.method === 1 && f.seqId === 99n));
  const ackJson = JSON.parse(cardAck.payload.toString('utf8'));
  assert.equal(ackJson.code, 200);
  const cardResp = JSON.parse(Buffer.from(ackJson.data, 'base64').toString('utf8'));
  assert.equal(cardResp.toast.type, 'success');
  assert.equal(cardResp.toast.content, '已批准放行');
  assert.equal(cardResp.card.data.header.template, 'green');

  // Trigger a human interaction_required on GM and approve it via Feishu card
  const interactionPromise = turns.get(gm.id).onInteraction({
    kind: 'command_approval',
    method: 'item/commandExecution/requestApproval',
    params: { command: 'npm run deploy', reason: '发布生产包' },
  });
  const pending = await until(() => hub.scheduler.listPendingInteractions(gm.id)[0]);
  await until(() => env.sentMessages().some(m => m.body.content.includes('npm run deploy')));

  ws.deliverFrame({
    seqId: 100n, logId: 100n, service: 42, method: 1,
    headers: [{ key: 'type', value: 'card' }, { key: 'message_id', value: 'card_2' }],
    payload: Buffer.from(JSON.stringify({
      schema: '2.0',
      header: { event_type: 'card.action.trigger' },
      event: {
        operator: { open_id: 'ou_boss_approve' },
        action: { value: { orgdeckAction: 'respond_interaction', id: pending.id, response: { decision: 'accept' } } },
      },
    })),
  });
  const resolved = await interactionPromise;
  assert.deepEqual(resolved, { decision: 'accept' });

  finish(guarded.id, { text: '生产发布完成' });
  finish(gm.id, { text: '全部流程结束' });
  await until(() => hub.db.getAgent(gm.id).status === 'idle');

  // GM submits an executive decision -> Feishu pushes card with GM's custom options and allows one-click decision
  const decision = hub.db.createDecision({
    agent_id: gm.id,
    title: '选择 212 扩容方案',
    summary: '磁盘剩余不足 12%，请选方案。',
    recommendation: '方案 A 零停机',
    options: [
      { label: '方案 A：迁冷数据', description: '无停机', recommended: true },
      { label: '方案 B：买新 SSD' },
    ],
    urgency: 'high',
  });
  hub.scheduler.publishEvent({
    id: 0, run_id: null, agent_id: gm.id, seq: 0,
    type: 'decision_created', payload: { decision },
  });

  const pushedDecision = await until(() => env.sentMessages().find(m => m.body.content.includes('选择 212 扩容方案')));
  const pushedCard = JSON.parse(pushedDecision.body.content);
  assert.equal(pushedCard.header.template, 'red');
  const actionButtons = pushedCard.elements.filter(e => e.tag === 'action').flatMap(e => e.actions);
  assert.equal(actionButtons.length, 3); // 2 options + 忽略
  assert.equal(actionButtons[0].type, 'primary');
  assert.equal(actionButtons[0].value.orgdeckAction, 'decide_decision');
  assert.equal(actionButtons[0].value.choice, '方案 A：迁冷数据');

  // Boss clicks "方案 A：迁冷数据" directly on Feishu card
  ws.deliverFrame({
    seqId: 101n, logId: 101n, service: 42, method: 1,
    headers: [{ key: 'type', value: 'card' }, { key: 'message_id', value: 'card_3' }],
    payload: Buffer.from(JSON.stringify({
      schema: '2.0',
      header: { event_type: 'card.action.trigger' },
      event: {
        operator: { open_id: 'ou_boss_approve' },
        action: { value: { orgdeckAction: 'decide_decision', id: decision.id, choice: '方案 A：迁冷数据' } },
      },
    })),
  });

  const decisionAck = await until(() => ws.sent.map(decodeFrame).find(f => f.method === 1 && f.seqId === 101n));
  const decisionResp = JSON.parse(Buffer.from(JSON.parse(decisionAck.payload.toString('utf8')).data, 'base64').toString('utf8'));
  assert.equal(decisionResp.toast.type, 'success');
  assert.match(decisionResp.toast.content, /已拍板：方案 A：迁冷数据/);
  assert.equal(hub.db.getDecision(decision.id).status, 'decided');
  await until(() => turns.has(gm.id));
  assert.match(turns.get(gm.id).prompt, /方案 A：迁冷数据/);
  finish(gm.id, { text: '已按飞书拍板开始迁冷数据' });
});

test('REST /api/feishu validates input, masks secret, and preserves secret on partial update', async t => {
  const { restUrl } = await setupFeishuHub(t);

  const r1 = await fetch(restUrl + '/api/feishu');
  assert.equal(r1.status, 200);
  const s1 = await r1.json();
  assert.equal(s1.enabled, false);
  assert.equal(s1.state, 'disabled');

  // Validation error when enabled without secret
  const rBad = await fetch(restUrl + '/api/feishu', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ enabled: true, appId: 'cli_only_id' }),
  });
  assert.equal(rBad.status, 400);

  // Validation error on invalid open_id
  const rBadOpenId = await fetch(restUrl + '/api/feishu', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ enabled: false, appId: 'cli_only_id', appSecret: 'sec_123456', allowedOpenId: 'bad_id' }),
  });
  assert.equal(rBadOpenId.status, 400);

  // Save disabled config with secret, then update notifyAllAgents without resending secret
  const rSave = await fetch(restUrl + '/api/feishu', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ enabled: false, appId: 'cli_saved_app', appSecret: 'sec_keep_me_5678', allowedOpenId: 'ou_valid_owner123' }),
  });
  assert.equal(rSave.status, 200);
  const saved = await rSave.json();
  assert.equal(saved.hasSecret, true);
  assert.equal(saved.maskedSecret, '****5678');

  const rPatch = await fetch(restUrl + '/api/feishu', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ notifyAllAgents: true }),
  });
  assert.equal(rPatch.status, 200);
  const patched = await rPatch.json();
  assert.equal(patched.hasSecret, true);
  assert.equal(patched.maskedSecret, '****5678');
  assert.equal(patched.notifyAllAgents, true);
  assert.equal(patched.allowedOpenId, 'ou_valid_owner123');
});

test('FeishuBridge pushes deduplicated orange alert card on CHAIN_DEPTH_EXCEEDED error event', async t => {
  const { hub, bridge, env } = await setupFeishuHub(t);
  const gm = hub.db.listAgents(false).find(a => a.role === 'gm');
  const worker = hub.db.createAgent({
    name: '中文编辑', role: 'worker', engine: 'codex', cwd: hub.cwd,
    parent_agent_id: gm.id, auto_report_to: gm.id,
  });
  bridge.saveConfig({
    enabled: true, appId: 'cli_test_app', appSecret: 'sec_test_1234', allowedOpenId: 'ou_boss_123456',
  });
  await until(() => bridge.getStatus().state === 'connected');

  const run = hub.db.createRun({ agent_id: worker.id, source: 'manager', prompt: '核校', status: 'completed', chain_depth: 30 });
  hub.scheduler.warnRun(run, 'CHAIN_DEPTH_EXCEEDED', '自动调度链深度 31 超过上限 30，请人工介入。');
  hub.scheduler.warnRun(run, 'CHAIN_DEPTH_EXCEEDED', '自动调度链深度 31 超过上限 30，请人工介入。');
  await until(() => env.sentMessages().some(m => m.body.content.includes('自动调度链深熔断')));
  await new Promise(r => setTimeout(r, 40));
  const cards = env.sentMessages().filter(m => m.body.content.includes('自动调度链深熔断'));
  assert.equal(cards.length, 1);
  assert.match(cards[0].body.content, /中文编辑/);
  assert.match(cards[0].body.content, /超过上限 30/);
});
