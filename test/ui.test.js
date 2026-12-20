import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createApiKitUi } from '../src/ui.js';
import { tempDir } from './helpers.js';

const KEY = 'sk-ui-secret-000999';

function startUi(options) {
  const ui = createApiKitUi(options);
  const server = http.createServer((req, res) => { if (!ui.handle(req, res)) { res.writeHead(418); res.end('mine'); } });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ ui, server, base: 'http://127.0.0.1:' + server.address().port })));
}
function post(base, p, body) { return fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body || {}) }); }

test('ui: initial state, save (env), validation, models list, state masking and embed.js', async () => {
  const { dir, cleanup } = tempDir();
  const configPath = path.join(dir, 'sub', 'agent-api.config.json');
  let modelsCalls = 0;
  const mockFetch = async (url) => {
    modelsCalls++;
    if (String(url).includes('/chat/completions')) return new Response(JSON.stringify({ choices: [{ message: { content: 'hi from ui' }, finish_reason: 'stop' }] }), { status: 200, headers: { 'content-type': 'application/json' } });
    return new Response(JSON.stringify({ data: [{ id: 'm-chat', context_length: 128000 }, { id: 'm-second' }] }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const app = await startUi({ configPath, env: { DEEPSEEK_API_KEY: KEY }, fetch: mockFetch, cacheDir: path.join(dir, 'cache') });
  const { base, ui, server } = app;
  try {
    // unhandled route returns false
    const mine = await fetch(base + '/other');
    assert.equal(mine.status, 418);

    const s0 = await fetch(base + '/api-kit/state').then((r) => r.json());
    assert.equal(s0.ok, true);
    assert.equal(s0.config.exists, false);
    assert.equal(s0.config.ready, false);
    assert.equal(s0.config.mode, 'preset');
    assert.ok(s0.presets.length >= 14, 'preset count ' + s0.presets.length);
    assert.equal(s0.formats.length, 5);
    assert.equal(s0.formats.find((f) => f.id === 'openai-completions').hint.includes('兼容'), true);
    assert.ok(!JSON.stringify(s0).includes(KEY));
    assert.ok(s0.presets.find((p) => p.id === 'deepseek').envPresent, 'env var detection');

    // save preset with no explicit key → env from preset; verify false (no fetch)
    let r = await post(base, '/api-kit/save', { form: { preset: 'deepseek', keyMode: 'env', baseUrl: 'https://api.deepseek.com', model: 'deepseek-chat' } });
    assert.equal(r.status, 200);
    let saved = await r.json();
    assert.equal(saved.saved, true);
    assert.equal(saved.config.configured, true);
    assert.equal(saved.config.ready, true);
    assert.equal(saved.config.hasKey, true);
    assert.ok(!JSON.stringify(saved).includes(KEY), 'state never leaks key');
    assert.equal(saved.config.apiKeyEnv, 'DEEPSEEK_API_KEY');
    assert.equal(saved.config.keyMode, 'env');
    assert.equal(saved.config.format, 'openai-completions');
    assert.equal(saved.config.model, 'deepseek-chat');
    assert.equal(fs.statSync(configPath).mode & 0o777, 0o600);
    const raw = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    assert.equal(raw.preset, 'deepseek');
    assert.equal(raw.apiKeyEnv, 'DEEPSEEK_API_KEY');
    assert.equal(raw.apiKey, undefined, 'env name persisted, not the secret');
    assert.equal(modelsCalls, 0, 'save does not hit the network');

    // static models include discovered after refresh; discovery via POST /models (persist path not required)
    r = await post(base, '/api-kit/models', { form: { preset: 'deepseek' }, refresh: true });
    assert.equal(r.status, 200);
    const mj = await r.json();
    assert.deepEqual(mj.models.map((m) => m.id), ['m-chat', 'm-second']);
    assert.equal(modelsCalls, 1);
    // disk cache hit without refresh
    const ui2 = createApiKitUi({ configPath, env: { DEEPSEEK_API_KEY: KEY }, fetch: mockFetch, cacheDir: path.join(dir, 'cache') });
    const m2 = await ui2.kit.listModels({ refresh: false });
    assert.equal(m2[0].id, 'm-chat');
    assert.equal(modelsCalls, 1, 'disk cache reused');

    // /models with inline key + different baseUrl (no save side effects)
    const before = fs.readFileSync(configPath, 'utf8');
    r = await post(base, '/api-kit/models', { form: { format: 'openai-completions', baseUrl: 'https://other.test/v1', apiKey: 'sk-other-123456', model: 'm-chat' } });
    assert.equal(r.status, 200);
    assert.equal(fs.readFileSync(configPath, 'utf8'), before, 'fetching models never writes config');

    // validation: unknown preset, bad format, invalid env name, invalid timeout/retries, bad url
    for (const [form, re] of [
      [{ preset: 'nope' }, /未知供应商/],
      [{ format: 'nope', baseUrl: 'https://x.test/v1', apiKey: 'k' }, /请选择 API 格式/],
      [{ format: 'openai-completions', baseUrl: 'ftp://x.test/v1', apiKey: 'k' }, /http/],
      [{ format: 'openai-completions', baseUrl: 'https://x.test/v1', apiKey: 'k', timeoutMs: 50 }, /超时/],
      [{ format: 'openai-completions', baseUrl: 'https://x.test/v1', apiKey: 'k', maxRetries: 99 }, /重试/],
      [{ preset: 'openai', keyMode: 'env', apiKeyEnv: '1 BAD', baseUrl: 'https://api.openai.com/v1' }, /环境变量名/],
      [{ format: 'openai-completions', baseUrl: 'https://x.test/v1', keyMode: 'env', apiKeyEnv: '' }, /API 密钥|环境变量名/],
    ]) {
      r = await post(base, '/api-kit/save', { form });
      assert.equal(r.status, 400, JSON.stringify(form));
      const ej = await r.json();
      assert.equal(ej.ok, false);
      assert.match(ej.error.message, re);
    }
    assert.equal(fs.readFileSync(configPath, 'utf8'), before, 'invalid saves do not touch disk');

    // edit same provider with apiKey left blank keeps the stored inline key
    r = await post(base, '/api-kit/save', { form: { format: 'openai-completions', baseUrl: 'https://other.test/v1', apiKey: 'sk-other-123456', model: 'm-chat' } });
    assert.equal(r.status, 200);
    let raw2 = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    assert.equal(raw2.apiKey, 'sk-other-123456');
    r = await post(base, '/api-kit/save', { form: { format: 'openai-completions', baseUrl: 'https://other.test/v1', apiKey: '', model: 'm-chat', timeoutMs: 5000, maxRetries: 1 } });
    assert.equal(r.status, 200);
    raw2 = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    assert.equal(raw2.apiKey, 'sk-other-123456', 'blank key keeps existing inline key');
    assert.equal(raw2.timeoutMs, 5000); assert.equal(raw2.maxRetries, 1);
    const after = await r.json();
    assert.equal(after.config.keyMode, 'inline');
    assert.match(after.config.keyMasked, /^sk-…456$/);
    assert.ok(!JSON.stringify(after).includes('sk-other-123456'));

    // unknown route under prefix → JSON 404
    r = await fetch(base + '/api-kit/nope');
    assert.equal(r.status, 404);
    assert.equal((await r.json()).error.code, 'not_found');

    // embed.js served from prefix
    const js = await fetch(base + '/api-kit/embed.js');
    assert.equal(js.status, 200);
    assert.match(js.headers.get('content-type'), /javascript/);
    const jsText = await js.text();
    assert.ok(jsText.includes('data-agent-api-kit'));
    assert.ok(jsText.includes('createShadowRoot') === false && jsText.includes('attachShadow'));
    assert.equal(ui.embedHtml({ base: 'https://app.example.com' }), '<div data-agent-api-kit></div>\n<script type="module" src="https://app.example.com/api-kit/embed.js"></script>');
    assert.ok(!ui.embedHtml().includes(KEY));
  } finally { server.closeAllConnections?.(); await new Promise((r2) => server.close(r2)); cleanup(); }
});

test('ui: custom prefix + cors, missing config key error state, corrupt config reported', async () => {
  const { dir, cleanup } = tempDir();
  const configPath = path.join(dir, 'cfg.json');
  fs.writeFileSync(configPath, JSON.stringify({ format: 'openai-completions', baseUrl: 'https://api.test/v1', auth: 'none' }));
  const app = await startUi({ configPath, env: {}, cache: false, prefix: '/custom/kit/', cors: '*' });
  const { base, server } = app;
  try {
    const s = await fetch(base + '/custom/kit/state', { headers: { origin: 'https://app.example.com' } });
    assert.equal(s.status, 200);
    assert.equal(s.headers.get('access-control-allow-origin'), '*');
    const j = await s.json();
    assert.equal(j.config.format, 'openai-completions');
    assert.equal(j.config.keyMode, 'none');
    assert.equal(j.config.requiresApiKey, false);
    assert.equal(j.config.ready, true);
    // OPTIONS preflight
    const opt = await fetch(base + '/custom/kit/save', { method: 'OPTIONS' });
    assert.equal(opt.status, 204);
    // embed route under custom prefix
    const js = await fetch(base + '/custom/kit/embed.js');
    assert.equal(js.status, 200);

    // missing key but required → state not ready with message
    fs.writeFileSync(configPath, JSON.stringify({ format: 'openai-completions', baseUrl: 'https://api.test/v1' }));
    const s2 = await (await fetch(base + '/custom/kit/state')).json();
    assert.equal(s2.config.ready, false);
    assert.equal(s2.config.hasKey, false);
    assert.match(s2.config.message, /API 密钥/);
    const mm = await post(base, '/custom/kit/models', { form: null });
    assert.equal(mm.status, 400);
    assert.equal((await mm.json()).error.code, 'config_error');

    // corrupt config JSON
    fs.writeFileSync(configPath, '{oops');
    const s3 = await (await fetch(base + '/custom/kit/state')).json();
    assert.equal(s3.config.configured, false);
    assert.match(s3.config.error, /JSON|配置|失败/);
    // kit accessor returns the cached kit until reload(); after reload a corrupt config throws a clear error
    app.ui.reload();
    assert.throws(() => appBer(app), /配置文件|JSON/);
  } finally { server.closeAllConnections?.(); await new Promise((r2) => server.close(r2)); cleanup(); }
});
function appBer(app) { return app.ui.kit; }



test('ui: inline save stores key in file, reload state shows inline key mode + masked, blank resave keeps key, switching provider clears key', async () => {
  const { dir, cleanup } = tempDir();
  const configPath = path.join(dir, 'cfg.json');
  const ui = createApiKitUi({ configPath, env: {} });
  const server = http.createServer((req, res) => { if (!ui.handle(req, res)) { res.writeHead(418); res.end(); } });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + server.address().port;
  const post = (p, b) => fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) });
  try {
    let r = await post('/api-kit/save', { form: { format: 'openai-completions', baseUrl: 'https://mock.test/v1', apiKey: 'sk-inline-app-key-000111', model: 'm1' } });
    assert.equal(r.status, 200);
    let j = await r.json();
    assert.equal(j.config.keyMode, 'inline');
    assert.equal(j.config.hasKey, true);
    assert.match(j.config.keyMasked, /sk-…111/);
    let raw = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    assert.equal(raw.apiKey, 'sk-inline-app-key-000111');
    // reload state
    let st = await (await fetch(base + '/api-kit/state')).json();
    assert.equal(st.config.keyMode, 'inline');
    assert.equal(st.config.hasKey, true);
    assert.match(st.config.keyMasked, /sk-…111/);
    // blank resave on same provider keeps the inline key
    r = await post('/api-kit/save', { form: { format: 'openai-completions', baseUrl: 'https://mock.test/v1', apiKey: '', model: 'm1' } });
    j = await r.json();
    raw = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    assert.equal(raw.apiKey, 'sk-inline-app-key-000111');
    assert.equal(j.config.keyMode, 'inline');
    // switching baseUrl without a key is treated as a new provider and rejected
    r = await post('/api-kit/save', { form: { format: 'openai-completions', baseUrl: 'https://other.test/v1', apiKey: '', model: 'm1' } });
    assert.equal(r.status, 400);
    assert.equal(JSON.parse(fs.readFileSync(configPath, 'utf8')).apiKey, 'sk-inline-app-key-000111');
  } finally { server.closeAllConnections?.(); await new Promise((r2) => server.close(r2)); cleanup(); }
});

test('ui: editing same provider preserves advanced config keys (headers, query) not in the form', async () => {
  const { dir, cleanup } = tempDir();
  const configPath = path.join(dir, 'cfg.json');
  const mockFetch = async () => new Response(JSON.stringify({ data: [{ id: 'gpt-4o-mini' }] }), { status: 200, headers: { 'content-type': 'application/json' } });
  const app = await startUi({ configPath, env: {}, fetch: mockFetch, cache: false });
  const { base, server } = app;
  try {
    fs.writeFileSync(configPath, JSON.stringify({ format: 'openai-completions', baseUrl: 'https://ok.test/v1', apiKey: 'sk-keep-123456789', model: 'gpt-4o-mini', headers: { 'X-Org': 'acme' }, query: { 'api-version': '2025' }, fallbackModels: ['gpt-4o'] }));
    let r = await post(base, '/api-kit/save', { form: { format: 'openai-completions', baseUrl: 'https://ok.test/v1', model: 'gpt-4o-mini', apiKeyEnv: '' } });
    assert.equal(r.status, 200);
    const raw = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    assert.equal(raw.apiKey, 'sk-keep-123456789');
    assert.deepEqual(raw.headers, { 'X-Org': 'acme' });
    assert.deepEqual(raw.query, { 'api-version': '2025' });
    assert.deepEqual(raw.fallbackModels, ['gpt-4o']);
    // switching provider drops old advanced keys
    r = await post(base, '/api-kit/save', { form: { format: 'openai-completions', baseUrl: 'https://other.test/v1', model: 'm2', apiKey: 'sk-new-key-987654321' } });
    assert.equal(r.status, 200);
    const raw2 = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    assert.equal(raw2.headers, undefined);
    assert.equal(raw2.query, undefined);
    assert.equal(raw2.apiKey, 'sk-new-key-987654321');
  } finally { server.closeAllConnections?.(); await new Promise((r2) => server.close(r2)); cleanup(); }
});
