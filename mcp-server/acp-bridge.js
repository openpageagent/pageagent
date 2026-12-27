#!/usr/bin/env node
'use strict';

const { createAcpAgent } = require('./acp-agent');
const { createMcpClient } = require('./acp-mcp-client');

const MAX_MESSAGE_BYTES = 2 * 1024 * 1024;

function serverUrlFrom(argv) {
  let serverUrl = process.env.PAGE_AGENT_ACP_SERVER_URL || 'http://127.0.0.1:9998/mcp';
  for (let index = 0; index < argv.length; index++) {
    if (argv[index] !== '--server-url' || !argv[index + 1] || argv[index + 1].startsWith('--')) throw new Error('Invalid argument: ' + argv[index]);
    serverUrl = argv[++index];
  }
  const base = new URL(serverUrl);
  if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password || base.hash) {
    throw new Error('--server-url must be an HTTP(S) URL without credentials or fragment');
  }
  base.pathname = base.pathname.replace(/\/+$/, '');
  if (!base.pathname.endsWith('/mcp')) base.pathname = base.pathname.replace(/\/+$/, '') + '/mcp';
  return base;
}

// ACP stdio on the client side, existing Page Agent MCP tools on the server side.
async function runAcpBridge(argv) {
  const [major, minor] = process.versions.node.split('.').map(Number);
  if (major < 22 || major === 22 && minor < 16) throw new Error('Page Agent ACP bridge requires Node >=22.16.0');
  if (argv.length === 1 && ['--help', '-h'].includes(argv[0])) {
    process.stdout.write('Usage: node <acp-bridge-file> [--server-url URL]\n'
      + 'Server: PAGE_AGENT_ACP_SERVER_URL. Authentication: PAGE_AGENT_HTTP_BEARER_TOKEN.\n');
    return;
  }
  const url = serverUrlFrom(argv);
  const token = process.env.PAGE_AGENT_HTTP_BEARER_TOKEN || '';
  if (!token) throw new Error('请设置 PAGE_AGENT_HTTP_BEARER_TOKEN，使用已有服务端的 HTTP Bearer 令牌');
  const mcp = createMcpClient(url, token);
  let closing = false, buffer = '', outputClosed = false, outputBytes = 0;
  let output = Promise.resolve();
  const log = message => process.stderr.write('[ACP bridge] ' + message + '\n');
  const agent = createAcpAgent(mcp, send, log);
  async function shutdown(code = 0) {
    if (closing) return;
    closing = true;
    process.exitCode = code;
    process.stdin.pause();
    const deadline = setTimeout(() => process.exit(process.exitCode || 0), 12000);
    await agent.close();
    await mcp.close().catch(error => log(error.message));
    await output.catch(() => {});
    clearTimeout(deadline);
    process.exit(process.exitCode || 0);
  }
  function fail(message) { log(message); shutdown(1).catch(() => { process.exitCode = 1; }); }
  function send(message) {
    if (outputClosed) return Promise.resolve();
    const line = JSON.stringify(message) + '\n';
    const bytes = Buffer.byteLength(line);
    if (outputBytes + bytes > MAX_MESSAGE_BYTES) return Promise.reject(new Error('ACP output exceeds 2 MiB'));
    outputBytes += bytes;
    output = output.then(() => new Promise((resolve, reject) => {
      if (outputClosed) { resolve(); return; }
      process.stdout.write(line, error => error ? reject(error) : resolve());
    })).finally(() => { outputBytes -= bytes; });
    return output;
  }
  function receive(chunk) {
    if (closing) return;
    buffer += chunk;
    let newline;
    while ((newline = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      if (Buffer.byteLength(line) > MAX_MESSAGE_BYTES) { fail('ACP input exceeds 2 MiB'); return; }
      if (!line.trim()) continue;
      agent.receive(line).catch(error => fail(error.message));
    }
    if (Buffer.byteLength(buffer) > MAX_MESSAGE_BYTES) fail('ACP input exceeds 2 MiB');
  }
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', receive);
  process.stdin.on('error', () => fail('stdin closed unexpectedly'));
  process.stdin.once('end', () => { shutdown().catch(error => fail(error.message)); });
  process.stdout.on('error', () => { outputClosed = true; shutdown(1).catch(() => {}); });
  process.once('SIGINT', () => { shutdown().catch(error => fail(error.message)); });
  process.once('SIGTERM', () => { shutdown().catch(error => fail(error.message)); });
}

if (require.main === module) runAcpBridge(process.argv.slice(2)).catch(error => {
  process.stderr.write('[ACP bridge] ' + error.message + '\n');
  process.exitCode = 1;
});
