import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { createHubServer } from '../../src/server.mjs';

export async function until(check) {
  for (let i = 0; i < 200; i++) {
    const result = check();
    if (result) return result;
    await delay(20);
  }
  assert.fail('Timed out waiting for the expected state');
}

export async function testHub(t, options = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'agent-hub-test-'));
  const turns = new Map();
  const adapter = {
    start(agent, prompt, { hubContext: context, attachments }) {
      const child = new EventEmitter();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      turns.set(agent.id, { child, prompt, context, attachments, sessionId: agent.session_id ?? 'session-' + agent.id });
      return child;
    },
    createParser: () => value => value ? [value] : [],
  };
  const hub = createHubServer({ dataDir, defaultCwd: dataDir, getAdapter: () => adapter, gmSystemPrompt: null, ...options });

  function finish(agentId, { text = 'done', error } = {}) {
    const { child, sessionId } = turns.get(agentId);
    turns.delete(agentId);
    const last = error
      ? { type: 'error', payload: { message: error, fatal: true } }
      : { type: 'final', payload: { text } };
    child.stdout.end([
      { type: 'session', payload: { sessionId } }, last,
    ].map(value => JSON.stringify(value)).join('\n') + '\n');
    child.stderr.end();
    child.emit('close', error ? 1 : 0);
  }

  t.after(async () => {
    try {
      const closing = hub.close();
      for (const id of turns.keys()) finish(id);
      await closing;
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
  hub.server.listen(0, '127.0.0.1');
  await once(hub.server, 'listening');
  return { ...hub, cwd: dataDir, url: 'http://127.0.0.1:' + hub.server.address().port, turns, finish };
}
