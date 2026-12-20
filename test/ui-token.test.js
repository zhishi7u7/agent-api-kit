import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createApiKitUi } from '../src/ui.js';
import { tempDir } from './helpers.js';

test('ui: token gates every API route except embed.js, supports header and query, CORS reflects origin', async () => {
  const { dir, cleanup } = tempDir();
  const configPath = path.join(dir, 'cfg.json');
  const mockFetch = async () => new Response(JSON.stringify({ data: [{ id: 'gpt-4o-mini' }] }), { status: 200, headers: { 'content-type': 'application/json' } });
  const ui = createApiKitUi({ configPath, env: {}, fetch: mockFetch, token: 's3cret-token', cors: true });
  const server = http.createServer((req, res) => { if (!ui.handle(req, res)) { res.writeHead(418); res.end(); } });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + server.address().port;
  const post = (p, b, headers = {}) => fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(b) });
  try {
    let r = await fetch(base + '/api-kit/embed.js');
    assert.equal(r.status, 200);
    r = await fetch(base + '/api-kit/state');
    assert.equal(r.status, 401);
    assert.equal((await r.json()).error.code, 'unauthorized');
    r = await post('/api-kit/save', { form: { preset: 'deepseek' } });
    assert.equal(r.status, 401);
    assert.equal(fs.existsSync(configPath), false, 'unauthenticated save did not write');
    r = await fetch(base + '/api-kit/state', { headers: { 'x-aak-token': 'nope' } });
    assert.equal(r.status, 401);
    r = await fetch(base + '/api-kit/state', { headers: { 'x-aak-token': 's3cret-token', origin: 'https://host.example' } });
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('access-control-allow-origin'), 'https://host.example');
    const st = await r.json();
    assert.equal(st.tokenRequired, true);
    assert.ok(!JSON.stringify(st).includes('s3cret-token'));
    r = await fetch(base + '/api-kit/state?token=s3cret-token');
    assert.equal(r.status, 200);
    r = await post('/api-kit/save', { form: { format: 'openai-completions', baseUrl: 'https://x.test/v1', apiKey: 'sk-token-test-123456' } }, { 'x-aak-token': 's3cret-token' });
    assert.equal(r.status, 200);
    assert.equal(fs.existsSync(configPath), true);
    const html = ui.embedHtml({ base: 'https://host.example' });
    assert.match(html, /data-aak-token="s3cret-token"/);
  } finally { server.closeAllConnections?.(); await new Promise((r2) => server.close(r2)); cleanup(); }
});
