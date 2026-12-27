'use strict';

const { randomUUID } = require('node:crypto');
const { version } = require('./package.json');
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);

// Page Agent's existing /mcp endpoint returns JSON for requests; no subscription
// stream is needed because conversation progress comes from its event resource.
function createMcpClient(url, token) {
  let session, connecting, closed = false;

  function headers(connection) {
    return {
      Authorization: 'Bearer ' + token, 'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...(connection ? { 'Mcp-Session-Id': connection.id, 'MCP-Protocol-Version': connection.version } : {}),
    };
  }
  async function post(message, connection, signal) {
    const response = await fetch(url, {
      method: 'POST', headers: headers(connection), body: JSON.stringify(message), redirect: 'error',
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(35000)]) : AbortSignal.timeout(15000),
    });
    if (response.ok && !Object.hasOwn(message, 'id')) { await response.body?.cancel(); return {}; }
    if (!/^application\/json(?:\s*;|$)/i.test(response.headers.get('content-type') || '')) {
      await response.body?.cancel();
      throw new Error('MCP HTTP ' + response.status + '；服务未返回 JSON');
    }
    const body = await response.json();
    if (record(body) && record(body.error)) throw Object.assign(new Error(body.error.message || 'MCP request failed'), {
      code: body.error.code, details: body.error.data ?? body.error.details,
      performed: body.receipt?.performed || 'unknown',
    });
    if (!response.ok) throw new Error('MCP HTTP ' + response.status);
    if (!record(body) || body.jsonrpc !== '2.0' || body.id !== message.id) throw new Error('Invalid MCP response');
    if (!record(body.result)) throw new Error('Invalid MCP result');
    return { result: body.result, response };
  }
  async function release(connection) {
    if (!connection) return;
    const response = await fetch(url, { method: 'DELETE', headers: headers(connection), redirect: 'error', signal: AbortSignal.timeout(3000) });
    await response.body?.cancel();
    if (!response.ok && response.status !== 404) throw new Error('MCP session close failed: HTTP ' + response.status);
  }
  async function open(signal) {
    const previous = session;
    session = null;
    await release(previous).catch(() => {});
    const initialized = await post({ jsonrpc: '2.0', id: randomUUID(), method: 'initialize', params: {
      protocolVersion: '2025-11-25', clientInfo: { name: 'page-agent-acp-bridge', version }, capabilities: {},
    } }, null, signal);
    const connection = { id: initialized.response.headers.get('mcp-session-id'), version: initialized.result.protocolVersion,
      count: 0, active: 0, touched: Date.now() };
    if (!connection.id || !['2025-11-25', '2025-06-18'].includes(connection.version)) throw new Error('Unsupported Page Agent MCP session');
    try {
      await post({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} }, connection, signal);
      if (closed) throw new Error('MCP bridge is closing');
      session = connection;
      return connection;
    } catch (error) { await release(connection).catch(() => {}); throw error; }
  }
  function connected(signal) {
    if (closed) return Promise.reject(new Error('MCP bridge is closing'));
    // Renew only between requests, before the existing server's request-count
    // and idle limits. This never repeats a tool call or changes an ACP session.
    if (session && (session.active || session.count < 9000 && Date.now() - session.touched < 20 * 60 * 1000)) return Promise.resolve(session);
    if (!connecting) connecting = open(signal).finally(() => { connecting = null; });
    return connecting;
  }
  return {
    async callTool(name, args, signal) {
      signal?.throwIfAborted();
      const connection = await connected(signal);
      signal?.throwIfAborted();
      connection.active++;
      connection.count++;
      try {
        const { result } = await post({ jsonrpc: '2.0', id: randomUUID(), method: 'tools/call', params: { name, arguments: args } }, connection, signal);
        const envelope = result.structuredContent;
        if (!record(envelope) || !record(envelope.status) || !Number.isInteger(envelope.status.code)) throw new Error('Invalid Page Agent tool result');
        if (result.isError || envelope.error || envelope.status.code >= 400) {
          throw Object.assign(new Error(envelope.error?.message || 'Page Agent tool call failed'), {
            code: envelope.error?.code, details: envelope.error?.details, performed: envelope.receipt?.performed || 'unknown',
          });
        }
        return envelope.primary?.data || {};
      } finally { connection.active--; connection.touched = Date.now(); }
    },
    async close() {
      closed = true;
      if (connecting) await connecting.catch(() => {});
      const previous = session;
      session = null;
      await release(previous);
    },
  };
}

module.exports = { createMcpClient };
