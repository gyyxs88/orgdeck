import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, parse } from 'node:path';
import test from 'node:test';
import { createEngineOptions, parseAgyModels, parseClaudeSettings, parseCodexCatalog, parseOpenCodeModels } from '../src/engine-options.mjs';
import { testHub, until } from './fixtures/hub.mjs';

const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aGM0AAAAASUVORK5CYII=', 'base64',
);
const image = { name: '截图.png', mime: 'image/png', dataBase64: png.toString('base64') };

function post(hub, path, body) {
  return fetch(hub.url + '/api' + path, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
}

test('model parsers handle real TSV and local catalog shapes, ordering, and unavailable entries', () => {
  assert.deepEqual(parseAgyModels('Fetching models…\r\n gemini-4-neon-high\tGemini 4 Neon (High)\r\njunk\nid\t\n'), [
    { id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' },
  ]);
  assert.deepEqual(parseCodexCatalog({ models: [
    { slug: 'other', display_name: 'Other' }, { slug: 'gpt-6.2-astra' },
    { id: 'gpt-6.1-sol', label: '6.1' }, { slug: 'gpt-6.2-sol', display_name: '6.2' },
    { slug: 'legacy', visibility: 'hide' }, { label: 'missing-id' }, null,
  ] }), [
    { id: 'gpt-6.2-sol', label: '6.2' }, { id: 'gpt-6.1-sol', label: '6.1' },
    { id: 'gpt-6.2-astra', label: 'gpt-6.2-astra' }, { id: 'other', label: 'Other' },
  ]);
  assert.deepEqual(parseCodexCatalog({}), []);
});

test('options tolerate discovery failures, share cached requests, and refresh the local catalog', async t => {
  const codexDir = mkdtempSync(join(tmpdir(), 'agent-hub-models-'));
  t.after(() => rmSync(codexDir, { recursive: true, force: true }));
  let calls = 0;
  const options = createEngineOptions({ codexDir, claudeDir: codexDir, loadOpenCode: () => '', loadAgy: async () => {
    if (++calls === 1) throw new Error('CLI unavailable');
    return 'new-model\tNew Model\n';
  } });
  const [first, concurrent] = await Promise.all([options(), options()]);
  assert.equal(first, concurrent);
  assert.equal(first.agy.models[0].id, 'gemini-4-neon-high');
  assert.equal(first.codex.models[0].id, 'gpt-6.2-sol');
  assert.equal(first.agy.supportsServiceTier, false);
  assert.deepEqual(first.agy.serviceTiers, []);
  assert.deepEqual(first.codex.serviceTiers.map(tier => tier.id), ['fast', 'ultrafast']);
  assert.equal(first.codex.supportsServiceTier, true);
  writeFileSync(join(codexDir, 'models_cache.json'), 'malformed');
  writeFileSync(join(codexDir, 'opencodex-catalog.json'), JSON.stringify([{ id: 'catalog-only' }]));
  assert.equal(await options(), first);
  assert.equal(calls, 1);
  const refreshed = await options(true);
  assert.equal(calls, 2);
  assert.equal(refreshed.agy.models[0].id, 'new-model');
  assert.equal(refreshed.codex.models[0].id, 'catalog-only');
});

test('Claude settings and OpenCode CLI model output preserve aliases, remove repeats, and order preferred models', () => {
  assert.deepEqual(parseClaudeSettings({
    model: 'opus', modelSettings: { 'claude-opus-5-5': {} },
    env: { ANTHROPIC_DEFAULT_HAIKU_MODEL: 'claude-haiku-5-5', ANTHROPIC_API_KEY: 'omit-me' },
  }, { ANTHROPIC_MODEL: 'claude-custom[1m]' }).map(model => model.id),
  ['sonnet', 'opus', 'haiku', 'claude-opus-5-5', 'claude-custom[1m]', 'claude-haiku-5-5']);
  assert.deepEqual(parseOpenCodeModels([
    'Fetching models…', 'opencode/deepseek-v4.1-flash-free', 'openrouter/org/model:free',
    'opencode-go/mimo-v2.6-pro', 'opencode-go/deepseek-v4.1-flash',
    ' opencode-go/deepseek-v4.1-flash ', '{"provider":"ignored"}',
  ].join('\r\n')).map(model => model.id), [
    'opencode-go/deepseek-v4.1-flash', 'opencode-go/mimo-v2.6-pro', 'opencode/deepseek-v4.1-flash-free',
    'openrouter/org/model:free',
  ]);
});

test('Claude and both OpenCode options fall back, refresh and expose the correct reasoning effort', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-hub-models-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let attempts = 0;
  const options = createEngineOptions({ codexDir: dir, claudeDir: dir, loadAgy: () => '', loadOpenCode: () => {
    if (++attempts === 1) throw new Error('timed out');
    return attempts === 2 ? 'invalid output' : 'provider/model\nopencode-go/kimi-k3.1-pro';
  } });
  const first = await options();
  assert.deepEqual(Object.keys(first), ['agy', 'codex', 'claude', 'opencode', 'opencode-ssh']);
  assert.deepEqual(first.claude.models.slice(0, 3).map(model => model.id), ['sonnet', 'opus', 'haiku']);
  assert.deepEqual(first.claude.efforts, ['low', 'medium', 'high', 'xhigh', 'max']);
  assert.equal(first.claude.supportsServiceTier, false);
  assert.deepEqual(first.opencode, first['opencode-ssh']);
  assert.equal(first.opencode.models[0].id, 'opencode-go/deepseek-v4.1-flash');
  assert.deepEqual(first.opencode.efforts, ['low', 'medium', 'high', 'max']);
  assert.equal(first.opencode.supportsServiceTier, false);
  writeFileSync(join(dir, 'settings.json'), 'invalid JSON');
  assert.deepEqual(await options(true), first);
  writeFileSync(join(dir, 'settings.json'), JSON.stringify({ model: 'claude-custom-test' }));
  const refreshed = await options(true);
  assert.ok(refreshed.claude.models.some(model => model.id === 'claude-custom-test'));
  assert.deepEqual(refreshed.opencode.models.map(model => model.id), ['opencode-go/kimi-k3.1-pro', 'provider/model']);
  assert.deepEqual(refreshed.opencode, refreshed['opencode-ssh']);
});

test('image upload and serving enforce MIME, Base64, and safe generated filenames', async t => {
  const hub = await testHub(t);
  const response = await post(hub, '/uploads', { ...image, name: '..\\截图.png' });
  assert.equal(response.status, 201);
  const upload = await response.json();
  assert.equal(upload.path, join(hub.cwd, 'uploads', upload.id));
  assert.equal(upload.mime, 'image/png');
  assert.equal(upload.size, png.length);
  const download = await fetch(hub.url + upload.url);
  assert.equal(download.headers.get('content-type'), 'image/png');
  assert.equal(download.headers.get('x-content-type-options'), 'nosniff');
  assert.deepEqual(Buffer.from(await download.arrayBuffer()), png);
  assert.equal((await post(hub, '/uploads', { ...image, mime: 'image/svg+xml' })).status, 415);
  assert.equal((await post(hub, '/uploads', { ...image, mime: 'image/jpeg' })).status, 415);
  assert.equal((await post(hub, '/uploads', { ...image, dataBase64: '!!' })).status, 400);
  writeFileSync(join(hub.cwd, 'outside.png'), png);
  for (const id of ['%2e%2e%2foutside.png', '..%5coutside.png', upload.id + '%0a', randomUUID() + '.png']) {
    assert.equal((await fetch(hub.url + '/api/uploads/' + id)).status, 404);
  }
});

test('the upload limit is 15 MiB of image data, accounting for Base64 overhead', async t => {
  const hub = await testHub(t);
  const limit = 15 * 1024 * 1024;
  const bytes = Buffer.alloc(limit + 1);
  png.copy(bytes);
  const valid = await post(hub, '/uploads', { ...image, dataBase64: bytes.subarray(0, limit).toString('base64') });
  assert.equal(valid.status, 201);
  assert.equal((await valid.json()).size, limit);
  const invalid = await post(hub, '/uploads', { ...image, dataBase64: bytes.toString('base64') });
  assert.equal(invalid.status, 413);
  const overBodyLimit = await post(hub, '/uploads', { ...image, dataBase64: 'A'.repeat(20 * 1024 * 1024 + 5000) });
  assert.equal(overBodyLimit.status, 413);
});

test('image-only and queued sends persist IDs, dispatch safe paths, and check idempotency', async t => {
  const hub = await testHub(t);
  const agent = hub.db.listAgents()[0];
  const send = '/agents/' + agent.id + '/send';
  const first = await (await post(hub, '/uploads', image)).json();
  const second = await (await post(hub, '/uploads', image)).json();
  for (const attachments of [null, {}, [null], [first.id], [{ id: randomUUID() + '.png' }],
    [{ id: '../outside.png' }], [{ id: first.id, path: first.path }]]) {
    assert.equal((await post(hub, send, { prompt: 'Describe', attachments })).status, 400);
  }
  assert.equal((await post(hub, send, { prompt: ' ' })).status, 400);
  const body = { attachments: [{ id: first.id }], idempotencyKey: 'first-image' };
  const accepted = await post(hub, send, body);
  assert.equal(accepted.status, 202);
  const started = await accepted.json();
  assert.equal(started.prompt, '请描述附图。');
  const turn = await until(() => hub.turns.get(agent.id));
  assert.deepEqual(turn.attachments, [first.path]);
  const duplicate = await post(hub, send, body);
  assert.equal(duplicate.status, 200);
  assert.equal((await duplicate.json()).id, started.id);
  assert.equal((await post(hub, send, { ...body, attachments: [{ id: second.id }] })).status, 409);
  const queued = await post(hub, send, { prompt: 'queued', queue: true, attachments: [{ id: second.id }, { id: first.id }] });
  assert.equal(queued.status, 202);
  const waiting = await queued.json();
  assert.equal(waiting.status, 'queued');
  assert.deepEqual(JSON.parse(waiting.attachments_json), [second.id, first.id]);
  hub.finish(agent.id);
  const next = await until(() => hub.turns.get(agent.id));
  assert.deepEqual(next.attachments, [second.path, first.path]);
  hub.finish(agent.id);
  const history = await (await fetch(hub.url + '/api/agents/' + agent.id + '/runs')).json();
  assert.deepEqual(JSON.parse(history.find(run => run.id === waiting.id).attachments_json), [second.id, first.id]);
});

test('directory API lists roots and direct readable subdirectories with parent navigation', async t => {
  const hub = await testHub(t);
  const list = (path = '') => fetch(hub.url + '/api/fs/list?path=' + encodeURIComponent(path));
  const root = parse(hub.cwd).root;
  const roots = await (await list()).json();
  assert.equal(roots.path, null);
  assert.equal(roots.parent, null);
  assert.ok(roots.directories.some(dir => dir.path.toLowerCase() === root.toLowerCase()));
  assert.equal((await (await list(root)).json()).parent, null);
  const directory = join(hub.cwd, '目录 & 文件');
  mkdirSync(join(directory, 'z', 'nested'), { recursive: true });
  mkdirSync(join(directory, 'a'));
  writeFileSync(join(directory, 'file.txt'), '');
  const entries = await (await list(directory)).json();
  assert.equal(entries.path, directory);
  assert.equal(entries.parent, dirname(directory));
  assert.deepEqual(entries.directories, [
    { name: 'a', path: join(directory, 'a') }, { name: 'z', path: join(directory, 'z') },
  ]);
  assert.deepEqual((await (await list(join(directory, 'a'))).json()).directories, []);
  assert.equal((await list(join(directory, 'missing'))).status, 404);
  assert.equal((await list(join(directory, 'file.txt'))).status, 404);
  assert.equal((await list('relative')).status, 400);
  assert.equal((await list(directory + '\0')).status, 400);
});

test('general file uploads save metadata, serve safely as downloads, and inject paths into agent prompts alongside images', async t => {
  const hub = await testHub(t);
  const agent = hub.db.listAgents()[0];
  const csvBytes = Buffer.from('name,amount\nalpha,100\n', 'utf8');
  const uploadedCsv = await (await post(hub, '/uploads', {
    name: '..\\月度报表.csv', mime: 'text/csv', dataBase64: csvBytes.toString('base64'),
  })).json();
  assert.equal(uploadedCsv.kind, 'file');
  assert.equal(uploadedCsv.name, '月度报表.csv');
  assert.match(uploadedCsv.id, /\.csv$/);

  // Meta query returns original filename and size
  const meta = await (await fetch(hub.url + uploadedCsv.url + '?meta=1')).json();
  assert.deepEqual([meta.name, meta.size, meta.kind], ['月度报表.csv', csvBytes.length, 'file']);

  // Download forces attachment disposition and nosniff
  const dl = await fetch(hub.url + uploadedCsv.url);
  assert.equal(dl.status, 200);
  assert.equal(dl.headers.get('content-type'), 'application/octet-stream');
  assert.match(dl.headers.get('content-disposition'), /^attachment; filename\*=UTF-8''/);
  assert.equal(dl.headers.get('x-content-type-options'), 'nosniff');
  assert.deepEqual(Buffer.from(await dl.arrayBuffer()), csvBytes);

  // Disallowed file types like .exe or .html are rejected
  assert.equal((await post(hub, '/uploads', {
    name: 'bad.html', mime: 'text/html', dataBase64: Buffer.from('<script>alert(1)</script>').toString('base64'),
  })).status, 415);

  // Sending file + image separates image path into native attachments and injects file path into prompt
  const uploadedImg = await (await post(hub, '/uploads', image)).json();
  const res = await post(hub, `/agents/${agent.id}/send`, {
    attachments: [{ id: uploadedCsv.id }, { id: uploadedImg.id }],
  });
  assert.equal(res.status, 202);
  const started = await res.json();
  assert.equal(started.prompt, '请查看并处理附带的文件。');
  const turn = await until(() => hub.turns.get(agent.id));
  assert.deepEqual(turn.attachments, [uploadedImg.path]);
  assert.match(turn.prompt, /随本条消息附带的本机文件/);
  assert.ok(turn.prompt.includes('月度报表.csv'));
  assert.ok(turn.prompt.includes(uploadedCsv.path));
  hub.finish(agent.id);
});

test('GET /api/fs/file serves workspace files safely by path or file:/// URI and blocks outside or internal dataDir files', async t => {
  const hub = await testHub(t);
  const workDir = mkdtempSync(join(tmpdir(), 'orgdeck-ws-dl-'));
  const outsideDir = mkdtempSync(join(tmpdir(), 'orgdeck-outside-dl-'));
  t.after(() => {
    rmSync(workDir, { recursive: true, force: true });
    rmSync(outsideDir, { recursive: true, force: true });
  });
  const docPath = join(workDir, '全新成稿_测试.docx');
  const docBytes = Buffer.from('PK\x03\x04fake-docx-content-测试');
  writeFileSync(docPath, docBytes);
  const outsidePath = join(outsideDir, 'secret.txt');
  writeFileSync(outsidePath, 'top-secret');

  hub.db.createAgent({ name: '写作工位', role: 'worker', engine: 'codex', cwd: workDir });

  // Download via file:/// URI with Chinese filename
  const fileUri = 'file:///' + docPath.replaceAll('\\', '/');
  const res = await fetch(hub.url + '/api/fs/file?path=' + encodeURIComponent(fileUri) + '&download=1');
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'application/octet-stream');
  assert.match(res.headers.get('content-disposition'), /^attachment; filename\*=UTF-8''/);
  assert.ok(decodeURIComponent(res.headers.get('content-disposition')).includes('全新成稿_测试.docx'));
  assert.deepEqual(Buffer.from(await res.arrayBuffer()), docBytes);

  // Meta endpoint returns size and name
  const meta = await (await fetch(hub.url + '/api/fs/file?path=' + encodeURIComponent(docPath) + '&meta=1')).json();
  assert.deepEqual([meta.exists, meta.name, meta.size, meta.ext], [true, '全新成稿_测试.docx', docBytes.length, '.docx']);

  // Outside workspace is blocked with 403
  assert.equal((await fetch(hub.url + '/api/fs/file?path=' + encodeURIComponent(outsidePath))).status, 403);
  // OrgDeck internal dataDir SQLite file is blocked with 403
  const { runtime } = await (await fetch(hub.url + '/api/settings')).json();
  assert.equal((await fetch(hub.url + '/api/fs/file?path=' + encodeURIComponent(join(runtime.dataDir, 'hub.sqlite')))).status, 403);
  // Relative path returns 400 and missing file returns 404
  assert.equal((await fetch(hub.url + '/api/fs/file?path=relative/file.txt')).status, 400);
  assert.equal((await fetch(hub.url + '/api/fs/file?path=' + encodeURIComponent(join(workDir, 'nope.docx')))).status, 404);
});
