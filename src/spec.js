/**
 * agent-api-kit · pure-data spec: supported API formats and provider presets.
 * No Node imports — safe to reuse in browsers and in the embed widget.
 */

/** Supported API formats (wire protocols). `base` is the default base URL, `key` whether a key is required. */
export const SPEC = Object.freeze({
  'openai-completions': { label: 'OpenAI Chat Completions', hint: 'OpenAI 及所有兼容接口（DeepSeek、通义、Kimi、OpenRouter、Groq 等）', base: 'https://api.openai.com/v1', key: true },
  'openai-responses': { label: 'OpenAI Responses', hint: 'OpenAI /responses 端点（reasoning、function_call 输出项）', base: 'https://api.openai.com/v1', key: true },
  'anthropic-messages': { label: 'Anthropic Messages', hint: 'Claude /v1/messages（x-api-key + anthropic-version）', base: 'https://api.anthropic.com/v1', key: true },
  'google-gemini': { label: 'Google Gemini', hint: 'Gemini generateContent / streamGenerateContent', base: 'https://generativelanguage.googleapis.com/v1beta', key: true },
  'ollama': { label: 'Ollama', hint: '本地 Ollama 原生 /api/chat 与 /api/tags', base: 'http://localhost:11434', key: false },
});

export const FORMAT_ALIASES = Object.freeze({
  openai: 'openai-completions', 'chat-completions': 'openai-completions', completions: 'openai-completions',
  responses: 'openai-responses', 'openai-responses': 'openai-responses',
  anthropic: 'anthropic-messages', claude: 'anthropic-messages', messages: 'anthropic-messages',
  gemini: 'google-gemini', google: 'google-gemini', 'google-gemini': 'google-gemini',
  ollama: 'ollama',
});

/** Built-in provider presets: format + base URL + env var for the key. `key:false` means no key needed. */
export const PRESETS = Object.freeze({
  openai: { label: 'OpenAI', format: 'openai-completions', base: 'https://api.openai.com/v1', env: 'OPENAI_API_KEY' },
  deepseek: { label: 'DeepSeek', format: 'openai-completions', base: 'https://api.deepseek.com', env: 'DEEPSEEK_API_KEY' },
  anthropic: { label: 'Anthropic (Claude)', format: 'anthropic-messages', base: 'https://api.anthropic.com/v1', env: 'ANTHROPIC_API_KEY' },
  gemini: { label: 'Google Gemini', format: 'google-gemini', base: 'https://generativelanguage.googleapis.com/v1beta', env: 'GEMINI_API_KEY' },
  openrouter: { label: 'OpenRouter', format: 'openai-completions', base: 'https://openrouter.ai/api/v1', env: 'OPENROUTER_API_KEY' },
  moonshot: { label: 'Moonshot (Kimi)', format: 'openai-completions', base: 'https://api.moonshot.cn/v1', env: 'MOONSHOT_API_KEY' },
  dashscope: { label: '阿里云百炼（通义）', format: 'openai-completions', base: 'https://dashscope.aliyuncs.com/compatible-mode/v1', env: 'DASHSCOPE_API_KEY' },
  zhipu: { label: '智谱 GLM', format: 'openai-completions', base: 'https://open.bigmodel.cn/api/paas/v4', env: 'ZHIPU_API_KEY' },
  siliconflow: { label: 'SiliconFlow 硅基流动', format: 'openai-completions', base: 'https://api.siliconflow.cn/v1', env: 'SILICONFLOW_API_KEY' },
  groq: { label: 'Groq', format: 'openai-completions', base: 'https://api.groq.com/openai/v1', env: 'GROQ_API_KEY' },
  mistral: { label: 'Mistral', format: 'openai-completions', base: 'https://api.mistral.ai/v1', env: 'MISTRAL_API_KEY' },
  xai: { label: 'xAI (Grok)', format: 'openai-completions', base: 'https://api.x.ai/v1', env: 'XAI_API_KEY' },
  ollama: { label: 'Ollama（本地）', format: 'ollama', base: 'http://localhost:11434', env: '', key: false },
  lmstudio: { label: 'LM Studio（本地）', format: 'openai-completions', base: 'http://localhost:1234/v1', env: 'LMSTUDIO_API_KEY', key: false },
  ark: { label: '火山引擎方舟（豆包）', format: 'openai-completions', base: 'https://ark.cn-beijing.volces.com/api/v3', env: 'ARK_API_KEY' },
  qianfan: { label: '百度智能云千帆', format: 'openai-completions', base: 'https://qianfan.baidubce.com/v2', env: 'QIANFAN_API_KEY' },
  hunyuan: { label: '腾讯云混元', format: 'openai-completions', base: 'https://api.hunyuan.cloud.tencent.com/v1', env: 'HUNYUAN_API_KEY' },
  minimax: { label: 'MiniMax', format: 'openai-completions', base: 'https://api.minimaxi.com/v1', env: 'MINIMAX_API_KEY' },
  baichuan: { label: '百川智能', format: 'openai-completions', base: 'https://api.baichuan-ai.com/v1', env: 'BAICHUAN_API_KEY' },
  together: { label: 'Together AI', format: 'openai-completions', base: 'https://api.together.xyz/v1', env: 'TOGETHER_API_KEY' },
  fireworks: { label: 'Fireworks AI', format: 'openai-completions', base: 'https://api.fireworks.ai/inference/v1', env: 'FIREWORKS_API_KEY' },
  deepinfra: { label: 'DeepInfra', format: 'openai-completions', base: 'https://api.deepinfra.com/v1/openai', env: 'DEEPINFRA_API_KEY' },
  perplexity: { label: 'Perplexity', format: 'openai-completions', base: 'https://api.perplexity.ai', env: 'PERPLEXITY_API_KEY' },
  cerebras: { label: 'Cerebras', format: 'openai-completions', base: 'https://api.cerebras.ai/v1', env: 'CEREBRAS_API_KEY' },
});

/** Canonicalise a format name or alias. Returns null when unknown. */
export function normalizeFormat(input) {
  if (typeof input !== 'string') return null;
  const k = input.trim().toLowerCase();
  if (Object.prototype.hasOwnProperty.call(SPEC, k)) return k;
  if (Object.prototype.hasOwnProperty.call(FORMAT_ALIASES, k)) return FORMAT_ALIASES[k];
  return null;
}

export function formatLabel(format) {
  return SPEC[format]?.label || format;
}
