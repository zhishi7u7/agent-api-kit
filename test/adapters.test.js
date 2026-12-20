import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApiKit, collectStream } from '../src/index.js';
import { fakeFetch, sseResponse } from './helpers.js';

const key = 'sk-test-key-123456';

/* ---------------- openai-completions ---------------- */

test('openai-completions: chat request body + response normalisation', async () => {
  let captured;
  const fetch = fakeFetch({
    'POST /v1/chat/completions': ({ body }) => {
      captured = body;
      return { id: 'c1', model: 'gpt-4o-2024', choices: [{ message: { role: 'assistant', content: 'Hello!', reasoning_content: 'thinking', tool_calls: [{ id: 'call_a', type: 'function', function: { name: 'get_weather', arguments: '{"city":"Shanghai"}' } }] }, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150, prompt_tokens_details: { cached_tokens: 20 }, completion_tokens_details: { reasoning_tokens: 10 } } };
    },
  });
  const kit = createApiKit({ format: 'openai-completions', baseUrl: 'https://x.test/v1', apiKey: key, model: 'gpt-4o' }, { env: {}, cache: false, fetch });
  const res = await kit.chat([
    { role: 'system', content: 'Be brief' }, { role: 'user', content: 'Hi' },
    { role: 'assistant', content: 'Earlier', toolCalls: [{ id: 'call_1', name: 'lookup', arguments: { q: 'x' } }] },
    { role: 'tool', toolCallId: 'call_1', content: 'result' },
  ], { temperature: 0.2, maxTokens: 500, tools: [{ name: 'get_weather', description: 'weather', parameters: { type: 'object', properties: {} } }], toolChoice: { name: 'get_weather' }, responseFormat: { type: 'json_schema', name: 'out', schema: { type: 'object' }, strict: true }, reasoning: { effort: 'high' }, extraBody: { user: 'u-1' } });
  assert.equal(fetch.calls[0].headers.authorization, 'Bearer ' + key);
  assert.equal(captured.model, 'gpt-4o');
  assert.equal(captured.max_tokens, 500); assert.equal(captured.temperature, 0.2);
  assert.equal(captured.reasoning_effort, 'high'); assert.equal(captured.user, 'u-1');
  assert.deepEqual(captured.tool_choice, { type: 'function', function: { name: 'get_weather' } });
  assert.deepEqual(captured.response_format, { type: 'json_schema', json_schema: { name: 'out', schema: { type: 'object' }, strict: true } });
  assert.deepEqual(captured.messages[0], { role: 'system', content: 'Be brief' });
  assert.deepEqual(captured.messages[2], { role: 'assistant', content: 'Earlier', tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'lookup', arguments: '{"q":"x"}' } }] });
  assert.deepEqual(captured.messages[3], { role: 'tool', tool_call_id: 'call_1', content: 'result' });
  assert.equal(res.text, 'Hello!'); assert.equal(res.reasoning, 'thinking'); assert.equal(res.model, 'gpt-4o-2024');
  assert.equal(res.finishReason, 'tool_calls'); assert.equal(res.rawFinishReason, 'tool_calls');
  assert.deepEqual(res.toolCalls, [{ id: 'call_a', name: 'get_weather', arguments: { city: 'Shanghai' }, rawArguments: '{"city":"Shanghai"}' }]);
  assert.deepEqual(res.usage, { inputTokens: 100, outputTokens: 50, totalTokens: 150, cachedInputTokens: 20, reasoningTokens: 10 });
  assert.equal(res.format, 'openai-completions');
});

test('openai-completions: images and stream event protocol + collectStream', async () => {
  let captured;
  const chunks = [
    { id: 'c1', model: 'gpt-4o', choices: [{ index: 0, delta: { role: 'assistant', content: 'Hel' } }] },
    { id: 'c1', choices: [{ index: 0, delta: { content: 'lo' } }] },
    { id: 'c1', choices: [{ index: 0, delta: { reasoning_content: 'hm ' } }] },
    { id: 'c1', choices: [{ index: 0, delta: { reasoning_content: 'ok' } }] },
    { id: 'c1', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_1', function: { name: 'get_weather', arguments: '{"ci' } }] } }] },
    { id: 'c1', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: 'ty":"BJ"}' } }] } }] },
    { id: 'c1', choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
    { id: 'c1', choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } },
    'data: [DONE]\n\n',
  ];
  let call = 0;
  const fetch = fakeFetch({
    'POST /v1/chat/completions': ({ body }) => {
      captured = body; call++;
      if (body.stream) return { __raw: true, status: 200, body: sseResponse(chunks).body };
      return { choices: [{ message: { role: 'assistant', content: 'seen' }, finish_reason: 'stop' }] };
    },
  });
  const kit = createApiKit({ format: 'openai-completions', baseUrl: 'https://x.test/v1', apiKey: key, model: 'gpt-4o' }, { env: {}, cache: false, fetch });
  // image content parts
  const r = await kit.chat([{ role: 'user', content: [{ type: 'text', text: 'what?' }, { type: 'image', data: 'QkJC', mediaType: 'image/png' }, { type: 'image', url: 'https://img.test/cat.png' }] }]);
  assert.deepEqual(captured.messages[0].content, [{ type: 'text', text: 'what?' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,QkJC' } }, { type: 'image_url', image_url: { url: 'https://img.test/cat.png' } }]);
  assert.equal(r.text, 'seen');
  // stream
  const events = [];
  for await (const ev of kit.stream('hi')) events.push(ev);
  const types = events.map((e) => e.type);
  assert.equal(types[0], 'start');
  assert.equal(types[types.length - 1], 'finish');
  assert.deepEqual(events.filter((e) => e.type === 'text-delta').map((e) => e.text), ['Hel', 'lo']);
  assert.deepEqual(events.filter((e) => e.type === 'reasoning-delta').map((e) => e.text), ['hm ', 'ok']);
  assert.deepEqual(events.filter((e) => e.type === 'tool-call-start'), [{ type: 'tool-call-start', index: 0, id: 'call_1', name: 'get_weather' }]);
  assert.equal(events.filter((e) => e.type === 'tool-call-delta').map((e) => e.argumentsDelta).join(''), '{"city":"BJ"}');
  assert.deepEqual(events.find((e) => e.type === 'tool-call-end'), { type: 'tool-call-end', index: 0, id: 'call_1', name: 'get_weather', arguments: { city: 'BJ' }, rawArguments: '{"city":"BJ"}' });
  assert.equal(events[events.length - 1].reason, 'tool_calls');
  assert.ok(events.findIndex((e) => e.type === 'usage') < events.findIndex((e) => e.type === 'finish'));
  assert.equal(captured.stream, true);
  // collectStream aggregates an independent iteration
  const res = await collectStream(kit.stream('hi'));
  assert.equal(res.text, 'Hello');
  assert.equal(res.reasoning, 'hm ok');
  assert.equal(res.finishReason, 'tool_calls');
  assert.deepEqual(res.toolCalls, [{ id: 'call_1', name: 'get_weather', arguments: { city: 'BJ' }, rawArguments: '{"city":"BJ"}' }]);
  assert.deepEqual(res.usage, { inputTokens: 10, outputTokens: 5, totalTokens: 15 });
  assert.equal(res.id, 'c1');
});

test('openai-completions: malformed stream args kept raw, error chunk typed, HTTP error typed', async () => {
  const chunks = [
    { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_x', function: { name: 'f', arguments: '{bad json' } }] } }] },
    { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
  ];
  const fetch = async (url, init) => {
    const body = init.body ? JSON.parse(init.body) : {};
    if (url.includes('/stream-bad')) return sseResponse(chunks);
    if (url.includes('/stream-err')) return sseResponse([{ error: { message: 'rate limit hit', type: 'rate_limit_error' } }]);
    if (url.includes('/unauth')) return new Response(JSON.stringify({ error: { message: 'Incorrect API key provided' } }), { status: 401, headers: { 'content-type': 'application/json' } });
    return new Response(JSON.stringify({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const mk = (baseUrl) => createApiKit({ format: 'openai-completions', baseUrl, apiKey: key, model: 'm', maxRetries: 0 }, { env: {}, cache: false, fetch });
  const r = await collectStream(mk('https://x.test/stream-bad').stream('hi'));
  assert.deepEqual(r.toolCalls, [{ id: 'call_x', name: 'f', arguments: {}, rawArguments: '{bad json' }]);
  assert.equal(r.finishReason, 'tool_calls');
  await assert.rejects(async () => { for await (const ev of mk('https://x.test/stream-err').stream('hi')) { /* */ } }, (e) => e.code === 'rate_limit');
  await assert.rejects(() => mk('https://x.test/unauth').chat('hi'), (e) => e.code === 'auth_error' && e.status === 401 && /Incorrect API key/.test(e.message));
});

test('listModels per format: openai pagination, anthropic x-api-key pagination, gemini filter+paging, ollama tags', async () => {
  // openai
  const f1 = fakeFetch({
    'GET /v1/models': ({ url }) => url.searchParams.get('after_id') ? { data: [{ id: 'm3' }, { id: 'm1' }], has_more: false } : { data: [{ id: 'm1' }, { id: 'm2', name: 'Model Two', context_length: 128000, capabilities: { tools: true } }], has_more: true, last_id: 'm2' },
  });
  const k1 = createApiKit({ format: 'openai-completions', baseUrl: 'https://x.test/v1', apiKey: key }, { env: {}, cache: false, fetch: f1 });
  const m1 = await k1.listModels();
  assert.deepEqual(m1.map((m) => m.id), ['m1', 'm2', 'm3']);
  assert.equal(m1[1].contextWindow, 128000); assert.deepEqual(m1[1].capabilities, { tools: true });
  assert.equal(f1.calls.length, 2);
  // anthropic
  const f2 = fakeFetch({
    'GET /v1/models': ({ url }) => {
      return url.searchParams.get('after_id') ? { data: [{ id: 'claude-b', display_name: 'Claude B' }], has_more: false } : { data: [{ id: 'claude-a', display_name: 'Claude A', type: 'model' }], has_more: true, last_id: 'claude-a' };
    },
  });
  const k2 = createApiKit({ format: 'anthropic-messages', baseUrl: 'https://anthropic.test/v1', apiKey: 'sk-ant-key-000', model: 'x' }, { env: {}, cache: false, fetch: f2 });
  const m2 = await k2.listModels();
  assert.deepEqual(m2.map((m) => m.id), ['claude-a', 'claude-b']);
  assert.equal(m2[0].name, 'Claude A');
  assert.equal(f2.calls[0].headers['x-api-key'], 'sk-ant-key-000');
  assert.equal(f2.calls[0].headers['anthropic-version'], '2023-06-01');
  assert.equal(f2.calls.length, 2);
  // gemini
  const f3 = fakeFetch({
    'GET /v1beta/models': ({ url }) => {
      assert.equal(url.searchParams.get('pageSize'), '1000');
      return url.searchParams.get('pageToken') ? { models: [{ name: 'models/gemini-2.5-flash', displayName: 'Gemini 2.5 Flash', inputTokenLimit: 1048576, outputTokenLimit: 65536, supportedGenerationMethods: ['generateContent'] }] } : { models: [{ name: 'models/gemini-2.5-pro', displayName: 'Gemini 2.5 Pro', inputTokenLimit: 1048576, supportedInputModalities: ['TEXT', 'IMAGE'], supportedGenerationMethods: ['generateContent', 'countTokens'] }, { name: 'models/text-embedding-004', supportedGenerationMethods: ['embedContent'] }], nextPageToken: 'tok2' };
    },
  });
  const k3 = createApiKit({ format: 'google-gemini', baseUrl: 'https://gem.test/v1beta', apiKey: 'AIza-key-000', model: 'gemini-2.5-pro' }, { env: {}, cache: false, fetch: f3 });
  const m3 = await k3.listModels();
  assert.deepEqual(m3.map((m) => m.id), ['gemini-2.5-pro', 'gemini-2.5-flash']);
  assert.equal(m3[0].contextWindow, 1048576); assert.equal(m3[0].capabilities.vision, true); assert.equal(m3[0].capabilities.tools, true);
  assert.equal(f3.calls[0].headers['x-goog-api-key'], 'AIza-key-000');
  // ollama
  const f4 = fakeFetch({ 'GET /api/tags': { models: [{ name: 'qwen2.5:7b', model: 'qwen2.5:7b', modified_at: '2025-01-01T00:00:00Z' }, { name: 'llama3.2:latest', model: 'llama3.2:latest' }] } });
  const k4 = createApiKit({ preset: 'ollama' }, { env: {}, cache: false, fetch: f4 });
  const m4 = await k4.listModels();
  assert.deepEqual(m4.map((m) => m.id), ['qwen2.5:7b', 'llama3.2:latest']);
  assert.equal(f4.calls[0].headers.authorization, undefined);
  assert.equal(f4.calls[0].path, '/api/tags');
});

/* ---------------- openai-responses ---------------- */

test('openai-responses: request body + response parsing + streaming', async () => {
  let captured;
  const sse = [
    'event: response.created\ndata: {"type":"response.created","response":{"id":"resp_s","model":"gpt-4.1","status":"in_progress"}}\n\n',
    'event: response.reasoning_summary_text.delta\ndata: {"type":"response.reasoning_summary_text.delta","delta":"Let me think."}\n\n',
    'event: response.output_item.added\ndata: {"type":"response.output_item.added","item":{"id":"fc_1","type":"function_call","call_id":"call_a","name":"lookup","arguments":""}}\n\n',
    'event: response.function_call_arguments.delta\ndata: ' + JSON.stringify({ type: 'response.function_call_arguments.delta', item_id: 'fc_1', delta: '{"q":"cats"}' }) + '\n\n',
    'event: response.output_item.done\ndata: ' + JSON.stringify({ type: 'response.output_item.done', item: { id: 'fc_1', type: 'function_call', call_id: 'call_a', name: 'lookup', arguments: '{"q":"cats"}' } }) + '\n\n',
    'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"Meow"}\n\n',
    'event: response.completed\ndata: {"type":"response.completed","response":{"id":"resp_s","status":"completed","usage":{"input_tokens":7,"output_tokens":3,"total_tokens":10}}}\n\n',
  ];
  const fetch = async (url, init) => {
    captured = JSON.parse(init.body);
    if (captured.stream) return sseResponse(sse);
    return new Response(JSON.stringify({ id: 'resp_1', object: 'response', status: 'completed', model: 'gpt-4.1', output: [{ type: 'reasoning', summary: [{ type: 'summary_text', text: 'thought A' }] }, { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Sunny.' }] }, { type: 'function_call', id: 'fc_1', call_id: 'call_9', name: 'get_weather', arguments: '{"city":"Paris"}' }], usage: { input_tokens: 30, output_tokens: 12, total_tokens: 42, input_tokens_details: { cached_tokens: 5 }, output_tokens_details: { reasoning_tokens: 4 } } }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const kit = createApiKit({ format: 'openai-responses', baseUrl: 'https://x.test/v1', apiKey: key, model: 'gpt-4.1' }, { env: {}, cache: false, fetch });
  const res = await kit.chat([
    { role: 'system', content: 'Be brief' },
    { role: 'user', content: [{ type: 'text', text: 'Weather?' }, { type: 'image', url: 'https://img.test/x.png' }] },
    { role: 'assistant', content: 'Checking', toolCalls: [{ id: 'call_1', name: 'get_weather', arguments: { city: 'Rome' } }] },
    { role: 'tool', toolCallId: 'call_1', content: 'Sunny' },
  ], { maxTokens: 300, tools: [{ name: 'get_weather', description: 'Weather', parameters: { type: 'object', properties: {} }, strict: true }], toolChoice: { name: 'get_weather' }, reasoning: { effort: 'medium', summary: 'auto' }, responseFormat: { type: 'json_schema', name: 'weather', schema: { type: 'object' }, strict: true } });
  assert.equal(captured.instructions, 'Be brief');
  assert.equal(captured.max_output_tokens, 300);
  assert.deepEqual(captured.reasoning, { effort: 'medium', summary: 'auto' });
  assert.deepEqual(captured.text, { format: { type: 'json_schema', name: 'weather', schema: { type: 'object' }, strict: true } });
  assert.deepEqual(captured.tool_choice, { type: 'function', name: 'get_weather' });
  assert.deepEqual(captured.input[0], { role: 'user', content: [{ type: 'input_text', text: 'Weather?' }, { type: 'input_image', image_url: 'https://img.test/x.png' }] });
  assert.deepEqual(captured.input[1], { role: 'assistant', content: [{ type: 'output_text', text: 'Checking' }] });
  assert.deepEqual(captured.input[2], { type: 'function_call', call_id: 'call_1', name: 'get_weather', arguments: '{"city":"Rome"}' });
  assert.deepEqual(captured.input[3], { type: 'function_call_output', call_id: 'call_1', output: 'Sunny' });
  assert.equal(res.text, 'Sunny.'); assert.equal(res.reasoning, 'thought A'); assert.equal(res.finishReason, 'tool_calls');
  assert.deepEqual(res.toolCalls, [{ id: 'call_9', name: 'get_weather', arguments: { city: 'Paris' }, rawArguments: '{"city":"Paris"}' }]);
  assert.deepEqual(res.usage, { inputTokens: 30, outputTokens: 12, totalTokens: 42, cachedInputTokens: 5, reasoningTokens: 4 });

  const events = [];
  for await (const ev of kit.stream('hi')) events.push(ev);
  assert.equal(events[0].type, 'start'); assert.equal(events[0].id, 'resp_s'); assert.equal(events[0].model, 'gpt-4.1');
  assert.equal(events.filter((e) => e.type === 'reasoning-delta').map((e) => e.text).join(''), 'Let me think.');
  assert.equal(events.filter((e) => e.type === 'text-delta').map((e) => e.text).join(''), 'Meow');
  assert.deepEqual(events.find((e) => e.type === 'tool-call-end').arguments, { q: 'cats' });
  assert.equal(events[events.length - 1].reason, 'tool_calls');
  assert.equal(events[events.length - 1].usage.totalTokens, 10);

  // incomplete → length
  const f2 = fakeFetch({ 'POST /v1/responses': { id: 'r2', status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, output: [{ type: 'message', content: [{ type: 'output_text', text: 'partial' }] }], usage: { input_tokens: 1, output_tokens: 2, total_tokens: 3 } } });
  const k2 = createApiKit({ format: 'openai-responses', baseUrl: 'https://x.test/v1', apiKey: key, model: 'm' }, { env: {}, cache: false, fetch: f2 });
  const r2 = await k2.chat('hi');
  assert.equal(r2.finishReason, 'length'); assert.equal(r2.text, 'partial'); assert.equal(r2.rawFinishReason, 'max_output_tokens');
});

/* ---------------- anthropic-messages ---------------- */

test('anthropic: request body (tools, tool_result merge, thinking) + response + usage', async () => {
  let captured;
  const fetch = async (url, init) => {
    captured = JSON.parse(init.body);
    return new Response(JSON.stringify({ id: 'msg_1', type: 'message', model: 'claude-sonnet-4-5', content: [{ type: 'thinking', thinking: 'Let me think.' }, { type: 'text', text: 'It is sunny.' }, { type: 'tool_use', id: 'toolu_1', name: 'get_weather', input: { city: 'Paris' } }], stop_reason: 'tool_use', usage: { input_tokens: 45, output_tokens: 21, cache_read_input_tokens: 10, cache_creation_input_tokens: 5 } }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const kit = createApiKit({ format: 'anthropic-messages', baseUrl: 'https://anthropic.test/v1', apiKey: 'sk-ant-key-000', model: 'claude-sonnet-4-5' }, { env: {}, cache: false, fetch });
  const res = await kit.chat([
    { role: 'system', content: 'Be brief.' },
    { role: 'user', content: 'Weather?' },
    { role: 'assistant', content: 'Checking', toolCalls: [{ id: 'toolu_0', name: 'get_weather', arguments: { city: 'Rome' } }] },
    { role: 'tool', toolCallId: 'toolu_0', content: '{"temp":22}' },
  ], { maxTokens: 2000, temperature: 0.7, tools: [{ name: 'get_weather', description: 'Weather', parameters: { type: 'object', properties: { city: { type: 'string' } } } }], toolChoice: 'required', reasoning: { budgetTokens: 1024 } });
  assert.equal(captured.system, 'Be brief.');
  assert.deepEqual(captured.messages[0], { role: 'user', content: 'Weather?' });
  assert.deepEqual(captured.messages[1], { role: 'assistant', content: [{ type: 'text', text: 'Checking' }, { type: 'tool_use', id: 'toolu_0', name: 'get_weather', input: { city: 'Rome' } }] });
  assert.deepEqual(captured.messages[2], { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_0', content: '{"temp":22}' }] });
  assert.deepEqual(captured.thinking, { type: 'enabled', budget_tokens: 1024 });
  assert.equal(captured.max_tokens, 2048, 'max_tokens raised above budget');
  assert.equal('temperature' in captured, false, 'temperature omitted while thinking');
  assert.deepEqual(captured.tool_choice, { type: 'any' });
  assert.deepEqual(captured.tools, [{ name: 'get_weather', description: 'Weather', input_schema: { type: 'object', properties: { city: { type: 'string' } } } }]);
  assert.equal(res.text, 'It is sunny.'); assert.equal(res.reasoning, 'Let me think.'); assert.equal(res.finishReason, 'tool_calls');
  assert.deepEqual(res.usage, { inputTokens: 60, outputTokens: 21, totalTokens: 81, cachedInputTokens: 10, cacheWriteInputTokens: 5 });
});

test('anthropic: merge same-role messages, images, unsupported responseFormat, streaming', async () => {
  let captured;
  const sse = [
    { type: 'message_start', message: { id: 'msg_s', model: 'claude-sonnet-4-5', usage: { input_tokens: 15, cache_read_input_tokens: 3, output_tokens: 0 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'Hmm' } },
    { type: 'content_block_stop', index: 0 },
    { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'Hi ' } },
    { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'there' } },
    { type: 'content_block_stop', index: 1 },
    { type: 'content_block_start', index: 2, content_block: { type: 'tool_use', id: 'toolu_x', name: 'lookup', input: {} } },
    { type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '{"q":' } },
    { type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '"x"}' } },
    { type: 'content_block_stop', index: 2 },
    { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 9 } },
    { type: 'message_stop' },
  ];
  const fetch = async (url, init) => {
    captured = JSON.parse(init.body);
    if (captured.stream) return sseResponse(sse.map((c) => 'event: ' + c.type + '\ndata: ' + JSON.stringify(c) + '\n\n'));
    return new Response(JSON.stringify({ content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const kit = createApiKit({ format: 'anthropic-messages', baseUrl: 'https://anthropic.test/v1', apiKey: 'sk-ant-key-000', model: 'claude-sonnet-4-5' }, { env: {}, cache: false, fetch });
  await kit.chat([{ role: 'user', content: 'first' }, { role: 'user', content: [{ type: 'text', text: 'second' }, { type: 'image', data: 'AAAA', mediaType: 'image/png' }, { type: 'image', url: 'https://img.test/x.jpg' }] }]);
  assert.deepEqual(captured.messages, [{ role: 'user', content: [{ type: 'text', text: 'first' }, { type: 'text', text: 'second' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } }, { type: 'image', source: { type: 'url', url: 'https://img.test/x.jpg' } }] }]);
  await assert.rejects(() => kit.chat('hi', { responseFormat: { type: 'json_object' } }), (e) => e.code === 'unsupported_feature');

  const events = [];
  for await (const ev of kit.stream('hi')) events.push(ev);
  assert.equal(events[0].id, 'msg_s');
  assert.equal(events.filter((e) => e.type === 'reasoning-delta').map((e) => e.text).join(''), 'Hmm');
  assert.equal(events.filter((e) => e.type === 'text-delta').map((e) => e.text).join(''), 'Hi there');
  assert.deepEqual(events.find((e) => e.type === 'tool-call-end').arguments, { q: 'x' });
  assert.equal(events[events.length - 1].reason, 'tool_calls');
  // usage: message_start input = 15 + cache_read 3 = 18; message_delta output 9; mergeUsage recomputes total
  const u = events.filter((e) => e.type === 'usage').pop().usage;
  assert.deepEqual(u, { inputTokens: 18, outputTokens: 9, cachedInputTokens: 3, totalTokens: 27 });

  // SSE error event
  const f2 = async (url, init) => {
    const body = JSON.parse(init.body);
    if (body.stream) return sseResponse([{ type: 'message_start', message: { id: 'm', model: 'm' } }, { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }].map((c) => 'event: ' + c.type + '\ndata: ' + JSON.stringify(c) + '\n\n'));
    return new Response(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'prompt is too long: 250000 tokens > 200000 maximum' } }), { status: 400, headers: { 'content-type': 'application/json' } });
  };
  const k2 = createApiKit({ format: 'anthropic-messages', baseUrl: 'https://anthropic.test/v1', apiKey: 'sk-ant-key-000', model: 'm' }, { env: {}, cache: false, fetch: f2 });
  await assert.rejects(async () => { for await (const ev of k2.stream('hi')) { /* */ } }, (e) => e.code === 'overloaded');
  await assert.rejects(() => k2.chat('hi'), (e) => e.code === 'context_overflow');
});

/* ---------------- google-gemini ---------------- */

test('gemini: request body (tools, functionResponse by id, schema sanitize, thinking) + response + streaming', async () => {
  let captured; let streamCalls = 0;
  const sseChunks = [
    { responseId: 'r1', modelVersion: 'gemini-2.5-pro-001', candidates: [{ content: { role: 'model', parts: [{ text: 'Why ', thought: true }, { text: 'Hel' }] } }] },
    { candidates: [{ content: { role: 'model', parts: [{ text: 'lo' }] } }], usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 2 } },
    { candidates: [{ content: { role: 'model', parts: [{ functionCall: { name: 'lookup', args: { q: 'cats' } } }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 7, totalTokenCount: 12, thoughtsTokenCount: 3 } },
  ];
  const fetch = async (url, init) => {
    const u = new URL(url); const body = JSON.parse(init.body);
    if (u.pathname.includes(':streamGenerateContent')) { streamCalls++; return sseResponse(sseChunks); }
    captured = body;
    return new Response(JSON.stringify({ responseId: 'resp_g1', modelVersion: 'gemini-2.5-pro-001', candidates: [{ content: { role: 'model', parts: [{ text: 'Thinking...', thought: true }, { text: 'The weather is sunny.' }, { functionCall: { name: 'get_weather', args: { city: 'Paris' } } }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 20, thoughtsTokenCount: 5, totalTokenCount: 40, cachedContentTokenCount: 2 } }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const kit = createApiKit({ format: 'google-gemini', baseUrl: 'https://gem.test/v1beta', apiKey: 'AIza-key-000', model: 'gemini-2.5-pro' }, { env: {}, cache: false, fetch });
  const res = await kit.chat([
    { role: 'system', content: 'Be concise.' },
    { role: 'user', content: [{ type: 'text', text: 'Weather?' }, { type: 'image', data: 'QUJD', mediaType: 'image/jpeg' }] },
    { role: 'assistant', content: 'Checking', toolCalls: [{ id: 'gemini_call_0', name: 'get_weather', arguments: { city: 'Rome' } }] },
    { role: 'tool', toolCallId: 'gemini_call_0', content: '{"temp":22}' },
  ], { maxTokens: 4096, temperature: 0.3, tools: [{ name: 'get_weather', description: 'Weather', parameters: { $schema: 'x', type: 'object', additionalProperties: false, properties: { city: { type: 'string', default: 'X' } } } }], toolChoice: { name: 'get_weather' }, responseFormat: { type: 'json_schema', schema: { $schema: 'x', type: 'object', properties: { a: { type: 'string' } } } }, reasoning: { effort: 'high' } });
  assert.deepEqual(captured.systemInstruction, { parts: [{ text: 'Be concise.' }] });
  assert.deepEqual(captured.contents[0], { role: 'user', parts: [{ text: 'Weather?' }, { inlineData: { mimeType: 'image/jpeg', data: 'QUJD' } }] });
  assert.deepEqual(captured.contents[1], { role: 'model', parts: [{ text: 'Checking' }, { functionCall: { name: 'get_weather', args: { city: 'Rome' } } }] });
  assert.deepEqual(captured.contents[2], { role: 'user', parts: [{ functionResponse: { name: 'get_weather', response: { temp: 22 } } }] });
  assert.deepEqual(captured.tools, [{ functionDeclarations: [{ name: 'get_weather', description: 'Weather', parameters: { type: 'object', properties: { city: { type: 'string' } } } }] }]);
  assert.deepEqual(captured.toolConfig, { functionCallingConfig: { mode: 'ANY', allowedFunctionNames: ['get_weather'] } });
  assert.equal(captured.generationConfig.temperature, 0.3); assert.equal(captured.generationConfig.maxOutputTokens, 4096);
  assert.equal(captured.generationConfig.responseMimeType, 'application/json');
  assert.deepEqual(captured.generationConfig.responseSchema, { type: 'object', properties: { a: { type: 'string' } } });
  assert.deepEqual(captured.generationConfig.thinkingConfig, { thinkingBudget: 8192 });
  assert.equal(res.text, 'The weather is sunny.'); assert.equal(res.reasoning, 'Thinking...'); assert.equal(res.finishReason, 'tool_calls');
  assert.equal(res.id, 'resp_g1'); assert.equal(res.model, 'gemini-2.5-pro-001');
  assert.deepEqual(res.toolCalls[0], { id: 'gemini_call_0', name: 'get_weather', arguments: { city: 'Paris' }, rawArguments: '{"city":"Paris"}' });
  assert.deepEqual(res.usage, { inputTokens: 12, outputTokens: 25, totalTokens: 40, cachedInputTokens: 2, reasoningTokens: 5 });

  const events = [];
  for await (const ev of kit.stream('hi')) events.push(ev);
  assert.equal(streamCalls, 1);
  assert.equal(events[0].id, 'r1');
  assert.equal(events.filter((e) => e.type === 'reasoning-delta').map((e) => e.text).join(''), 'Why ');
  assert.equal(events.filter((e) => e.type === 'text-delta').map((e) => e.text).join(''), 'Hello');
  assert.deepEqual(events.find((e) => e.type === 'tool-call-end').arguments, { q: 'cats' });
  assert.equal(events[events.length - 1].reason, 'tool_calls');
  // cumulative usage from provider: latest report replaces -> output = 7 + 3 thoughts = 10? provider outputs add thoughtsTokenCount into outputTokens
  const uu = events.filter((e) => e.type === 'usage').pop().usage;
  assert.equal(uu.inputTokens, 5); assert.equal(uu.outputTokens, 10); assert.equal(uu.totalTokens, 12);

  // stream URL uses alt=sse and encoded model
  const calls = [];
  const f2 = async (url, init) => { calls.push(url); return sseResponse([{ candidates: [{ content: { parts: [{ text: 'x' }] }, finishReason: 'STOP' }] }]); };
  const k2 = createApiKit({ format: 'google-gemini', baseUrl: 'https://gem.test/v1beta', apiKey: 'AIza-key-000', model: 'gemini-2.5-pro' }, { env: {}, cache: false, fetch: f2 });
  await collectStream(k2.stream('hi'));
  assert.match(calls[0], /\/v1beta\/models\/gemini-2\.5-pro:streamGenerateContent\?alt=sse$/);
});

/* ---------------- ollama ---------------- */

test('ollama: chat body (images/options/format/think/tools) + response + NDJSON stream + errors', async () => {
  let captured;
  const fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    if (body.stream) {
      return new Response(JSON.stringify({ model: 'qwen2.5:7b', message: { role: 'assistant', content: 'Hel', thinking: 'hm' } }) + '\n' + JSON.stringify({ model: 'qwen2.5:7b', message: { role: 'assistant', content: 'lo' } }) + '\n' + JSON.stringify({ model: 'qwen2.5:7b', message: { role: 'assistant', content: '', tool_calls: [{ function: { name: 'lookup', arguments: { q: 'x' } } }] } }) + '\n' + JSON.stringify({ model: 'qwen2.5:7b', message: { role: 'assistant', content: '' }, done: true, done_reason: 'stop', prompt_eval_count: 4, eval_count: 2 }) + '\n', { status: 200, headers: { 'content-type': 'application/x-ndjson' } });
    }
    captured = body;
    return new Response(JSON.stringify({ model: 'qwen2.5:7b', message: { role: 'assistant', content: 'Hello!', thinking: 'pondering', tool_calls: [{ function: { name: 'get_weather', arguments: { city: 'Paris' } } }] }, done: true, done_reason: 'stop', prompt_eval_count: 11, eval_count: 7 }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const kit = createApiKit({ format: 'ollama', baseUrl: 'https://ol.test', model: 'qwen2.5:7b' }, { env: {}, cache: false, fetch });
  const res = await kit.chat([
    { role: 'system', content: 'Be brief.' },
    { role: 'user', content: [{ type: 'text', text: 'What?' }, { type: 'image', data: 'SU1H' }] },
    { role: 'assistant', content: 'Checking', toolCalls: [{ id: 'ollama_call_0', name: 'get_weather', arguments: { city: 'Rome' } }] },
    { role: 'tool', toolCallId: 'ollama_call_0', content: '{"temp":22}' },
  ], { maxTokens: 256, temperature: 0.5, tools: [{ name: 'get_weather', description: 'Weather', parameters: { type: 'object', properties: {} } }], responseFormat: { type: 'json_schema', schema: { type: 'object' } }, reasoning: { effort: 'high' } });
  assert.deepEqual(captured.messages[0], { role: 'system', content: 'Be brief.' });
  assert.deepEqual(captured.messages[1], { role: 'user', content: 'What?', images: ['SU1H'] });
  assert.deepEqual(captured.messages[2], { role: 'assistant', content: 'Checking', tool_calls: [{ function: { name: 'get_weather', arguments: { city: 'Rome' } } }] });
  assert.deepEqual(captured.messages[3], { role: 'tool', content: '{"temp":22}', tool_name: 'get_weather' });
  assert.deepEqual(captured.options, { temperature: 0.5, num_predict: 256 });
  assert.deepEqual(captured.format, { type: 'object' });
  assert.equal(captured.think, 'high');
  assert.equal(res.text, 'Hello!'); assert.equal(res.reasoning, 'pondering'); assert.equal(res.finishReason, 'tool_calls');
  assert.deepEqual(res.toolCalls, [{ id: 'ollama_call_0', name: 'get_weather', arguments: { city: 'Paris' }, rawArguments: '{"city":"Paris"}' }]);
  assert.deepEqual(res.usage, { inputTokens: 11, outputTokens: 7, totalTokens: 18 });

  const events = [];
  for await (const ev of kit.stream('hi')) events.push(ev);
  assert.equal(events[0].type, 'start');
  assert.equal(events.filter((e) => e.type === 'text-delta').map((e) => e.text).join(''), 'Hello');
  assert.equal(events.filter((e) => e.type === 'reasoning-delta').map((e) => e.text).join(''), 'hm');
  assert.equal(events[events.length - 1].reason, 'tool_calls');
  const toolEnd = events.find((e) => e.type === 'tool-call-end');
  assert.equal(toolEnd.name, 'lookup'); assert.deepEqual(toolEnd.arguments, { q: 'x' });
  const res2 = await collectStream(kit.stream('hi'));
  assert.deepEqual(res2.usage, { inputTokens: 4, outputTokens: 2, totalTokens: 6 });
  assert.deepEqual(res2.toolCalls[0].arguments, { q: 'x' });

  // unsupported toolChoice + error mapping
  const f2 = async () => new Response(JSON.stringify({ error: 'model "missing" not found' }), { status: 404, headers: { 'content-type': 'application/json' } });
  const k2 = createApiKit({ format: 'ollama', baseUrl: 'https://ol.test', model: 'missing' }, { env: {}, cache: false, fetch: f2 });
  await assert.rejects(() => k2.chat('hi', { toolChoice: 'required' }), (e) => e.code === 'unsupported_feature');
  await assert.rejects(() => k2.chat('hi'), (e) => e.code === 'not_found');
});
