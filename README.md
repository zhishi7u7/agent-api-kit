# agent-api-kit

> **给 Agent 用的可嵌入大模型 API 接入小模块。** 一份配置（API 格式 + Base URL + 密钥）+ 一个函数，自动发现模型、统一对话/流式/工具循环，还带一张可嵌进任何页面的设置卡片。
> 零依赖，Node >= 20，单文件核心（同构，无顶层 Node 导入）。

<p>
  <a href="#features"><img alt="零依赖" src="https://img.shields.io/badge/%E9%9B%B6%E4%BE%9D%E8%B5%96-0-2f7e6d" /></a>
  <a href="#许可"><img alt="MIT 许可" src="https://img.shields.io/badge/%E8%AE%B8%E5%8F%AF-MIT-2f7e6d" /></a>
  <a href="#"><img alt="Node ≥ 20" src="https://img.shields.io/badge/Node%20%E2%89%A520-111827" /></a>
  <a href="#supported-api-formats"><img alt="API 格式" src="https://img.shields.io/badge/API%E6%A0%BC%E5%BC%8F-5-111827" /></a>
  <a href="#built-in-provider-presets"><img alt="供应商预设" src="https://img.shields.io/badge/%E4%BE%9B%E5%BA%94%E5%95%86%E9%A2%84%E8%AE%BE-24-111827" /></a>
</p>

---

## 为什么

每个 Agent 项目开头都要重复一遍：填 API Key、填 Base URL、选 API 格式（OpenAI Chat？Responses？Anthropic？Gemini？Ollama？）、拉模型列表、拼消息体、解析 SSE、处理工具调用、重试。**agent-api-kit 把这些收进一个可复用的接入层**：

- **一个配置 = 一个供应商**：`format` + `baseUrl` + `apiKey` / `apiKeyEnv`，其余（模型发现、消息映射、流式解析、工具调用格式转换、重试）自动完成。
- **5 种线上协议** 一套统一接口：`chat() / stream() / ask() / askStream() / listModels() / stats()`。
- **一条龙 Agent 能力**：`runTools()` 工具循环、`extractJson()` 结构化输出、`fallbackModels` 模型级回退。
- **嵌入到自己的页面**：一张 Shadow DOM 隔离的设置卡片，页面只放一个 `<div>` 和一个 `<script>`；服务端一行 `if (ui.handle(req, res)) return`。
- **零运行时依赖**、单文件核心、TypeScript 类型声明、全本地 mock 测试（不需要外网/真实密钥）。

<a id="features"></a>
## 特性

| 能力 | 说明 |
| --- | --- |
| 5 种 API 格式 | `openai-completions`（OpenAI 及一切兼容端点）、`openai-responses`、`anthropic-messages`、`google-gemini`、`ollama` 原生 API |
| 24 个内置预设 | deepseek、openai、anthropic、gemini、openrouter、moonshot、dashscope、zhipu、siliconflow、groq、mistral、xai、ollama、lmstudio、ark（方舟/豆包）、qianfan（千帆）、hunyuan、minimax、baichuan、together、fireworks、deepinfra、perplexity、cerebras；别名 `claude`/`qwen`/`kimi`/`doubao` 等 |
| 自动获取模型 | 按格式调用 `/models`、`/api/tags`；统一 `ModelInfo[]`；兼容裸数组 / `{data:[]}`；`has_more + last_id` / `pageToken` 自动翻页；内存缓存 + 磁盘 TTL 缓存 + 自定义 `store`；`refresh` 强制刷新；联网失败回退静态 `models` / 过期缓存；并发去重 |
| 统一对话 | `chat()` / `stream()` / `ask()` / `askStream()`；统一 `text`、`reasoning`、`toolCalls`（保留 `rawArguments`）、`usage`、`finishReason`；默认系统提示词；模型缺省时自动选聊天模型（跳过 embedding 等） |
| 流式 | 标准事件：`start → text-delta / reasoning-delta → tool-call-start / tool-call-delta / tool-call-end → usage → finish`；`collectStream()` 聚合为 `ChatResponse`；**流空闲超时**（默认 120s，可关） |
| 工具调用 | 5 种格式 tools / tool_choice / tool 结果消息双向转换；Anthropic `tool_use`/`tool_result`、Gemini `functionCall`/`functionResponse`、Ollama `tool_calls`；**`runTools()` 开箱即用的 Agent 工具循环** |
| 结构化输出 | `extractJson()`：自动处理 json 围栏代码块、前后说明、嵌套括号、字符串内的括号、尾逗号、注释、弯引号；可关闭修复 |
| 多模态 | user 消息支持 image base64 / URL，转换为 OpenAI `image_url`、Anthropic base64/url source、Gemini `inlineData`/`fileData`、Ollama `images` |
| 推理强度 | 请求级 `reasoning: { effort, budgetTokens, summary }` 映射到 OpenAI `reasoning_effort`、Anthropic thinking budget（自动上调 `max_tokens`、省略 `temperature`）、Gemini `thinkingConfig`、Ollama `think` |
| 模型级回退 | `fallbackModels: [...]`：`chat` 遇到可重试/认证/网络/5xx 自动换下一个模型；`stream` 只在**尚未产出事件前**切换（已开始输出后不切） |
| 健壮性 | 类型化 `ApiKitError`（auth / rate_limit / overloaded / context_overflow / timeout / network / stream / unsupported_feature / max_steps…）；401 不重试；429/5xx 指数退避 + jitter + 尊重 `Retry-After`（>30s 直接抛）；超时、`AbortSignal`；`requestId` 提取；上游回显密钥自动打码 |
| 可观测 | `stats()`：调用次数、stream 次数、错误数、累计 token、最近延迟/首事件延迟、最近错误；`info()` 脱敏配置摘要 |
| 嵌入设置卡片 | 两栏（第三方供应商预设 / 自定义 API）、API 格式与说明、Base URL、密钥（显示/隐藏）、获取并挑选模型、默认模型、高级设置（超时/重试）、保存；Shadow DOM 隔离 + CSS 变量换肤；窄屏自适应 |
| UI 服务端 | `createApiKitUi()`：`ui.handle(req, res)` 同步识别路由；`/embed.js`、`/state`、`/save`、`/models`；访问令牌 `token`、`cors`、CSRF 拦截（要求 `application/json`，拒绝 `text/plain` 跨站表单）、请求体上限、保存时保留表单外高级键 |
| 工程 | ESM + JSDoc，`types/index.d.ts` 完整类型；同构核心（Node 自动 0600 磁盘缓存；浏览器可传 `store`）；零依赖；38 项本地测试 |

## 界面预览

嵌入到任意页面后就是一张约 480px 宽的卡片（Shadow DOM 隔离，无框架、无构建）：

| 初始 | 自定义 API + 获取模型 |
| --- | --- |
| ![初始](docs/embed-1-initial.png) | ![获取模型](docs/embed-2-models.png) |
| **保存成功** | **校验失败（就地提示，不写盘）** |
| ![已保存](docs/embed-3-saved.png) | ![错误](docs/embed-4-error.png) |

窄屏（360px）自动单列、无横向溢出；实时宿主页面见 `docs/embed-live-host.png` / `docs/embed-5-mobile.png`。

## 安装 / 使用

零依赖，直接用 Node 20+：

```sh
# 作为本地依赖 / 直接拷贝 src、web、types 到你的项目
npm install ./agent-api-kit      # 或在你的项目里用 file: 路径 / git 依赖
```

### 1) 在 Agent 代码里（最少 3 行）

```js
import { createApiKit, extractJson, collectStream } from 'agent-api-kit'

const kit = createApiKit({
  preset: 'deepseek',                    // 或 format: 'openai-completions' + baseUrl
  apiKeyEnv: 'DEEPSEEK_API_KEY',          // 密钥从环境变量读；也支持 apiKey: 'sk-…' / 'env:VAR'
  model: 'deepseek-chat',                 // 缺省：自动选发现到的第一个聊天模型
  fallbackModels: ['deepseek-reasoner'],   // 主模型失败时按顺序尝试
  system: '你是一个简洁的中文助手。',       // 默认系统提示词（options.system 可覆盖）
})

// 自动获取模型（首次联网，之后走缓存；refresh: true 强制刷新）
const models = await kit.listModels()

// 非流式
const res = await kit.ask('用一句话解释 429')
console.log(res.text, res.usage)

// 流式：标准事件
for await (const ev of kit.stream('写一首关于秋天的诗')) {
  if (ev.type === 'text-delta') process.stdout.write(ev.text)
  else if (ev.type === 'reasoning-delta') process.stderr.write(ev.text)
}
const full = await collectStream(kit.stream('只回复两个字：收到')) // 或聚合为 ChatResponse
```

```js
// 工具循环：模型请求工具 → 本地执行 → 结果回传 → 直到给出最终答案
const loop = await kit.runTools('上海和北京天气怎么样？', {
  tools: [{
    name: 'get_weather', description: '查天气',
    parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] },
  }],
  run: { get_weather: ({ city }) => ({ city, temperatureC: city === '上海' ? 22 : 15 }) }, // 或单个 async 回调
  maxSteps: 8,                                                                              // 默认 8；超过抛 code='max_steps'
  onStep: ({ step, toolResults }) => console.log(step, toolResults),
})
console.log(loop.text, loop.steps, loop.usage)

// 结构化输出：自动处理 json 围栏、前后说明、尾逗号、注释、字符串内括号
const r = await kit.chat('用 JSON 返回 {city, temperatureC}', { responseFormat: { type: 'json_object' } })
const { value } = extractJson(r.text)
```

> 浏览器 / 非 Node 运行时：核心模块无顶层 Node 导入，`createApiKit(cfg, { fetch: myFetch, store: { get, set } })` 可用（Node 自动用 0600 磁盘缓存；其他环境可传 `store`，如 localStorage 适配）。

### 2) 嵌入到自己的页面（一张小卡片）

```js
// host-server.mjs — 已有的 http / Express 服务都行
import http from 'node:http'
import { createApiKitUi } from 'agent-api-kit/ui'

const ui = createApiKitUi({ configPath: './data/agent-models.json' })
http.createServer((req, res) => {
  if (ui.handle(req, res)) return      // /api-kit/* 交给模块；其余走你自己的路由
  // … 你的页面和接口
}).listen(4400)
```

```html
<!-- 任意页面、任意位置，宽度自适应（最多 480px 的一张卡片） -->
<div data-agent-api-kit></div>
<script type="module" src="/api-kit/embed.js"></script>
```

```js
// 也支持手动挂载与事件
import '/api-kit/embed.js'
const widget = window.AgentApiKit.mount(document.querySelector('#my-slot'))
document.addEventListener('agent-api-kit:saved', (e) => console.log('已保存', e.detail))
```

卡片：**两栏（第三方模型供应商 / 自定义模型 API）** · **供应商或 API 格式** · **Base URL** · **API 密钥**（留空用环境变量并检测提示；直接填写带显示/隐藏）· **模型**（获取可用模型 → 点击挑选 → 选默认）· **高级设置**（超时 / 最大重试）· **保存 / 取消**。样式在 Shadow DOM 内，可用 CSS 变量换肤：`--aak-accent`、`--aak-bg`、`--aak-border`、`--aak-text`、`--aak-muted`。

最小示例 [examples/host-server.mjs](examples/host-server.mjs)：

```sh
node examples/host-server.mjs   # 打开 http://127.0.0.1:4400
```

**服务端接口（`createApiKitUi`）**

| 方法 & 路径 | 作用 |
| --- | --- |
| `GET /api-kit/embed.js` | 嵌入式卡片脚本（始终公开） |
| `GET /api-kit/state` | 当前配置状态（密钥只返回掩码，绝不返回明文） |
| `POST /api-kit/save` | 保存表单；写配置文件 0600，返回新状态 |
| `POST /api-kit/models` | 用当前表单（或已保存配置）调模型目录接口获取可用模型；不会写配置 |

选项：`configPath`（默认 `AGENT_API_KIT_CONFIG` 或 `~/.agent-api-kit/config.json`）、`prefix`（默认 `/api-kit`）、`env`、`fetch`、`cacheDir`、`cache`、`onRetry`、`maxBodyBytes`（默认 128 KiB）、`token`（启用访问令牌：除 `embed.js` 外所有接口要求 `x-aak-token` 头或 `?token=`；`embedHtml()` 会自动带上），`cors`（按请求 Origin 反射 `Access-Control-Allow-Origin`）。

**安全**：`POST` 要求 `Content-Type: application/json`（拒绝 `text/plain` 跨站表单）；密钥推荐用环境变量（面板只存变量名 `apiKeyEnv`），也支持直接填写并保存为 0600 文件；任何状态/错误不返回明文密钥，上游回显的密钥自动打码；同一供应商再次保存会保留表单外的高级配置键（`headers`、`query`、`fallbackModels`、`system`、`extraBody` 等）。

<a id="supported-api-formats"></a>
### 支持的 API 格式

| format | 默认 baseUrl | 鉴权 | 对话端点 | 模型发现 |
| --- | --- | --- | --- | --- |
| `openai-completions` | https://api.openai.com/v1 | `Authorization: Bearer <key>` | `POST {base}/chat/completions` | `GET {base}/models`（`data[]`/裸数组，`has_more+last_id` 翻页） |
| `openai-responses` | https://api.openai.com/v1 | Bearer | `POST {base}/responses` | 同 `/models` |
| `anthropic-messages` | https://api.anthropic.com/v1 | `x-api-key` + `anthropic-version: 2023-06-01` | `POST {base}/messages` | `GET {base}/models?limit=1000`（`has_more+after_id` 翻页） |
| `google-gemini` | https://generativelanguage.googleapis.com/v1beta | `x-goog-api-key` | `POST {base}/models/{model}:generateContent`；流式 `:streamGenerateContent?alt=sse` | `GET {base}/models?pageSize=1000`（`nextPageToken`，只保留 `generateContent`） |
| `ollama` | http://localhost:11434 | 无需（可选 Bearer） | `POST {base}/api/chat`（流式 NDJSON） | `GET {base}/api/tags` |

格式别名（大小写不敏感）：`openai` / `chat-completions` → `openai-completions`；`responses` → `openai-responses`；`anthropic` / `claude` → `anthropic-messages`；`gemini` / `google` → `google-gemini`。

> `format` 指的是**线上协议**而不是背后的模型家族：通过只暴露 OpenAI 格式的第三方网关调用 Claude / Gemini 时，`format` 仍填 `openai-completions` + 网关的 `baseUrl`。

<a id="built-in-provider-presets"></a>
### 内置供应商预设（`preset`）

deepseek、openai、anthropic、gemini、openrouter、moonshot、dashscope（阿里云百炼）、zhipu（智谱 GLM）、siliconflow、groq、mistral、xai、ollama、lmstudio、ark（火山引擎方舟/豆包）、qianfan（百度千帆）、hunyuan（腾讯混元）、minimax、baichuan、together、fireworks、deepinfra、perplexity、cerebras。

别名：`google`→gemini、`claude`→anthropic、`qwen`→dashscope、`kimi`→moonshot、`doubao`/`volcengine`→ark、`wenxin`/`baidu`→qianfan、`tencent`→hunyuan 等。预设只提供默认值（`format`/`baseUrl`/环境变量名），显式字段永远覆盖预设；任意自定义端点用 `format` + `baseUrl` 即可。

## 配置参考

### 配置文件（`createApiKitUi` 使用）

保存格式就是一个供应商对象（也兼容 `{ providers: { … } }` 形式，会取 `defaultProvider` 或第一个）：

```json
{
  "preset": "deepseek",
  "apiKeyEnv": "DEEPSEEK_API_KEY",
  "model": "deepseek-chat",
  "timeoutMs": 120000,
  "maxRetries": 2
}
```

### 传给 `createApiKit(config, options?)` 的字段

| 字段 | 说明 |
| --- | --- |
| `preset` | 内置预设名（提供默认 `format`、`baseUrl`、键名环境变量） |
| `format` | `openai-completions` / `openai-responses` / `anthropic-messages` / `google-gemini` / `ollama`（支持别名） |
| `baseUrl` | 根地址；Anthropic/Gemini 若只填域名自动补 `/v1` / `/v1beta`，去尾斜杠 |
| `apiKey` | 直接填密钥、或 `"env:VAR"`；⚠️ 不要提交进仓库 |
| `apiKeyEnv` | 环境变量名（推荐）；优先级：`apiKey` → `apiKeyEnv` → 预设的默认环境变量 |
| `auth` | `"none"` 表示不需要密钥（如本地服务）；`"required"` 强制要求 |
| `model` / `defaultModel` | 默认聊天模型 |
| `models` | 静态模型 id 列表；联网获取失败且 `allowStatic` 时作为回退，或直接只服务这些模型 |
| `headers` | 附加请求头；值支持 `"${ENV}"` 插值（缺失即 `config_error`） |
| `query` | 附加到所有请求 URL 的 query 参数 |
| `timeoutMs` | 单次请求超时（默认 120000） |
| `streamIdleTimeoutMs` | 流式响应无新数据的最长等待；超时抛 `timeout`（默认 120000，0 关闭） |
| `maxRetries` | 可重试错误的最大重试次数（默认 2，0–10） |
| `retry` | `{ baseDelayMs: 500, maxDelayMs: 20000, jitter: 0.25 }` |
| `cacheTtlMs` | 模型目录缓存 TTL（默认 24h） |
| `system` | 默认系统提示词（请求级 `options.system` 可覆盖） |
| `fallbackModels` | 主模型失败时依次尝试的模型 id 列表 |
| `extraBody` | 浅合并进每个请求体（供应商私有字段透传） |

`options`（第二个参数）：`fetch`、`env`（默认 `process.env`）、`cacheDir`、`cache: false`（关闭缓存）、`store: { get, set }`（自定义缓存后端，如浏览器 localStorage）、`onRetry({ attempt, delayMs, error })`。

环境变量：`AGENT_API_KIT_CONFIG`（配置文件路径）、`AGENT_API_KIT_HOME`（配置根目录）、`AGENT_API_KIT_CACHE_DIR`（模型缓存目录）。

## 核心 API

```js
const kit = createApiKit(configOrJsonString, { fetch?, env?, cacheDir?, cache?, store?, onRetry? })

kit.version            // '0.5.0'
kit.info()             // 脱敏摘要：{ version, ready, format, label, preset, baseUrl, model, models, requiresApiKey, hasApiKey, keyMasked, keyEnv, keySource, timeoutMs, streamIdleTimeoutMs, maxRetries }
kit.update(patch)      // 运行时改配置并重置缓存（切 format 会自动清掉旧 baseUrl/preset）
kit.listModels({ refresh, allowStatic, staleOnError, signal })  // Promise<ModelInfo[]>
kit.chat(messages, opts)             // Promise<ChatResponse>
kit.stream(messages, opts)           // AsyncGenerator<StreamEvent>
kit.ask(prompt, opts)                // 字符串 prompt 封装 = chat
kit.askStream(prompt, opts)          // 字符串 prompt 封装 = stream
kit.runTools(messages, opts)         // Agent 工具循环 → { text, messages, steps, toolCalls, usage, response }
kit.stats()                          // { calls, streamCalls, errors, inputTokens, outputTokens, totalTokens, lastUsage, lastLatencyMs, lastFirstEventMs, lastError }
```

`messages` 可以是消息数组或单个字符串（视为一条 user 消息）。

**请求选项 `opts`**：`model, system, maxTokens, temperature, topP, stop, tools: [{ name, description?, parameters?, strict? }], toolChoice: 'auto'|'none'|'required'|{name}, responseFormat: {type:'text'}|{type:'json_object'}|{type:'json_schema',name,schema,strict?}, reasoning: { effort:'none'|'minimal'|'low'|'medium'|'high', budgetTokens?, summary? }, extraBody, signal`。

**消息 `Message`**：

```js
{ role: 'system' | 'developer' | 'user' | 'assistant' | 'tool',
  content: '文本' | [
    { type: 'text', text },
    { type: 'image', data: '<base64>', mediaType: 'image/png' },  // 或 { type:'image', url:'https://…' }
  ] | '',
  name?, toolCallId?, toolCalls?: [{ id, name, arguments }] }
```

**响应 `ChatResponse`**：

```js
{ id?, format, model, text, reasoning?,
  toolCalls: [{ id, name, arguments, rawArguments? }],
  finishReason: 'stop'|'length'|'tool_calls'|'content_filter'|'error'|'unknown',
  rawFinishReason?, usage?: { inputTokens, outputTokens, totalTokens, cachedInputTokens?, reasoningTokens? } }
```

**模型 `ModelInfo`**：`{ id, name, contextWindow?, maxOutputTokens?, capabilities?: { vision?, tools?, reasoning? }, createdAt?, ownedBy? }`。

**流式事件 `StreamEvent`**：

```js
{ type: 'start', format, id?, model? }
{ type: 'text-delta', text }
{ type: 'reasoning-delta', text }
{ type: 'tool-call-start', index, id, name }
{ type: 'tool-call-delta', index, argumentsDelta }         // 原始 JSON 文本片段
{ type: 'tool-call-end', index, id, name, arguments, rawArguments? }
{ type: 'usage', usage }
{ type: 'finish', reason, usage? }
```

顺序：`start` 最先 → 各 delta → 未结束的 tool call 的 `tool-call-end` → `finish`。解析/上游错误直接抛 `ApiKitError`。

**工具循环 `runTools(messages, opts)`**：

```js
const result = await kit.runTools('查天气', {
  tools: [ … ],                 // 可用工具声明（发给模型）
  run: { get_weather: ({ city }) => … },   // 或单个回调 run(call, { step, messages, response })
  maxSteps: 8,                 // 默认 8；超过抛 code='max_steps'
  onStep: ({ step, response, toolResults }) => {},
})
// result = { text, messages, steps, toolCalls, usage, response }
```

- 工具回调抛异常 → 以 `{ error: 'tool … failed: …' }` 回传给模型，不中断循环；未声明的工具名 → `{ error: 'unknown tool: …' }`。
- 非字符串结果自动 `JSON.stringify`。`opts` 中其余 `ChatOptions`（`model/temperature/signal…`）透传给每一步。

**结构化输出 `extractJson(input, { repair = true })`**：从模型回答（字符串或 `ChatResponse`）中提取第一个 JSON 值，返回 `{ value, raw, text }`；处理围栏代码块、前后说明、字符串里的括号、尾逗号、注释、弯引号；`repair: false` 关闭修复；失败抛 `invalid_response`。

**`fallbackModels` 语义**：`chat` 对可重试/认证/网络/5xx 错误依次尝试下一个模型；`stream` 只在还没产出任何事件前切换模型，一旦开始输出就不再切换。`aborted`、`config_error` 不重试。

**错误 `ApiKitError`**（`code / status / retryable / retryAfterMs? / requestId? / body?`，`toJSON()` 不含密钥）：

| code | 触发 | 可重试 |
| --- | --- | --- |
| `config_error` | 配置/密钥缺失、格式未知、参数非法 | 否 |
| `auth_error` | HTTP 401/403 | 否 |
| `rate_limit` | HTTP 429，带 `retryAfterMs` | 是 |
| `overloaded` | HTTP 529 或 500/503 且为过载消息 | 是 |
| `server_error` | 其它 5xx | 是 |
| `timeout` | 请求超时 / 流空闲超时 | 请求超时可重试；流内空闲超时不重试 |
| `network` | 连接/DNS/流中断 | 是 |
| `bad_request` / `not_found` | 其它 4xx / 404 | 否 |
| `context_overflow` | 400/413/422 且消息为上下文超限 | 否 |
| `stream_error` / `invalid_response` | 流解析失败 / 上游响应非法 | 否 |
| `unsupported_feature` | 该格式不支持所请求选项 | 否 |
| `aborted` | 外部 `AbortSignal` 取消 | 否 |
| `max_steps` | `runTools` 超出 `maxSteps` | 否 |

重试延迟 = `min(maxDelayMs, baseDelayMs·2^attempt)·(1+random·jitter)`，存在 `Retry-After` 时取较大值；`Retry-After > 30s` 时立即抛出、不空等。

## 项目结构

```text
agent-api-kit/
├── src/
│   ├── index.js       核心：createApiKit + 5 种适配器 + 配置/缓存/重试/流/工具循环/extractJson
│   ├── spec.js        纯数据：5 种 API 格式 + 24 个供应商预设 + 别名
│   └── ui.js          设置面板服务端：createApiKitUi({ configPath, token?, cors?, … })
├── web/embed.js       可直接嵌入网页的设置卡片（Shadow DOM，无框架、无构建）
├── types/index.d.ts   TypeScript 类型声明（含 ./ui）
├── examples/
│   ├── host-server.mjs   最小宿主页面（http://127.0.0.1:4400）
│   └── agent-tools.mjs   runTools 工具循环 + extractJson 示例
├── test/              38 项测试（node:test，全本地 mock 上游，无外网）
├── docs/              界面截图
├── PLAN.md            精简的版本与取舍说明
├── LICENSE            MIT
└── package.json       name: agent-api-kit, version: 0.5.0, type: module, main: ./src/index.js
```

`package.json` 导出：`agent-api-kit`（核心）、`agent-api-kit/ui`（设置面板服务端）、`agent-api-kit/spec`（纯数据）、`agent-api-kit/embed`（卡片脚本）。

## 扩展新格式

1. 在 `src/index.js` 中实现一个适配器对象：`{ format, listModels(ctx), chat(ctx, messages, options), stream(ctx, messages, options) }`；`ctx = { config, signal, url(path, query), requestJson(spec), requestStream(spec) }`。
2. 在 `ADAPTERS` 注册，并在 `src/spec.js` 的 `SPEC` 添加默认值；可选加别名/预设。
3. 在 `test/` 增加对应测试（参考 `test/helpers.js` 的假 fetch）。

## 测试

```sh
node --test
```

全部本地执行、无需外网或真实密钥（**38 项全通过**）：spec/预设、配置归一化与 `${ENV}` 插值、密钥脱敏、磁盘缓存与 stale 回退、错误分类与 `Retry-After`、重试/超时/中止、流空闲超时、5 种格式的请求构造/响应解析/流式事件、`fallbackModels`、`runTools`、`extractJson`、`createApiKitUi` 的保存/校验/CSRF 拦截/访问令牌/CORS/损坏配置处理。

## 设计取舍（0.5.0）

为了让模块保持小而明白，0.5.0 移除了使用频率低、解释成本高的能力：向量 `embed()` 与 `embedModel`、`textStream()`、`resetStats()`、`runToolsFallback()`、全局 `reasoningEffort`/`defaultMaxTokens`/`maxTokensField`/`streamUsage`/`anthropicVersion`/`retryAfterMaxMs` 等旋钮，以及设置面板的只读模式和「测试连接」按钮。需要时可以用 `stream()`、`fallbackModels`、请求级 `reasoning`、`headers`/`extraBody` 或直接读 `stats()` 组合出来。

## 许可

MIT © 2026 agent-api-kit contributors — 详见 [LICENSE](LICENSE)。
