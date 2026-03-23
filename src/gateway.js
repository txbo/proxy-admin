#!/usr/bin/env node

const net = require('net');
const { randomUUID } = require('crypto');
const {
  isAllowedHost,
  parseAllowRules,
  parseArgs,
  parseHostPort,
  sanitizeHost
} = require('./lib/common');

const args = parseArgs(process.argv.slice(2));
const listen = parseHostPort(args.listen || process.env.GATEWAY_LISTEN, '0.0.0.0', 18732);
const token = args.token || process.env.TUNNEL_TOKEN || 'tyde-demo-token';
const allowRules = parseAllowRules(args.allow || process.env.ALLOW_HOSTS || '');
const verbose = Boolean(args.verbose || process.env.VERBOSE);

function log(message, extra) {
  const prefix = `[gateway ${new Date().toISOString()}]`;
  if (extra === undefined) {
    console.log(prefix, message);
    return;
  }
  console.log(prefix, message, extra);
}

function sendJsonLine(socket, payload) {
  socket.write(`${JSON.stringify(payload)}\n`);
}

function readJsonLine(socket, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    let buffer = Buffer.alloc(0);
    const timeout = setTimeout(() => {
      cleanup();
      reject(new Error('handshake timeout'));
    }, timeoutMs);

    const onData = (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      const newlineIndex = buffer.indexOf(0x0a);
      if (newlineIndex === -1) {
        if (buffer.length > 16 * 1024) {
          cleanup();
          reject(new Error('handshake line too large'));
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
      reject(error);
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

async function handleConnection(clientSocket) {
  const traceId = randomUUID().slice(0, 8);
  try {
    const { payload, rest } = await readJsonLine(clientSocket);
    const targetHost = sanitizeHost(payload.targetHost);
    const targetPort = Number.parseInt(payload.targetPort, 10);
    const requestTraceId = payload.traceId || traceId;

    if (payload.token !== token) {
      sendJsonLine(clientSocket, { ok: false, error: 'unauthorized', traceId: requestTraceId });
      clientSocket.destroy();
      return;
    }

    if (!targetHost || !Number.isInteger(targetPort) || targetPort <= 0 || targetPort > 65535) {
      sendJsonLine(clientSocket, { ok: false, error: 'invalid_target', traceId: requestTraceId });
      clientSocket.destroy();
      return;
    }

    if (!isAllowedHost(targetHost, allowRules)) {
      sendJsonLine(clientSocket, { ok: false, error: 'host_not_allowed', traceId: requestTraceId });
      clientSocket.destroy();
      return;
    }

    const upstreamSocket = net.connect({
      host: targetHost,
      port: targetPort
    });

    upstreamSocket.once('connect', () => {
      sendJsonLine(clientSocket, {
        ok: true,
        targetHost,
        targetPort,
        traceId: requestTraceId
      });

      if (rest.length) {
        upstreamSocket.write(rest);
      }

      clientSocket.pipe(upstreamSocket);
      upstreamSocket.pipe(clientSocket);

      if (verbose) {
        log(`relay established ${requestTraceId} -> ${targetHost}:${targetPort}`);
      }
    });

    upstreamSocket.once('error', (error) => {
      sendJsonLine(clientSocket, {
        ok: false,
        error: `upstream_connect_failed:${error.code || error.message}`,
        traceId: requestTraceId
      });
      clientSocket.destroy();
      if (verbose) {
        log(`relay failed ${requestTraceId} -> ${targetHost}:${targetPort}`, error.message);
      }
    });

    clientSocket.once('error', () => {
      upstreamSocket.destroy();
    });
    clientSocket.once('close', () => {
      upstreamSocket.destroy();
    });
    upstreamSocket.once('close', () => {
      clientSocket.destroy();
    });
  } catch (error) {
    if (!clientSocket.destroyed) {
      sendJsonLine(clientSocket, { ok: false, error: error.message, traceId });
      clientSocket.destroy();
    }
  }
}

const server = net.createServer(handleConnection);
server.on('error', (error) => {
  log(`fatal error: ${error.message}`);
  process.exitCode = 1;
});

server.listen(listen.port, listen.host, () => {
  log(`listening on ${listen.host}:${listen.port}`);
  log(`allow rules: ${allowRules.length ? allowRules.map((rule) => rule.value).join(', ') : '(any)'}`);
});
