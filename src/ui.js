/**
 * agent-api-kit/ui · 可内嵌的设置面板 + 配置发现小模块（任何 Node HTTP 服务可用）。
 *
 *   import { createApiKitUi } from 'agent-api-kit/ui'
 *   const ui = createApiKitUi({ configPath: '.data/agent-model.json' })
 *   http.createServer((req, res) => {
 *     if (ui.handle(req, res)) return          // 处理 /api-kit/* 路由，返回 true
 *     ...你的原有路由
 *   })
 *
 * 前端一行嵌入（Shadow DOM 隔离样式）：
 *   <div data-agent-api-kit></div>
 *   <script type="module" src="/api-kit/embed.js"></script>
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApiKit, normalizeConfig, normalizeFormat, SPEC, PRESETS, ApiKitError } from './index.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const EMBED_FILE = path.resolve(HERE, '..', 'web', 'embed.js');
const DEFAULT_PRESET = 'deepseek';

function resolveConfigPath({ configPath, env = process.env } = {}) {
  if (configPath) return path.resolve(configPath);
  if (env.AGENT_API_KIT_CONFIG) return path.resolve(env.AGENT_API_KIT_CONFIG);
  return path.join(env.AGENT_API_KIT_HOME || path.join(os.homedir(), '.agent-api-kit'), 'config.json');
}

function readJsonFile(file) {
  try {
    const text = fs.readFileSync(file, 'utf8');
    if (!text.trim()) return { exists: false, raw: null };
    return { exists: true, raw: JSON.parse(text) };
  } catch (err) {
    if (err && err.code === 'ENOENT') return { exists: false, raw: null };
    throw new ApiKitError('读取配置文件失败：' + (err?.message || String(err)), { code: 'config_error' });
  }
}

function writeJsonFile(file, obj) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(dir, 0o700); } catch { /* best effort */ }
  const tmp = path.join(dir, '.' + path.basename(file) + '.' + process.pid + '.' + Date.now() + '.tmp');
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
  try { fs.chmodSync(tmp, 0o600); } catch { /* best effort */ }
  fs.renameSync(tmp, file);
}

function maskKey(k) { if (!k) return '(missing)'; const s = String(k); return s.length <= 8 ? '***' : s.slice(0, 3) + '…' + s.slice(-3); }

/** Length-constant comparison for tokens (avoids early-exit timing leaks). */
function constantTimeEqual(a, b) {
  const x = Buffer.from(String(a)); const y = Buffer.from(String(b));
  if (x.length !== y.length) return false;
  let diff = 0; for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

function readBody(req, limit = 128 * 1024) {
  return new Promise((resolve, reject) => {
    // Requiring application/json blocks cross-site form/text CSRF (no CORS preflight is made for text/plain).
    const ct = String(req.headers?.['content-type'] || '').toLowerCase();
    if (ct && !ct.includes('application/json')) { reject(new ApiKitError('请求需为 application/json', { code: 'invalid_request' })); return; }
    const declared = Number(req.headers?.['content-length']);
    if (Number.isFinite(declared) && declared > limit) { reject(new ApiKitError('请求体过大', { code: 'invalid_request' })); return; }
    const chunks = []; let size = 0; let aborted = false;
    req.on('data', (c) => { if (aborted) return; size += c.length; if (size > limit) { aborted = true; reject(new ApiKitError('请求体过大', { code: 'invalid_request' })); req.resume(); return; } chunks.push(c); });
    req.on('end', () => {
      if (aborted) return;
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw.trim()) return resolve({});
      try { const v = JSON.parse(raw); resolve(v && typeof v === 'object' && !Array.isArray(v) ? v : {}); } catch { reject(new ApiKitError('请求体不是合法 JSON', { code: 'invalid_request' })); }
    });
    req.on('error', (e) => reject(new ApiKitError('读取请求体失败：' + e.message, { code: 'invalid_request' })));
  });
}

function sendJson(res, status, obj, headers = {}) {
  if (res.writableEnded) return;
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers });
  res.end(body);
}

function basePresetView(env) {
  return Object.entries(PRESETS).map(([id, p]) => ({ id, label: p.label, format: p.format, base: p.base, env: p.env || '', envPresent: !!(p.env && env[p.env]) }));
}
function formatsView() {
  return Object.entries(SPEC).map(([id, f]) => ({ id, label: f.label, hint: f.hint, base: f.base, key: f.key }));
}

/**
 * @param {object} [options]
 * @param {string} [options.configPath]   saved config file (default: AGENT_API_KIT_CONFIG or ~/.agent-api-kit/config.json)
 * @param {Record<string,string|undefined>} [options.env]
 * @param {string} [options.prefix]       route prefix (default '/api-kit')
 * @param {typeof fetch} [options.fetch]
 * @param {string} [options.cacheDir]
 * @param {boolean} [options.cache]       false disables model disk cache
 * @param {(info:object)=>void} [options.onRetry]
 * @param {string} [options.cors]         optional Access-Control-Allow-Origin value
 * @param {number} [options.maxBodyBytes] request body limit (default 128 KiB)
 * @param {string} [options.token]        shared secret required on every API call (header x-aak-token or ?token=), recommended when exposed beyond localhost
 */
export function createApiKitUi(options = {}) {
  const env = options.env || process.env;
  const maxBodyBytes = Number.isFinite(options.maxBodyBytes) && options.maxBodyBytes > 0 ? options.maxBodyBytes : 128 * 1024;
  const token = typeof options.token === 'string' && options.token ? options.token : null;
  const prefix = ('/' + String(options.prefix || '/api-kit').replace(/^\/+|\/+$/g, '')).replace(/\/$/, '');
  const configPath = resolveConfigPath({ configPath: options.configPath, env });
  const kitOpts = { env, fetch: options.fetch, cacheDir: options.cacheDir, cache: options.cache, onRetry: options.onRetry };

  let kit = null;

  function readFileSafe() {
    try { return readJsonFile(configPath); } catch (err) { return { exists: true, raw: null, readError: err?.message || String(err) }; }
  }

  function buildState() {
    const file = readFileSafe();
    const presets = basePresetView(env);
    let raw = null; let error = null; let cfg = null;
    if (file.readError) error = file.readError;
    if (file.exists && file.raw && typeof file.raw === 'object') {
      raw = file.raw;
      try {
        if (raw && raw.providers && raw.providers[raw.defaultProvider || Object.keys(raw.providers)[0]]) raw = raw.providers[raw.defaultProvider || Object.keys(raw.providers)[0]];
        cfg = normalizeConfig(raw, env);
      } catch (err) { error = err?.message || String(err); cfg = null; }
    }
    const presetId = raw && typeof raw.preset === 'string' ? raw.preset : null;
    const mode = presetId ? 'preset' : (raw ? 'custom' : 'preset');
    const fallbackPreset = presets.find((p) => p.id === DEFAULT_PRESET) || presets[0];
    const viewPreset = presetId ? presets.find((p) => p.id === presetId) : (mode === 'preset' ? fallbackPreset : null);
    const format = cfg?.format || (viewPreset ? viewPreset.format : 'openai-completions');
    const baseUrl = cfg?.baseUrl || (raw && typeof raw.baseUrl === 'string' ? raw.baseUrl : '') || (viewPreset ? viewPreset.base : SPEC[format].base);
    const keyMode = cfg ? (cfg.keySource === 'inline' ? 'inline' : (cfg.keySource === 'env' ? 'env' : 'none')) : (raw?.apiKey ? 'inline' : (raw?.apiKeyEnv || viewPreset?.env ? 'env' : 'none'));
    const apiKeyEnv = (cfg?.keyEnv || raw?.apiKeyEnv || (mode === 'preset' && viewPreset ? viewPreset.env : '')) || '';
    const requiresApiKey = cfg ? cfg.requiresApiKey : (SPEC[format].key && !(mode === 'preset' && viewPreset && (PRESETS[viewPreset.id].key === false)));
    const hasKey = Boolean(cfg?.apiKey);
    let message = '';
    if (error) message = '配置文件格式有误：' + error;
    else if (!hasKey && requiresApiKey) message = apiKeyEnv && keyMode === 'env' ? '未检测到环境变量 ' + apiKeyEnv + '。请填写 API 密钥，或设置环境变量 ' + apiKeyEnv + '。' : '请填写 API 密钥。';
    return {
      ok: true,
      configPath,
      tokenRequired: Boolean(token),
      config: {
        exists: file.exists,
        configured: file.exists && !error,
        mode,
        preset: viewPreset ? viewPreset.id : null,
        format,
        baseUrl,
        keyMode,
        apiKeyEnv,
        envPresent: !!(apiKeyEnv && env[apiKeyEnv]),
        hasKey,
        keyMasked: maskKey(cfg?.apiKey),
        requiresApiKey,
        ready: file.exists && !error && (!requiresApiKey || hasKey),
        model: cfg?.model || null,
        models: cfg?.models?.length ? cfg.models : (Array.isArray(raw?.models) ? raw.models : []),
        timeoutMs: cfg?.timeoutMs ?? 120000,
        maxRetries: cfg?.maxRetries ?? 2,
        message,
        error,
      },
      presets,
      formats: formatsView(),
    };
  }

  function currentKit() {
    if (kit) return kit;
    const file = readJsonFile(configPath);
    if (!file.exists || !file.raw) throw new ApiKitError('尚未配置模型 API，请先保存设置', { code: 'config_error' });
    kit = createApiKit(file.raw, kitOpts);
    return kit;
  }

  /** Turn a widget form submission into a raw kit config (throws ApiKitError config_error on invalid input). */
  function formToRaw(form, prev) {
    if (!form || typeof form !== 'object') throw new ApiKitError('缺少表单内容', { code: 'config_error' });
    const next = {};
    let mode;
    if (typeof form.preset === 'string' && form.preset.trim()) {
      const pid = form.preset.trim().toLowerCase();
      const preset = PRESETS[pid];
      if (!preset) throw new ApiKitError('未知供应商 "' + pid + '"', { code: 'config_error' });
      next.preset = pid; mode = 'preset';
      if (typeof form.baseUrl === 'string' && form.baseUrl.trim() && form.baseUrl.trim() !== preset.base) next.baseUrl = form.baseUrl.trim();
    } else {
      mode = 'custom';
      const fmt = normalizeFormat(form.format);
      if (!fmt) throw new ApiKitError('请选择 API 格式', { code: 'config_error' });
      next.format = fmt;
      if (typeof form.baseUrl !== 'string' || !form.baseUrl.trim()) throw new ApiKitError('请填写 Base URL', { code: 'config_error' });
      next.baseUrl = form.baseUrl.trim();
    }
    const typedKey = typeof form.apiKey === 'string' ? form.apiKey.trim() : '';
    const sameProvider = prev && (prev.preset || '') === (next.preset || '') && (prev.format || (prev.preset && PRESETS[prev.preset]?.format) || '') === (next.format || PRESETS[next.preset]?.format || '') && String(prev.baseUrl || '') === String(next.baseUrl || (next.preset && PRESETS[next.preset].base) || '');
    const formKeyMode = form.keyMode;
    if (formKeyMode === 'none') { /* keyless */ }
    else if (typedKey) next.apiKey = typedKey;
    // 编辑同一供应商且密钥留空：保留已保存的内联密钥（不会因为界面隐藏了密钥而丢失）
    else if (prev && sameProvider && typeof prev.apiKey === 'string' && prev.apiKey) next.apiKey = prev.apiKey;
    else {
      const envName = typeof form.apiKeyEnv === 'string' && form.apiKeyEnv.trim() ? form.apiKeyEnv.trim() : (mode === 'preset' ? PRESETS[next.preset].env : (sameProvider && typeof prev?.apiKeyEnv === 'string' ? prev.apiKeyEnv : ''));
      if (envName) { if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(envName)) throw new ApiKitError('环境变量名不合法：' + envName, { code: 'config_error' }); next.apiKeyEnv = envName; }
      else if (mode === 'custom' && (formKeyMode === undefined || formKeyMode === 'env' || formKeyMode === 'inline')) throw new ApiKitError('请填写 API 密钥，或填写环境变量名', { code: 'config_error' });
    }
    if (typeof form.model === 'string' && form.model.trim()) next.model = form.model.trim();
    if (Array.isArray(form.models)) next.models = [...new Set(form.models.map((m) => String(m).trim()).filter(Boolean))];
    if (form.timeoutMs !== undefined && form.timeoutMs !== '') { const n = Number(form.timeoutMs); if (!Number.isFinite(n) || n < 1000 || n > 3600000) throw new ApiKitError('超时需在 1000–3600000 ms 之间', { code: 'config_error' }); next.timeoutMs = n; }
    if (form.maxRetries !== undefined && form.maxRetries !== '') { const n = Number(form.maxRetries); if (!Number.isInteger(n) || n < 0 || n > 10) throw new ApiKitError('最大重试次数需为 0–10 的整数', { code: 'config_error' }); next.maxRetries = n; }
    // Preserve advanced config keys the form doesn't edit (headers, query, fallbackModels, system, extraBody…) when the same provider is edited.
    if (sameProvider && prev && typeof prev === 'object') {
      const keep = ['headers', 'query', 'options', 'extraBody', 'fallbackModels', 'system', 'retry', 'cacheTtlMs', 'auth', 'models'];
      for (const k of keep) if (prev[k] !== undefined && next[k] === undefined) next[k] = prev[k];
    }
    normalizeConfig(next, env); // validate
    return next;
  }

  async function listModelsFor(form, refresh, allowStatic = true) {
    let k;
    if (form) {
      const prev = readFileSafe().raw;
      const raw = formToRaw(form, prev);
      k = createApiKit(raw, kitOpts);
    } else k = currentKit();
    const models = await k.listModels({ refresh: refresh !== false, allowStatic, staleOnError: allowStatic });
    return models;
  }
  function handle(req, res) {
    let url;
    try { url = new URL(req.url || '/', 'http://127.0.0.1'); } catch { return false; }
    if (url.pathname !== prefix && !url.pathname.startsWith(prefix + '/')) return false;
    const sub = url.pathname.slice(prefix.length) || '/';
    const method = (req.method || 'GET').toUpperCase();
    const origin = req.headers && req.headers.origin ? String(req.headers.origin) : '';
    const cors = options.cors ? { 'access-control-allow-origin': options.cors === true ? (origin || '*') : options.cors } : {};
    if (method === 'OPTIONS' && options.cors) { res.writeHead(204, { ...cors, 'access-control-allow-methods': 'GET,POST,OPTIONS', 'access-control-allow-headers': 'content-type,x-aak-token', 'vary': 'Origin' }); res.end(); return true; }
    const route = method + ' ' + sub;
    if (token && route !== 'GET /embed.js') {
      const supplied = String((req.headers && (req.headers['x-aak-token'] || req.headers['authorization'] && String(req.headers.authorization).replace(/^Bearer\s+/i, ''))) || url.searchParams.get('token') || '');
      if (!constantTimeEqual(supplied, token)) { sendJson(res, 401, { ok: false, error: { code: 'unauthorized', message: '需要访问令牌（x-aak-token）' } }, cors); return true; }
    }
    // Recognise our routes synchronously so callers can do: if (!ui.handle(req, res)) { ...their router... }.
    // '/models' touches the network and finishes asynchronously after this function has returned true.
    let work;
    try {
      if (route === 'GET /embed.js') {
        const js = fs.readFileSync(EMBED_FILE, 'utf8');
        work = () => { res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-cache', ...cors }); res.end(js); };
      } else if (route === 'GET /state') {
        work = () => sendJson(res, 200, buildState(), cors);
      } else if (route === 'POST /save') {
        work = async () => {
          const body = await readBody(req, maxBodyBytes);
          const prev = readFileSafe().raw;
          const raw = formToRaw(body.form || body, prev);
          const savedKit = createApiKit(raw, kitOpts);
          writeJsonFile(configPath, raw);
          kit = savedKit;
          const state = buildState();
          state.saved = true;
          sendJson(res, 200, state, cors);
        };
      } else if (route === 'POST /models') {
        work = async () => {
          const body = await readBody(req, maxBodyBytes);
          const models = await listModelsFor(body.form, body.refresh !== false, body.allowStatic !== true);
          sendJson(res, 200, { ok: true, models }, cors);
        };
      } else {
        sendJson(res, 404, { ok: false, error: { code: 'not_found', message: 'unknown ui route: ' + method + ' ' + url.pathname } }, cors);
        return true;
      }
    } catch (err) {
      const e = err instanceof ApiKitError ? err : new ApiKitError(err?.message || String(err), { code: 'error' });
      sendJson(res, e.code === 'auth_error' ? 401 : 400, { ok: false, error: { code: e.code, status: e.status ?? null, message: e.message, retryable: e.retryable } }, cors);
      return true;
    }
    Promise.resolve().then(work).catch((err) => {
      const e = err instanceof ApiKitError ? err : new ApiKitError(err?.message || String(err), { code: 'error' });
      if (!res.headersSent) sendJson(res, e.code === 'auth_error' ? 401 : 400, { ok: false, error: { code: e.code, status: e.status ?? null, message: e.message, retryable: e.retryable } }, cors);
      else if (!res.writableEnded) res.end();
    });
    return true;
  }

  return {
    prefix,
    configPath,
    /** Returns true when the request belonged to the widget and was handled. */
    handle,
    state: buildState,
    /** Raw <div> + <script> snippet to paste into any HTML page (same origin as this server). */
    embedHtml({ base, token: t = token } = {}) {
      const src = (base ? String(base).replace(/\/+$/, '') : '') + prefix + '/embed.js';
      const attr = t ? ' data-aak-token="' + String(t).replace(/"/g, '&quot;') + '"' : '';
      return '<div data-agent-api-kit></div>\n<script type="module" src="' + src + '"' + attr + '></script>';
    },
    /** Invalidate the cached kit (e.g. after editing the config file externally). */
    reload() { kit = null; },
    /** Current kit instance built from saved config (throws if not configured). */
    get kit() { return currentKit(); },
  };
}

export default createApiKitUi;
