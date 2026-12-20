// TypeScript declarations for agent-api-kit 0.5.0
export type ApiFormat = 'openai-completions' | 'openai-responses' | 'anthropic-messages' | 'google-gemini' | 'ollama';

export interface FormatSpec { label: string; hint: string; base: string; key: boolean }
export interface PresetSpec { label: string; format: ApiFormat; base: string; env: string; key?: boolean }
export const SPEC: Readonly<Record<ApiFormat, FormatSpec>>;
export const PRESETS: Readonly<Record<string, PresetSpec>>;
export function normalizeFormat(input: unknown): ApiFormat | null;
export function formatLabel(format: string): string;

export interface KitConfigInput {
  preset?: string;                          // deepseek, openai, anthropic, gemini, … (or format + baseUrl)
  format?: ApiFormat | string;
  baseUrl?: string;
  apiKey?: string;                          // literal or "env:VAR_NAME"
  apiKeyEnv?: string;                       // env var name to read the key from
  auth?: 'none' | 'required';
  model?: string;                           // default chat model
  defaultModel?: string;                    // alias of model
  models?: string[];                        // static fallback / offline model ids
  headers?: Record<string, string>;
  query?: Record<string, string>;           // extra query params appended to every request URL
  timeoutMs?: number;                       // per-request timeout (default 120000)
  streamIdleTimeoutMs?: number;             // abort streaming when no bytes arrive for this long; 0 disables (default 120000)
  maxRetries?: number;                      // retryable failures retried up to this many times (default 2)
  retry?: { baseDelayMs?: number; maxDelayMs?: number; jitter?: number };
  cacheTtlMs?: number;                      // model discovery cache TTL (default 24h)
  label?: string;
  extraBody?: Record<string, unknown>;      // shallow-merged into every request body
  system?: string | ContentPart[];          // default system prompt when options.system is omitted
  fallbackModels?: string[];                // model ids tried in order when the primary model fails
}

export type Role = 'system' | 'developer' | 'user' | 'assistant' | 'tool';
export type ContentPart =
  | { type: 'text'; text: string }
  | { type: 'image'; data: string; mediaType?: string; url?: undefined }
  | { type: 'image'; url: string; data?: undefined; mediaType?: string };
export type MessageContent = string | ContentPart[] | undefined;
export interface ToolCall { id: string; name: string; arguments: Record<string, unknown>; rawArguments?: string }
export interface Message { role: Role; content?: MessageContent; name?: string; toolCallId?: string; toolCalls?: ToolCall[] }
export interface ToolDefinition { name: string; description?: string; parameters?: Record<string, unknown>; strict?: boolean }
export type ToolChoice = 'auto' | 'none' | 'required' | { name: string };
export type ResponseFormat = { type: 'text' } | { type: 'json_object' } | { type: 'json_schema'; name?: string; schema?: Record<string, unknown>; strict?: boolean };
export type ReasoningEffort = 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh';
export interface ReasoningOptions { effort?: ReasoningEffort; budgetTokens?: number; summary?: string }
export interface Usage { inputTokens: number; outputTokens: number; totalTokens: number; cachedInputTokens?: number; cacheWriteInputTokens?: number; reasoningTokens?: number }
export type FinishReason = 'stop' | 'length' | 'tool_calls' | 'content_filter' | 'error' | 'unknown';

export interface ChatOptions {
  model?: string;
  system?: string | ContentPart[];
  maxTokens?: number;
  temperature?: number;
  topP?: number;
  stop?: string | string[];
  tools?: ToolDefinition[];
  toolChoice?: ToolChoice;
  responseFormat?: ResponseFormat;
  reasoning?: ReasoningOptions;
  extraBody?: Record<string, unknown>;
  signal?: AbortSignal;
}

export interface ChatResponse {
  id?: string;
  format: ApiFormat | '';
  model: string;
  text: string;
  reasoning?: string;
  toolCalls: ToolCall[];
  finishReason: FinishReason;
  rawFinishReason?: string;
  usage?: Usage;
}

export interface ModelInfo {
  id: string;
  name: string;
  contextWindow?: number;
  maxOutputTokens?: number;
  capabilities?: { vision?: boolean; tools?: boolean; reasoning?: boolean };
  createdAt?: string | number;
  ownedBy?: string;
}

export type StreamEvent =
  | { type: 'start'; format: string; id?: string; model?: string }
  | { type: 'text-delta'; text: string }
  | { type: 'reasoning-delta'; text: string }
  | { type: 'tool-call-start'; index: number; id: string; name: string }
  | { type: 'tool-call-delta'; index: number; argumentsDelta: string }
  | { type: 'tool-call-end'; index: number; id: string; name: string; arguments: Record<string, unknown>; rawArguments?: string }
  | { type: 'usage'; usage: Usage }
  | { type: 'finish'; reason: FinishReason; usage?: Usage };

export interface KitInfo {
  version: string;
  ready: boolean;
  format: ApiFormat;
  label: string;
  preset: string | null;
  baseUrl: string;
  model: string | null;
  models: string[];
  requiresApiKey: boolean;
  hasApiKey: boolean;
  keyMasked: string;
  keyEnv: string | null;
  keySource: 'none' | 'env' | 'inline';
  timeoutMs: number;
  streamIdleTimeoutMs: number;
  maxRetries: number;
}

export interface ListModelsOptions { refresh?: boolean; allowStatic?: boolean; staleOnError?: boolean; signal?: AbortSignal }
export interface KitStore { get(key: string): string | null | undefined; set(key: string, value: string): void }
export interface KitOptions {
  fetch?: typeof fetch;
  env?: Record<string, string | undefined>;
  cacheDir?: string;
  cache?: boolean;
  store?: KitStore;                         // custom cache backend (e.g. localStorage in browsers)
  onRetry?: (info: { attempt: number; delayMs: number; error: ApiKitError }) => void;
}
export interface KitStats {
  calls: number; streamCalls: number; errors: number;
  inputTokens: number; outputTokens: number; totalTokens: number;
  lastUsage: Usage | null; lastLatencyMs: number | null; lastFirstEventMs: number | null;
  lastError: { code: string; status: number | null; message: string } | null;
}

export interface RunToolsOptions extends ChatOptions {
  run: ((call: ToolCall, ctx: { step: number; messages: Message[]; response: ChatResponse }) => unknown | Promise<unknown>)
    | Record<string, (args: Record<string, unknown>, call: ToolCall) => unknown | Promise<unknown>>;
  maxSteps?: number;                        // default 8
  onStep?: (info: { step: number; response: ChatResponse; toolResults: Array<{ id: string; name: string; output: string }> }) => void | Promise<void>;
}
export interface RunToolsResult {
  text: string;
  messages: Message[];
  steps: number;
  toolCalls: ToolCall[];
  usage: { inputTokens: number; outputTokens: number; totalTokens: number };
  response: ChatResponse;
}

export interface ApiKit {
  version: string;
  info(): KitInfo;
  update(patch: Partial<KitConfigInput>): KitInfo;
  listModels(opts?: ListModelsOptions): Promise<ModelInfo[]>;
  chat(messages: Message[] | string, options?: ChatOptions): Promise<ChatResponse>;
  stream(messages: Message[] | string, options?: ChatOptions): AsyncGenerator<StreamEvent>;
  ask(prompt: string, options?: ChatOptions): Promise<ChatResponse>;
  askStream(prompt: string, options?: ChatOptions): AsyncGenerator<StreamEvent>;
  runTools(messages: Message[] | string, options: RunToolsOptions): Promise<RunToolsResult>;
  stats(): KitStats;
}

export function createApiKit(config: KitConfigInput | string, options?: KitOptions): ApiKit;
export function normalizeConfig(raw: KitConfigInput | string, env?: Record<string, string | undefined>): KitConfigInput & { format: ApiFormat; baseUrl: string; apiKey?: string; keyEnv?: string; keySource: 'none' | 'env' | 'inline'; requiresApiKey: boolean; timeoutMs: number; streamIdleTimeoutMs: number; maxRetries: number; cacheTtlMs: number; models: string[]; label: string };
export function normalizeBaseUrl(baseUrl: string, format?: string): string;
export function collectStream(events: AsyncIterable<StreamEvent> | Iterable<StreamEvent>): Promise<ChatResponse>;
export function extractJson(input: string | { text?: string; content?: string }, options?: { repair?: boolean }): { value: any; raw: string; text: string };
export function classifyHttpError(status: number, headers?: unknown, text?: string): ApiKitError;

export class ApiKitError extends Error {
  code: string;
  status: number | null;
  retryable: boolean;
  retryAfterMs?: number;
  requestId?: string;
  body?: unknown;
  toJSON(): { name: string; code: string; status: number | null; retryable: boolean; message: string; retryAfterMs?: number; requestId?: string };
}

/* ---------- agent-api-kit/ui ---------- */
export interface UiForm {
  preset?: string;
  format?: string;
  baseUrl?: string;
  keyMode?: 'env' | 'inline' | 'none';
  apiKey?: string;
  apiKeyEnv?: string;
  model?: string;
  models?: string[];
  timeoutMs?: number | string;
  maxRetries?: number | string;
}
export interface UiConfigState {
  exists: boolean; configured: boolean; mode: 'preset' | 'custom'; preset: string | null;
  format: string; baseUrl: string; keyMode: 'env' | 'inline' | 'none'; apiKeyEnv: string; envPresent: boolean;
  hasKey: boolean; keyMasked: string; requiresApiKey: boolean; ready: boolean; model: string | null;
  models: string[]; timeoutMs: number; maxRetries: number; message: string; error: string | null;
}
export interface UiState {
  ok: true; configPath: string; tokenRequired?: boolean; config: UiConfigState;
  presets: Array<{ id: string; label: string; format: ApiFormat; base: string; env: string; envPresent: boolean }>;
  formats: Array<{ id: ApiFormat; label: string; hint: string; base: string; key: boolean }>;
  saved?: boolean;
}
export interface UiOptions {
  token?: string;
  maxBodyBytes?: number;
  configPath?: string;
  env?: Record<string, string | undefined>;
  prefix?: string;
  fetch?: typeof fetch;
  cacheDir?: string;
  cache?: boolean;
  onRetry?: (info: { attempt: number; delayMs: number; error: ApiKitError }) => void;
  cors?: string | boolean;
}
export interface ApiKitUi {
  prefix: string;
  configPath: string;
  /** Synchronous: returns true when the request is an /api-kit route (POST routes finish asynchronously). */
  handle(req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse): boolean;
  state(): UiState;
  embedHtml(opts?: { base?: string; token?: string }): string;
  reload(): void;
  readonly kit: ApiKit;
}
export function createApiKitUi(options?: UiOptions): ApiKitUi;
export default createApiKitUi;
