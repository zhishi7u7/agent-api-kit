# agent-api-kit 0.5.0 · 可嵌入大模型 API 模块

## 形态

1. **核心单文件** `src/index.js`（零依赖、同构）：`createApiKit(config, options)` 一个同步函数拿到全部能力。
2. **纯数据** `src/spec.js`：5 种 API 格式、24 个供应商预设与别名；无 Node 依赖。
3. **嵌入用 UI** `web/embed.js` + `src/ui.js`：Shadow DOM 隔离的设置卡片（最大 480px 宽，无框架无构建）；服务端一行 `if (ui.handle(req, res)) return`。
4. **类型与示例** `types/index.d.ts`、`examples/host-server.mjs`、`examples/agent-tools.mjs`。

## 能力范围（0.5.0 精简后的稳定面）

- 5 种协议：openai-completions / openai-responses / anthropic-messages / google-gemini / ollama。
- 自动模型发现：内存 + 磁盘 TTL 缓存（自定义 `store`）、`refresh`、静态 `models` 回退、过期缓存回退、并发去重。
- 统一 `chat()` / `stream()` / `ask()` / `askStream()`；标准流式事件；`collectStream()`。
- `runTools()` 工具循环（回调或映射、`maxSteps`、`onStep`）；工具异常与未知工具回传不中断。
- `extractJson()` 结构化输出提取/修复。
- `fallbackModels` 模型级回退；默认 `system`；`extraBody`；`query`。
- 健壮性：流空闲超时 `streamIdleTimeoutMs`、指数退避 + jitter、`Retry-After`（>30s 不等待）、取消、错误分类、密钥回显脱敏、`requestId`、`stats()`。
- UI 后端：`embed.js`（公开）、`/state`、`/save`、`/models`；可选 `token` 访问令牌、`cors` 按 Origin 反射、CSRF 要求 `application/json`、请求体上限、同供应商保存保留表单外高级键。
- 嵌入卡片：两栏（预设 / 自定义）、格式、Base URL、密钥（显示/隐藏）、模型发现与挑选、高级设置（超时 / 重试）、保存。

## 0.5.0 的取舍

为了让模块保持简单、顺手，移除了使用频率低、解释成本高的能力：
- 向量嵌入 `embed()` 与 `embedModel`（需要单独模型目录，属于另一类任务）；
- `textStream()`、`resetStats()`、`runToolsFallback()`（可组合已有 `stream` / `stats` / `fallbackModels` 完成）；
- 配置中的小众旋钮：`reasoningEffort` 全局默认、`defaultMaxTokens`、`maxTokensField`、`streamUsage`、`anthropicVersion`、`retryAfterMaxMs`（仍可逐请求用 `options.reasoning` 等，或透传 `headers`/`extraBody` 实现）；
- UI 的 `readOnly` 模式、卡片「测试连接」按钮与 `POST /test`、`POST /chat` 探测路由、以及只读/测试相关的界面元素。

## 验证

- `node --test`：38 项全部通过。
- 无头 Chrome 对嵌入卡片做端到端验证，截图见 `docs/`。
- 源码与示例通过 `node --check`；零运行时依赖。
