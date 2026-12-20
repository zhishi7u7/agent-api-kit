/**
 * 能力演示：工具循环 runTools、结构化输出 extractJson。
 * 运行：node examples/agent-tools.mjs（需相应环境变量）
 */
import { createApiKit, extractJson } from '../src/index.js'

const kit = createApiKit({
  preset: 'deepseek',
  apiKeyEnv: 'DEEPSEEK_API_KEY',
  model: 'deepseek-chat',
  fallbackModels: ['deepseek-reasoner'],
  system: '你是一个简洁的中文助手。',
})

const tools = [{ name: 'get_weather', description: '查询城市当前天气', parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] } }]

export async function demo() {
  // 1) 工具循环：模型请求工具 → 本地执行 → 结果回传 → 直到给出最终答案
  const loop = await kit.runTools('上海和北京现在天气怎么样？', {
    tools, maxSteps: 6,
    run: { get_weather: ({ city }) => ({ city, temperatureC: city === '上海' ? 22 : 15, condition: '晴' }) },
    onStep: ({ step, toolResults }) => console.log('[step ' + step + ']', toolResults.map((r) => r.name + ' → ' + r.output).join(' | ')),
  })
  console.log(loop.text, loop.steps, loop.usage)
  // 2) 结构化输出
  const res = await kit.chat('用 JSON 返回 {city, temperatureC}：上海今天的天气', { responseFormat: { type: 'json_object' } })
  console.log(extractJson(res.text).value)
}

if (process.argv[1] && process.argv[1].endsWith('agent-tools.mjs') && process.env.DEEPSEEK_API_KEY) demo().catch((e) => { console.error(e.code, e.message); process.exitCode = 1 })
