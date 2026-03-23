#!/usr/bin/env node

const crypto = require('crypto');
const http = require('http');
const { parseArgs, parseHostPort } = require('./lib/common');

const args = parseArgs(process.argv.slice(2));
const listen = parseHostPort(args.listen || process.env.INTERNAL_SITE_LISTEN, '127.0.0.1', 19080);

function json(res, statusCode, payload) {
  res.writeHead(statusCode, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(payload, null, 2));
}

function html() {
  return `<!doctype html>
<html lang="zh-CN">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Tyde Intranet Demo</title>
    <style>
      :root {
        --bg: #f5efe2;
        --panel: rgba(255, 251, 244, 0.92);
        --ink: #1d1f21;
        --accent: #d7562b;
        --accent-soft: #f7c8a9;
        --line: rgba(29, 31, 33, 0.12);
      }
      * { box-sizing: border-box; }
      body {
        margin: 0;
        color: var(--ink);
        background:
          radial-gradient(circle at top left, rgba(215, 86, 43, 0.2), transparent 32%),
          linear-gradient(135deg, #f1e0c4 0%, #e9f0ec 100%);
        font-family: "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif;
      }
      .shell {
        max-width: 1180px;
        margin: 0 auto;
        padding: 24px;
      }
      .hero {
        display: grid;
        grid-template-columns: 1.4fr 1fr;
        gap: 20px;
      }
      .panel {
        background: var(--panel);
        border: 1px solid var(--line);
        border-radius: 20px;
        box-shadow: 0 24px 70px rgba(38, 39, 36, 0.08);
        overflow: hidden;
      }
      .canvas-wrap {
        padding: 18px;
      }
      canvas {
        width: 100%;
        height: 420px;
        display: block;
        border-radius: 16px;
        background: linear-gradient(180deg, #111822 0%, #1d3650 55%, #3d6d86 100%);
      }
      .meta {
        padding: 20px;
      }
      .meta h1 {
        margin: 0 0 12px;
        font-size: 32px;
      }
      .meta p {
        line-height: 1.6;
        margin: 0 0 16px;
      }
      .row {
        display: grid;
        grid-template-columns: repeat(3, 1fr);
        gap: 10px;
        margin-bottom: 16px;
      }
      .stat {
        padding: 14px;
        border-radius: 16px;
        background: rgba(255, 255, 255, 0.72);
        border: 1px solid var(--line);
      }
      .stat strong {
        display: block;
        font-size: 24px;
      }
      .grid {
        display: grid;
        grid-template-columns: 1fr 1fr;
        gap: 20px;
        margin-top: 20px;
      }
      .queue, .log {
        padding: 18px;
      }
      .task {
        padding: 12px 14px;
        margin-bottom: 10px;
        border-radius: 14px;
        border: 1px solid var(--line);
        background: #fff;
        cursor: grab;
      }
      .task.dragging {
        opacity: 0.5;
      }
      .dropzone {
        min-height: 220px;
        padding: 14px;
        border-radius: 16px;
        background: rgba(247, 200, 169, 0.24);
        border: 1px dashed rgba(215, 86, 43, 0.5);
      }
      .toolbar {
        display: flex;
        gap: 10px;
        align-items: center;
        margin-bottom: 16px;
        flex-wrap: wrap;
      }
      button {
        border: none;
        border-radius: 999px;
        padding: 10px 16px;
        background: var(--accent);
        color: white;
        cursor: pointer;
      }
      code {
        font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      }
      pre {
        min-height: 220px;
        padding: 14px;
        margin: 0;
        border-radius: 16px;
        background: #111822;
        color: #d7f6f7;
        overflow: auto;
      }
      @media (max-width: 900px) {
        .hero, .grid {
          grid-template-columns: 1fr;
        }
      }
    </style>
  </head>
  <body>
    <main class="shell">
      <section class="hero">
        <div class="panel canvas-wrap">
          <canvas id="scene" width="920" height="420"></canvas>
        </div>
        <div class="panel meta">
          <h1>Tyde 甲方内网站点模拟器</h1>
          <p>这个页面用来验证高动态图像、拖拽标注、实时消息和大文件拉取在中继代理链路下是否还能保持可用体验。</p>
          <div class="row">
            <div class="stat"><span>WebSocket</span><strong id="ws-state">连接中</strong></div>
            <div class="stat"><span>消息数</span><strong id="ws-count">0</strong></div>
            <div class="stat"><span>大文件测速</span><strong id="payload-latency">-</strong></div>
          </div>
          <div class="toolbar">
            <button id="download">下载 12MB 样本</button>
            <code id="endpoint"></code>
          </div>
          <p>建议通过浏览器或 Electron 配置 HTTP 代理到本地 <code>local-agent</code> 后打开本页，观察动画流畅度、拖拽命中率和消息实时性。</p>
        </div>
      </section>
      <section class="grid">
        <div class="panel queue">
          <h2>标注任务拖拽区</h2>
          <p>将左侧任务拖入右侧待提交区域，模拟标注平台常见的拖拽交互。</p>
          <div class="grid">
            <div id="backlog"></div>
            <div id="dropzone" class="dropzone">拖到这里完成批次整理</div>
          </div>
        </div>
        <div class="panel log">
          <h2>实时事件</h2>
          <pre id="log"></pre>
        </div>
      </section>
    </main>
    <script>
      const endpoint = document.getElementById('endpoint');
      endpoint.textContent = location.origin;

      const backlog = document.getElementById('backlog');
      const dropzone = document.getElementById('dropzone');
      const logEl = document.getElementById('log');
      const wsState = document.getElementById('ws-state');
      const wsCount = document.getElementById('ws-count');
      const payloadLatency = document.getElementById('payload-latency');
      const tasks = [
        '高动态视频片段复核',
        '人像框选-夜景序列',
        '多目标追踪补帧',
        '语音片段情绪校验',
        '拖拽排序-多模态摘要',
        '关键帧重打标'
      ];

      let dragging = null;
      function renderTask(text, parent) {
        const div = document.createElement('div');
        div.className = 'task';
        div.draggable = true;
        div.textContent = text;
        div.addEventListener('dragstart', () => {
          dragging = div;
          div.classList.add('dragging');
        });
        div.addEventListener('dragend', () => {
          dragging = null;
          div.classList.remove('dragging');
        });
        parent.appendChild(div);
      }

      tasks.forEach((task) => renderTask(task, backlog));
      dropzone.addEventListener('dragover', (event) => event.preventDefault());
      dropzone.addEventListener('drop', (event) => {
        event.preventDefault();
        if (dragging) {
          dropzone.appendChild(dragging);
        }
      });

      function log(message) {
        logEl.textContent = '[' + new Date().toLocaleTimeString() + '] ' + message + '\\n' + logEl.textContent;
      }

      document.getElementById('download').addEventListener('click', async () => {
        const startedAt = performance.now();
        const response = await fetch('/payload?mb=12');
        const buffer = await response.arrayBuffer();
        const elapsed = Math.round(performance.now() - startedAt);
        payloadLatency.textContent = elapsed + ' ms';
        log('下载完成: ' + (buffer.byteLength / (1024 * 1024)).toFixed(1) + ' MB / ' + elapsed + ' ms');
      });

      const canvas = document.getElementById('scene');
      const ctx = canvas.getContext('2d');
      const shapes = Array.from({ length: 28 }, (_, index) => ({
        x: Math.random() * canvas.width,
        y: Math.random() * canvas.height,
        vx: (Math.random() * 2 + 0.3) * (index % 2 ? 1 : -1),
        vy: (Math.random() * 1.8 + 0.2) * (index % 3 ? 1 : -1),
        size: Math.random() * 40 + 18
      }));

      function draw() {
        ctx.clearRect(0, 0, canvas.width, canvas.height);
        const gradient = ctx.createLinearGradient(0, 0, canvas.width, canvas.height);
        gradient.addColorStop(0, '#0f1824');
        gradient.addColorStop(1, '#1f6678');
        ctx.fillStyle = gradient;
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        for (const item of shapes) {
          item.x += item.vx;
          item.y += item.vy;
          if (item.x < 0 || item.x > canvas.width) item.vx *= -1;
          if (item.y < 0 || item.y > canvas.height) item.vy *= -1;
          ctx.fillStyle = 'rgba(247, 200, 169, 0.16)';
          ctx.fillRect(item.x - item.size / 2, item.y - item.size / 2, item.size * 1.8, item.size);
          ctx.strokeStyle = 'rgba(255,255,255,0.7)';
          ctx.strokeRect(item.x - item.size / 2, item.y - item.size / 2, item.size * 1.8, item.size);
        }
        requestAnimationFrame(draw);
      }
      draw();

      const ws = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws');
      let count = 0;
      ws.addEventListener('open', () => {
        wsState.textContent = '已连接';
        log('WebSocket 已连接');
        setInterval(() => {
          if (ws.readyState === ws.OPEN) {
            ws.send(JSON.stringify({ type: 'telemetry', dragging: Boolean(dragging), t: Date.now() }));
          }
        }, 2000);
      });
      ws.addEventListener('message', (event) => {
        count += 1;
        wsCount.textContent = String(count);
        log('WS 消息: ' + event.data);
      });
      ws.addEventListener('close', () => {
        wsState.textContent = '已断开';
        log('WebSocket 已断开');
      });
    </script>
  </body>
</html>`;
}

function servePayload(req, res) {
  const requestUrl = new URL(req.url, `http://${req.headers.host}`);
  const sizeMb = Number.parseInt(requestUrl.searchParams.get('mb') || '8', 10);
  const totalBytes = Math.max(1, Math.min(sizeMb, 32)) * 1024 * 1024;
  const chunk = Buffer.alloc(64 * 1024, 0x5a);

  res.writeHead(200, {
    'content-type': 'application/octet-stream',
    'content-length': String(totalBytes),
    'cache-control': 'no-store'
  });

  let written = 0;
  while (written < totalBytes) {
    const remaining = totalBytes - written;
    res.write(remaining >= chunk.length ? chunk : chunk.subarray(0, remaining));
    written += Math.min(chunk.length, remaining);
  }
  res.end();
}

function websocketAccept(key) {
  return crypto
    .createHash('sha1')
    .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
    .digest('base64');
}

function encodeWsTextFrame(text) {
  const payload = Buffer.from(text);
  const header = Buffer.from([0x81, payload.length]);
  return Buffer.concat([header, payload]);
}

function decodeClientFrame(frame) {
  if (frame.length < 6) {
    return null;
  }
  const length = frame[1] & 0x7f;
  const maskingKey = frame.subarray(2, 6);
  const data = frame.subarray(6, 6 + length);
  const output = Buffer.alloc(data.length);
  for (let index = 0; index < data.length; index += 1) {
    output[index] = data[index] ^ maskingKey[index % 4];
  }
  return output.toString('utf8');
}

const server = http.createServer((req, res) => {
  if (req.url.startsWith('/health')) {
    json(res, 200, {
      ok: true,
      serverTime: new Date().toISOString(),
      note: 'tyde-internal-site'
    });
    return;
  }

  if (req.url.startsWith('/api/tasks')) {
    json(res, 200, {
      ok: true,
      items: [
        { id: 'case-1', label: '高动态视频片段复核' },
        { id: 'case-2', label: '人像框选-夜景序列' },
        { id: 'case-3', label: '语音片段情绪校验' }
      ]
    });
    return;
  }

  if (req.url.startsWith('/payload')) {
    servePayload(req, res);
    return;
  }

  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end(html());
});

server.on('upgrade', (req, socket) => {
  if (!req.url.startsWith('/ws')) {
    socket.end('HTTP/1.1 404 Not Found\r\n\r\n');
    return;
  }

  const key = req.headers['sec-websocket-key'];
  if (!key) {
    socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
    return;
  }

  const responseHeaders = [
    'HTTP/1.1 101 Switching Protocols',
    'Upgrade: websocket',
    'Connection: Upgrade',
    `Sec-WebSocket-Accept: ${websocketAccept(key)}`,
    '\r\n'
  ];

  socket.write(responseHeaders.join('\r\n'));

  const timer = setInterval(() => {
    socket.write(
      encodeWsTextFrame(
        JSON.stringify({
          type: 'tick',
          now: new Date().toISOString(),
          qps: Math.floor(Math.random() * 20) + 80
        })
      )
    );
  }, 1000);

  socket.on('data', (chunk) => {
    const incoming = decodeClientFrame(chunk);
    if (incoming) {
      socket.write(encodeWsTextFrame(JSON.stringify({ type: 'ack', received: incoming.length })));
    }
  });
  socket.on('close', () => clearInterval(timer));
  socket.on('error', () => clearInterval(timer));
});

server.listen(listen.port, listen.host, () => {
  console.log(`[internal-site ${new Date().toISOString()}] listening on http://${listen.host}:${listen.port}`);
});
