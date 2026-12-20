import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApiKit, normalizeConfig, collectStream, PRESETS, ApiKitError } from '../src/index.js';
import { fakeFetch, sseResponse, tempDir } from './helpers.js';

test('v0.3: info exposes timeout and stream settings; query params are appended', async () => {
  const captured = [];
  const fetch = fakeFetch({ 'POST /v1/chat/completions': ({ body }) => { captured.push(body); return { choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] }; } });
  const kit = createApiKit({ format: 'openai-completions', baseUrl: 'https://x.test/v1', apiKey: 'k-123456789', model: 'm', streamIdleTimeoutMs: 5000, query: { 'api-version': '2025' } }, { env: {}, cache: false, fetch });
  const info = kit.info();
  assert.equal(info.streamIdleTimeoutMs, 5000);
  assert.equal(info.timeoutMs, 120000);
  await kit.chat('hi');
  assert.equal(fetch.calls[0].search, '?api-version=2025');
});

test('v0.3: preset alias + new presets exist; normalizeBaseUrl keeps port/path but strips trailing slash', () => {
  assert.ok(PRESETS.ark && PRESETS.qianfan && PRESETS.together);
  assert.equal(normalizeConfig({ preset: 'doubao', apiKey: 'k-123456' }, {}).format, 'openai-completions');
  assert.equal(normalizeConfig({ preset: 'qwen', apiKey: 'k-123456' }, {}).baseUrl, 'https://dashscope.aliyuncs.com/compatible-mode/v1');
  assert.equal(normalizeConfig({ preset: 'deepseek', defaultModel: 'deepseek-chat' }, {}).model, 'deepseek-chat');
  assert.equal(normalizeConfig({ format: 'openai-completions', baseUrl: 'http://127.0.0.1:8080/v1/', apiKey: 'k' }, {}).baseUrl, 'http://127.0.0.1:8080/v1');
});

test('v0.3: stats() tracks calls, tokens and errors across chat and stream', async () => {
  const chunks = [{ choices: [{ delta: { content: 'Hel' } }] }, { choices: [{ delta: { reasoning_content: 'r' } }] }, { choices: [{ delta: { content: 'lo' }, finish_reason: 'stop' }] }, { choices: [], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } }, 'data: [DONE]\n\n'];
  const fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    if (body.stream) return sseResponse(chunks);
    return new Response(JSON.stringify({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 } }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const kit = createApiKit({ format: 'openai-completions', baseUrl: 'https://x.test/v1', apiKey: 'k-123456789', model: 'm', maxRetries: 0 }, { env: {}, cache: false, fetch });
  await kit.chat('hi');
  let s = kit.stats();
  assert.equal(s.calls, 1); assert.equal(s.inputTokens, 2); assert.equal(s.outputTokens, 1); assert.equal(s.totalTokens, 3);
  let text = '';
  for await (const ev of kit.stream('hi')) { if (ev.type === 'text-delta') text += ev.text; }
  assert.equal(text, 'Hello');
  s = kit.stats();
  assert.equal(s.calls, 2); assert.equal(s.streamCalls, 1);
  assert.equal(s.inputTokens, 5); assert.equal(s.outputTokens, 3); assert.equal(s.totalTokens, 8);
  assert.ok(s.lastLatencyMs >= 0);
  assert.equal(s.lastUsage.totalTokens, 5);
});

test('v0.3: stale cache is served when provider becomes unreachable (staleOnError), static models win when configured', async () => {
  const { dir, cleanup } = tempDir();
  try {
    let fail = false; let calls = 0;
    const fetch = async () => {
      calls++;
      if (fail) return new Response(JSON.stringify({ error: { message: 'down' } }), { status: 503, headers: { 'content-type': 'application/json' } });
      return new Response(JSON.stringify({ data: [{ id: 'cached-model' }] }), { status: 200, headers: { 'content-type': 'application/json' } });
    };
    const cfg = { format: 'openai-completions', baseUrl: 'https://cache.test/v1', apiKey: 'k-123456789', maxRetries: 0, cacheTtlMs: 1 };
    const kit = createApiKit(cfg, { env: {}, fetch, cacheDir: dir });
    assert.equal((await kit.listModels())[0].id, 'cached-model');
    await new Promise((r) => setTimeout(r, 10)); // TTL expires
    fail = true;
    const kit2 = createApiKit(cfg, { env: {}, fetch, cacheDir: dir });
    const stale = await kit2.listModels({ refresh: true });
    assert.equal(stale[0].id, 'cached-model', 'expired cache served on 503');
    // without stale: throws
    const kit3 = createApiKit(cfg, { env: {}, fetch, cacheDir: dir });
    await assert.rejects(() => kit3.listModels({ refresh: true, staleOnError: false }), (e) => e.code === 'server_error');
    // static models preferred when present
    const kit4 = createApiKit({ ...cfg, models: ['static-1'] }, { env: {}, fetch, cacheDir: dir });
    const res = await kit4.listModels({ refresh: true });
    assert.deepEqual(res.map((m) => m.id), ['static-1']);
  } finally { cleanup(); }
});

test('v0.3: stream idle timeout maps to typed timeout error; abort maps to aborted', async () => {
  // a stream whose second read hangs forever
  const fetch = async (url, init) => {
    const enc = new TextEncoder();
    let i = 0;
    const stream = new ReadableStream({ pull(c) { if (i === 0) { i++; c.enqueue(enc.encode('data: ' + JSON.stringify({ choices: [{ delta: { content: 'a' } }] }) + '\n\n')); } else { /* stall */ } } });
    return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
  const kit = createApiKit({ format: 'openai-completions', baseUrl: 'https://stall.test/v1', apiKey: 'k-123456789', model: 'm', maxRetries: 0, streamIdleTimeoutMs: 60 }, { env: {}, cache: false, fetch });
  await assert.rejects(async () => { for await (const ev of kit.stream('hi')) { /* */ } }, (e) => e instanceof ApiKitError && e.code === 'timeout' && /空闲超时/.test(e.message));
  // abort: a real fetch errors the body stream when the request signal aborts
  const fetch2 = async (url, init) => {
    let controllerRef;
    const body = new ReadableStream({ start(c) { controllerRef = c; c.enqueue(new TextEncoder().encode('data: ' + JSON.stringify({ choices: [{ delta: { content: 'a' } }] }) + '\n\n')); } });
    init.signal.addEventListener('abort', () => { try { controllerRef.error(new DOMException('aborted', 'AbortError')); } catch { /* ignore */ } });
    return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
  const kit2 = createApiKit({ format: 'openai-completions', baseUrl: 'https://abort.test/v1', apiKey: 'k-123456789', model: 'm', maxRetries: 0, streamIdleTimeoutMs: 0 }, { env: {}, cache: false, fetch: fetch2 });
  const ac = new AbortController(); setTimeout(() => ac.abort(), 60);
  await assert.rejects(async () => { for await (const ev of kit2.stream('hi', { signal: ac.signal })) { /* */ } }, (e) => e.code === 'aborted');
});

test('v0.3: update() format switch clears stale preset/baseUrl; works for switching providers', () => {
  const kit = createApiKit({ preset: 'deepseek', apiKey: 'sk-env-key-123456' }, { env: {} });
  assert.equal(kit.info().format, 'openai-completions');
  kit.update({ format: 'anthropic-messages', model: 'claude-sonnet-4-5' });
  const info = kit.info();
  assert.equal(info.format, 'anthropic-messages');
  assert.equal(info.preset, null);
  assert.equal(info.baseUrl, 'https://api.anthropic.com/v1');
});

test('v0.3: secrets echoed by upstream are redacted in error messages', async () => {
  const key = 'sk-leak-me-1234567890';
  const fetch = async () => new Response(JSON.stringify({ error: { message: 'Invalid key provided: ' + key } }), { status: 401, headers: { 'content-type': 'application/json' } });
  const kit = createApiKit({ format: 'openai-completions', baseUrl: 'https://x.test/v1', apiKey: key, model: 'm', maxRetries: 0 }, { env: {}, cache: false, fetch });
  await assert.rejects(() => kit.chat('hi'), (e) => e.code === 'auth_error' && !e.message.includes(key) && e.message.includes('sk-…890'));
});

test('v0.3: requestId captured from headers in HTTP errors', async () => {
  const fetch = async () => new Response(JSON.stringify({ error: { message: 'nope' } }), { status: 404, headers: { 'content-type': 'application/json', 'x-request-id': 'req_abc123' } });
  const kit = createApiKit({ format: 'openai-completions', baseUrl: 'https://x.test/v1', apiKey: 'k-123456789', model: 'm', maxRetries: 0 }, { env: {}, cache: false, fetch });
  await assert.rejects(() => kit.chat('hi'), (e) => e.code === 'not_found' && e.requestId === 'req_abc123' && e.toJSON().requestId === 'req_abc123');
});
