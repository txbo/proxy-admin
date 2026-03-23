const net = require('net');

function parseArgs(argv) {
  const args = {};
  for (let index = 0; index < argv.length; index += 1) {
    const current = argv[index];
    if (!current.startsWith('--')) {
      continue;
    }

    const withoutPrefix = current.slice(2);
    const equalsIndex = withoutPrefix.indexOf('=');
    if (equalsIndex >= 0) {
      const key = withoutPrefix.slice(0, equalsIndex);
      const value = withoutPrefix.slice(equalsIndex + 1);
      args[key] = value;
      continue;
    }

    const next = argv[index + 1];
    if (next && !next.startsWith('--')) {
      args[withoutPrefix] = next;
      index += 1;
      continue;
    }

    args[withoutPrefix] = true;
  }
  return args;
}

function findMistypedArg(args, expectedKey, aliases) {
  if (args[expectedKey] !== undefined) {
    return null;
  }

  for (const alias of aliases) {
    if (args[alias] !== undefined) {
      return alias;
    }
  }

  return null;
}

function parseHostPort(raw, fallbackHost, fallbackPort) {
  if (!raw) {
    return { host: fallbackHost, port: fallbackPort };
  }

  const lastColon = raw.lastIndexOf(':');
  if (lastColon <= 0 || lastColon === raw.length - 1) {
    throw new Error(`invalid host:port value: ${raw}`);
  }

  const host = raw.slice(0, lastColon);
  const port = Number.parseInt(raw.slice(lastColon + 1), 10);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error(`invalid port in ${raw}`);
  }

  return { host, port };
}

function sanitizeHost(host) {
  return String(host || '')
    .trim()
    .replace(/^\[/, '')
    .replace(/\]$/, '')
    .toLowerCase();
}

function parseAllowRules(raw) {
  if (!raw) {
    return [];
  }

  return String(raw)
    .split(',')
    .map((value) => sanitizeHost(value))
    .filter(Boolean)
    .map((value) => {
      if (value === '*') {
        return { type: 'all', value };
      }
      if (value.startsWith('*.')) {
        return { type: 'suffix', value: value.slice(1) };
      }
      if (value.startsWith('.')) {
        return { type: 'suffix', value };
      }
      return { type: 'exact', value };
    });
}

function isAllowedHost(host, rules) {
  if (!rules.length) {
    return true;
  }

  const normalized = sanitizeHost(host);
  return rules.some((rule) => {
    if (rule.type === 'all') {
      return true;
    }
    if (rule.type === 'exact') {
      return normalized === rule.value;
    }
    if (rule.type === 'suffix') {
      return normalized.endsWith(rule.value);
    }
    return false;
  });
}

function copyHeaders(headers) {
  const nextHeaders = {};
  for (const [key, value] of Object.entries(headers || {})) {
    if (value === undefined) {
      continue;
    }
    nextHeaders[key] = value;
  }
  return nextHeaders;
}

function headersToLines(headers) {
  const lines = [];
  for (const [key, value] of Object.entries(headers)) {
    if (Array.isArray(value)) {
      for (const item of value) {
        lines.push(`${key}: ${item}`);
      }
      continue;
    }
    lines.push(`${key}: ${value}`);
  }
  return lines;
}

function waitForPort({ host, port, timeoutMs = 5000 }) {
  const startedAt = Date.now();
  return new Promise((resolve, reject) => {
    const attempt = () => {
      const socket = net.connect({ host, port });
      socket.once('connect', () => {
        socket.destroy();
        resolve();
      });
      socket.once('error', (error) => {
        socket.destroy();
        if (Date.now() - startedAt >= timeoutMs) {
          reject(error);
          return;
        }
        setTimeout(attempt, 100);
      });
    };

    attempt();
  });
}

module.exports = {
  copyHeaders,
  findMistypedArg,
  headersToLines,
  isAllowedHost,
  parseAllowRules,
  parseArgs,
  parseHostPort,
  sanitizeHost,
  waitForPort
};
