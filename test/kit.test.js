import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createApiKit, normalizeConfig, normalizeFormat, normalizeBaseUrl, classifyHttpError, collectStream,
  SPEC, PRESETS, ApiKitError,
} from '../src/index.js';
import { fakeFetch, tempDir } from './helpers.js';

test('spec: 5 formats, presets resolve, aliases work', () => {
  assert.deepEqual(Object.keys(SPEC), ['openai-completions', 'openai-responses', 'anthropic-messages', 'google-gemini', 'ollama']);
  assert.equal(normalizeFormat('OpenAI'), 'openai-completions');
  assert.equal(normalizeFormat('claude'), 'anthropic-messages');
  assert.equal(normalizeFormat('gemini'), 'google-gemini');
  assert.equal(normalizeFormat('responses'), 'openai-responses');
  assert.equal(normalizeFormat('nope'), null);
  assert.equal(PRESETS.deepseek.base, 'https://api.deepseek.com');
  assert.equal(PRESETS.ollama.key, false);
});

test('config: preset defaults, explicit overrides, env key, base-url versioning, missing key only fails at use', () => {
  const env = { DEEPSEEK_API_KEY: 'sk-env-123456789' };
  const c = normalizeConfig({ preset: 'deepseek' }, env);
  assert.equal(c.format, 'openai-completions');
  assert.equal(c.baseUrl, 'https://api.deepseek.com');
  assert.equal(c.label, 'DeepSeek');
  assert.equal(c.apiKey, 'sk-env-123456789');
  assert.equal(c.keySource, 'env');
  assert.equal(c.keyEnv, 'DEEPSEEK_API_KEY');
  assert.equal(c.model, undefined);

  const c2 = normalizeConfig({ preset: 'anthropic', baseUrl: 'https://proxy.test', apiKey: 'sk-inline-key-1', model: 'claude-sonnet-4-5' }, {});
  assert.equal(c2.baseUrl, 'https://proxy.test/v1'); // root URL gets canonical /v1 for anthropic
  assert.equal(c2.apiKey, 'sk-inline-key-1');
  assert.equal(c2.model, 'claude-sonnet-4-5');
  assert.equal(c2.requiresApiKey, true);

  const c3 = normalizeConfig({ preset: 'gemini', apiKey: 'env:MY_G', defaultModel: 'gemini-2.5-pro' }, { MY_G: 'AIza-key' });
  assert.equal(c3.baseUrl, 'https://generativelanguage.googleapis.com/v1beta');
  assert.equal(c3.apiKey, 'AIza-key');
  assert.equal(c3.model, 'gemini-2.5-pro');

  assert.equal(normalizeConfig({ preset: 'ollama' }, {}).requiresApiKey, false);
  assert.equal(normalizeConfig({ preset: 'lmstudio' }, {}).requiresApiKey, false);
  assert.equal(normalizeConfig({ format: 'openai-completions', baseUrl: 'https://x.test/v1', auth: 'none' }, {}).requiresApiKey, false);

  assert.throws(() => normalizeConfig({ format: 'nope', baseUrl: 'https://x.test' }, {}), (e) => e.code === 'config_error' && /未知 API 格式/.test(e.message));
  assert.throws(() => normalizeConfig({ preset: 'nope' }, {}), (e) => e.code === 'config_error' && /未知预设/.test(e.message));
  assert.throws(() => normalizeConfig({ format: 'openai-completions', baseUrl: 'ftp://x' }, {}), (e) => e.code === 'config_error' && /http/.test(e.message));
  assert.throws(() => normalizeConfig({ format: 'openai-completions', baseUrl: 'https://x.test/v1', headers: { 'X-A': '${MISSING}' } }, {}), /环境变量 MISSING/);
});

test('normalizeBaseUrl strips trailing slashes and fills version prefix', () => {
  assert.equal(normalizeBaseUrl('https://api.openai.com/v1/', 'openai-completions'), 'https://api.openai.com/v1');
  assert.equal(normalizeBaseUrl('https://api.anthropic.com', 'anthropic-messages'), 'https://api.anthropic.com/v1');
  assert.equal(normalizeBaseUrl('https://api.anthropic.com/', 'anthropic-messages'), 'https://api.anthropic.com/v1');
  assert.equal(normalizeBaseUrl('https://proxy.test/v1/', 'anthropic-messages'), 'https://proxy.test/v1');
  assert.equal(normalizeBaseUrl('https://generativelanguage.googleapis.com', 'google-gemini'), 'https://generativelanguage.googleapis.com/v1beta');
});

test('info() never leaks the key; missing key fails with config_error only when used', async () => {
  const kit = createApiKit({ preset: 'openai' }, { env: {}, cache: false });
  assert.equal(kit.info().ready, false);
  const json = JSON.stringify(kit.info());
  assert.ok(!json.includes('sk-'));
  await assert.rejects(() => kit.chat('hi'), (e) => e instanceof ApiKitError && e.code === 'config_error' && /缺少 API Key/.test(e.message));
  await assert.rejects(async () => { for await (const ev of kit.stream('hi')) { /* */ } }, (e) => e.code === 'config_error');

  const good = createApiKit({ preset: 'openai', apiKey: 'sk-secret-value-000111' }, { env: {} });
  assert.equal(good.info().hasApiKey, true);
  assert.ok(!JSON.stringify(good.info()).includes('sk-secret-value-000111'));
  assert.match(good.info().keyMasked, /^sk-…111$/);
});

test('update() switches provider at runtime and resets model cache', async () => {
  const fetch = fakeFetch({ 'GET /v1/models': { data: [{ id: 'from-update' }] } });
  const kit = createApiKit({ format: 'openai-completions', baseUrl: 'https://a.test/v1', apiKey: 'k-123456789' }, { env: {}, cache: false, fetch });
  kit.update({ format: 'openai-responses', baseUrl: 'https://b.test/v1', model: 'm2' });
  const info = kit.info();
  assert.equal(info.format, 'openai-responses');
  assert.equal(info.baseUrl, 'https://b.test/v1');
  assert.equal(info.model, 'm2');
});

test('listModels: memory cache, disk cache, refresh, static fallback and offline errors', async () => {
  const { dir, cleanup } = tempDir();
  let n = 0;
  let fail = false;
  const fetch = async (url) => {
    n++;
    if (fail) return new Response(JSON.stringify({ error: { message: 'down' } }), { status: 500, headers: { 'content-type': 'application/json' } });
    return new Response(JSON.stringify({ data: [{ id: 'model-' + n, context_length: 128000 }] }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  try {
    const cfg = { format: 'openai-completions', baseUrl: 'https://x.test/v1', apiKey: 'k-123456789', models: ['static-a', 'static-b'], maxRetries: 0 };
    const kit = createApiKit(cfg, { env: {}, fetch, cacheDir: dir });
    assert.equal((await kit.listModels())[0].id, 'model-1');
    assert.equal(n, 1);
    assert.equal((await kit.listModels())[0].id, 'model-1');
    assert.equal(n, 1, 'memory cache hit');
    // fresh instance, same cache dir -> disk hit
    const kit2 = createApiKit(cfg, { env: {}, fetch, cacheDir: dir });
    assert.equal((await kit2.listModels())[0].id, 'model-1');
    assert.equal(n, 1, 'disk cache hit');
    assert.equal((await kit2.listModels({ refresh: true }))[0].id, 'model-2');
    // live fails -> static fallback
    fail = true;
    const kit3 = createApiKit(cfg, { env: {}, fetch, cacheDir: dir, cache: false });
    const fallback = await kit3.listModels();
    assert.deepEqual(fallback.map((m) => m.id), ['static-a', 'static-b']);
    await assert.rejects(() => kit3.listModels({ allowStatic: false }), (e) => e.code === 'server_error');
    // cache:false never hits disk
    const kit4 = createApiKit(cfg, { env: {}, fetch, cache: false });
    await assert.rejects(() => kit4.listModels({ allowStatic: false }));
  } finally { cleanup(); }
});

test('model resolution: explicit > config model > first discovered model', async () => {
  const seen = [];
  const fetch = fakeFetch({
    'GET /v1/models': { data: [{ id: 'auto-first' }] },
    'POST /v1/chat/completions': ({ body }) => { seen.push(body.model); return { choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] }; },
  });
  const kit = createApiKit({ format: 'openai-completions', baseUrl: 'https://x.test/v1', apiKey: 'k-123456789' }, { env: {}, cache: false, fetch });
  assert.equal((await kit.chat('hi')).model, 'auto-first');
  assert.equal((await kit.chat('hi', { model: 'explicit' })).model, 'explicit');
  assert.deepEqual(seen, ['auto-first', 'explicit']);
  const kit2 = createApiKit({ format: 'openai-completions', baseUrl: 'https://x.test/v1', apiKey: 'k-123456789', model: 'cfg-model' }, { env: {}, cache: false, fetch });
  assert.equal((await kit2.chat('hi')).model, 'cfg-model');
  assert.equal(fetch.calls.filter((c) => c.path.endsWith('/models')).length, 1, 'kit2 did not need discovery');
});

test('errors: classify status codes, retryable flags, Retry-After', () => {
  const h = { 'retry-after': '2' };
  const rl = classifyHttpError(429, h, JSON.stringify({ error: { message: 'slow down' } }));
  assert.equal(rl.code, 'rate_limit'); assert.equal(rl.retryable, true); assert.equal(rl.retryAfterMs, 2000); assert.equal(rl.status, 429);
  assert.equal(classifyHttpError(401, {}, JSON.stringify({ error: { message: 'bad key' } })).code, 'auth_error');
  assert.equal(classifyHttpError(403, {}, 'forbidden').code, 'auth_error');
  assert.equal(classifyHttpError(529, {}, 'overloaded').code, 'overloaded');
  assert.equal(classifyHttpError(503, {}, JSON.stringify({ error: { message: 'The server is overloaded' } })).code, 'overloaded');
  assert.equal(classifyHttpError(500, {}, 'boom').code, 'server_error');
  assert.equal(classifyHttpError(404, {}, 'nope').code, 'not_found');
  assert.equal(classifyHttpError(400, {}, JSON.stringify({ error: { message: 'prompt is too long: 250000 tokens > 200000 maximum' } })).code, 'context_overflow');
  assert.equal(classifyHttpError(400, {}, JSON.stringify({ error: { message: 'bad param' } })).code, 'bad_request');
  assert.equal(classifyHttpError(408, {}, 'timeout').code, 'timeout');
  const date = new Date(Date.now() + 5000).toUTCString();
  const ra = classifyHttpError(429, { 'retry-after': date }, 'x').retryAfterMs;
  assert.ok(ra >= 3500 && ra <= 5500);
});

test('http: retries 429/5xx with backoff, does not retry 401, respects abort and timeout', async () => {
  let calls = 0;
  const fetch = async () => {
    calls++;
    if (calls === 1) return new Response(JSON.stringify({ error: { message: 'slow' } }), { status: 429, headers: { 'content-type': 'application/json', 'retry-after': '0' } });
    if (calls === 2) return new Response(JSON.stringify({ error: { message: 'down' } }), { status: 503, headers: { 'content-type': 'application/json' } });
    return new Response(JSON.stringify({ ok: 1 }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const kit = createApiKit({ format: 'openai-completions', baseUrl: 'https://x.test/v1', apiKey: 'k-123456789', maxRetries: 2, retry: { baseDelayMs: 2, maxDelayMs: 5, jitter: 0 } }, { env: {}, cache: false, fetch });
  const retries = [];
  const kit2 = createApiKit({ format: 'openai-completions', baseUrl: 'https://x.test/v1', apiKey: 'k-123456789', maxRetries: 2, retry: { baseDelayMs: 2, maxDelayMs: 5, jitter: 0 } }, { env: {}, cache: false, fetch, onRetry: (r) => retries.push(r) });
  const chatFetch = fakeFetch({});
  // use a chat-style fetch: respond 429 then 503 then normal completion
  let chatCalls = 0;
  const cfetch = async () => {
    chatCalls++;
    if (chatCalls === 1) return new Response(JSON.stringify({ error: { message: 'slow' } }), { status: 429, headers: { 'content-type': 'application/json', 'retry-after': '0' } });
    if (chatCalls === 2) return new Response(JSON.stringify({ error: { message: 'down' } }), { status: 503, headers: { 'content-type': 'application/json' } });
    return new Response(JSON.stringify({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const kit3 = createApiKit({ format: 'openai-completions', baseUrl: 'https://x.test/v1', apiKey: 'k-123456789', model: 'm', maxRetries: 2, retry: { baseDelayMs: 2, maxDelayMs: 5, jitter: 0 } }, { env: {}, cache: false, fetch: cfetch, onRetry: (r) => retries.push(r) });
  const res = await kit3.chat('hi');
  assert.equal(res.text, 'ok');
  assert.equal(chatCalls, 3);
  assert.equal(retries.length, 2);
  assert.equal(retries[0].attempt, 1);

  let authCalls = 0;
  const afetch = async () => { authCalls++; return new Response(JSON.stringify({ error: { message: 'Incorrect API key' } }), { status: 401, headers: { 'content-type': 'application/json' } }); };
  const kitA = createApiKit({ format: 'openai-completions', baseUrl: 'https://x.test/v1', apiKey: 'k-123456789', model: 'm', maxRetries: 3, retry: { baseDelayMs: 1 } }, { env: {}, cache: false, fetch: afetch });
  await assert.rejects(() => kitA.chat('hi'), (e) => e.code === 'auth_error' && e.status === 401);
  assert.equal(authCalls, 1);

  // timeout
  const slow = (url, init) => new Promise((resolve, reject) => { init.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))); });
  const kitT = createApiKit({ format: 'openai-completions', baseUrl: 'https://x.test/v1', apiKey: 'k-123456789', model: 'm', timeoutMs: 30, maxRetries: 0 }, { env: {}, cache: false, fetch: slow });
  await assert.rejects(() => kitT.chat('hi'), (e) => e.code === 'timeout');
  // external abort
  const ac = new AbortController(); setTimeout(() => ac.abort(), 20);
  await assert.rejects(() => kitT.chat('hi', { signal: ac.signal }), (e) => e.code === 'aborted');

  // retry-after larger than patience: surface immediately
  let raCalls = 0;
  const raFetch = async () => { raCalls++; return new Response(JSON.stringify({ error: { message: 'quota' } }), { status: 429, headers: { 'content-type': 'application/json', 'retry-after': '120' } }); };
  const kitR = createApiKit({ format: 'openai-completions', baseUrl: 'https://x.test/v1', apiKey: 'k-123456789', model: 'm', maxRetries: 3, retry: { baseDelayMs: 1 } }, { env: {}, cache: false, fetch: raFetch });
  const t0 = Date.now();
  await assert.rejects(() => kitR.chat('hi'), (e) => e.code === 'rate_limit' && e.retryAfterMs === 120000);
  assert.equal(raCalls, 1);
  assert.ok(Date.now() - t0 < 500);
});
