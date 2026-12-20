/* agent-api-kit embeddable widget — <div data-agent-api-kit></div> + this module.
 * Self-contained, Shadow DOM isolated, no build step, no framework. ~ small card width 460px.
 * API base is derived from this script URL (…/api-kit/embed.js → …/api-kit). */
(() => {
  const SCRIPT = document.currentScript || document.querySelector('script[src*="embed.js"]');
  const API = (() => {
    try { const u = new URL(SCRIPT.src, location.href); return u.pathname.replace(/\/embed\.js$/, ''); } catch { return '/api-kit'; }
  })();
  // Optional shared secret: <script data-aak-token="…"> or window.AAK_TOKEN (sent as x-aak-token).
  const TOKEN = (() => { try { return (SCRIPT && SCRIPT.getAttribute && SCRIPT.getAttribute('data-aak-token')) || window.AAK_TOKEN || ''; } catch { return ''; } })();

  const CSS = `
:host { all: initial; display:block; font-family: var(--aak-font, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif); color: var(--aak-text, #1f2328); font-size: 14px; line-height: 1.5; }
* { box-sizing: border-box; }
.card { width: 100%; max-width: 480px; background: var(--aak-bg, #fff); border: 1px solid var(--aak-border, #e6e8ec); border-radius: 14px; padding: 18px 18px 14px; box-shadow: 0 1px 2px rgba(16,24,40,.04); }
.tabs { display: flex; background: var(--aak-tabs-bg, #eef0f3); border-radius: 10px; padding: 3px; margin-bottom: 10px; }
.tab { flex: 1; border: 0; background: transparent; padding: 8px 6px; border-radius: 8px; font-size: 13.5px; font-weight: 600; color: var(--aak-muted, #57606a); cursor: pointer; font-family: inherit; }
.tab.active { background: var(--aak-tab-active, #fff); color: var(--aak-text, #1f2328); box-shadow: 0 1px 2px rgba(16,24,40,.1); }
.desc { margin: 0 0 14px; color: var(--aak-muted, #57606a); font-size: 13px; }
label.f { display: flex; align-items: center; gap: 6px; font-size: 13px; color: var(--aak-label, #424a53); margin: 0 0 6px; font-weight: 500; }
label.f .req { color: var(--aak-danger, #cf222e); }
.input, select.input { width: 100%; height: 40px; padding: 0 12px; border: 1px solid var(--aak-border, #d0d7de); border-radius: 9px; font-size: 14px; background: var(--aak-input-bg, #fbfbfc); color: inherit; font-family: inherit; outline: none; transition: border-color .15s, box-shadow .15s; }
select.input { appearance: none; -webkit-appearance: none; padding-right: 32px; background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='12' height='12' viewBox='0 0 24 24' fill='none' stroke='%2357606a' stroke-width='2.4' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M6 9l6 6 6-6'/%3E%3C/svg%3E"); background-repeat: no-repeat; background-position: right 11px center; cursor: pointer; }
.input:focus { border-color: var(--aak-accent, #2f7e6d); box-shadow: 0 0 0 3px color-mix(in srgb, var(--aak-accent, #2f7e6d) 18%, transparent); }
.input::placeholder { color: #9aa4ae; }
.input:disabled { opacity: .6; }
.row { margin-bottom: 12px; }
.hint { margin: 6px 0 0; font-size: 12px; color: var(--aak-muted, #57606a); line-height: 1.55; }
.hint.warn { color: var(--aak-warn, #b35900); }
.hint.bad { color: var(--aak-danger, #cf222e); word-break: break-word; }
.hint.ok { color: var(--aak-accent, #2f7e6d); }
.hr { height: 1px; background: var(--aak-border-soft, #eef0f3); margin: 14px 0; border: 0; }
.sec-head { display: flex; align-items: center; justify-content: space-between; margin-bottom: 8px; }
.sec-title { display: flex; align-items: center; gap: 4px; font-weight: 600; font-size: 13.5px; }
.btn { height: 34px; padding: 0 13px; border-radius: 8px; border: 1px solid var(--aak-border, #d0d7de); background: var(--aak-btn-bg, #fff); color: inherit; font-size: 13px; font-weight: 500; cursor: pointer; font-family: inherit; white-space: nowrap; transition: background .15s, opacity .15s; }
.btn:hover { background: var(--aak-btn-hover, #f3f4f6); }
.btn:disabled { opacity: .55; cursor: not-allowed; }
.btn.primary { background: var(--aak-accent, #2f7e6d); border-color: var(--aak-accent, #2f7e6d); color: #fff; font-weight: 600; }
.btn.primary:hover { filter: brightness(1.06); background: var(--aak-accent, #2f7e6d); }
.btn.primary:disabled { filter: none; opacity: .55; }
.linkbtn { border: 0; background: transparent; color: var(--aak-accent, #2f7e6d); font-size: 12.5px; cursor: pointer; padding: 2px 4px; font-family: inherit; }
.chips { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 8px; max-height: 132px; overflow-y: auto; }
.chip { display: inline-flex; align-items: center; gap: 6px; padding: 3px 6px 3px 9px; border-radius: 7px; background: var(--aak-chip-bg, #f2f5f7); border: 1px solid var(--aak-border-soft, #e6e8ec); font-size: 12px; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
.chip button { border: 0; background: transparent; cursor: pointer; color: var(--aak-muted, #57606a); font-size: 13px; line-height: 1; padding: 0 2px; }
.chip.model { font-family: inherit; cursor: pointer; padding: 3px 9px; }
.chip.model.on { background: color-mix(in srgb, var(--aak-accent, #2f7e6d) 14%, #fff); border-color: var(--aak-accent, #2f7e6d); color: var(--aak-accent, #2f7e6d); font-weight: 600; }
.dash { border: 1px dashed var(--aak-border, #d0d7de); border-radius: 9px; padding: 10px 12px; color: var(--aak-muted, #57606a); font-size: 12.5px; }
.model-list { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 8px; max-height: 140px; overflow-y: auto; }
.key-row { position: relative; }
.key-row .input { padding-right: 54px; }
.key-eye { position: absolute; right: 5px; top: 50%; transform: translateY(-50%); border: 0; background: transparent; color: var(--aak-muted, #57606a); font-size: 12px; cursor: pointer; padding: 4px 8px; border-radius: 6px; font-family: inherit; }
.key-eye:hover { background: var(--aak-tabs-bg, #eef0f3); color: var(--aak-text, #1f2328); }
.chip.model.on::before { content: "✓"; font-size: 11px; margin-right: 1px; }
details.adv { margin-top: 2px; }
details.adv summary { cursor: pointer; list-style: none; font-weight: 600; font-size: 13.5px; padding: 4px 0; user-select: none; }
details.adv summary::-webkit-details-marker { display: none; }
details.adv summary::after { content: "›"; display: inline-block; margin-left: 5px; transition: transform .15s; color: var(--aak-muted, #57606a); }
details.adv[open] summary::after { transform: rotate(90deg); }
.adv-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; padding-top: 8px; }
.foot { display: flex; justify-content: flex-end; gap: 8px; margin-top: 14px; padding-top: 12px; border-top: 1px solid var(--aak-border-soft, #eef0f3); }
.foot .btn { min-width: 74px; height: 36px; }
.msg { margin-top: 10px; font-size: 12.5px; line-height: 1.55; border-radius: 8px; padding: 8px 10px; display: none; word-break: break-word; }
.msg.show { display: block; }
.msg.err { background: #fff1f0; color: #a40e26; border: 1px solid #ffd6d3; }
.msg.ok { background: #eefaf6; color: #1c6b5a; border: 1px solid #bfe8dc; }
.loading { display: inline-block; width: 12px; height: 12px; border: 2px solid currentColor; border-right-color: transparent; border-radius: 50%; animation: spin .7s linear infinite; vertical-align: -2px; margin-right: 5px; }
@keyframes spin { to { transform: rotate(360deg); } }
@media (max-width: 420px) { .card { padding: 14px 14px 12px; border-radius: 12px; } .adv-grid { grid-template-columns: 1fr; } }
`;

  function h(tag, attrs, ...children) {
    const el = document.createElement(tag);
    if (attrs) for (const [k, v] of Object.entries(attrs)) {
      if (v === undefined || v === null || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
      else el.setAttribute(k, v === true ? '' : String(v));
    }
    for (const c of children.flat()) { if (c === undefined || c === null || c === false) continue; el.appendChild(typeof c === 'string' ? document.createTextNode(c) : c); }
    return el;
  }

  async function api(method, path, body) {
    let r;
    try {
      const headers = {};
      if (body) headers['content-type'] = 'application/json';
      if (TOKEN) headers['x-aak-token'] = TOKEN;
      r = await fetch(API + path, { method, headers, body: body ? JSON.stringify(body) : undefined });
    } catch (e) { throw Object.assign(new Error('无法连接本地设置服务（' + API + '）'), { code: 'network' }); }
    let j = null; try { j = await r.json(); } catch { /* ignore */ }
    if (!r.ok || (j && j.ok === false)) {
      const e = (j && j.error) || {};
      throw Object.assign(new Error(e.message || ('请求失败：HTTP ' + r.status)), { code: e.code || 'error', status: e.status, retryable: e.retryable });
    }
    return j || {};
  }

  function mount(host, options = {}) {
    if (!host) return null;
    const existing = host.__aakWidget; if (existing) existing.destroy();
    host.innerHTML = '';
    const shadow = host.attachShadow({ mode: 'open' });
    const style = document.createElement('style'); style.textContent = CSS; shadow.appendChild(style);
    const root = document.createElement('div'); shadow.appendChild(root);

    const st = {
      loading: true, saving: false, fetching: false, showKey: false,
      server: null, // state from server
      mode: 'preset', preset: 'deepseek', format: 'openai-completions', baseUrl: '',
      keyMode: 'env', apiKeyEnv: '', apiKey: '', envPresent: false,
      model: '', models: [], discovered: null,
      timeoutMs: '', maxRetries: '', advOpen: false,
      msg: null, // { kind, text }
      editMsg: '',
    };
    let destroyed = false;

    function applyServer(state) {
      const c = state.config || {};
      st.server = state;
      st.mode = c.mode || 'preset';
      st.preset = c.preset || 'deepseek';
      st.format = c.format || 'openai-completions';
      st.baseUrl = c.baseUrl || '';
      st.keyMode = c.keyMode || 'env';
      st.apiKeyEnv = c.apiKeyEnv || '';
      st.envPresent = Boolean(c.envPresent);
      st.apiKey = '';
      st.model = c.model || '';
      st.models = Array.isArray(c.models) ? c.models : [];
      st.timeoutMs = String(c.timeoutMs || '');
      st.maxRetries = String(c.maxRetries ?? '');
      st.discovered = null;
      st.editMsg = c.hasKey && st.keyMode === 'inline' ? '已保存密钥 ' + (c.keyMasked || '') + '，留空表示保持不变；输入新值将覆盖。' : '';
    }

    function payload() {
      const typedKey = String(st.apiKey || '').trim();
      const typedEnv = String(st.apiKeyEnv || '').trim();
      const keylessPreset = st.mode === 'preset' && PRESETS_KEYLESS.has(st.preset);
      const body = {
        preset: st.mode === 'preset' ? st.preset : undefined,
        format: st.format,
        baseUrl: st.baseUrl,
        // A typed key/env name always wins over the mode inferred from the stored state.
        keyMode: keylessPreset && !typedKey && !typedEnv ? 'none' : (typedKey ? 'inline' : (typedEnv ? 'env' : st.keyMode)),
        apiKey: typedKey || undefined,
        apiKeyEnv: typedEnv || undefined,
        model: st.model,
        models: st.models,
        timeoutMs: st.timeoutMs,
        maxRetries: st.maxRetries,
      };
      return { form: body };
    }

    function presetOf(id) { return (st.server?.presets || []).find((p) => p.id === id); }
    function formatOf(id) { return (st.server?.formats || []).find((f) => f.id === id); }

    function selectPreset(id, keepBase) {
      st.preset = id;
      const p = presetOf(id);
      if (!p) return;
      st.format = p.format;
      if (!keepBase) st.baseUrl = p.base;
      if (!st.apiKeyEnv || !st.apiKey) {
        // keep user's env name if they typed one; otherwise adopt preset env when switching
        if (!st.apiKeyEnv || (st.server?.presets || []).some((x) => x.env === st.apiKeyEnv)) st.apiKeyEnv = p.env || '';
      }
      st.envPresent = Boolean(p.env && p.env !== '' && (st.server?.presets || []).some((x) => x.id === id && x.envPresent));
      st.models = []; st.model = ''; st.discovered = null; st.msg = null;
      render();
    }

    async function fetchModels() {
      if (st.fetching || st.saving) return;
      st.fetching = true; st.msg = null; render();
      try {
        const res = await api('POST', '/models', { ...payload(), refresh: true });
        st.discovered = res.models || [];
        render();
      } catch (e) {
        st.msg = { kind: 'err', text: (e.code === 'config_error' ? '' : '获取模型失败：') + e.message };
        render();
      } finally { st.fetching = false; render(); }
    }

    async function save() {
      if (st.saving) return;
      st.saving = true; st.msg = null; render();
      try {
        const res = await api('POST', '/save', payload());
        st.saved = true;
        applyServer(res);
        st.showKey = false;
        st.msg = { kind: 'ok', text: '已保存' + (res.config?.ready ? '' : (res.config?.message ? '（' + res.config.message + '）' : '')) };
        if (typeof options.onSaved === 'function') { try { options.onSaved(res.config); } catch { /* ignore */ } }
        host.dispatchEvent(new CustomEvent('agent-api-kit:saved', { detail: res.config, bubbles: true, composed: true }));
      } catch (e) {
        st.msg = { kind: 'err', text: e.message };
      } finally { st.saving = false; render(); }
    }

    function modelSection() {
      const avail = Array.isArray(st.discovered) ? st.discovered.map((m) => m.id) : [];
      const picked = st.models;
      const list = picked.length ? picked : [];
      const children = [];
      children.push(h('div', { class: 'sec-head' },
        h('span', { class: 'sec-title' }, '模型', h('span', { style: 'color:#9aa4ae;font-weight:400;font-size:12px' }, list.length ? '（' + list.length + ' 个已选）' : '（自动）')),
        h('button', { type: 'button', class: 'btn', disabled: st.fetching || st.saving, onclick: fetchModels }, st.fetching ? h('span', null, h('span', { class: 'loading' }), '获取中…') : '获取可用模型')));
      if (!list.length) {
        children.push(h('div', { class: 'dash' }, '正在使用可用模型的全部；挑选或添加模型后，只提供列表中的模型'));
      } else {
        children.push(h('div', { class: 'chips' }, list.map((id) => h('span', { class: 'chip' }, id, h('button', { type: 'button', title: '移除', onclick: () => { st.models = st.models.filter((x) => x !== id); if (st.model === id) st.model = ''; render(); } }, '×')))));
      }
      if (avail.length) {
        children.push(h('div', { class: 'model-list' }, avail.map((id) => h('button', { type: 'button', class: 'chip model' + (list.includes(id) || st.model === id ? ' on' : ''), title: list.includes(id) ? '点击取消选择' : '加入模型列表', onclick: () => toggleModel(id) }, id))));
      } else if (st.discovered) {
        children.push(h('p', { class: 'hint' }, '该供应商没有返回可用模型。'));
      }
      if (list.length || (st.discovered && st.discovered.length)) {
        children.push(h('p', { class: 'hint' }, '点击模型可加入/移出列表；默认模型：',
          h('select', { class: 'input', style: 'height:28px;width:auto;min-width:120px;display:inline-block;margin-left:4px;font-size:12px', onchange: (e) => { st.model = e.target.value; render(); } },
            h('option', { value: '' }, '自动选第一个'),
            [...new Set([...(list.length ? list : avail), ...(st.model ? [st.model] : [])])].map((id) => h('option', { value: id, selected: st.model === id }, id)))));
      }
      return h('div', { class: 'row', style: 'margin-bottom:0' }, children);
    }
    function toggleModel(id) {
      if (st.models.includes(id)) { st.models = st.models.filter((x) => x !== id); if (st.model === id) st.model = ''; }
      else st.models = [...st.models, id];
      render();
    }

    function render() {
      if (destroyed) return;
      let body;
      if (st.loading) { body = h('div', { class: 'card' }, h('p', { class: 'desc', style: 'margin:0' }, '正在加载设置…')); root.replaceChildren(body); return; }
      const server = st.server || { presets: [], formats: [] };
      const preset = presetOf(st.preset) || server.presets[0];
      const modePresetKeyless = st.mode === 'preset' && preset && preset.env === '';
      const keyMode = modePresetKeyless && st.keyMode === 'env' ? 'none' : st.keyMode;

      const tabs = h('div', { class: 'tabs', role: 'tablist' },
        h('button', { type: 'button', class: 'tab' + (st.mode === 'preset' ? ' active' : ''), onclick: () => { if (st.mode !== 'preset') { st.mode = 'preset'; if (!st.preset) st.preset = 'deepseek'; selectPreset(st.preset); } } }, '第三方模型供应商'),
        h('button', { type: 'button', class: 'tab' + (st.mode === 'custom' ? ' active' : ''), onclick: () => { if (st.mode !== 'custom') { st.mode = 'custom'; st.msg = null; st.discovered = null; st.models = []; st.model = ''; render(); } } }, '自定义模型 API'));

      const desc = h('p', { class: 'desc' }, st.mode === 'preset'
        ? '从内置目录中选择 OpenAI、Anthropic、Kimi 等供应商，填入其 API 密钥即可使用。'
        : '填入任意兼容接口的 API 格式、Base URL 与密钥，模型会自动发现。');

      const providerRow = st.mode === 'preset'
        ? h('div', { class: 'row' },
            h('label', { class: 'f', for: 'aak-preset' }, '供应商'),
            h('select', { class: 'input', id: 'aak-preset', onchange: (e) => selectPreset(e.target.value) }, server.presets.map((p) => h('option', { value: p.id, selected: p.id === st.preset }, p.label + ' · ' + p.format))))
        : h('div', { class: 'row' },
            h('label', { class: 'f', for: 'aak-format' }, 'API 格式'),
            h('select', { class: 'input', id: 'aak-format', onchange: (e) => { st.format = e.target.value; st.discovered = null; st.msg = null; render(); } }, server.formats.map((f) => h('option', { value: f.id, selected: f.id === st.format }, f.label + ' (' + f.id + ')'))),
            h('p', { class: 'hint' }, (formatOf(st.format) || {}).hint || ''));

      const baseRow = h('div', { class: 'row' },
        h('label', { class: 'f', for: 'aak-base' }, 'Base URL', st.mode === 'preset' ? h('span', { class: 'req' }, '') : h('span', { class: 'req' }, '*')),
        h('input', { class: 'input', id: 'aak-base', type: 'url', spellcheck: 'false', placeholder: (formatOf(st.format) || {}).base || 'https://…', value: st.baseUrl, oninput: (e) => { st.baseUrl = e.target.value; } }));

      // key section
      const needsKey = (formatOf(st.format) || {}).key !== false && !(st.mode === 'preset' && preset && PRESETS_KEYLESS.has(st.preset));
      let keyBlock;
      if (st.mode === 'preset' && !needsKey) {
        keyBlock = [h('div', { class: 'row' }, h('label', { class: 'f' }, 'API 密钥'), h('div', { class: 'dash' }, '该供应商无需 API 密钥（本地服务）。'))];
      } else if (st.mode === 'preset') {
        const envName = st.apiKeyEnv || preset.env || '';
        st.apiKeyEnv = envName;
        const envOk = Boolean(envName && (st.envPresent || (preset.envPresent && envName === preset.env)));
        keyBlock = [
          h('div', { class: 'row' },
            h('label', { class: 'f', for: 'aak-key' }, 'API 密钥', h('span', { class: 'req' }, '*')),
            h('input', { class: 'input', id: 'aak-key', type: 'password', autocomplete: 'off', value: st.apiKey, placeholder: '留空使用环境认证（' + (envName || 'API_KEY') + '）', oninput: (e) => { st.apiKey = e.target.value; } }),
            st.apiKey ? null : h('p', { class: 'hint' + (envOk ? ' ok' : ' warn') }, envOk ? '已检测到环境变量 ' + envName + '。' : (envName ? '未检测到环境变量。请填写 API 密钥，或设置环境变量 ' + envName + '。' : '请填写 API 密钥。'))),
        ];
      } else {
        keyBlock = [
          h('div', { class: 'row' },
            h('label', { class: 'f', for: 'aak-key' }, 'API 密钥', h('span', { class: 'req' }, needsKey ? '*' : '')),
            h('div', { class: 'key-row' },
              h('input', { class: 'input', id: 'aak-key', type: st.showKey ? 'text' : 'password', autocomplete: 'off', value: st.apiKey, placeholder: 'sk-…', oninput: (e) => { st.apiKey = e.target.value; } }),
              h('button', { type: 'button', class: 'key-eye', title: st.showKey ? '隐藏' : '显示', 'aria-label': st.showKey ? '隐藏 API 密钥' : '显示 API 密钥', onclick: () => { const caret = st.apiKey; st.showKey = !st.showKey; render(); if (caret) { const inp = root.querySelector('#aak-key'); if (inp) { inp.focus(); try { inp.setSelectionRange(inp.value.length, inp.value.length); } catch { /* ignore */ } } } } }, st.showKey ? '隐藏' : '显示')),
            st.editMsg ? h('p', { class: 'hint' }, st.editMsg) : null),
          h('div', { class: 'row' },
            h('label', { class: 'f', for: 'aak-keyenv' }, '环境变量名', h('span', { style: 'font-weight:400;color:#9aa4ae;font-size:12px' }, '可选，优先于留空的密钥')),
            h('input', { class: 'input', id: 'aak-keyenv', type: 'text', spellcheck: 'false', value: st.apiKeyEnv, placeholder: '例如 MY_API_KEY', oninput: (e) => { st.apiKeyEnv = e.target.value; } })),
        ];
      }

      const adv = h('details', { class: 'adv', open: st.advOpen || undefined, ontoggle: (e) => { st.advOpen = e.target.open; } },
        h('summary', null, '高级设置'),
        h('div', { class: 'adv-grid' },
          h('div', null, h('label', { class: 'f', for: 'aak-timeout' }, '超时 (ms)'), h('input', { class: 'input', id: 'aak-timeout', type: 'number', min: 1000, max: 3600000, placeholder: '120000', value: st.timeoutMs, oninput: (e) => { st.timeoutMs = e.target.value; } })),
          h('div', null, h('label', { class: 'f', for: 'aak-retries' }, '最大重试次数'), h('input', { class: 'input', id: 'aak-retries', type: 'number', min: 0, max: 10, placeholder: '2', value: st.maxRetries, oninput: (e) => { st.maxRetries = e.target.value; } }))));
      const msgEl = st.msg ? h('div', { class: 'msg show ' + (st.msg.kind === 'ok' ? 'ok' : 'err') }, st.msg.text) : null;
      const foot = h('div', { class: 'foot' },
        h('button', { type: 'button', class: 'btn', disabled: st.saving, onclick: async () => { try { const s = await api('GET', '/state'); applyServer(s); st.msg = null; render(); } catch (e) { st.msg = { kind: 'err', text: e.message }; render(); } } }, '取消'),
        h('button', { type: 'button', class: 'btn primary', disabled: st.saving, onclick: save }, st.saving ? h('span', null, h('span', { class: 'loading' }), '保存中…') : '保存'));

      const card = h('div', { class: 'card', role: 'group', 'aria-label': 'agent-api-kit 模型接入设置' },
        tabs, desc, providerRow, baseRow, keyBlock, h('hr', { class: 'hr' }), modelSection(), st.msg ? h('hr', { class: 'hr' }) : null, msgEl, h('hr', { class: 'hr' }), adv, foot);
      root.replaceChildren(card);
    }

    const PRESETS_KEYLESS = new Set(['ollama', 'lmstudio']);

    (async () => {
      try { const s = await api('GET', '/state'); if (destroyed) return; applyServer(s); if (s.config && s.config.exists) { st.msg = s.config.ready ? null : (s.config.message ? { kind: 'err', text: s.config.message } : null); } }
      catch (e) { st.msg = { kind: 'err', text: e.message }; }
      st.loading = false; render();
    })();

    host.__aakWidget = { destroy() { destroyed = true; host.innerHTML = ''; host.__aakWidget = null; }, get state() { return st; } };
    return host.__aakWidget;
  }

  window.AgentApiKit = { mount, base: API };
  function autoMount() {
    document.querySelectorAll('[data-agent-api-kit]').forEach((el) => { if (!el.__aakWidget) mount(el); });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', autoMount); else autoMount();
})();
