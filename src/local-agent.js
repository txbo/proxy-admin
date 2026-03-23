#!/usr/bin/env node

const http = require('http');
const net = require('net');
const { randomUUID } = require('crypto');
const {
  copyHeaders,
  findMistypedArg,
  headersToLines,
  parseArgs,
  parseHostPort
} = require('./lib/common');

const args = parseArgs(process.argv.slice(2));
const mistypedGatewayArg = findMistypedArg(args, 'gateway', ['getway', 'geteway']);
if (mistypedGatewayArg) {
  console.error(
    `[local-agent] unknown option "--${mistypedGatewayArg}". Did you mean "--gateway"?`
  );
  process.exit(1);
}

const listen = parseHostPort(args.listen || process.env.LOCAL_AGENT_LISTEN, '127.0.0.1', 17890);
const gateway = parseHostPort(args.gateway || process.env.GATEWAY_ADDR, '127.0.0.1', 18732);
const token = args.token || process.env.TUNNEL_TOKEN || 'tyde-demo-token';
const verbose = Boolean(args.verbose || process.env.VERBOSE);

function log(message, extra) {
  const prefix = `[local-agent ${new Date().toISOString()}]`;
  if (extra === undefined) {
    console.log(prefix, message);
    return;
  }
  console.log(prefix, message, extra);
}

function parseGatewayResponse(socket, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    let buffer = Buffer.alloc(0);
    const timeout = setTimeout(() => {
      cleanup();
      reject(new Error('gateway handshake timeout'));
    }, timeoutMs);

    const onData = (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      const newlineIndex = buffer.indexOf(0x0a);
      if (newlineIndex === -1) {
        if (buffer.length > 16 * 1024) {
          cleanup();
          reject(new Error('gateway handshake too large'));
        }
        return;
      }

      const line = buffer.slice(0, newlineIndex).toString('utf8').trim();
      const rest = buffer.slice(newlineIndex + 1);
      cleanup();
      try {
        resolve({
          payload: JSON.parse(line),
          rest
        });
      } catch (error) {
        reject(error);
      }
    };

    const onError = (error) => {
      cleanup();
      reject(error instanceof Error ? error : new Error('gateway closed'));
    };

    const cleanup = () => {
      clearTimeout(timeout);
      socket.off('data', onData);
      socket.off('error', onError);
      socket.off('close', onError);
    };

    socket.on('data', onData);
    socket.once('error', onError);
    socket.once('close', onError);
  });
}

async function openRelaySocket(targetHost, targetPort, meta = {}) {
  const traceId = meta.traceId || randomUUID().slice(0, 8);
  const socket = net.connect({
    host: gateway.host,
    port: gateway.port
  });

  await new Promise((resolve, reject) => {
    socket.once('connect', resolve);
    socket.once('error', reject);
  });

  socket.write(
    `${JSON.stringify({
      v: 1,
      token,
      targetHost,
      targetPort,
      traceId,
      ...meta
    })}\n`
  );

  const { payload, rest } = await parseGatewayResponse(socket);
  if (!payload.ok) {
    socket.destroy();
    throw new Error(payload.error || 'gateway rejected connection');
  }

  if (rest.length) {
    socket.unshift(rest);
  }

  return { socket, traceId };
}

function normalizeProxyUrl(req) {
  if (/^https?:\/\//i.test(req.url)) {
    return new URL(req.url);
  }
  return new URL(req.url, `http://${req.headers.host}`);
}

async function handleHttpRequest(req, res) {
  const targetUrl = normalizeProxyUrl(req);
  const targetPort = Number.parseInt(targetUrl.port || '80', 10);
  const traceId = randomUUID().slice(0, 8);
  const headers = copyHeaders(req.headers);

  delete headers['proxy-connection'];

  const upstreamReq = http.request({
    host: targetUrl.hostname,
    port: targetPort,
    method: req.method,
    path: `${targetUrl.pathname}${targetUrl.search}`,
    headers,
    createConnection: (_options, callback) => {
      openRelaySocket(targetUrl.hostname, targetPort, {
        traceId,
        kind: 'http',
        method: req.method
      })
        .then(({ socket }) => callback(null, socket))
        .catch(callback);
    }
  });

  upstreamReq.on('response', (upstreamRes) => {
    res.writeHead(upstreamRes.statusCode || 502, upstreamRes.statusMessage, upstreamRes.headers);
    upstreamRes.pipe(res);
  });

  upstreamReq.on('socket', (socket) => {
    socket.on('error', (error) => {
      if (verbose) {
        log(`HTTP upstream socket ${traceId} error: ${error.code || error.message}`);
      }
    });
  });

  upstreamReq.on('error', (error) => {
    if (!res.headersSent) {
      res.writeHead(502, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, traceId, error: error.message }));
      return;
    }

    res.destroy(error);
  });

  req.on('error', (error) => {
    if (verbose) {
      log(`HTTP client request ${traceId} error: ${error.code || error.message}`);
    }
    upstreamReq.destroy(error);
  });

  res.on('error', (error) => {
    if (verbose) {
      log(`HTTP client response ${traceId} error: ${error.code || error.message}`);
    }
    upstreamReq.destroy(error);
  });

  req.pipe(upstreamReq);

  if (verbose) {
    log(`HTTP ${traceId} ${req.method} ${targetUrl.href}`);
  }
}

function writeRawRequest(socket, req, path, head) {
  const headers = copyHeaders(req.headers);
  delete headers['proxy-connection'];

  const requestText =
    `${req.method} ${path} HTTP/${req.httpVersion}\r\n` +
    `${headersToLines(headers).join('\r\n')}\r\n\r\n`;

  socket.write(requestText);
  if (head && head.length) {
    socket.write(head);
  }
}

function bridgeSockets(clientSocket, upstreamSocket) {
  clientSocket.pipe(upstreamSocket);
  upstreamSocket.pipe(clientSocket);

  const destroyUpstream = () => upstreamSocket.destroy();
  const destroyClient = () => clientSocket.destroy();

  clientSocket.once('error', (error) => {
    if (verbose) {
      log(`client socket error: ${error.code || error.message}`);
    }
    destroyUpstream();
  });
  upstreamSocket.once('error', (error) => {
    if (verbose) {
      log(`upstream socket error: ${error.code || error.message}`);
    }
    destroyClient();
  });
  clientSocket.once('close', destroyUpstream);
  upstreamSocket.once('close', destroyClient);
}

async function handleConnect(req, clientSocket, head) {
  const [targetHost, targetPortText] = String(req.url || '').split(':');
  const targetPort = Number.parseInt(targetPortText || '443', 10);
  const traceId = randomUUID().slice(0, 8);

  try {
    const { socket } = await openRelaySocket(targetHost, targetPort, {
      traceId,
      kind: 'connect',
      method: req.method
    });

    clientSocket.write('HTTP/1.1 200 Connection Established\r\nProxy-Agent: tyde-local-agent\r\n\r\n');
    if (head && head.length) {
      socket.write(head);
    }
    bridgeSockets(clientSocket, socket);

    if (verbose) {
      log(`CONNECT ${traceId} ${targetHost}:${targetPort}`);
    }
  } catch (error) {
    clientSocket.write('HTTP/1.1 502 Bad Gateway\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n');
    clientSocket.end(`relay failed: ${error.message}`);
  }
}

async function handleUpgrade(req, clientSocket, head) {
  const targetUrl = normalizeProxyUrl(req);
  const targetPort = Number.parseInt(targetUrl.port || '80', 10);
  const traceId = randomUUID().slice(0, 8);

  try {
    const { socket } = await openRelaySocket(targetUrl.hostname, targetPort, {
      traceId,
      kind: 'upgrade',
      method: req.method
    });

    writeRawRequest(socket, req, `${targetUrl.pathname}${targetUrl.search}`, head);

    bridgeSockets(clientSocket, socket);

    if (verbose) {
      log(`UPGRADE ${traceId} ${targetUrl.href}`);
    }
  } catch (error) {
    clientSocket.write('HTTP/1.1 502 Bad Gateway\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n');
    clientSocket.end(`relay failed: ${error.message}`);
  }
}

const server = http.createServer(handleHttpRequest);
server.on('connection', (socket) => {
  socket.on('error', (error) => {
    if (verbose) {
      log(`server socket error: ${error.code || error.message}`);
    }
  });
});
server.on('connect', handleConnect);
server.on('upgrade', handleUpgrade);
server.on('clientError', (error, socket) => {
  socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
  if (verbose) {
    log(`client error: ${error.message}`);
  }
});
server.listen(listen.port, listen.host, () => {
  log(`listening on ${listen.host}:${listen.port}`);
  log(`gateway ${gateway.host}:${gateway.port}`);
});
