/**
 * 最小宿主示例：把它自己的页面 + agent-api-kit 的小设置面板嵌在一起。
 *   node examples/host-server.mjs
 * 打开 http://127.0.0.1:4400/ — 页面中央就是一张嵌入式设置卡片。
 */
import http from 'node:http';
import { createApiKitUi } from '../src/ui.js';

const ui = createApiKitUi({ configPath: process.env.AAK_SETTINGS || './data/agent-models.json' });

const PAGE = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>我的 Agent · 模型接入</title>
<style>
  body { margin:0; background:#f6f7f9; color:#1f2328; font-family:-apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif; }
  header { background:#fff; border-bottom:1px solid #e6e8ec; padding:14px 22px; font-weight:650; }
  main { max-width: 560px; margin: 28px auto; padding: 0 16px; }
  p { color:#57606a; line-height:1.7; font-size:14px; }
  code { background:#eef0f3; border-radius:5px; padding:1px 6px; font-size:12.5px; }
</style></head>
<body>
  <header>我的 Agent · 设置</header>
  <main>
    <p>下面是一张嵌入的模型 API 设置卡片。填好 API 格式 / Base URL / 密钥并保存后，配置会写入 <code>data/agent-models.json</code>，你的 Agent 可以直接用 <code>createApiKit()</code> 读取同一份配置。</p>
    <div data-agent-api-kit></div>
  </main>
  <script type="module" src="/api-kit/embed.js"></script>
</body></html>`;

http.createServer((req, res) => {
  if (ui.handle(req, res)) return;                 // 把 /api-kit/* 交给模块，一行接入
  if (req.url === '/') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(PAGE); return; }
  res.writeHead(404); res.end('not found');
}).listen(4400, '127.0.0.1', () => {
  process.stdout.write('host demo: http://127.0.0.1:4400  (settings file: ' + ui.configPath + ')\n');
});
