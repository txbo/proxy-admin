#!/usr/bin/env node

const http = require('http');
const net = require('net');
const { spawn } = require('child_process');
const { randomBytes } = require('crypto');
const { waitForPort } = require('./lib/common');

async function getFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = address.port;
      server.close(() => resolve(port));
    });
    server.once('error', reject);
  });
}

function spawnNode(scriptPath, env) {
  const child = spawn(process.execPath, [scriptPath], {
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe']
  });

  child.stdout.on('data', (chunk) => process.stdout.write(`[child] ${chunk}`));
  child.stderr.on('data', (chunk) => process.stderr.write(`[child] ${chunk}`));
  return child;
}

function cleanup(children) {
  for (const child of children) {
    if (!child.killed) {
      child.kill('SIGTERM');
    }
  }
}

async function requestViaProxy(proxyPort, targetPort, path) {
  return new Promise((resolve, reject) => {
    const startedAt = Date.now();
    const req = http.request(
      {
        host: '127.0.0.1',
        port: proxyPort,
        method: 'GET',
        path: `http://127.0.0.1:${targetPort}${path}`,
        headers: {
          host: `127.0.0.1:${targetPort}`
        }
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          resolve({
            statusCode: res.statusCode,
            body: Buffer.concat(chunks).toString('utf8'),
            elapsedMs: Date.now() - startedAt
          });
        });
      }
    );
    req.once('error', reject);
    req.end();
  });
}

async function connectViaProxy(proxyPort, targetPort) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(proxyPort, '127.0.0.1');
    let buffer = Buffer.alloc(0);
    let established = false;

    socket.once('connect', () => {
      socket.write(
        `CONNECT 127.0.0.1:${targetPort} HTTP/1.1\r\n` +
          `Host: 127.0.0.1:${targetPort}\r\n\r\n`
      );
    });

    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (!established) {
        const headerEnd = buffer.indexOf('\r\n\r\n');
        if (headerEnd === -1) {
          return;
        }
        const headers = buffer.slice(0, headerEnd).toString('utf8');
        if (!headers.includes('200 Connection Established')) {
          reject(new Error(`unexpected CONNECT response: ${headers}`));
          socket.destroy();
          return;
        }
        established = true;
        buffer = buffer.slice(headerEnd + 4);
        socket.write('GET /health HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n');
        return;
      }

      const responseEnd = buffer.indexOf('\r\n\r\n');
      if (responseEnd === -1) {
        return;
      }
      const raw = buffer.toString('utf8');
      socket.end();
      resolve(raw);
    });

    socket.once('error', reject);
  });
}

async function websocketViaProxy(proxyPort, targetPort) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(proxyPort, '127.0.0.1');
    const key = randomBytes(16).toString('base64');
    let buffer = Buffer.alloc(0);
    let upgraded = false;

    socket.once('connect', () => {
      socket.write(
        `GET ws://127.0.0.1:${targetPort}/ws HTTP/1.1\r\n` +
          `Host: 127.0.0.1:${targetPort}\r\n` +
          'Upgrade: websocket\r\n' +
          'Connection: Upgrade\r\n' +
          `Sec-WebSocket-Key: ${key}\r\n` +
          'Sec-WebSocket-Version: 13\r\n\r\n'
      );
    });

    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (!upgraded) {
        const headerEnd = buffer.indexOf('\r\n\r\n');
        if (headerEnd === -1) {
          return;
        }
        const headers = buffer.slice(0, headerEnd).toString('utf8');
        if (!headers.includes('101 Switching Protocols')) {
          reject(new Error(`unexpected WS upgrade response: ${headers}`));
          socket.destroy();
          return;
        }
        upgraded = true;
        buffer = buffer.slice(headerEnd + 4);
      }

      if (buffer.length < 2) {
        return;
      }
      const payloadLength = buffer[1] & 0x7f;
      if (buffer.length < 2 + payloadLength) {
        return;
      }
      const payload = buffer.slice(2, 2 + payloadLength).toString('utf8');
      socket.end();
      resolve(payload);
    });

    socket.once('error', reject);
  });
}

async function payloadViaProxy(proxyPort, targetPort, sizeMb) {
  return new Promise((resolve, reject) => {
    const startedAt = Date.now();
    const req = http.request(
      {
        host: '127.0.0.1',
        port: proxyPort,
        method: 'GET',
        path: `http://127.0.0.1:${targetPort}/payload?mb=${sizeMb}`,
        headers: {
          host: `127.0.0.1:${targetPort}`
        }
      },
      (res) => {
        let bytes = 0;
        res.on('data', (chunk) => {
          bytes += chunk.length;
        });
        res.on('end', () => {
          resolve({
            statusCode: res.statusCode,
            bytes,
            elapsedMs: Date.now() - startedAt
          });
        });
      }
    );
    req.once('error', reject);
    req.end();
  });
}

async function main() {
  const internalPort = await getFreePort();
  const gatewayPort = await getFreePort();
  const proxyPort = await getFreePort();
  const token = 'tyde-demo-token';
  const children = [];

  process.on('SIGINT', () => cleanup(children));
  process.on('SIGTERM', () => cleanup(children));

  try {
    children.push(
      spawnNode('src/internal-site.js', {
        INTERNAL_SITE_LISTEN: `127.0.0.1:${internalPort}`
      })
    );
    children.push(
      spawnNode('src/gateway.js', {
        GATEWAY_LISTEN: `127.0.0.1:${gatewayPort}`,
        TUNNEL_TOKEN: token,
        ALLOW_HOSTS: '127.0.0.1,localhost'
      })
    );
    children.push(
      spawnNode('src/local-agent.js', {
        LOCAL_AGENT_LISTEN: `127.0.0.1:${proxyPort}`,
        GATEWAY_ADDR: `127.0.0.1:${gatewayPort}`,
        TUNNEL_TOKEN: token
      })
    );

    await waitForPort({ host: '127.0.0.1', port: internalPort, timeoutMs: 5000 });
    await waitForPort({ host: '127.0.0.1', port: gatewayPort, timeoutMs: 5000 });
    await waitForPort({ host: '127.0.0.1', port: proxyPort, timeoutMs: 5000 });

    const httpResult = await requestViaProxy(proxyPort, internalPort, '/health');
    const connectResult = await connectViaProxy(proxyPort, internalPort);
    const wsResult = await websocketViaProxy(proxyPort, internalPort);
    const payloadResult = await payloadViaProxy(proxyPort, internalPort, 4);

    console.log(
      JSON.stringify(
        {
          ok: true,
          proxyPort,
          gatewayPort,
          internalPort,
          checks: {
            httpStatus: httpResult.statusCode,
            httpBody: JSON.parse(httpResult.body),
            httpElapsedMs: httpResult.elapsedMs,
            connectContainsHealth: connectResult.includes('tyde-internal-site'),
            wsMessage: JSON.parse(wsResult),
            payloadStatus: payloadResult.statusCode,
            payloadBytes: payloadResult.bytes,
            payloadElapsedMs: payloadResult.elapsedMs
          }
        },
        null,
        2
      )
    );
  } finally {
    cleanup(children);
  }
}

main().catch((error) => {
  console.error(JSON.stringify({ ok: false, error: error.message }, null, 2));
  process.exitCode = 1;
});
