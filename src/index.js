/**
 * agent-api-kit · 可嵌入任何 Agent 的大模型 API 接入小模块（零依赖，Node >= 20）。
 *
 *   import { createApiKit } from 'agent-api-kit'
 *   const kit = createApiKit({ format: 'openai-completions', baseUrl: 'https://api.deepseek.com', apiKey: process.env.DEEPSEEK_API_KEY, model: 'deepseek-chat' })
 *   const models = await kit.listModels()          // 自动获取模型
 *   const res = await kit.ask('你好')               // 或 kit.chat(messages) / kit.stream(messages)
 *
 * 支持的 API 格式：openai-completions / openai-responses / anthropic-messages / google-gemini / ollama
 */
// Isomorphic core: no top-level Node imports. Disk cache and env defaults are
// loaded lazily so the same module runs in Node, Deno, Bun, Edge/Workers and
// (for non-cached use) browsers.
import { SPEC, PRESETS, normalizeFormat, formatLabel } from './spec.js';

let _nodePromise = null; // Promise<{ fs, os } | null>, resolved once
function nodeRuntime() {
  if (!_nodePromise) {
    // Built at runtime so browser bundlers don't try to polyfill Node builtins.
    const load = (name) => import('node:' + name);
    _nodePromise = Promise.all([load('fs'), load('os'), load('path')])
      .then(([fs, os, path]) => ({ fs: fs.default || fs, os: os.default || os, path: path.default || path }))
      .catch(() => null);
  }
  return _nodePromise;
}

export { SPEC, PRESETS, normalizeFormat, formatLabel };

const VERSION = '0.5.0';
const PRESET_ALIASES = { google: 'gemini', claude: 'anthropic', qwen: 'dashscope', kimi: 'moonshot', doubao: 'ark', volcengine: 'ark', volc: 'ark', wenxin: 'qianfan', baidu: 'qianfan', tencent: 'hunyuan', minimaxi: 'minimax' };
const DEFAULTS = {
  timeoutMs: 120000,
  streamIdleTimeoutMs: 120000,
  maxRetries: 2,
  cacheTtlMs: 86400000,
  retry: { baseDelayMs: 500, maxDelayMs: 20000, jitter: 0.25 },
};
const NON_CHAT_MODEL_RE = /embed|whisper|tts|image|audio|moderation|realtime|dall-e|rerank|transcribe|speech/i;
const FINISH_REASONS = new Set(['stop', 'length', 'tool_calls', 'content_filter', 'error', 'unknown']);

/* ————————————————————————— errors ————————————————————————— */

export class ApiKitError extends Error {
  constructor(message, opts = {}) {
    super(message, opts.cause ? { cause: opts.cause } : undefined);
    this.name = 'ApiKitError';
    this.code = opts.code || 'api_error';
    this.status = opts.status ?? null;
    this.retryable = Boolean(opts.retryable);
    if (opts.retryAfterMs !== undefined) this.retryAfterMs = opts.retryAfterMs;
    if (opts.requestId !== undefined) this.requestId = String(opts.requestId);
    if (opts.body !== undefined) this.body = opts.body;
  }
  toJSON() {
    const out = { name: this.name, code: this.code, status: this.status, retryable: this.retryable, message: this.message };
    if (this.retryAfterMs !== undefined) out.retryAfterMs = this.retryAfterMs;
    if (this.requestId !== undefined) out.requestId = this.requestId;
    return out;
  }
}

const OVERFLOW_RE = /context[_ ]length|context[_ ]window|maximum context|context_length_exceeded|prompt is too long|input is too long|too many tokens|reduce the length|token limit|exceeds?\s+(the\s+)?(maximum|max|context|token)|too long/i;
const OVERLOADED_RE = /overloaded|over capacity|temporarily unavailable|server is busy/i;

function getHeader(headers, name) {
  if (!headers) return undefined;
  if (typeof headers.get === 'function') { const v = headers.get(name); return v === null ? undefined : v; }
  const lower = name.toLowerCase();
  for (const k of Object.keys(headers)) if (k.toLowerCase() === lower) return headers[k];
  return undefined;
}

function parseRetryAfter(headers) {
  const v = getHeader(headers, 'retry-after');
  if (v === undefined || v === null) return undefined;
  const s = String(v).trim();
  if (/^\d+(\.\d+)?$/.test(s)) return Math.round(Number(s) * 1000);
  const t = Date.parse(s);
  return Number.isFinite(t) ? Math.max(0, t - Date.now()) : undefined;
}

function extractMessage(body, rawText) {
  let b = body;
  if (typeof b === 'string') {
    const t = b.trim();
    if ((t.startsWith('{') || t.startsWith('[')) && t.length < 100000) { try { b = JSON.parse(t); } catch { b = undefined; } }
    if (b === undefined) return trunc(t || rawText || '', 400);
  }
  if (b && typeof b === 'object') {
    const e = b.error;
    if (typeof e === 'string' && e) return trunc(e, 400);
    if (e && typeof e === 'object') {
      if (typeof e.message === 'string' && e.message) return trunc(e.message, 400);
      if (Array.isArray(e.errors)) return trunc(e.errors.map((x) => (typeof x === 'string' ? x : x?.message)).filter(Boolean).join('; '), 400);
    }
    if (typeof b.message === 'string' && b.message) return trunc(b.message, 400);
    if (typeof b.detail === 'string' && b.detail) return trunc(b.detail, 400);
    if (typeof b.msg === 'string' && b.msg) return trunc(b.msg, 400);
    try { return trunc(JSON.stringify(b), 400); } catch { return ''; }
  }
  return trunc(rawText || '', 400);
}

function trunc(s, max) { const t = String(s ?? ''); return t.length > max ? t.slice(0, max) + '…' : t; }

/**
 * Classify a non-2xx HTTP response into an ApiKitError.
 * @returns {ApiKitError}
 */
export function classifyHttpError(status, headers, text) {
  let body;
  const t = String(text ?? '').trim();
  if (t.startsWith('{') || t.startsWith('[')) { try { body = JSON.parse(t); } catch { /* keep raw */ } }
  const message = extractMessage(body, t) || ('HTTP ' + status);
  const requestId = getHeader(headers, 'x-request-id') || getHeader(headers, 'request-id') || getHeader(headers, 'openai-request-id') || getHeader(headers, 'anthropic-request-id') || getHeader(headers, 'x-goog-request-id') || undefined;
  const opts = { status, retryAfterMs: parseRetryAfter(headers), requestId, body: body !== undefined ? body : trunc(t, 800) };
  const s = Number(status);
  if (s === 401 || s === 403) return new ApiKitError(message, { ...opts, code: 'auth_error' });
  if (s === 429) return new ApiKitError(message, { ...opts, code: 'rate_limit', retryable: true });
  if (s === 529 || ((s === 503 || s === 500) && OVERLOADED_RE.test(message))) return new ApiKitError(message, { ...opts, code: 'overloaded', retryable: true });
  if (s === 408) return new ApiKitError(message, { ...opts, code: 'timeout', retryable: true });
  if (s === 404) return new ApiKitError(message, { ...opts, code: 'not_found' });
  if (s === 400 || s === 413 || s === 422) return new ApiKitError(message, { ...opts, code: OVERFLOW_RE.test(message) ? 'context_overflow' : 'bad_request' });
  if (s >= 500) return new ApiKitError(message, { ...opts, code: 'server_error', retryable: true });
  return new ApiKitError(message, { ...opts, code: s >= 400 ? 'bad_request' : 'api_error' });
}

/** Errors delivered inside a 200 stream event (no HTTP status). */
function classifyPayload(payload) {
  if (typeof payload === 'string') payload = { error: { message: payload } };
  let status = 500;
  const type = String(payload?.error?.type ?? payload?.type ?? payload?.error?.status ?? '').toLowerCase();
  const codeStr = String(payload?.error?.code ?? payload?.code ?? '').toLowerCase();
  const hint = type + ' ' + codeStr;
  if (/rate_limit|rate limit|insufficient_quota|too_many_requests/.test(hint)) status = 429;
  else if (/auth|invalid_api_key|api_key_invalid/.test(hint)) status = 401;
  else if (/overload/.test(hint)) status = 529;
  else if (/not_found/.test(hint)) status = 404;
  else if (/invalid_request|invalid request|invalid_argument|context_length|exceeded/.test(hint)) status = 400;
  else if (/permission/.test(hint)) status = 403;
  return classifyHttpError(status, {}, payload);
}

/* ————————————————————————— stream decoders ————————————————————————— */

async function* chunksOf(body) {
  if (body === undefined || body === null) throw new ApiKitError('响应体为空', { code: 'stream_error' });
  if (typeof body === 'string' || body instanceof Uint8Array) { yield typeof body === 'string' ? new TextEncoder().encode(body) : body; return; }
  if (typeof body.getReader === 'function') {
    const reader = body.getReader();
    try { for (;;) { const { value, done } = await reader.read(); if (done) break; if (value != null) yield value; } }
    finally { try { reader.releaseLock?.(); } catch { /* ignore */ } }
    return;
  }
  if (typeof body[Symbol.asyncIterator] === 'function') { for await (const c of body) yield typeof c === 'string' ? new TextEncoder().encode(c) : c; return; }
  if (typeof body[Symbol.iterator] === 'function') { for (const c of body) yield typeof c === 'string' ? new TextEncoder().encode(c) : c; return; }
  throw new ApiKitError('不支持的响应体类型', { code: 'stream_error' });
}

/** Decode a byte/string stream into lines (\r\n, \n, lone \r; final line without newline included). */
async function* iterateLines(body) {
  const decoder = new TextDecoder();
  let buffer = '';
  for await (const chunk of chunksOf(body)) {
    buffer += decoder.decode(chunk, { stream: true });
    let start = 0;
    for (let i = 0; i < buffer.length; i++) {
      const ch = buffer[i];
      if (ch === '\n') { let line = buffer.slice(start, i); if (line.endsWith('\r')) line = line.slice(0, -1); yield line; start = i + 1; }
      else if (ch === '\r') {
        if (i === buffer.length - 1) break; // may be the first half of \r\n in the next chunk
        if (buffer[i + 1] === '\n') continue;
        yield buffer.slice(start, i); start = i + 1;
      }
    }
    buffer = buffer.slice(start);
  }
  buffer += decoder.decode();
  while (buffer.endsWith('\r')) buffer = buffer.slice(0, -1);
  if (buffer !== '') yield buffer;
}

/** Parse Server-Sent Events into { event?, data, id? }. */
async function* iterateSSE(body) {
  let eventName; let dataLines = []; let id;
  const dispatch = function* () {
    if (dataLines.length === 0) { eventName = undefined; return; }
    const ev = { data: dataLines.join('\n') };
    if (eventName !== undefined) ev.event = eventName;
    if (id !== undefined) ev.id = id;
    eventName = undefined; dataLines = [];
    yield ev;
  };
  for await (const line of iterateLines(body)) {
    if (line === '') { yield* dispatch(); continue; }
    if (line.startsWith(':')) continue;
    const c = line.indexOf(':');
    const field = c === -1 ? line : line.slice(0, c);
    let value = c === -1 ? '' : line.slice(c + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'data') dataLines.push(value);
    else if (field === 'event') eventName = value;
    else if (field === 'id') id = value;
  }
  yield* dispatch();
}

/** Parse newline-delimited JSON. */
async function* iterateNDJSON(body) {
  let any = false;
  for await (const line of iterateLines(body)) {
    const t = line.trim();
    if (!t) continue;
    any = true;
    try { yield JSON.parse(t); } catch (err) { throw new ApiKitError('流式响应块不是合法 JSON：' + trunc(t, 100), { code: 'stream_error', cause: err }); }
  }
  if (!any) throw new ApiKitError('空 NDJSON 流', { code: 'stream_error' });
}

/* ————————————————————————— transport ————————————————————————— */

function timeoutSignal(ms, outer) {
  const c = new AbortController();
  let timedOut = false; let timer;
  const onAbort = () => { try { c.abort(); } catch { /* ignore */ } };
  if (outer) { if (outer.aborted) c.abort(); else outer.addEventListener('abort', onAbort, { once: true }); }
  if (ms > 0) timer = setTimeout(() => { timedOut = true; c.abort(); }, ms);
  return {
    signal: c.signal,
    timedOut: () => timedOut,
    clearTimer: () => { if (timer) { clearTimeout(timer); timer = undefined; } },
    cleanup: () => { if (timer) clearTimeout(timer); timer = undefined; outer?.removeEventListener?.('abort', onAbort); },
  };
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(new ApiKitError('已取消', { code: 'aborted' })); return; }
    const onAbort = () => { clearTimeout(timer); reject(new ApiKitError('已取消', { code: 'aborted' })); };
    const timer = setTimeout(() => { signal?.removeEventListener?.('abort', onAbort); resolve(); }, ms);
    signal?.addEventListener?.('abort', onAbort, { once: true });
  });
}

function backoffDelay(attempt, retry) {
  const base = Math.min(retry.maxDelayMs, retry.baseDelayMs * 2 ** attempt);
  return Math.round(base * (1 + Math.random() * retry.jitter));
}

function buildUrl(base, p, query) {
  const b = String(base || ''); const pp = String(p || '');
  let joined;
  if (b.endsWith('/') && pp.startsWith('/')) joined = b + pp.slice(1);
  else if (!b.endsWith('/') && !pp.startsWith('/')) joined = b + '/' + pp;
  else joined = b + pp;
  const url = new URL(joined);
  if (query) for (const [k, v] of Object.entries(query)) if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
  return url.toString();
}

function abortError() { return new ApiKitError('请求已取消', { code: 'aborted' }); }
function timeoutError(ms) { return new ApiKitError('请求超时（' + ms + 'ms）', { code: 'timeout', retryable: true }); }

async function readTextWithSignal(response, signal, limitMs) {
  if (!signal && !(limitMs > 0)) return response.text();
  let timer;
  const races = [response.text()];
  let cleanup = () => {};
  if (signal) {
    races.push(new Promise((_, reject) => {
      const onAbort = () => reject(abortError());
      if (signal.aborted) onAbort(); else signal.addEventListener('abort', onAbort, { once: true });
      const prev = cleanup; cleanup = () => { prev(); signal.removeEventListener('abort', onAbort); };
    }));
  }
  if (limitMs > 0) {
    races.push(new Promise((_, reject) => { timer = setTimeout(() => reject(timeoutError(limitMs)), limitMs); }));
  }
  try { return await Promise.race(races); } finally { clearTimeout(timer); cleanup(); }
}

/** Wrap a web ReadableStream so a stalled stream fails with code 'timeout' after idleMs without new bytes. */
function guardStream(body, idleMs) {
  if (!body || typeof body.getReader !== 'function' || !(idleMs > 0)) return body;
  const reader = body.getReader();
  let timer;
  const arm = (controller) => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      const err = new ApiKitError('流式响应空闲超时（' + idleMs + 'ms 没有收到新数据）', { code: 'timeout', retryable: false });
      try { controller.error(err); } catch { /* already closed */ }
      try { Promise.resolve(reader.cancel(err)).catch(() => {}); } catch { /* ignore */ }
    }, idleMs);
    if (typeof timer.unref === 'function') timer.unref();
  };
  return new ReadableStream({
    start(controller) { arm(controller); },
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) { clearTimeout(timer); try { controller.close(); } catch { /* ignore */ } }
        else { arm(controller); controller.enqueue(value); }
      } catch (err) { clearTimeout(timer); try { controller.error(err); } catch { /* ignore */ } }
    },
    cancel(reason) { clearTimeout(timer); try { return reader.cancel(reason); } catch { return undefined; } },
  });
}

/** Replace any accidental echo of the API key in a message/body with its masked form. */
function redactSecrets(err, secrets) {
  if (!err || !secrets || secrets.length === 0) return err;
  for (const secret of secrets) {
    if (typeof secret !== 'string' || secret.length < 6) continue;
    const masked = maskKey(secret);
    if (typeof err.message === 'string' && err.message.includes(secret)) err.message = err.message.split(secret).join(masked);
    if (typeof err.body === 'string' && err.body.includes(secret)) err.body = err.body.split(secret).join(masked);
  }
  return err;
}

/** Map any error thrown while consuming a stream into an ApiKitError. */
function mapStreamError(err, signal) {
  if (signal?.aborted) return new ApiKitError('已取消', { code: 'aborted' });
  if (err instanceof ApiKitError) return err;
  if (err && (err.name === 'AbortError' || err.code === 'ABORT_ERR')) return new ApiKitError('已取消', { code: 'aborted', cause: err });
  const msg = err?.message || String(err);
  if (/terminated|network|fetch failed|econn|socket|other side closed|premature close|error reading|closed/i.test(msg)) return new ApiKitError('流读取中断：' + msg, { code: 'network', retryable: true, cause: err });
  return new ApiKitError('流式响应解析失败：' + msg, { code: 'stream_error', cause: err });
}

async function doRequest(kind, spec, t) {
  const fetchImpl = t.fetchImpl || globalThis.fetch;
  if (typeof fetchImpl !== 'function') throw new ApiKitError('当前运行环境没有 fetch，请通过 options.fetch 传入', { code: 'config_error' });
  const headers = { ...(spec.headers || {}) };
  let body = spec.body;
  if (body !== undefined && body !== null && typeof body !== 'string') {
    body = JSON.stringify(body);
    if (!Object.keys(headers).some((k) => k.toLowerCase() === 'content-type')) headers['content-type'] = 'application/json';
  }
  const method = spec.method || (body === undefined ? 'GET' : 'POST');
  let attempt = 0;
  const readBody = async (response) => {
    if (!t.signal) return response.text();
    try { return await response.text(); } catch (err) { if (t.signal.aborted) throw abortError(); throw err; }
  };
  for (;;) {
    if (t.signal?.aborted) throw abortError();
    const ts = timeoutSignal(t.timeoutMs, t.signal);
    let response;
    try {
      response = await fetchImpl(spec.url, { method, headers, body, signal: ts.signal });
    } catch (err) {
      ts.cleanup();
      let e;
      if (t.signal?.aborted) e = abortError();
      else if (ts.timedOut()) e = timeoutError(t.timeoutMs);
      else e = new ApiKitError('网络错误：' + (err?.cause?.message || err?.message || String(err)), { code: 'network', retryable: true, cause: err });
      if (await retryWait(e, attempt, t)) { attempt++; continue; }
      throw e;
    }
    if (!response.ok) {
      let text = '';
      try { text = await readTextWithSignal(response, t.signal, 15000); } catch { /* ignore unreadable error body */ }
      ts.cleanup();
      const e = classifyHttpError(response.status, response.headers, text);
      if (e.retryAfterMs === undefined) e.retryAfterMs = parseRetryAfter(response.headers);
      if (await retryWait(e, attempt, t)) { attempt++; continue; }
      throw e;
    }
    if (kind === 'stream') {
      ts.clearTimer(); // header/body guard below handles stalls; the caller signal still aborts
      if (t.streamIdleTimeoutMs > 0 && response.body && typeof response.body.getReader === 'function') {
        return { status: response.status, headers: response.headers, body: guardStream(response.body, t.streamIdleTimeoutMs), _wrapped: true };
      }
      return response;
    }
    try {
      const text = await readBody(response);
      ts.cleanup();
      if (!text.trim()) return undefined;
      try { return JSON.parse(text); } catch (err) { throw new ApiKitError('响应不是合法 JSON', { code: 'invalid_response', body: trunc(text, 300), cause: err }); }
    } catch (err) {
      ts.cleanup();
      if (err instanceof ApiKitError) throw err;
      if (t.signal?.aborted) throw abortError();
      if (ts.timedOut()) throw timeoutError(t.timeoutMs);
      const e = new ApiKitError('读取响应失败：' + (err?.message || String(err)), { code: 'network', retryable: true, cause: err });
      if (await retryWait(e, attempt, t)) { attempt++; continue; }
      throw e;
    }
  }
}

async function retryWait(err, attempt, t) {
  if (!(err instanceof ApiKitError) || !err.retryable || attempt >= t.maxRetries || err.code === 'aborted') return false;
  let delay = backoffDelay(attempt, t.retry);
  if (err.retryAfterMs !== undefined) {
    if (err.retryAfterMs > 30000) return false; // do not wait long; surface the rate limit now
    delay = Math.max(err.retryAfterMs, delay);
  }
  try { t.onRetry?.({ attempt: attempt + 1, delayMs: delay, error: err }); } catch { /* ignore */ }
  await sleep(delay, t.signal);
  return true;
}

/* ————————————————————————— stream session ————————————————————————— */

function mergeUsage(acc, next) {
  if (!next) return acc;
  const out = acc ? { ...acc } : {};
  for (const [k, v] of Object.entries(next)) if (typeof v === 'number' && Number.isFinite(v)) out[k] = v;
  if (next.totalTokens === undefined && (out.inputTokens !== undefined || out.outputTokens !== undefined)) out.totalTokens = (out.inputTokens || 0) + (out.outputTokens || 0);
  return out;
}

function numbersOut(obj) {
  const out = {};
  for (const [k, v] of Object.entries(obj)) if (typeof v === 'number' && Number.isFinite(v)) out[k] = v;
  return out;
}

function usageOpenAI(u) {
  if (!u || typeof u !== 'object') return undefined;
  const input = num(u.prompt_tokens ?? u.input_tokens);
  const output = num(u.completion_tokens ?? u.output_tokens);
  const parts = numbersOut({
    inputTokens: input,
    outputTokens: output,
    cachedInputTokens: num(u.prompt_tokens_details?.cached_tokens ?? u.input_tokens_details?.cached_tokens ?? u.prompt_cache_hit_tokens),
    reasoningTokens: num(u.completion_tokens_details?.reasoning_tokens ?? u.output_tokens_details?.reasoning_tokens),
  });
  if (Object.keys(parts).length === 0) return undefined;
  parts.totalTokens = num(u.total_tokens) ?? ((input || 0) + (output || 0));
  return parts;
}

class StreamSession {
  constructor(format, model) {
    this.format = format; this.model = model || ''; this.started = false; this.id = undefined;
    this.text = ''; this.reasoning = ''; this.usageInfo = undefined; this.finishReason = undefined; this.rawFinishReason = undefined;
    this.calls = new Map();
  }
  start(meta = {}) {
    if (this.started) {
      if (this.id === undefined && meta.id !== undefined) this.id = meta.id;
      if (!this.model && meta.model) this.model = meta.model;
      return [];
    }
    this.started = true;
    if (meta.id !== undefined) this.id = meta.id;
    if (meta.model) this.model = meta.model;
    const ev = { type: 'start', format: this.format };
    if (this.id !== undefined) ev.id = this.id;
    if (this.model) ev.model = this.model;
    return [ev];
  }
  textDelta(text) { if (!text) return []; this.text += text; return [{ type: 'text-delta', text }]; }
  reasoningDelta(text) { if (!text) return []; this.reasoning += text; return [{ type: 'reasoning-delta', text }]; }
  toolCallDelta(index, { id, name, argumentsDelta } = {}) {
    const out = [];
    let call = this.calls.get(index);
    if (!call) {
      call = { index, id: id ?? ('call_' + index), name: name ?? '', raw: '', ended: false };
      this.calls.set(index, call);
      out.push({ type: 'tool-call-start', index, id: call.id, name: call.name });
    } else {
      if (call.id.startsWith('call_') && id) call.id = id;
      if (!call.name && name) call.name = name;
    }
    if (typeof argumentsDelta === 'string' && argumentsDelta !== '') {
      call.raw += argumentsDelta;
      out.push({ type: 'tool-call-delta', index, argumentsDelta });
    }
    return out;
  }
  usage(report) {
    if (!report) return [];
    this.usageInfo = mergeUsage(this.usageInfo, report);
    return [{ type: 'usage', usage: { ...this.usageInfo } }];
  }
  finish(reason, raw) {
    this.finishReason = FINISH_REASONS.has(reason) ? reason : 'unknown';
    if (raw !== undefined) this.rawFinishReason = String(raw);
    return [];
  }
  response() {
    const calls = [...this.calls.values()].sort((a, b) => a.index - b.index).map((c) => {
      const a = parseArgsText(c.raw);
      const tc = { id: c.id, name: c.name, arguments: a.value };
      if (a.raw) tc.rawArguments = a.raw;
      return tc;
    });
    const res = {
      format: this.format, model: this.model,
      text: this.text, toolCalls: calls,
      finishReason: this.finishReason || (calls.length ? 'tool_calls' : 'stop'),
    };
    if (this.id !== undefined) res.id = this.id;
    if (this.reasoning) res.reasoning = this.reasoning;
    if (this.rawFinishReason !== undefined) res.rawFinishReason = this.rawFinishReason;
    if (this.usageInfo !== undefined) res.usage = { ...this.usageInfo };
    return res;
  }
  /** Flush terminal events (open tool calls then finish). Idempotent. */
  end(fallbackReason) {
    if (this._ended) return [];
    this._ended = true;
    const out = [];
    if (!this.started) out.push(...this.start());
    for (const call of [...this.calls.values()].sort((a, b) => a.index - b.index)) {
      if (call.ended) continue;
      call.ended = true;
      const a = parseArgsText(call.raw);
      const ev = { type: 'tool-call-end', index: call.index, id: call.id, name: call.name, arguments: a.value };
      if (a.raw) ev.rawArguments = a.raw;
      out.push(ev);
    }
    if (!this.finishReason) this.finishReason = FINISH_REASONS.has(fallbackReason) ? fallbackReason : (this.calls.size > 0 ? 'tool_calls' : 'stop');
    const fin = { type: 'finish', reason: this.finishReason };
    if (this.usageInfo !== undefined) fin.usage = { ...this.usageInfo };
    out.push(fin);
    return out;
  }
}

/**
 * Aggregate canonical stream events into a ChatResponse.
 * @param {AsyncIterable<object>|Iterable<object>} events
 */
/**
 * Extract the first JSON value (object or array) from a model answer.
 * Handles fenced code blocks, leading prose, trailing text and (by default)
 * repairs common LLM mistakes: trailing commas, // and block comments, curly quotes.
 * @returns {{ value: any, raw: string, text: string }}
 */
export function extractJson(input, { repair = true } = {}) {
  const text = typeof input === 'string' ? input : String((input && (input.text ?? input.content)) ?? '');
  const tryParse = (t) => { try { return { ok: true, value: JSON.parse(t) }; } catch { return { ok: false }; } };
  const candidates = [];
  const fence = /```(?:json|JSON)?[ \t]*\r?\n?([\s\S]*?)```/g; let m;
  while ((m = fence.exec(text))) if (m[1].trim()) candidates.push(m[1].trim());
  candidates.push(text.trim());
  for (const c of candidates) { const direct = tryParse(c); if (direct.ok) return { value: direct.value, raw: c, text }; }
  // scan for a balanced {..} or [..] starting at each opener
  for (const c of candidates) {
    for (let start = 0; start < c.length; start++) {
      const open = c[start]; if (open !== '{' && open !== '[') continue;
      const close = open === '{' ? '}' : ']';
      let depth = 0; let inStr = false; let esc = false;
      for (let i = start; i < c.length; i++) {
        const ch = c[i];
        if (inStr) { if (esc) esc = false; else if (ch === '\\') esc = true; else if (ch === '"') inStr = false; continue; }
        if (ch === '"') { inStr = true; continue; }
        if (ch === open) depth++;
        else if (ch === close) { depth--; if (depth === 0) { const slice = c.slice(start, i + 1); const p = tryParse(slice); if (p.ok) return { value: p.value, raw: slice, text }; break; } }
      }
    }
  }
  if (repair) {
    for (const c of candidates) {
      const fixed = c
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/(^|[^:])\/\/.*$/gm, '$1')
        .replace(/[\u201c\u201d]/g, '"')
        .replace(/[\u2018\u2019]/g, "'")
        .replace(/,\s*([}\]])/g, '$1');
      const p = tryParse(fixed); if (p.ok) return { value: p.value, raw: fixed, text };
    }
  }
  throw new ApiKitError('回答中没有可解析的 JSON：' + trunc(text, 120), { code: 'invalid_response' });
}

export async function collectStream(events) {
  let res = null; let finishReason; let usage; let sawFinish = false;
  const calls = new Map();
  for await (const ev of events) {
    if (!ev) continue;
    if (ev.type === 'start') {
      if (!res) res = { format: ev.format, model: ev.model || '', text: '', toolCalls: [] };
      if (res.id === undefined && ev.id !== undefined) res.id = ev.id;
      if (!res.model && ev.model) res.model = ev.model;
    } else if (ev.type === 'text-delta') { if (!res) res = { format: '', model: '', text: '', toolCalls: [] }; res.text += ev.text || ''; }
    else if (ev.type === 'reasoning-delta') { if (!res) res = { format: '', model: '', text: '', toolCalls: [] }; res.reasoning = (res.reasoning || '') + (ev.text || ''); }
    else if (ev.type === 'tool-call-start') { if (!res) res = { format: '', model: '', text: '', toolCalls: [] }; if (!calls.has(ev.index)) calls.set(ev.index, { index: ev.index, id: ev.id, name: ev.name, raw: '' }); }
    else if (ev.type === 'tool-call-delta') { if (!res) res = { format: '', model: '', text: '', toolCalls: [] }; let c = calls.get(ev.index); if (!c) { c = { index: ev.index, id: 'call_' + ev.index, name: '', raw: '' }; calls.set(ev.index, c); } c.raw += ev.argumentsDelta || ''; }
    else if (ev.type === 'tool-call-end') { if (!res) res = { format: '', model: '', text: '', toolCalls: [] }; let c = calls.get(ev.index); if (!c) { c = { index: ev.index, id: ev.id, name: ev.name, raw: ev.rawArguments || '' }; calls.set(ev.index, c); } }
    else if (ev.type === 'usage') usage = { ...(ev.usage || {}) };
    else if (ev.type === 'finish') { finishReason = ev.reason; if (ev.usage) usage = { ...ev.usage }; sawFinish = true; }
  }
  if (!res) throw new ApiKitError('流没有产出任何事件', { code: 'stream_error' });
  res.toolCalls = [...calls.values()].sort((a, b) => a.index - b.index).map((c) => {
    const a = parseArgsText(c.raw);
    const tc = { id: c.id, name: c.name, arguments: a.value };
    if (a.raw) tc.rawArguments = a.raw;
    return tc;
  });
  res.finishReason = finishReason || (res.toolCalls.length ? 'tool_calls' : 'stop');
  if (usage) res.usage = usage;
  if (!sawFinish) res.finishReason = res.finishReason || (res.toolCalls.length ? 'tool_calls' : 'stop');
  return res;
}

/* ————————————————————————— message / value helpers ————————————————————————— */

function isObj(v) { return v !== null && typeof v === 'object' && !Array.isArray(v); }
function num(v) { if (v === undefined || v === null || v === '') return undefined; const n = typeof v === 'number' ? v : Number(v); return Number.isFinite(n) ? n : undefined; }
function maskKey(k) { if (!k) return ''; const s = String(k); return s.length <= 8 ? '***' : s.slice(0, 3) + '…' + s.slice(-3); }

function partsOf(content) {
  if (Array.isArray(content)) return content;
  if (typeof content === 'string') return content ? [{ type: 'text', text: content }] : [];
  return [];
}

function contentToText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  let out = '';
  for (const p of content) {
    if (typeof p === 'string') { out += p; continue; }
    if (!p) continue;
    if (typeof p.text === 'string' && p.type !== 'image') out += p.text;
  }
  return out;
}

function imageUrlOf(p) {
  if (p.url) return p.url;
  if (p.data) return 'data:' + (p.mediaType || 'image/png') + ';base64,' + p.data;
  return undefined;
}

function parseArgsText(raw) {
  if (raw === undefined || raw === null) return { value: {} };
  if (typeof raw === 'object' && !Array.isArray(raw)) return { value: raw };
  const text = String(raw);
  if (text.trim() === '') return { value: {}, raw: text };
  try {
    const v = JSON.parse(text);
    if (v && typeof v === 'object' && !Array.isArray(v)) return { value: v, raw: text };
    return { value: {}, raw: text };
  } catch { return { value: {}, raw: text }; }
}

function mapFinish(raw, hasTools) {
  switch (String(raw)) {
    case 'stop': return 'stop';
    case 'end_turn': case 'stop_sequence': case 'pause_turn': return 'stop';
    case 'length': case 'max_tokens': case 'MAX_TOKENS': return 'length';
    case 'tool_calls': case 'function_call': case 'tool_use': return 'tool_calls';
    case 'content_filter': case 'refusal': case 'SAFETY': case 'RECITATION': case 'BLOCKLIST': case 'PROHIBITED_CONTENT': return 'content_filter';
    default: return hasTools ? 'tool_calls' : 'unknown';
  }
}

function systemText(system) {
  if (system === undefined || system === null) return '';
  return typeof system === 'string' ? system : contentToText(system);
}

function parseSSEJson(data, ev) {
  try { return JSON.parse(data); } catch (err) { throw new ApiKitError('流式响应块不是合法 JSON：' + trunc(data, 100), { code: 'stream_error', cause: err }); }
}

/* ————————————————————————— adapters ————————————————————————— */

function bearer(cfg, extra) {
  const h = { ...(cfg.headers || {}), ...(extra || {}) };
  if (cfg.apiKey) h.authorization = 'Bearer ' + cfg.apiKey;
  return h;
}

/* ---- openai-completions ---- */

function normalizeOpenAIModel(entry) {
  if (typeof entry === 'string') return { id: entry, name: entry };
  if (!entry || typeof entry !== 'object') return null;
  const id = entry.id ?? entry.model;
  if (typeof id !== 'string' || !id) return null;
  const m = { id, name: typeof entry.name === 'string' && entry.name ? entry.name : id };
  const cw = num(entry.context_length ?? entry.context_window ?? entry.max_context_tokens ?? entry.max_model_len ?? entry.top_provider?.context_length ?? entry.top_provider?.context_window ?? entry.contextLength ?? entry.max_input_tokens);
  if (cw !== undefined) m.contextWindow = cw;
  const caps = {};
  const mods = entry.architecture?.input_modalities || entry.input_modalities || entry.modalities?.input || entry.architecture?.modality;
  if (Array.isArray(mods) && mods.some((x) => /image/i.test(String(x)))) caps.vision = true;
  if (Array.isArray(entry.supported_parameters)) {
    if (entry.supported_parameters.some((x) => /^(tools|tool_choice)$/i.test(String(x)))) caps.tools = true;
    if (entry.supported_parameters.some((x) => /reason/i.test(String(x)))) caps.reasoning = true;
  }
  if (entry.capabilities && typeof entry.capabilities === 'object') {
    if (entry.capabilities.vision === true || entry.capabilities.image_input === true) caps.vision = true;
    if (entry.capabilities.tools === true || entry.capabilities.function_calling === true) caps.tools = true;
    if (entry.capabilities.reasoning === true) caps.reasoning = true;
  }
  if (Object.keys(caps).length) m.capabilities = caps;
  if (typeof entry.owned_by === 'string') m.ownedBy = entry.owned_by;
  return m;
}

async function openaiListModels(ctx) {
  const cfg = ctx.config;
  const models = []; const seen = new Set();
  let after;
  for (let page = 0; page < 20; page++) {
    const data = await ctx.requestJson({ url: ctx.url('/models', after ? { after_id: after } : undefined), headers: bearer(cfg) });
    const rows = Array.isArray(data) ? data : Array.isArray(data?.data) ? data.data : Array.isArray(data?.models) ? data.models : [];
    for (const row of rows) { const m = normalizeOpenAIModel(row); if (m && !seen.has(m.id)) { seen.add(m.id); models.push(m); } }
    const hasMore = !Array.isArray(data) && data?.has_more === true;
    const lastId = Array.isArray(data) ? undefined : data?.last_id;
    if (!hasMore || !lastId || lastId === after) break;
    after = lastId;
  }
  return models;
}

function toOpenAIMessages(messages, system) {
  const out = [];
  const sys = systemText(system);
  if (sys) out.push({ role: 'system', content: sys });
  for (const msg of messages) {
    const role = msg.role === 'developer' ? 'system' : (msg.role || 'user');
    if (role === 'system') out.push({ role: 'system', content: typeof msg.content === 'string' ? msg.content : contentToText(msg.content) });
    else if (role === 'user') {
      const parts = partsOf(msg.content);
      if (parts.some((p) => p && p.type === 'image')) {
        out.push({ role: 'user', content: parts.map((p) => (p.type === 'image' ? { type: 'image_url', image_url: { url: imageUrlOf(p) || '' } } : { type: 'text', text: p.text || '' })) });
      } else out.push({ role: 'user', content: typeof msg.content === 'string' ? msg.content : contentToText(msg.content) });
    } else if (role === 'assistant') {
      const m = { role: 'assistant', content: contentToText(msg.content) || null };
      if (Array.isArray(msg.toolCalls) && msg.toolCalls.length) {
        m.tool_calls = msg.toolCalls.map((tc) => ({ id: tc.id, type: 'function', function: { name: tc.name, arguments: typeof tc.arguments === 'string' ? tc.arguments : JSON.stringify(tc.arguments ?? {}) } }));
      }
      out.push(m);
    } else if (role === 'tool') {
      const content = typeof msg.content === 'string' ? msg.content : (contentToText(msg.content) || JSON.stringify(msg.content ?? ''));
      out.push({ role: 'tool', tool_call_id: msg.toolCallId ?? '', content });
    }
  }
  return out;
}

function openaiTools(tools) {
  return tools.map((t) => ({ type: 'function', function: { name: t.name, ...(t.description !== undefined ? { description: t.description } : {}), parameters: t.parameters ?? { type: 'object', properties: {} }, ...(t.strict !== undefined ? { strict: t.strict } : {}) } }));
}

function openaiToolChoice(tc) {
  return typeof tc === 'string' ? tc : { type: 'function', function: { name: tc.name } };
}

function openaiResponseFormat(rf) {
  if (!rf || rf.type === 'text') return undefined;
  if (rf.type === 'json_object') return { type: 'json_object' };
  if (rf.type === 'json_schema') return { type: 'json_schema', json_schema: { name: rf.name || 'response', schema: rf.schema ?? {}, ...(rf.strict !== undefined ? { strict: rf.strict } : {}) } };
  throw new ApiKitError('不支持的 responseFormat.type：' + rf.type, { code: 'unsupported_feature' });
}

function buildOpenAIBody(cfg, messages, o, stream) {
  const body = { model: o.model, messages: toOpenAIMessages(messages, o.system), stream: !!stream };
  if (o.maxTokens !== undefined) body.max_tokens = o.maxTokens;
  if (o.temperature !== undefined) body.temperature = o.temperature;
  if (o.topP !== undefined) body.top_p = o.topP;
  if (o.stop !== undefined) body.stop = o.stop;
  if (Array.isArray(o.tools) && o.tools.length) body.tools = openaiTools(o.tools);
  if (o.toolChoice !== undefined) body.tool_choice = openaiToolChoice(o.toolChoice);
  const rf = openaiResponseFormat(o.responseFormat); if (rf) body.response_format = rf;
  if (o.reasoning?.effort) body.reasoning_effort = o.reasoning.effort;
  if (stream) body.stream_options = { include_usage: true };
  if (cfg.extraBody && typeof cfg.extraBody === 'object') Object.assign(body, cfg.extraBody);
  if (o.extraBody && typeof o.extraBody === 'object') Object.assign(body, o.extraBody);
  return body;
}

function normalizeOpenAIResponse(data, model) {
  if (!data || typeof data !== 'object') throw new ApiKitError('上游返回空响应', { code: 'invalid_response' });
  if (data.error) throw classifyPayload(data);
  const choice = Array.isArray(data.choices) ? data.choices[0] : undefined;
  const msg = choice?.message || choice?.delta || {};
  const text = typeof msg.content === 'string' ? msg.content : contentToText(msg.content);
  let reasoning = '';
  if (typeof msg.reasoning_content === 'string') reasoning = msg.reasoning_content;
  else if (typeof msg.reasoning === 'string') reasoning = msg.reasoning;
  const rawCalls = Array.isArray(msg.tool_calls) ? msg.tool_calls : (msg.function_call ? [{ id: 'call_0', function: msg.function_call }] : []);
  const toolCalls = rawCalls.map((tc, i) => {
    const fn = tc.function || tc;
    const a = parseArgsText(fn.arguments);
    const out = { id: tc.id || ('call_' + i), name: fn.name || '', arguments: a.value };
    if (a.raw) out.rawArguments = a.raw;
    return out;
  });
  const rawFinish = choice?.finish_reason ?? undefined;
  const res = { format: 'openai-completions', model: data.model || model, text, toolCalls, finishReason: rawFinish !== undefined && rawFinish !== null ? mapFinish(rawFinish, toolCalls.length > 0) : (toolCalls.length ? 'tool_calls' : 'stop') };
  if (data.id !== undefined) res.id = data.id;
  if (reasoning) res.reasoning = reasoning;
  if (rawFinish !== undefined && rawFinish !== null) res.rawFinishReason = String(rawFinish);
  const usage = usageOpenAI(data.usage); if (usage) res.usage = usage;
  return res;
}

const openaiCompletionsAdapter = {
  async listModels(ctx) { return openaiListModels(ctx); },
  async chat(ctx, messages, o) {
    const body = buildOpenAIBody(ctx.config, messages, o, false);
    const data = await ctx.requestJson({ url: ctx.url('/chat/completions'), headers: bearer(ctx.config), body });
    return normalizeOpenAIResponse(data, o.model);
  },
  async *stream(ctx, messages, o) {
    const body = buildOpenAIBody(ctx.config, messages, o, true);
    let response;
    try { response = await ctx.requestStream({ url: ctx.url('/chat/completions'), headers: bearer(ctx.config, { accept: 'text/event-stream' }), body }); }
    catch (err) { throw mapStreamError(err, ctx.signal); }
    const s = new StreamSession('openai-completions', o.model);
    let pendingUsage; let sawFinish = false;
    let streamError;
    try {
    for await (const ev of iterateSSE(response.body)) {
      if (ev.data === '[DONE]') break;
      const chunk = parseSSEJson(ev.data, ev);
      if (chunk?.error) throw classifyPayload(chunk);
      if (chunk.id !== undefined || chunk.model !== undefined) yield* s.start({ id: chunk.id, model: chunk.model });
      const usage = usageOpenAI(chunk.usage); if (usage) pendingUsage = mergeUsage(pendingUsage, usage);
      const choice = Array.isArray(chunk.choices) ? chunk.choices[0] : undefined;
      if (!choice) continue;
      const d = choice.delta || choice.message || {};
      if (typeof d.reasoning_content === 'string' && d.reasoning_content) yield* s.reasoningDelta(d.reasoning_content);
      else if (typeof d.reasoning === 'string' && d.reasoning) yield* s.reasoningDelta(d.reasoning);
      if (typeof d.content === 'string' && d.content) yield* s.textDelta(d.content);
      else if (Array.isArray(d.content)) for (const p of d.content) if (p && typeof p.text === 'string' && p.text) yield* s.textDelta(p.text);
      if (Array.isArray(d.tool_calls)) for (const tc of d.tool_calls) {
        const fn = tc.function || {};
        const argDelta = typeof fn.arguments === 'string' ? fn.arguments : (fn.arguments && typeof fn.arguments === 'object' ? JSON.stringify(fn.arguments) : undefined);
        yield* s.toolCallDelta(typeof tc.index === 'number' ? tc.index : 0, { id: tc.id, name: fn.name, argumentsDelta: argDelta });
      }
      if (choice.finish_reason) {
        sawFinish = true;
        if (pendingUsage) { yield* s.usage(pendingUsage); pendingUsage = undefined; }
        yield* s.finish(mapFinish(choice.finish_reason, s.calls.size > 0), String(choice.finish_reason));
      }
    }
    } catch (err) { streamError = mapStreamError(err, ctx.signal); }
    if (streamError) throw streamError;
    if (pendingUsage) yield* s.usage(pendingUsage);
    if (!sawFinish) s.finishReason = undefined;
    yield* s.end();
  },
};

/* ---- openai-responses ---- */

function buildResponsesBody(cfg, messages, o, stream) {
  const input = []; const instructions = [];
  const sys = systemText(o.system); if (sys) instructions.push(sys);
  for (const msg of messages) {
    const role = msg.role === 'developer' ? 'system' : (msg.role || 'user');
    if (role === 'system') { const t = contentToText(msg.content); if (t) instructions.push(t); continue; }
    if (role === 'user') {
      const content = [];
      if (Array.isArray(msg.content)) for (const p of msg.content) {
        if (!p) continue;
        if (p.type === 'image') content.push({ type: 'input_image', image_url: imageUrlOf(p) || '' });
        else if (typeof p.text === 'string') content.push({ type: 'input_text', text: p.text });
      } else content.push({ type: 'input_text', text: typeof msg.content === 'string' ? msg.content : '' });
      input.push({ role: 'user', content }); continue;
    }
    if (role === 'assistant') {
      const t = contentToText(msg.content);
      if (t) input.push({ role: 'assistant', content: [{ type: 'output_text', text: t }] });
      if (Array.isArray(msg.toolCalls)) for (const tc of msg.toolCalls) input.push({ type: 'function_call', call_id: tc.id, name: tc.name, arguments: typeof tc.arguments === 'string' ? tc.arguments : JSON.stringify(tc.arguments ?? {}) });
      continue;
    }
    if (role === 'tool') input.push({ type: 'function_call_output', call_id: msg.toolCallId ?? '', output: typeof msg.content === 'string' ? msg.content : (contentToText(msg.content) || JSON.stringify(msg.content ?? '')) });
  }
  const body = { model: o.model, input, stream: !!stream };
  if (instructions.length) body.instructions = instructions.join('\n\n');
  if (o.maxTokens !== undefined) body.max_output_tokens = o.maxTokens;
  if (o.temperature !== undefined) body.temperature = o.temperature;
  if (o.topP !== undefined) body.top_p = o.topP;
  if (Array.isArray(o.tools) && o.tools.length) body.tools = o.tools.map((t) => ({ type: 'function', name: t.name, ...(t.description !== undefined ? { description: t.description } : {}), parameters: t.parameters ?? { type: 'object', properties: {} }, ...(t.strict !== undefined ? { strict: t.strict } : {}) }));
  if (o.toolChoice !== undefined) body.tool_choice = typeof o.toolChoice === 'string' ? o.toolChoice : { type: 'function', name: o.toolChoice.name };
  if (o.reasoning && (o.reasoning.effort !== undefined || o.reasoning.summary !== undefined)) {
    body.reasoning = {};
    if (o.reasoning.effort !== undefined) body.reasoning.effort = o.reasoning.effort;
    if (o.reasoning.summary !== undefined) body.reasoning.summary = o.reasoning.summary;
  }
  const rf = o.responseFormat;
  if (rf && rf.type === 'json_object') body.text = { format: { type: 'json_object' } };
  else if (rf && rf.type === 'json_schema') body.text = { format: { type: 'json_schema', name: rf.name || 'response', schema: rf.schema ?? {}, ...(rf.strict !== undefined ? { strict: rf.strict } : {}) } };
  else if (rf && rf.type !== undefined && rf.type !== 'text') throw new ApiKitError('不支持的 responseFormat.type：' + rf.type, { code: 'unsupported_feature' });
  if (o.extraBody && typeof o.extraBody === 'object') Object.assign(body, o.extraBody);
  return body;
}

function normalizeResponsesResponse(data, model) {
  if (!data || typeof data !== 'object') throw new ApiKitError('上游返回空响应', { code: 'invalid_response' });
  if (data.error) throw classifyPayload(data);
  if (data.status === 'failed') throw classifyPayload(data.error ? data : { error: { message: 'response failed', code: data.incomplete_details?.reason || 'server_error' } });
  let text = ''; let reasoning = ''; const toolCalls = [];
  for (const item of Array.isArray(data.output) ? data.output : []) {
    if (!item || typeof item !== 'object') continue;
    if (item.type === 'message') for (const part of item.content || []) { if (part && (part.type === 'output_text' || part.type === 'text') && typeof part.text === 'string') text += part.text; }
    else if (item.type === 'reasoning') {
      for (const s of item.summary || []) if (s && typeof s.text === 'string') reasoning += s.text;
      for (const c of item.content || []) if (c && typeof c.text === 'string') reasoning += c.text;
    } else if (item.type === 'function_call') {
      const a = parseArgsText(item.arguments);
      const out = { id: item.call_id || item.id || ('call_' + toolCalls.length), name: item.name || '', arguments: a.value };
      if (a.raw) out.rawArguments = a.raw;
      toolCalls.push(out);
    }
  }
  if (typeof data.output_text === 'string' && text === '') text = data.output_text;
  let finishReason;
  let rawReason;
  if (data.status === 'incomplete') {
    rawReason = data.incomplete_details?.reason;
    finishReason = toolCalls.length && rawReason !== 'content_filter' ? 'tool_calls' : (rawReason === 'content_filter' ? 'content_filter' : (rawReason === 'max_output_tokens' || rawReason === 'length' ? 'length' : 'unknown'));
  } else finishReason = toolCalls.length ? 'tool_calls' : 'stop';
  const res = { format: 'openai-responses', model: data.model || model, text, toolCalls, finishReason };
  if (data.id !== undefined) res.id = data.id;
  if (reasoning) res.reasoning = reasoning;
  if (rawReason !== undefined) res.rawFinishReason = String(rawReason);
  const usage = usageOpenAI(data.usage); if (usage) res.usage = usage;
  return res;
}

const openaiResponsesAdapter = {
  async listModels(ctx) { return openaiListModels(ctx); },
  async chat(ctx, messages, o) {
    const body = buildResponsesBody(ctx.config, messages, o, false);
    const data = await ctx.requestJson({ url: ctx.url('/responses'), headers: bearer(ctx.config), body });
    return normalizeResponsesResponse(data, o.model);
  },
  async *stream(ctx, messages, o) {
    const body = buildResponsesBody(ctx.config, messages, o, true);
    const response = await ctx.requestStream({ url: ctx.url('/responses'), headers: bearer(ctx.config, { accept: 'text/event-stream' }), body });
    const s = new StreamSession('openai-responses', o.model);
    const indexByItem = new Map(); const argSeen = new Set(); let nextIndex = 0; let completed = false;
    for await (const ev of iterateSSE(response.body)) {
      if (ev.data === '[DONE]') break;
      const payload = parseSSEJson(ev.data, ev);
      const type = ev.event || payload.type;
      if (type === 'response.created' || type === 'response.in_progress') yield* s.start({ id: payload.response?.id, model: payload.response?.model });
      else if (type === 'response.output_text.delta' || type === 'response.refusal.delta') { if (typeof payload.delta === 'string') yield* s.textDelta(payload.delta); }
      else if (type === 'response.reasoning_summary_text.delta' || type === 'response.reasoning_text.delta') { if (typeof payload.delta === 'string') yield* s.reasoningDelta(payload.delta); }
      else if (type === 'response.output_item.added' && payload.item?.type === 'function_call') {
        const idx = nextIndex++; indexByItem.set(payload.item.id, idx);
        yield* s.toolCallDelta(idx, { id: payload.item.call_id || payload.item.id, name: payload.item.name });
        if (typeof payload.item.arguments === 'string' && payload.item.arguments !== '') { argSeen.add(payload.item.id); yield* s.toolCallDelta(idx, { argumentsDelta: payload.item.arguments }); }
      } else if (type === 'response.function_call_arguments.delta') {
        const idx = indexByItem.get(payload.item_id);
        if (idx !== undefined && typeof payload.delta === 'string' && payload.delta !== '') { argSeen.add(payload.item_id); yield* s.toolCallDelta(idx, { argumentsDelta: payload.delta }); }
      } else if (type === 'response.output_item.done' && payload.item?.type === 'function_call') {
        const idx = indexByItem.get(payload.item.id);
        if (idx !== undefined && !argSeen.has(payload.item.id) && typeof payload.item.arguments === 'string' && payload.item.arguments !== '') { argSeen.add(payload.item.id); yield* s.toolCallDelta(idx, { argumentsDelta: payload.item.arguments }); }
      } else if (type === 'response.completed' || type === 'response.incomplete') {
        const resp = payload.response || {};
        const usage = usageOpenAI(resp.usage); if (usage) yield* s.usage(usage);
        if (type === 'response.incomplete') {
          const rawReason = resp.incomplete_details?.reason;
          const reason = rawReason === 'content_filter' ? 'content_filter' : (rawReason === 'max_output_tokens' ? 'length' : 'unknown');
          yield* s.finish(reason, rawReason ?? 'incomplete');
        } else yield* s.finish(s.calls.size > 0 ? 'tool_calls' : 'stop');
        completed = true;
      } else if (type === 'response.failed') throw classifyPayload(payload.response || payload);
      else if (type === 'error') throw classifyPayload(payload);
    }
    if (!completed) s.finishReason = undefined;
    yield* s.end();
  },
};

/* ---- anthropic-messages ---- */

function anthropicHeaders(cfg, extra) {
  const h = { 'anthropic-version': '2023-06-01', ...(cfg.headers || {}), ...(extra || {}) };
  if (cfg.apiKey) h['x-api-key'] = cfg.apiKey;
  return h;
}

function anthropicPush(out, role, content) {
  const last = out[out.length - 1];
  if (last && last.role === role) {
    const prev = typeof last.content === 'string' ? [{ type: 'text', text: last.content }] : last.content;
    const next = typeof content === 'string' ? [{ type: 'text', text: content }] : content;
    last.content = [...prev, ...next];
  } else out.push({ role, content });
}

function anthropicMessages(messages, system) {
  let sysText = systemText(system);
  const out = [];
  for (const msg of messages) {
    const role = msg.role === 'developer' ? 'system' : (msg.role || 'user');
    if (role === 'system') { const t = contentToText(msg.content); if (t) sysText += (sysText ? '\n\n' : '') + t; }
    else if (role === 'user') {
      const parts = partsOf(msg.content);
      if (!parts.some((p) => p && p.type === 'image')) anthropicPush(out, 'user', typeof msg.content === 'string' ? msg.content : contentToText(msg.content));
      else {
        const blocks = [];
        for (const p of parts) {
          if (p.type === 'image') {
            if (p.data) blocks.push({ type: 'image', source: { type: 'base64', media_type: p.mediaType || 'image/png', data: p.data } });
            else if (p.url) blocks.push({ type: 'image', source: { type: 'url', url: p.url } });
          } else if (typeof p.text === 'string') blocks.push({ type: 'text', text: p.text });
        }
        anthropicPush(out, 'user', blocks);
      }
    } else if (role === 'assistant') {
      const text = contentToText(msg.content);
      if (Array.isArray(msg.toolCalls) && msg.toolCalls.length) {
        const blocks = [];
        if (text) blocks.push({ type: 'text', text });
        for (const tc of msg.toolCalls) blocks.push({ type: 'tool_use', id: tc.id, name: tc.name, input: parseArgsText(tc.arguments).value });
        anthropicPush(out, 'assistant', blocks);
      } else anthropicPush(out, 'assistant', text);
    } else if (role === 'tool') {
      const raw = msg.content; let content;
      if (typeof raw === 'string') content = raw;
      else if (Array.isArray(raw)) content = raw.map((p) => (p.type === 'text' ? { type: 'text', text: p.text || '' } : p)).filter((p) => p && p.type === 'text');
      else content = raw === undefined || raw === null ? '' : JSON.stringify(raw);
      anthropicPush(out, 'user', [{ type: 'tool_result', tool_use_id: msg.toolCallId ?? '', content }]);
    }
  }
  return { system: sysText, messages: out };
}

const ANTHROPIC_THINKING = { minimal: 1024, low: 2048, medium: 4096, high: 8192, xhigh: 16384, max: 32768 };
const GEMINI_THINKING = { none: 0, minimal: 512, low: 1024, medium: 4096, high: 8192, xhigh: 16384 };

function buildAnthropicBody(cfg, messages, o, stream) {
  const { system, messages: msgs } = anthropicMessages(messages, o.system);
  const r = o.reasoning;
  const effort = r?.effort;
  let thinking;
  if (effort !== 'none') {
    const budget = r?.budgetTokens !== undefined ? r.budgetTokens : (effort !== undefined ? ANTHROPIC_THINKING[effort] : undefined);
    if (budget !== undefined && budget >= 1024) thinking = { type: 'enabled', budget_tokens: budget };
  }
  let maxTokens = o.maxTokens ?? 4096;
  if (thinking) maxTokens = Math.max(maxTokens, thinking.budget_tokens + 1024);
  const body = { model: o.model, max_tokens: maxTokens, messages: msgs, stream: !!stream };
  if (system) body.system = system;
  if (o.temperature !== undefined && !thinking) body.temperature = o.temperature;
  if (o.topP !== undefined && !thinking) body.top_p = o.topP;
  if (o.stop !== undefined) body.stop_sequences = Array.isArray(o.stop) ? o.stop : [o.stop];
  if (thinking) body.thinking = thinking;
  if (Array.isArray(o.tools) && o.tools.length) body.tools = o.tools.map((t) => ({ name: t.name, ...(t.description !== undefined ? { description: t.description } : {}), input_schema: t.parameters ?? { type: 'object', properties: {} } }));
  if (o.toolChoice !== undefined) {
    const tc = o.toolChoice;
    if (tc === 'auto') body.tool_choice = { type: 'auto' };
    else if (tc === 'none') body.tool_choice = { type: 'none' };
    else if (tc === 'required') body.tool_choice = { type: 'any' };
    else if (tc && tc.name) body.tool_choice = { type: 'tool', name: tc.name };
    else throw new ApiKitError('不支持的 toolChoice：' + String(tc), { code: 'unsupported_feature' });
  }
  const rf = o.responseFormat;
  if (rf && rf.type && rf.type !== 'text') throw new ApiKitError('anthropic-messages 不支持 responseFormat.type="' + rf.type + '"', { code: 'unsupported_feature' });
  if (cfg.extraBody && typeof cfg.extraBody === 'object') Object.assign(body, cfg.extraBody);
  if (o.extraBody && typeof o.extraBody === 'object') Object.assign(body, o.extraBody);
  return body;
}

function normalizeAnthropicResponse(data, model) {
  if (!data || typeof data !== 'object') throw new ApiKitError('上游返回空响应', { code: 'invalid_response' });
  if (data.error) throw classifyPayload(data);
  if (data.type === 'error') throw classifyPayload(data);
  let text = ''; let reasoning = ''; const toolCalls = [];
  for (const block of Array.isArray(data.content) ? data.content : []) {
    if (!block) continue;
    if (block.type === 'text' && typeof block.text === 'string') text += block.text;
    else if (block.type === 'thinking' && typeof block.thinking === 'string') reasoning += block.thinking;
    else if (block.type === 'tool_use') {
      const input = block.input && typeof block.input === 'object' ? block.input : {};
      toolCalls.push({ id: block.id || ('call_' + toolCalls.length), name: block.name || '', arguments: input, ...(Object.keys(input).length ? { rawArguments: JSON.stringify(input) } : {}) });
    }
  }
  const rawFinish = data.stop_reason ?? undefined;
  const res = { format: 'anthropic-messages', model: data.model || model, text, toolCalls, finishReason: rawFinish ? mapFinish(rawFinish, toolCalls.length > 0) : (toolCalls.length ? 'tool_calls' : 'stop') };
  if (data.id !== undefined) res.id = data.id;
  if (reasoning) res.reasoning = reasoning;
  if (rawFinish !== undefined) res.rawFinishReason = String(rawFinish);
  const u = data.usage;
  if (u && typeof u === 'object') {
    const input = (num(u.input_tokens) ?? 0) + (num(u.cache_creation_input_tokens) ?? 0) + (num(u.cache_read_input_tokens) ?? 0);
    const output = num(u.output_tokens) ?? 0;
    const usage = { inputTokens: input, outputTokens: output, totalTokens: input + output };
    if (num(u.cache_read_input_tokens) !== undefined) usage.cachedInputTokens = num(u.cache_read_input_tokens);
    if (num(u.cache_creation_input_tokens) !== undefined) usage.cacheWriteInputTokens = num(u.cache_creation_input_tokens);
    res.usage = usage;
  }
  return res;
}

const anthropicMessagesAdapter = {
  async listModels(ctx) {
    const cfg = ctx.config; const models = []; const seen = new Set(); let after;
    for (let page = 0; page < 20; page++) {
      const data = await ctx.requestJson({ url: ctx.url('/models', { limit: 1000, after_id: after }), headers: anthropicHeaders(cfg) });
      for (const row of Array.isArray(data?.data) ? data.data : []) {
        if (!row || typeof row.id !== 'string' || seen.has(row.id)) continue;
        seen.add(row.id);
        models.push({ id: row.id, name: row.display_name || row.id, ...(row.created_at !== undefined ? { createdAt: row.created_at } : {}) });
      }
      const lastId = data?.last_id;
      if (data?.has_more !== true || !lastId || lastId === after) break;
      after = lastId;
    }
    return models;
  },
  async chat(ctx, messages, o) {
    const body = buildAnthropicBody(ctx.config, messages, o, false);
    const data = await ctx.requestJson({ url: ctx.url('/messages'), headers: anthropicHeaders(ctx.config), body });
    return normalizeAnthropicResponse(data, o.model);
  },
  async *stream(ctx, messages, o) {
    const body = buildAnthropicBody(ctx.config, messages, o, true);
    const response = await ctx.requestStream({ url: ctx.url('/messages'), headers: anthropicHeaders(ctx.config, { accept: 'text/event-stream' }), body });
    const s = new StreamSession('anthropic-messages', o.model);
    const kinds = new Map(); let finalReason;
    for await (const ev of iterateSSE(response.body)) {
      if (ev.data === '[DONE]') break;
      const payload = parseSSEJson(ev.data, ev);
      const type = payload.type || ev.event;
      if (type === 'message_start') {
        const m = payload.message || {};
        yield* s.start({ id: m.id, model: m.model });
        const u = m.usage;
        if (u && typeof u === 'object') {
          const usage = { inputTokens: (num(u.input_tokens) ?? 0) + (num(u.cache_read_input_tokens) ?? 0) + (num(u.cache_creation_input_tokens) ?? 0), outputTokens: num(u.output_tokens) ?? 0 };
          if (num(u.cache_read_input_tokens) !== undefined) usage.cachedInputTokens = num(u.cache_read_input_tokens);
          if (num(u.cache_creation_input_tokens) !== undefined) usage.cacheWriteInputTokens = num(u.cache_creation_input_tokens);
          usage.totalTokens = usage.inputTokens + usage.outputTokens;
          yield* s.usage(usage);
        }
      } else if (type === 'content_block_start') {
        const idx = payload.index ?? 0; const block = payload.content_block || {};
        kinds.set(idx, block.type);
        if (block.type === 'tool_use') {
          const initial = block.input && typeof block.input === 'object' && Object.keys(block.input).length ? JSON.stringify(block.input) : '';
          yield* s.toolCallDelta(idx, { id: block.id, name: block.name, argumentsDelta: initial });
        } else if (block.type === 'text' && typeof block.text === 'string' && block.text) yield* s.textDelta(block.text);
        else if (block.type === 'thinking' && typeof block.thinking === 'string' && block.thinking) yield* s.reasoningDelta(block.thinking);
      } else if (type === 'content_block_delta') {
        const d = payload.delta || {};
        if (d.type === 'text_delta' && typeof d.text === 'string') yield* s.textDelta(d.text);
        else if (d.type === 'thinking_delta' && typeof d.thinking === 'string') yield* s.reasoningDelta(d.thinking);
        else if (d.type === 'input_json_delta' && typeof d.partial_json === 'string' && d.partial_json !== '') yield* s.toolCallDelta(payload.index ?? 0, { argumentsDelta: d.partial_json });
      } else if (type === 'message_delta') {
        const d = payload.delta || {};
        if (d.stop_reason !== undefined && d.stop_reason !== null) { finalReason = d.stop_reason; yield* s.finish(mapFinish(d.stop_reason, s.calls.size > 0), String(d.stop_reason)); }
        const u = payload.usage;
        if (u && typeof u === 'object' && u.output_tokens !== undefined) {
          const usage = { outputTokens: num(u.output_tokens) ?? 0 };
          if (u.input_tokens !== undefined) usage.inputTokens = (num(u.input_tokens) ?? 0) + (num(u.cache_read_input_tokens) ?? 0) + (num(u.cache_creation_input_tokens) ?? 0);
          yield* s.usage(usage);
        }
      } else if (type === 'message_stop') break;
      else if (type === 'error') throw classifyPayload(payload);
    }
    if (!finalReason) s.finishReason = undefined;
    yield* s.end();
  },
};

/* ---- google-gemini ---- */

const SCHEMA_DROP = new Set(['$schema', '$id', '$ref', '$defs', 'definitions', 'additionalProperties', 'default', 'examples', 'title', 'patternProperties', 'unevaluatedProperties', 'const', 'exclusiveMinimum', 'exclusiveMaximum', '$comment']);

/** Strip JSON-Schema keywords Gemini rejects (recursively). */
function sanitizeSchema(schema) {
  const seen = new WeakSet();
  const walk = (node) => {
    if (Array.isArray(node)) return node.map(walk);
    if (node === null || typeof node !== 'object') return node;
    if (seen.has(node)) return {};
    seen.add(node);
    const out = {};
    for (const [k, v] of Object.entries(node)) if (!SCHEMA_DROP.has(k)) out[k] = walk(v);
    return out;
  };
  return walk(schema || {});
}

function geminiHeaders(cfg, extra) {
  const h = { ...(cfg.headers || {}), ...(extra || {}) };
  if (cfg.apiKey) h['x-goog-api-key'] = cfg.apiKey;
  return h;
}

function geminiModelSegment(model) { return encodeURIComponent(String(model).replace(/^models\//, '')).replace(/%2F/gi, '/'); }

function geminiUsage(u) {
  if (!u || typeof u !== 'object') return undefined;
  const input = num(u.promptTokenCount); const cands = num(u.candidatesTokenCount); const thoughts = num(u.thoughtsTokenCount); const total = num(u.totalTokenCount);
  const out = numbersOut({ inputTokens: input, outputTokens: cands !== undefined || thoughts !== undefined ? (cands ?? 0) + (thoughts ?? 0) : undefined, totalTokens: total, cachedInputTokens: num(u.cachedContentTokenCount), reasoningTokens: thoughts });
  if (Object.keys(out).length === 0) return undefined;
  if (out.totalTokens === undefined) out.totalTokens = (out.inputTokens ?? 0) + (out.outputTokens ?? 0);
  return out;
}

function geminiContents(messages, system) {
  let sys = systemText(system);
  const contents = []; const toolNames = new Map();
  const push = (role, parts) => {
    if (!parts.length) return;
    const last = contents[contents.length - 1];
    if (last && last.role === role) last.parts.push(...parts); else contents.push({ role, parts });
  };
  for (const msg of messages) {
    const role = msg.role === 'developer' ? 'system' : (msg.role || 'user');
    if (role === 'system') { const t = contentToText(msg.content); if (t) sys += (sys ? '\n\n' : '') + t; continue; }
    if (role === 'user') {
      const parts = [];
      if (Array.isArray(msg.content)) for (const p of msg.content) {
        if (!p) continue;
        if (p.type === 'image') { if (p.data) parts.push({ inlineData: { mimeType: p.mediaType || 'image/png', data: p.data } }); else if (p.url) parts.push({ fileData: { mimeType: p.mediaType || 'image/png', fileUri: p.url } }); }
        else if (typeof p.text === 'string') parts.push({ text: p.text });
      } else parts.push({ text: typeof msg.content === 'string' ? msg.content : '' });
      push('user', parts.length ? parts : [{ text: '' }]);
    } else if (role === 'assistant') {
      const parts = []; const text = contentToText(msg.content); if (text) parts.push({ text });
      if (Array.isArray(msg.toolCalls)) for (const tc of msg.toolCalls) {
        toolNames.set(tc.id, tc.name);
        const args = parseArgsText(tc.arguments).value;
        parts.push({ functionCall: { name: tc.name, args } });
      }
      if (!parts.length) parts.push({ text: '' });
      push('model', parts);
    } else if (role === 'tool') {
      const raw = msg.content; let response;
      if (raw && typeof raw === 'object' && !Array.isArray(raw)) response = raw;
      else { const t = typeof raw === 'string' ? raw : contentToText(raw); let parsed; try { parsed = t.trim().startsWith('{') ? JSON.parse(t) : undefined; } catch { parsed = undefined; } response = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : { content: t }; }
      const name = (msg.toolCallId && toolNames.get(msg.toolCallId)) || msg.name || 'tool';
      push('user', [{ functionResponse: { name, response } }]);
    }
  }
  return { system: sys, contents };
}

function buildGeminiBody(cfg, messages, o) {
  const { system, contents } = geminiContents(messages, o.system);
  const body = { contents };
  if (system) body.systemInstruction = { parts: [{ text: system }] };
  if (Array.isArray(o.tools) && o.tools.length) body.tools = [{ functionDeclarations: o.tools.map((t) => ({ name: t.name, ...(t.description !== undefined ? { description: t.description } : {}), parameters: sanitizeSchema(t.parameters ?? { type: 'object', properties: {} }) })) }];
  if (o.toolChoice !== undefined) {
    let mode; let allowed;
    if (typeof o.toolChoice === 'string') { mode = o.toolChoice === 'auto' ? 'AUTO' : o.toolChoice === 'none' ? 'NONE' : o.toolChoice === 'required' ? 'ANY' : undefined; if (!mode) throw new ApiKitError('不支持的 toolChoice：' + o.toolChoice, { code: 'unsupported_feature' }); }
    else if (o.toolChoice && o.toolChoice.name) { mode = 'ANY'; allowed = [o.toolChoice.name]; }
    if (mode) body.toolConfig = { functionCallingConfig: { mode, ...(allowed ? { allowedFunctionNames: allowed } : {}) } };
  }
  const gc = {};
  if (o.temperature !== undefined) gc.temperature = o.temperature;
  if (o.topP !== undefined) gc.topP = o.topP;
  if (o.maxTokens !== undefined) gc.maxOutputTokens = o.maxTokens;
  if (o.stop !== undefined) gc.stopSequences = Array.isArray(o.stop) ? o.stop : [o.stop];
  const rf = o.responseFormat;
  if (rf && rf.type === 'json_object') gc.responseMimeType = 'application/json';
  else if (rf && rf.type === 'json_schema') { gc.responseMimeType = 'application/json'; gc.responseSchema = sanitizeSchema(rf.schema ?? {}); }
  else if (rf && rf.type !== undefined && rf.type !== 'text') throw new ApiKitError('不支持的 responseFormat.type：' + rf.type, { code: 'unsupported_feature' });
  const effort = o.reasoning?.effort;
  if (o.reasoning || effort) {
    const b = o.reasoning?.budgetTokens !== undefined ? o.reasoning.budgetTokens : GEMINI_THINKING[effort];
    if (b !== undefined) gc.thinkingConfig = { thinkingBudget: b };
  }
  if (Object.keys(gc).length) body.generationConfig = gc;
  if (cfg.extraBody && typeof cfg.extraBody === 'object') Object.assign(body, cfg.extraBody);
  if (o.extraBody && typeof o.extraBody === 'object') Object.assign(body, o.extraBody);
  return body;
}

function geminiFinish(raw, hasTools) {
  switch (String(raw)) {
    case 'STOP': return hasTools ? 'tool_calls' : 'stop';
    case 'MAX_TOKENS': return 'length';
    case 'SAFETY': case 'RECITATION': case 'BLOCKLIST': case 'PROHIBITED_CONTENT': case 'SPII': case 'IMAGE_SAFETY': case 'IMAGE_PROHIBITED_CONTENT': return 'content_filter';
    case 'MALFORMED_FUNCTION_CALL': return 'error';
    default: return hasTools ? 'tool_calls' : 'unknown';
  }
}

function normalizeGeminiResponse(data, model) {
  if (!data || typeof data !== 'object') throw new ApiKitError('上游返回空响应', { code: 'invalid_response' });
  if (data.error) throw classifyPayload(data);
  const cand = Array.isArray(data.candidates) ? data.candidates[0] : undefined;
  let text = ''; let reasoning = ''; const toolCalls = [];
  for (const part of cand?.content?.parts || []) {
    if (!part) continue;
    if (part.functionCall) {
      const fc = part.functionCall; const args = fc.args && typeof fc.args === 'object' ? fc.args : {};
      toolCalls.push({ id: fc.id || ('gemini_call_' + toolCalls.length), name: fc.name || '', arguments: args, ...(Object.keys(args).length ? { rawArguments: JSON.stringify(args) } : {}) });
      continue;
    }
    if (typeof part.text === 'string') { if (part.thought === true) reasoning += part.text; else text += part.text; }
  }
  let finishReason; let rawReason;
  if (cand?.finishReason) { rawReason = String(cand.finishReason); finishReason = geminiFinish(rawReason, toolCalls.length > 0); }
  else if (data.promptFeedback?.blockReason) { rawReason = String(data.promptFeedback.blockReason); finishReason = 'content_filter'; }
  else finishReason = toolCalls.length ? 'tool_calls' : 'stop';
  const res = { format: 'google-gemini', model: data.modelVersion || model, text, toolCalls, finishReason };
  if (data.responseId !== undefined) res.id = data.responseId;
  if (reasoning) res.reasoning = reasoning;
  if (rawReason !== undefined) res.rawFinishReason = rawReason;
  const usage = geminiUsage(data.usageMetadata); if (usage) res.usage = usage;
  return res;
}

const googleGeminiAdapter = {
  async listModels(ctx) {
    const cfg = ctx.config; const models = []; const seen = new Set(); let pageToken;
    for (let page = 0; page < 20; page++) {
      const data = await ctx.requestJson({ url: ctx.url('/models', { pageSize: 1000, pageToken }), headers: geminiHeaders(cfg) });
      for (const row of Array.isArray(data?.models) ? data.models : []) {
        if (!row || typeof row.name !== 'string') continue;
        const methods = Array.isArray(row.supportedGenerationMethods) ? row.supportedGenerationMethods : null;
        if (methods && !methods.includes('generateContent')) continue;
        const id = row.name.replace(/^models\//, '');
        if (!id || seen.has(id)) continue;
        seen.add(id);
        const m = { id, name: row.displayName || id };
        const cw = num(row.inputTokenLimit); if (cw !== undefined) m.contextWindow = cw;
        const mo = num(row.outputTokenLimit); if (mo !== undefined) m.maxOutputTokens = mo;
        const caps = {};
        const mods = row.inputModalities || row.supportedInputModalities;
        if (Array.isArray(mods) && mods.some((x) => /image/i.test(String(x)))) caps.vision = true;
        if (methods) caps.tools = true;
        if (Object.keys(caps).length) m.capabilities = caps;
        models.push(m);
      }
      pageToken = data?.nextPageToken;
      if (!pageToken) break;
    }
    return models;
  },
  async chat(ctx, messages, o) {
    const body = buildGeminiBody(ctx.config, messages, o);
    const data = await ctx.requestJson({ url: ctx.url('/models/' + geminiModelSegment(o.model) + ':generateContent'), headers: geminiHeaders(ctx.config), body });
    return normalizeGeminiResponse(data, o.model);
  },
  async *stream(ctx, messages, o) {
    const body = buildGeminiBody(ctx.config, messages, o);
    const response = await ctx.requestStream({ url: ctx.url('/models/' + geminiModelSegment(o.model) + ':streamGenerateContent', { alt: 'sse' }), headers: geminiHeaders(ctx.config, { accept: 'text/event-stream' }), body });
    const s = new StreamSession('google-gemini', o.model);
    let toolSeq = 0;
    for await (const ev of iterateSSE(response.body)) {
      if (ev.data === '[DONE]') break;
      const chunk = parseSSEJson(ev.data, ev);
      if (chunk?.error) throw classifyPayload(chunk);
      if (!s.started) yield* s.start({ id: chunk.responseId, model: chunk.modelVersion || o.model });
      const cand = Array.isArray(chunk.candidates) ? chunk.candidates[0] : undefined;
      for (const part of cand?.content?.parts || []) {
        if (!part) continue;
        if (part.functionCall) {
          const idx = toolSeq++; const fc = part.functionCall;
          yield* s.toolCallDelta(idx, { id: fc.id || ('gemini_call_' + idx), name: fc.name });
          yield* s.toolCallDelta(idx, { argumentsDelta: JSON.stringify(fc.args ?? {}) });
          continue;
        }
        if (typeof part.text !== 'string' || !part.text) continue;
        if (part.thought === true) yield* s.reasoningDelta(part.text);
        else yield* s.textDelta(part.text);
      }
      const usage = geminiUsage(chunk.usageMetadata); if (usage) yield* s.usage(usage);
      if (cand?.finishReason) yield* s.finish(geminiFinish(cand.finishReason, s.calls.size > 0), String(cand.finishReason));
      else if (chunk.promptFeedback?.blockReason && !(chunk.candidates?.length)) yield* s.finish('content_filter', String(chunk.promptFeedback.blockReason));
    }
    yield* s.end();
  },
};

/* ---- ollama ---- */

function ollamaHeaders(cfg, extra) {
  const h = { ...(cfg.headers || {}), ...(extra || {}) };
  if (cfg.apiKey) h.authorization = 'Bearer ' + cfg.apiKey;
  return h;
}

function ollamaMessages(messages, system) {
  const out = []; const toolNames = new Map();
  const sys = systemText(system); if (sys) out.push({ role: 'system', content: sys });
  for (const msg of messages) {
    const role = msg.role === 'developer' ? 'system' : (msg.role || 'user');
    if (role === 'system') out.push({ role: 'system', content: contentToText(msg.content) });
    else if (role === 'user') {
      const m = { role: 'user', content: '' };
      if (Array.isArray(msg.content)) {
        const images = []; let text = '';
        for (const p of msg.content) { if (!p) continue; if (p.type === 'image') { const u = p.data || p.url; if (u) images.push(u); } else if (typeof p.text === 'string') text += p.text; }
        m.content = text; if (images.length) m.images = images;
      } else m.content = typeof msg.content === 'string' ? msg.content : contentToText(msg.content);
      out.push(m);
    } else if (role === 'assistant') {
      const m = { role: 'assistant', content: contentToText(msg.content) };
      if (Array.isArray(msg.toolCalls) && msg.toolCalls.length) {
        m.tool_calls = msg.toolCalls.map((tc) => { if (tc.id) toolNames.set(tc.id, tc.name); return { function: { name: tc.name, arguments: parseArgsText(tc.arguments).value } }; });
      }
      out.push(m);
    } else if (role === 'tool') {
      const m = { role: 'tool', content: typeof msg.content === 'string' ? msg.content : contentToText(msg.content) };
      const name = (msg.toolCallId && toolNames.get(msg.toolCallId)) || msg.name; if (name) m.tool_name = name;
      out.push(m);
    }
  }
  return out;
}

function buildOllamaBody(cfg, messages, o, stream) {
  const body = { model: o.model, messages: ollamaMessages(messages, o.system), stream: !!stream };
  const opts = {};
  if (o.temperature !== undefined) opts.temperature = o.temperature;
  if (o.topP !== undefined) opts.top_p = o.topP;
  if (o.maxTokens !== undefined) opts.num_predict = o.maxTokens;
  if (o.stop !== undefined) opts.stop = Array.isArray(o.stop) ? o.stop : [o.stop];
  if (Object.keys(opts).length) body.options = opts;
  const rf = o.responseFormat;
  if (rf && rf.type === 'json_object') body.format = 'json';
  else if (rf && rf.type === 'json_schema') body.format = rf.schema ?? {};
  else if (rf && rf.type !== undefined && rf.type !== 'text') throw new ApiKitError('不支持的 responseFormat.type：' + rf.type, { code: 'unsupported_feature' });
  const effort = o.reasoning?.effort;
  if (effort !== undefined) { const e = effort; body.think = e === 'none' ? false : (e === 'minimal' || e === 'low') ? 'low' : (e === 'high' ? 'high' : 'medium'); }
  if (Array.isArray(o.tools) && o.tools.length) body.tools = o.tools.map((t) => ({ type: 'function', function: { name: t.name, ...(t.description !== undefined ? { description: t.description } : {}), parameters: t.parameters ?? { type: 'object', properties: {} } } }));
  if (o.toolChoice !== undefined && o.toolChoice !== 'auto') throw new ApiKitError('ollama 适配器仅支持 toolChoice="auto"', { code: 'unsupported_feature' });
  if (cfg.extraBody && typeof cfg.extraBody === 'object') Object.assign(body, cfg.extraBody);
  if (o.extraBody && typeof o.extraBody === 'object') Object.assign(body, o.extraBody);
  return body;
}

function ollamaUsage(data) {
  const input = num(data?.prompt_eval_count); const output = num(data?.eval_count);
  if (input === undefined && output === undefined) return undefined;
  const out = numbersOut({ inputTokens: input, outputTokens: output });
  out.totalTokens = (input ?? 0) + (output ?? 0);
  return out;
}

function ollamaToolCalls(raw) {
  const out = [];
  if (!Array.isArray(raw)) return out;
  raw.forEach((tc, i) => {
    const fn = tc.function || tc;
    const raw = fn.arguments !== undefined && fn.arguments !== null && typeof fn.arguments !== 'string' ? JSON.stringify(fn.arguments) : fn.arguments;
    const a = parseArgsText(raw);
    const c = { id: tc.id || ('ollama_call_' + i), name: fn.name || '', arguments: a.value };
    if (a.raw) c.rawArguments = a.raw;
    out.push(c);
  });
  return out;
}

function ollamaFinish(reason, hasTools) {
  if (reason === 'stop') return hasTools ? 'tool_calls' : 'stop';
  if (reason === 'length') return 'length';
  return hasTools ? 'tool_calls' : (reason ? 'unknown' : 'stop');
}

function normalizeOllamaResponse(data, model) {
  if (!data || typeof data !== 'object') throw new ApiKitError('上游返回空响应', { code: 'invalid_response' });
  if (data.error) throw classifyPayload(data);
  const m = data.message || {};
  const toolCalls = ollamaToolCalls(m.tool_calls);
  const res = { format: 'ollama', model: data.model || model, text: typeof m.content === 'string' ? m.content : '', toolCalls, finishReason: ollamaFinish(data.done_reason, toolCalls.length > 0) };
  if (typeof m.thinking === 'string' && m.thinking) res.reasoning = m.thinking;
  if (data.done_reason !== undefined) res.rawFinishReason = String(data.done_reason);
  const usage = ollamaUsage(data); if (usage) res.usage = usage;
  return res;
}

const ollamaAdapter = {
  async listModels(ctx) {
    const data = await ctx.requestJson({ url: ctx.url('/api/tags'), headers: ollamaHeaders(ctx.config) });
    if (data?.error) throw classifyPayload(data);
    return (Array.isArray(data?.models) ? data.models : []).filter((m) => m && (m.name || m.model)).map((m) => ({ id: m.name || m.model, name: m.name || m.model, ...(m.modified_at !== undefined ? { createdAt: m.modified_at } : {}) }));
  },
  async chat(ctx, messages, o) {
    const body = buildOllamaBody(ctx.config, messages, o, false);
    const data = await ctx.requestJson({ url: ctx.url('/api/chat'), headers: ollamaHeaders(ctx.config), body });
    return normalizeOllamaResponse(data, o.model);
  },
  async *stream(ctx, messages, o) {
    const body = buildOllamaBody(ctx.config, messages, o, true);
    const response = await ctx.requestStream({ url: ctx.url('/api/chat'), headers: ollamaHeaders(ctx.config, { accept: 'application/x-ndjson' }), body });
    const s = new StreamSession('ollama', o.model);
    let ended = false;
    for await (const chunk of iterateNDJSON(response.body)) {
      if (chunk.error) throw classifyPayload(chunk);
      if (!s.started) yield* s.start({ model: chunk.model || o.model });
      const m = chunk.message || {};
      if (typeof m.thinking === 'string' && m.thinking) yield* s.reasoningDelta(m.thinking);
      if (typeof m.content === 'string' && m.content) yield* s.textDelta(m.content);
      if (Array.isArray(m.tool_calls) && m.tool_calls.length) {
        for (const [i, tc] of ollamaToolCalls(m.tool_calls).entries()) {
          yield* s.toolCallDelta(i, { id: tc.id, name: tc.name });
          if (tc.rawArguments) yield* s.toolCallDelta(i, { argumentsDelta: tc.rawArguments });
        }
      }
      if (chunk.done === true) {
        const usage = ollamaUsage(chunk); if (usage) yield* s.usage(usage);
        yield* s.finish(ollamaFinish(chunk.done_reason, s.calls.size > 0), chunk.done_reason);
        ended = true; break;
      }
    }
    if (!ended) s.finishReason = undefined;
    yield* s.end();
  },
};

const ADAPTERS = {
  'openai-completions': openaiCompletionsAdapter,
  'openai-responses': openaiResponsesAdapter,
  'anthropic-messages': anthropicMessagesAdapter,
  'google-gemini': googleGeminiAdapter,
  'ollama': ollamaAdapter,
};

/* ————————————————————————— config ————————————————————————— */

function interp(s, env) {
  return String(s).replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, n) => { const v = env[n]; if (v === undefined) throw new ApiKitError('配置引用了未定义的环境变量 ' + n, { code: 'config_error' }); return v; });
}

/** Normalise a base URL for a format: http(s) only, no trailing slash; anthropic/gemini root URLs gain /v1 or /v1beta. */
export function normalizeBaseUrl(baseUrl, format) {
  let u; try { u = new URL(String(baseUrl ?? '').trim()); } catch { throw new ApiKitError('Base URL 不合法：' + String(baseUrl), { code: 'config_error' }); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new ApiKitError('Base URL 必须以 http:// 或 https:// 开头', { code: 'config_error' });
  let p = u.pathname.replace(/\/+$/, '');
  if ((format === 'anthropic-messages' || format === 'google-gemini') && (p === '' || p === '/')) p = format === 'anthropic-messages' ? '/v1' : '/v1beta';
  return u.origin + (p && p !== '/' ? p : '');
}

function normalizeRetry(raw) {
  const r = isObj(raw) ? raw : {};
  const d = DEFAULTS.retry;
  const pos = (v, f) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : f);
  const jitter = Math.min(1, pos(r.jitter, d.jitter));
  return { baseDelayMs: pos(r.baseDelayMs, d.baseDelayMs), maxDelayMs: pos(r.maxDelayMs, d.maxDelayMs), jitter };
}

/**
 * Normalise raw config into an immutable-by-convention descriptor.
 * @param {object|string} raw
 * @param {Record<string,string|undefined>} [env]
 */
export function normalizeConfig(raw, env = (typeof process !== 'undefined' ? process.env : {})) {
  env = env || {};
  if (typeof raw === 'string') { try { raw = JSON.parse(raw); } catch { throw new ApiKitError('配置不是合法 JSON', { code: 'config_error' }); } }
  if (!isObj(raw)) throw new ApiKitError('缺少配置：至少提供 format + baseUrl（或 preset）', { code: 'config_error' });
  let presetName = typeof raw.preset === 'string' && raw.preset.trim() ? raw.preset.trim().toLowerCase() : undefined;
  if (presetName) presetName = PRESET_ALIASES[presetName] || presetName;
  const preset = presetName ? PRESETS[presetName] : undefined;
  if (presetName && !preset) throw new ApiKitError('未知预设 "' + presetName + '"，可用：' + Object.keys(PRESETS).join(', '), { code: 'config_error' });
  const fmtInput = raw.format ?? preset?.format;
  const format = normalizeFormat(fmtInput);
  if (!format) throw new ApiKitError('未知 API 格式 "' + String(fmtInput ?? '') + '"，可用：' + Object.keys(SPEC).join(', '), { code: 'config_error' });
  const baseUrl = normalizeBaseUrl(interp(raw.baseUrl ?? raw.baseURL ?? raw.base_url ?? preset?.base ?? SPEC[format].base, env), format);
  const presetApplies = preset && preset.format === format;
  // api key: raw.apiKey ('env:VAR' or literal) > raw.apiKeyEnv > preset env (only when the preset's format is in use)
  let apiKey = ''; let keyEnv; let keySource = 'none';
  const rawKey = (typeof raw.apiKey === 'string' ? raw.apiKey : (typeof raw.api_key === 'string' ? raw.api_key : '')).trim();
  const rawKeyEnv = typeof raw.apiKeyEnv === 'string' ? raw.apiKeyEnv : (typeof raw.api_key_env === 'string' ? raw.api_key_env : '');
  keyEnv = (rawKeyEnv && rawKeyEnv.trim()) || (presetApplies ? preset.env : '') || undefined;
  if (rawKey.startsWith('env:')) { keyEnv = rawKey.slice(4).trim(); keySource = 'env'; if (!keyEnv) throw new ApiKitError('apiKey 形如 env:VAR 时 VAR 不能为空', { code: 'config_error' }); }
  else if (rawKey) { apiKey = interp(rawKey, env); keySource = 'inline'; }
  else if (keyEnv) keySource = 'env';
  if (keySource === 'env' && keyEnv) { const v = env[keyEnv]; if (v) apiKey = String(v); }
  const requiresApiKey = raw.auth === 'none' ? false : raw.auth === 'required' ? true : (presetApplies && preset.key === false ? false : SPEC[format].key);
  const headers = {}; const rawHeaders = isObj(raw.headers) ? raw.headers : (isObj(raw.extraHeaders) ? raw.extraHeaders : {}); for (const [k, v] of Object.entries(rawHeaders)) if (v !== undefined && v !== null) headers[k] = interp(v, env);
  const timeoutMs = num(raw.timeoutMs); const timeout = timeoutMs !== undefined && timeoutMs > 0 ? timeoutMs : DEFAULTS.timeoutMs;
  const streamIdle = num(raw.streamIdleTimeoutMs); const streamIdleTimeoutMs = streamIdle === 0 ? 0 : (streamIdle !== undefined && streamIdle > 0 ? streamIdle : DEFAULTS.streamIdleTimeoutMs);
  const mr = num(raw.maxRetries); const maxRetries = mr !== undefined && Number.isInteger(mr) && mr >= 0 ? Math.min(10, mr) : DEFAULTS.maxRetries;
  const ttl = num(raw.cacheTtlMs); const cacheTtlMs = ttl !== undefined && ttl > 0 ? ttl : DEFAULTS.cacheTtlMs;
  const models = Array.isArray(raw.models) ? raw.models.map((m) => (typeof m === 'string' ? m.trim() : (m && typeof m.id === 'string' ? m.id.trim() : ''))).filter(Boolean) : [];
  const rawModel = raw.model !== undefined ? raw.model : raw.defaultModel;
  const model = typeof rawModel === 'string' && rawModel.trim() ? interp(rawModel.trim(), env) : undefined;
  const extraBody = isObj(raw.extraBody) ? raw.extraBody : undefined;
  const system = raw.system !== undefined ? raw.system : undefined;
  const fallbackModels = Array.isArray(raw.fallbackModels) ? raw.fallbackModels.map((m) => (typeof m === 'string' ? m.trim() : '')).filter(Boolean) : [];
  return {
    format, label: typeof raw.label === 'string' && raw.label.trim() ? raw.label.trim() : (presetApplies ? preset.label : formatLabel(format)),
    preset: presetApplies ? presetName : undefined, baseUrl,
    apiKey: apiKey || undefined, keyEnv, keySource, requiresApiKey,
    model, models, headers, timeoutMs: timeout, streamIdleTimeoutMs, maxRetries, retry: normalizeRetry(raw.retry), cacheTtlMs,
    extraBody, system, fallbackModels,
    query: isObj(raw.query) ? Object.fromEntries(Object.entries(raw.query).filter(([, v]) => v !== undefined && v !== null).map(([k, v]) => [k, String(v)])) : undefined,
  };
}

/* ————————————————————————— model cache ————————————————————————— */

function cacheKey(cfg) {
  const input = cfg.format + '|' + cfg.baseUrl;
  let h = 0x811c9dc5; // FNV-1a 32-bit; stable, dependency-free, enough for a filename
  for (let i = 0; i < input.length; i++) { h ^= input.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  return cfg.format + '-' + h.toString(16).padStart(8, '0');
}

/**
 * Build the model-cache backend for a kit.
 * options.store: { get(key) -> string|null, set(key, text), remove?(key) } for non-Node hosts
 * (localStorage, sessionStorage, Cloudflare KV, or your own adapter).
 * In Node the default is a 0600 JSON file under cacheDir; elsewhere with no store
 * the cache is memory-only.
 */
function diskStore(node, cacheDir) {
  return {
    keyFor: (cfg) => node.path.join(cacheDir, cacheKey(cfg) + '.json'),
    read(cfg, ttl) {
      try {
        const j = JSON.parse(node.fs.readFileSync(this.keyFor(cfg), 'utf8'));
        if (!j || !Array.isArray(j.models) || typeof j.fetchedAt !== 'number') return null;
        const age = Date.now() - j.fetchedAt;
        return age >= 0 && age < ttl ? j.models : null;
      } catch { return null; }
    },
    write(cfg, models) {
      try {
        if (!node.fs.existsSync(cacheDir)) node.fs.mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
        const file = this.keyFor(cfg);
        const tmp = file + '.' + node.os.hostname() + '.' + Date.now() + '.tmp';
        node.fs.writeFileSync(tmp, JSON.stringify({ fetchedAt: Date.now(), format: cfg.format, baseUrl: cfg.baseUrl, models }), { mode: 0o600 });
        node.fs.renameSync(tmp, file);
      } catch { /* cache is best effort */ }
    },
  };
}

function customStore(store) {
  return {
    read(cfg, ttl) {
      try {
        const raw = store.get(cacheKey(cfg));
        if (raw === undefined || raw === null) return null;
        const j = typeof raw === 'string' ? JSON.parse(raw) : raw;
        if (!j || !Array.isArray(j.models) || typeof j.fetchedAt !== 'number') return null;
        const age = Date.now() - j.fetchedAt;
        return age >= 0 && age < ttl ? j.models : null;
      } catch { return null; }
    },
    write(cfg, models) {
      try { store.set(cacheKey(cfg), JSON.stringify({ fetchedAt: Date.now(), format: cfg.format, baseUrl: cfg.baseUrl, models })); } catch { /* best effort */ }
    },
  };
}

/* ————————————————————————— createApiKit ————————————————————————— */

function toMessages(messages) {
  if (typeof messages === 'string') return [{ role: 'user', content: messages }];
  if (Array.isArray(messages)) return messages;
  throw new ApiKitError('messages 必须是消息数组或字符串', { code: 'invalid_request' });
}

/**
 * Create a small LLM API client bound to one provider config.
 *
 * @param {object|string} input  { preset|format, baseUrl, apiKey|apiKeyEnv, model?, models?, timeoutMs?, streamIdleTimeoutMs?, maxRetries?, retry?, cacheTtlMs?, headers?, auth?, query?, extraBody?, system?, fallbackModels? }
 * @param {object} [options]
 * @param {typeof fetch} [options.fetch]
 * @param {Record<string,string|undefined>} [options.env]          default process.env when available
 * @param {string} [options.cacheDir]                              Node only; default $AGENT_API_KIT_CACHE_DIR or ~/.agent-api-kit/cache
 * @param {boolean} [options.cache]                                false disables the model cache (disk in Node, memory-only elsewhere)
 * @param {{get:(key:string)=>string|null|undefined,set:(key:string,value:string)=>void}} [options.store]  custom cache backend (browsers: localStorage)
 * @param {(info:{attempt:number,delayMs:number,error:ApiKitError})=>void} [options.onRetry]
 */
export function createApiKit(input, options = {}) {
  const env = options.env || (typeof process !== 'undefined' ? process.env : {});
  let raw;
  if (typeof input === 'string') { try { raw = JSON.parse(input); } catch { throw new ApiKitError('配置不是合法 JSON', { code: 'config_error' }); } }
  else raw = isObj(input) ? { ...input } : input;
  let cfg = normalizeConfig(raw, env);
  const useCache = options.cache !== false;
  let cacheDir = options.cacheDir || env.AGENT_API_KIT_CACHE_DIR || undefined;
  let store = options.store ? customStore(options.store) : null;
  let storePromise = null;
  // Resolve the cache backend lazily (createApiKit stays synchronous).
  function ensureStore() {
    if (!useCache || store) return Promise.resolve(store);
    if (!storePromise) storePromise = nodeRuntime().then((node) => {
      if (!node) return null;
      if (!cacheDir) cacheDir = node.path.join(node.os.homedir(), '.agent-api-kit', 'cache');
      return diskStore(node, cacheDir);
    }).catch(() => null);
    return storePromise.then((s) => (store = s));
  }
  let memoryModels = null;
  let inflightModels = null;
  const metrics = { calls: 0, streamCalls: 0, errors: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0, lastUsage: null, lastLatencyMs: null, lastFirstEventMs: null, lastError: null };
  function recordUsage(u) {
    if (!u || typeof u !== 'object') return;
    metrics.inputTokens += u.inputTokens || 0; metrics.outputTokens += u.outputTokens || 0;
    metrics.totalTokens += u.totalTokens || ((u.inputTokens || 0) + (u.outputTokens || 0));
    metrics.lastUsage = { ...u };
  }

  function failMissingKey() {
    const where = cfg.keyEnv ? '环境变量 ' + cfg.keyEnv : '配置项 apiKey（或 apiKeyEnv 指定环境变量名）';
    throw new ApiKitError('缺少 API Key：请设置 ' + where + '，或在配置中直接填写 apiKey', { code: 'config_error' });
  }
  function ensureKey() { if (cfg.requiresApiKey && !cfg.apiKey) failMissingKey(); }

  function transport(signal, over = {}) {
    return { fetchImpl: options.fetch, signal, timeoutMs: over.timeoutMs ?? cfg.timeoutMs, maxRetries: over.maxRetries ?? cfg.maxRetries, retry: cfg.retry, streamIdleTimeoutMs: over.streamIdleTimeoutMs ?? cfg.streamIdleTimeoutMs, onRetry: over.onRetry ?? options.onRetry };
  }
  function pickChatModel(list) {
    const chat = list.filter((m) => m && !NON_CHAT_MODEL_RE.test(m.id) && m.capabilities?.tools !== false);
    return (chat[0] || list[0] || {}).id;
  }
  function ctxFor(signal, over = {}) {
    const t = transport(signal, over);
    return {
      config: cfg, signal,
      url: (p, q) => buildUrl(cfg.baseUrl, p, { ...(cfg.query || {}), ...(over.extraQuery || {}), ...(q || {}) }),
      requestJson: (spec) => doRequest('json', spec, t),
      requestStream: (spec) => doRequest('stream', spec, t),
    };
  }
  function staticModels() { return cfg.models.map((id) => ({ id, name: id })); }
  function cachedModels() {
    if (!useCache || !store) return null;
    return store.read(cfg, cfg.cacheTtlMs);
  }
  async function cachedModelsAsync() {
    if (!useCache) return null;
    if (!store) await ensureStore();
    return cachedModels();
  }

  async function resolveModel(explicit) {
    if (explicit) return explicit;
    if (cfg.model) return cfg.model;
    const list = await api.listModels({ allowStatic: true });
    const picked = pickChatModel(list);
    if (picked) return picked;
    throw new ApiKitError('未指定模型：传入 options.model、在配置中设置 model，或确认供应商能列出模型', { code: 'config_error' });
  }

  const api = {
    version: VERSION,

    /** Public, secret-free description of the current config. */
    info() {
      return {
        version: VERSION,
        ready: !cfg.requiresApiKey || !!cfg.apiKey,
        format: cfg.format, label: cfg.label, preset: cfg.preset ?? null, baseUrl: cfg.baseUrl,
        model: cfg.model ?? null, models: cfg.models.slice(),
        requiresApiKey: cfg.requiresApiKey, hasApiKey: !!cfg.apiKey, keyMasked: maskKey(cfg.apiKey), keyEnv: cfg.keyEnv ?? null, keySource: cfg.keySource,
        timeoutMs: cfg.timeoutMs, streamIdleTimeoutMs: cfg.streamIdleTimeoutMs, maxRetries: cfg.maxRetries,
      };
    },

    /** Replace config fields at runtime (e.g. after the user edits the settings widget). Returns info(). */
    update(patch) {
      if (!isObj(patch)) throw new ApiKitError('update() 需要一个对象', { code: 'invalid_request' });
      // When the wire format changes, drop stale env/header defaults unless the caller set them explicitly.
      const nextRaw = { ...raw, ...patch };
      if (patch.format && patch.format !== raw.format && patch.preset === undefined) delete nextRaw.preset;
      if (patch.baseUrl === undefined && patch.format && normalizeFormat(patch.format) !== cfg.format) { delete nextRaw.baseUrl; delete nextRaw.baseURL; delete nextRaw.base_url; }
      cfg = normalizeConfig(nextRaw, env);
      raw = nextRaw; memoryModels = null; inflightModels = null;
      return api.info();
    },

    /**
     * List models: memory cache → disk cache → live discovery → static config.models fallback.
     * @param {{refresh?:boolean, allowStatic?:boolean, signal?:AbortSignal}} [opts]
     * @returns {Promise<Array<{id:string,name:string,contextWindow?:number,capabilities?:object,ownedBy?:string}>>}
     */
    async listModels({ refresh = false, allowStatic = true, staleOnError = true, signal } = {}) {
      if (!refresh) {
        if (memoryModels) return memoryModels;
        const cached = await cachedModelsAsync();
        if (cached) { memoryModels = cached; return cached; }
      }
      try { ensureKey(); } catch (err) { if (allowStatic && cfg.models.length) return staticModels(); throw err; }
      if (inflightModels) return inflightModels; // concurrent callers share one live request
      const cfgAtCall = cfg; const formatAtCall = cfg.format;
      inflightModels = (async () => {
        try {
          const models = await ADAPTERS[formatAtCall].listModels(ctxFor(signal));
          memoryModels = models;
          if (useCache) { if (!store) await ensureStore(); if (store && cfg === cfgAtCall) store.write(cfg, models); }
          return models;
        } catch (err) {
          if (allowStatic && cfg.models.length) return staticModels();
          const clean = redactSecrets(err instanceof ApiKitError ? err : mapStreamError(err, signal), [cfg.apiKey]);
          if (staleOnError && clean?.code !== 'aborted' && clean?.code !== 'config_error') {
            // Serve an expired cache entry when the provider is temporarily unreachable.
            if (!store) await ensureStore();
            const stale = store ? store.read(cfg, Infinity) : null;
            if (stale) return stale;
          }
          throw clean;
        } finally { inflightModels = null; }
      })();
      return inflightModels;
    },

    /**
     * Non-streaming chat completion.
     * options: { model?, system?, maxTokens?, temperature?, topP?, stop?, tools?, toolChoice?, responseFormat?, reasoning?, extraBody?, signal? }
     */
    async chat(messages, opts = {}) {
      ensureKey();
      const { signal, model: explicit, ...rest } = opts;
      const started = Date.now(); metrics.calls++;
      const candidates = [];
      for (const m of [explicit, cfg.model, ...(cfg.fallbackModels || [])]) if (typeof m === 'string' && m && !candidates.includes(m)) candidates.push(m);
      if (candidates.length === 0) candidates.push(await resolveModel(undefined));
      let lastErr;
      for (let ci = 0; ci < candidates.length; ci++) {
      const model = candidates[ci];
      try {
        const out = await ADAPTERS[cfg.format].chat(ctxFor(signal), toMessages(messages), { ...rest, model, system: rest.system ?? cfg.system });
        out.format = cfg.format;
        if (!Array.isArray(out.toolCalls)) out.toolCalls = [];
        recordUsage(out.usage); metrics.lastLatencyMs = Date.now() - started;
        return out;
      } catch (err) {
        const e = redactSecrets(mapStreamError(err, signal), [cfg.apiKey]);
        lastErr = e;
        if (e.code === 'aborted' || e.code === 'config_error' || e.code === 'invalid_request') throw e;
        if (ci === candidates.length - 1) break;
      }
      }
      metrics.errors++; if (lastErr && lastErr.code !== 'aborted') metrics.lastError = { code: lastErr.code, status: lastErr.status ?? null, message: lastErr.message };
      throw lastErr;
    },

    /**
     * Streaming chat completion: async generator of canonical events
     * start → text-delta | reasoning-delta | tool-call-start/delta/end → usage → finish
     */
    async *stream(messages, opts = {}) {
      ensureKey();
      const { signal, model: explicit, ...rest } = opts;
      const started = Date.now(); metrics.calls++; metrics.streamCalls++;
      const candidates = explicit ? [explicit] : (cfg.model ? [cfg.model] : []);
      for (const m of (cfg.fallbackModels || [])) if (!candidates.includes(m)) candidates.push(m);
      if (candidates.length === 0) candidates.push(await resolveModel(undefined));
      let lastErr;
      for (let ci = 0; ci < candidates.length; ci++) {
        const model = candidates[ci];
        let emitted = false;
        try {
          const gen = ADAPTERS[cfg.format].stream(ctxFor(signal), toMessages(messages), { ...rest, model, system: rest.system ?? cfg.system });
          for await (const ev of gen) {
            if (!emitted) { metrics.lastFirstEventMs = Date.now() - started; emitted = true; }
            if (ev.type === 'usage') recordUsage(ev.usage);
            yield ev;
          }
          metrics.lastLatencyMs = Date.now() - started;
          return;
        } catch (err) {
          const e = redactSecrets(mapStreamError(err, signal), [cfg.apiKey]);
          lastErr = e;
          // Fall back to the next model only if nothing was delivered yet.
          if (emitted || e.code === 'aborted' || e.code === 'config_error' || e.code === 'invalid_request' || ci === candidates.length - 1) { if (e.code !== 'aborted') { metrics.errors++; metrics.lastError = { code: e.code, status: e.status ?? null, message: e.message }; } throw e; }
        }
      }
      throw lastErr;
    },

    /** Convenience: single string prompt, non-streaming. */
    ask(prompt, opts = {}) { return api.chat(typeof prompt === 'string' ? [{ role: 'user', content: prompt }] : prompt, opts); },

    /** Convenience: single string prompt, streaming. */
    askStream(prompt, opts = {}) { return api.stream(typeof prompt === 'string' ? [{ role: 'user', content: prompt }] : prompt, opts); },

    /**
     * Agent-style tool loop: call the model, execute requested tools (sync or async),
     * feed results back as role:'tool' messages, repeat until the model answers without tool calls.
     *
     *   await kit.runTools('上海天气？', { tools: [{ name: 'get_weather', description: '…', parameters: {…} }], run: async (call) => ({ temp: 22 }) })
     *   run: ({ id, name, arguments }, { step, messages, response }) => result   (non-string results are JSON.stringify'd)
     *   or runTools(messages, { tools, run: { get_weather: (args) => ... }, maxSteps: 8, onStep }) — maxSteps default 8.
     * Returns { text, messages, steps, toolCalls, usage, response }.
     */
    async runTools(messages, opts = {}) {
      const { run, maxSteps: rawMaxSteps = 8, onStep, ...chatOpts } = opts;
      const maxSteps = Number.isSafeInteger(rawMaxSteps) && rawMaxSteps > 0 ? rawMaxSteps : 8;
      if (!run || (typeof run !== 'function' && typeof run !== 'object')) throw new ApiKitError('runTools() 需要 run 回调或 { 工具名: 函数 } 映射', { code: 'invalid_request' });
      const history = toMessages(messages).map((m) => ({ ...m }));
      const tools = Array.isArray(chatOpts.tools) ? chatOpts.tools : [];
      const toolNames = new Set(tools.map((t) => t && t.name).filter(Boolean));
      const usage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
      const allCalls = [];
      let last = null; let steps = 0;
      for (let step = 0; step < maxSteps; step++) {
        steps = step + 1;
        last = await api.chat(history, tools.length ? { ...chatOpts, tools } : chatOpts);
        if (last.usage) {
          usage.inputTokens += last.usage.inputTokens || 0; usage.outputTokens += last.usage.outputTokens || 0;
          usage.totalTokens += last.usage.totalTokens || ((last.usage.inputTokens || 0) + (last.usage.outputTokens || 0));
        }
        if (!last.toolCalls || last.toolCalls.length === 0) return { text: last.text || '', messages: history, steps, toolCalls: allCalls, usage, response: last };
        history.push({ role: 'assistant', content: last.text || '', toolCalls: last.toolCalls });
        const toolResults = [];
        for (const call of last.toolCalls) {
          let output;
          try {
            if (toolNames.size > 0 && call.name && !toolNames.has(call.name)) output = { error: 'unknown tool: ' + call.name };
            else if (typeof run === 'function') output = await run(call, { step: steps, messages: history, response: last });
            else if (typeof run[call.name] === 'function') output = await run[call.name](call.arguments, call);
            else output = { error: 'unknown tool: ' + call.name };
          } catch (err) { output = { error: 'tool ' + call.name + ' failed: ' + (err && err.message ? err.message : String(err)) }; }
          const text = typeof output === 'string' ? output : JSON.stringify(output === undefined ? null : output);
          toolResults.push({ id: call.id, name: call.name, output: text });
          allCalls.push(call);
          history.push({ role: 'tool', toolCallId: call.id, name: call.name, content: text });
        }
        if (typeof onStep === 'function') { try { await onStep({ step: steps, response: last, toolResults }); } catch { /* callback errors must not break the loop */ } }
      }
      throw new ApiKitError('工具循环达到 maxSteps=' + maxSteps + ' 仍未得到最终回答（模型持续请求工具）', { code: 'max_steps', body: { steps, lastText: last && last.text } });
    },

    /** Usage & reliability counters for this kit instance (not persisted). */
    stats() { return { ...metrics, lastUsage: metrics.lastUsage ? { ...metrics.lastUsage } : null, lastError: metrics.lastError ? { ...metrics.lastError } : null }; },

  };

  return api;
}

export { VERSION };
