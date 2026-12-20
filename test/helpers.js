import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** Build a fake fetch from a route table: { 'GET /models': (req) => body | {status, body, headers} }. */
export function fakeFetch(routes) {
  const calls = [];
  const fn = async (url, init = {}) => {
    const u = new URL(url);
    const method = (init.method || 'GET').toUpperCase();
    const key = method + ' ' + u.pathname.replace(/^\/v1(beta)?/, '') + (u.pathname.includes('models/') ? ' (model)' : '');
    let body;
    try { body = init.body ? JSON.parse(init.body) : undefined; } catch { body = init.body; }
    calls.push({ method, path: u.pathname, search: u.search, headers: init.headers || {}, body });
    const handler = routes[key] || routes[method + ' ' + u.pathname] || routes['*'];
    if (!handler) return json(404, { error: { message: 'no fake route for ' + method + ' ' + u.pathname } });
    let out = typeof handler === 'function' ? handler({ url: u, init, body, calls }) : handler;
    if (out && typeof out.then === 'function') out = await out;
    if (out && out.__raw) return new Response(out.body, { status: out.status || 200, headers: out.headers || {} });
    if (out && out.status && out.body !== undefined) return json(out.status, out.body, out.headers);
    return json(200, out);
  };
  fn.calls = calls;
  return fn;
}

export function json(status, body, headers = {}) {
  return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
}

/** Build a Response streaming the given chunks (strings or JSON-serialisable events). */
export function sseResponse(chunks, { delayMs = 0 } = {}) {
  const enc = new TextEncoder();
  let i = 0;
  let timer;
  const stream = new ReadableStream({
    start(controller) {
      const push = () => {
        if (controller.desiredSize === null) return;
        if (i >= chunks.length) { try { controller.close(); } catch { /* ignore */ } return; }
        const c = chunks[i++];
        const text = typeof c === 'string' ? c : ('data: ' + JSON.stringify(c) + '\n\n');
        controller.enqueue(enc.encode(text));
        if (delayMs > 0) timer = setTimeout(push, delayMs); else push();
      };
      push();
    },
    cancel() { if (timer) clearTimeout(timer); },
  });
  return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

export function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aak-test-'));
  return { dir, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}
