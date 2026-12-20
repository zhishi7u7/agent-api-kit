import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApiKit, extractJson, ApiKitError } from '../src/index.js';
import { fakeFetch, sseResponse } from './helpers.js';

test('v0.4: runTools executes tool calls over multiple steps, feeds results back, collects usage', async () => {
  let call = 0; const bodies = [];
  const fetch = async (url, init) => {
    bodies.push(JSON.parse(init.body));
    call++;
    if (call === 1) return new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content: '', tool_calls: [{ id: 'call_w', type: 'function', function: { name: 'get_weather', arguments: '{"city":"Shanghai"}' } }] }, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } }), { status: 200, headers: { 'content-type': 'application/json' } });
    if (call === 2) return new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content: '让我查一下', tool_calls: [{ id: 'call_w2', type: 'function', function: { name: 'get_weather', arguments: '{"city":"Beijing"}' } }] }, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 20, completion_tokens: 5, total_tokens: 25 } }), { status: 200, headers: { 'content-type': 'application/json' } });
    return new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content: '上海 22°C 晴，北京 15°C 多云。' }, finish_reason: 'stop' }], usage: { prompt_tokens: 30, completion_tokens: 10, total_tokens: 40 } }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const kit = createApiKit({ format: 'openai-completions', baseUrl: 'https://x.test/v1', apiKey: 'k-123456789', model: 'gpt-4o-mini', system: '你是天气助手' }, { env: {}, cache: false, fetch });
  const seen = [];
  const tools = [{ name: 'get_weather', description: '查天气', parameters: { type: 'object', properties: { city: { type: 'string' } } } }];
  const res = await kit.runTools('查上海和北京的天气', { tools, run: async ({ name, arguments: args }) => { seen.push([name, args]); return { city: args.city, temp: args.city === 'Shanghai' ? 22 : 15 }; } });
  assert.equal(res.text, '上海 22°C 晴，北京 15°C 多云。');
  assert.equal(res.steps, 3);
  assert.equal(res.toolCalls.length, 2);
  assert.deepEqual(seen, [['get_weather', { city: 'Shanghai' }], ['get_weather', { city: 'Beijing' }]]);
  assert.deepEqual(res.usage, { inputTokens: 60, outputTokens: 20, totalTokens: 80 });
  // body of 2nd request: system default + assistant toolCalls + tool result message
  assert.equal(bodies[0].messages[0].role, 'system'); assert.equal(bodies[0].messages[0].content, '你是天气助手');
  assert.equal(bodies[1].messages[2].role, 'assistant');
  assert.equal(bodies[1].messages[3].role, 'tool'); assert.equal(bodies[1].messages[3].tool_call_id, 'call_w');
  assert.deepEqual(JSON.parse(bodies[1].messages[3].content), { city: 'Shanghai', temp: 22 });
});

test('v0.4: runTools map form, unknown tool error, tool exception captured, maxSteps exceeded, missing run', async () => {
  let call = 0; let lastToolContent = null;
  const fetch = async (url, init) => {
    const body = JSON.parse(init.body); call++;
    const last = body.messages[body.messages.length - 1];
    if (last.role === 'tool') lastToolContent = last.content;
    if (call <= 2) return new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content: null, tool_calls: [{ id: 'c' + call, type: 'function', function: { name: call === 1 ? 'boom' : 'nope', arguments: '{}' } }] }, finish_reason: 'tool_calls' }] }), { status: 200, headers: { 'content-type': 'application/json' } });
    return new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'done' }, finish_reason: 'stop' }] }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const kit = createApiKit({ format: 'openai-completions', baseUrl: 'https://x.test/v1', apiKey: 'k-123456789', model: 'm', maxRetries: 0 }, { env: {}, cache: false, fetch });
  const r = await kit.runTools('x', { tools: [{ name: 'boom' }], run: { boom: () => { throw new Error('kaboom'); } } });
  assert.equal(r.text, 'done'); assert.equal(r.steps, 3);
  assert.match(lastToolContent, /unknown tool: nope/);
  // keep a reference of first tool content via onStep
  const steps = [];
  call = 0;
  await kit.runTools('x', { tools: [{ name: 'boom' }], run: { boom: () => { throw new Error('kaboom'); } }, onStep: (s) => steps.push(s) });
  assert.match(steps[0].toolResults[0].output, /tool boom failed: kaboom/);
  await assert.rejects(() => kit.runTools('x', { tools: [] }), (e) => e.code === 'invalid_request');
  // infinite tool loop → max_steps
  const always = createApiKit({ format: 'openai-completions', baseUrl: 'https://x.test/v1', apiKey: 'k-123456789', model: 'm' }, { env: {}, cache: false, fetch: async () => new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content: '', tool_calls: [{ id: 'c', type: 'function', function: { name: 't', arguments: '{}' } }] }, finish_reason: 'tool_calls' }] }), { status: 200, headers: { 'content-type': 'application/json' } }) });
  await assert.rejects(() => always.runTools('x', { tools: [{ name: 't' }], run: () => 'ok', maxSteps: 3 }), (e) => e.code === 'max_steps' && e.body.steps === 3);
});

test('v0.4: extractJson handles fences, prose, nested braces, trailing commas, strings with braces, failure', () => {
  assert.deepEqual(extractJson('{"a":1}').value, { a: 1 });
  assert.deepEqual(extractJson('答案如下：\n\n```json\n{"a": [1, 2]}\n```\n希望有帮助').value, { a: [1, 2] });
  assert.deepEqual(extractJson('好的，结果是 {"a": {"b": "x}y"}} 以上').value, { a: { b: 'x}y' } });
  assert.deepEqual(extractJson('[1, 2, {"k": "v"}]').value, [1, 2, { k: 'v' }]);
  assert.deepEqual(extractJson('{"a": 1, "b": [2, 3,],}').value, { a: 1, b: [2, 3] });
  assert.deepEqual(extractJson('{ // comment\n "a": 1 }').value, { a: 1 });
  assert.deepEqual(extractJson('{"a": 1} tail').value, { a: 1 });
  assert.throws(() => extractJson('no json here'), (e) => e instanceof ApiKitError && e.code === 'invalid_response');
  assert.throws(() => extractJson('{"a": 1,}', { repair: false }), (e) => e.code === 'invalid_response');
});

test('v0.4: fallbackModels in chat: switches to next model on failure before giving up; all fail surfaces last error', async () => {
  const seen = [];
  const fetch = async (url, init) => {
    const body = JSON.parse(init.body); seen.push(body.model);
    if (body.model === 'primary') return new Response(JSON.stringify({ error: { message: 'primary overloaded' } }), { status: 503, headers: { 'content-type': 'application/json' } });
    if (body.model === 'bad-req') return new Response(JSON.stringify({ error: { message: 'bad param' } }), { status: 400, headers: { 'content-type': 'application/json' } });
    return new Response(JSON.stringify({ model: body.model, choices: [{ message: { content: 'from ' + body.model }, finish_reason: 'stop' }] }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const kit = createApiKit({ format: 'openai-completions', baseUrl: 'https://x.test/v1', apiKey: 'k-123456789', model: 'primary', fallbackModels: ['secondary', 'tertiary'], maxRetries: 0 }, { env: {}, cache: false, fetch });
  const r = await kit.chat('hi');
  assert.equal(r.model, 'secondary'); assert.deepEqual(seen, ['primary', 'secondary']);
  seen.length = 0;
  const r2 = await kit.chat('hi', { model: 'tertiary' });
  assert.equal(r2.model, 'tertiary'); assert.deepEqual(seen, ['tertiary']);
  // all fail → last error surfaced
  const allBad = createApiKit({ format: 'openai-completions', baseUrl: 'https://x.test/v1', apiKey: 'k-123456789', model: 'primary', fallbackModels: ['bad-req'], maxRetries: 0 }, { env: {}, cache: false, fetch });
  await assert.rejects(() => allBad.chat('hi'), (e) => e.code === 'bad_request');
  assert.equal(allBad.stats().errors >= 1, true);
});

test('v0.4: fallbackModels in stream switches only before anything emitted', async () => {
  const fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    if (body.model === 'primary') return new Response(JSON.stringify({ error: { message: 'down' } }), { status: 503, headers: { 'content-type': 'application/json' } });
    return sseResponse([{ id: 's', model: body.model, choices: [{ delta: { content: 'ok' } }] }, { id: 's', choices: [{ delta: {}, finish_reason: 'stop' }] }, 'data: [DONE]\n\n']);
  };
  const kit = createApiKit({ format: 'openai-completions', baseUrl: 'https://x.test/v1', apiKey: 'k-123456789', model: 'primary', fallbackModels: ['secondary'], maxRetries: 0 }, { env: {}, cache: false, fetch });
  const events = []; for await (const ev of kit.stream('hi')) events.push(ev);
  assert.equal(events[0].model, 'secondary');
  assert.equal(events.filter((e) => e.type === 'text-delta').map((e) => e.text).join(''), 'ok');
  assert.equal(events[events.length - 1].reason, 'stop');
});

test('v0.4: system default applies only when options.system absent; info exposes version', async () => {
  const sys = [];
  const fetch = async (url, init) => { const b = JSON.parse(init.body); sys.push(b.messages[0].role === 'system' ? b.messages[0].content : '(none)'); return new Response(JSON.stringify({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] }), { status: 200, headers: { 'content-type': 'application/json' } }); };
  const kit = createApiKit({ format: 'openai-completions', baseUrl: 'https://x.test/v1', apiKey: 'k-123456789', model: 'm', system: 'default sys' }, { env: {}, cache: false, fetch });
  await kit.chat('hi');
  await kit.chat('hi', { system: 'override' });
  assert.deepEqual(sys, ['default sys', 'override']);
  assert.equal(kit.info().version, '0.5.0');
});
