'use strict';

const { randomUUID } = require('crypto');
const arp = require('../resources/protocol');
const { LIMITS, record } = require('../shared/mcp-contract');
const VERSIONS = ['2025-11-25', '2025-06-18'];
const rpcError = (code, message, statusCode = 200) => Object.assign(new Error(message), { code, statusCode });
function canonicalToMcpUri(uri) { return 'arp://' + arp.canonicalizeUri(uri, { allowRoot: true }); }
function mcpToCanonicalUri(uri) {
  if (typeof uri !== 'string' || !uri.startsWith('arp:///') || /[?#]/.test(uri)) throw rpcError(-32602, 'Resource URI must use arp:///');
  try { return arp.canonicalizeUri(uri.slice(6), { allowRoot: true }); }
  catch (_) { throw rpcError(-32602, 'Invalid resource URI'); }
}
function validId(id) { return Number.isSafeInteger(id) || typeof id === 'string' && id.length > 0 && id.length <= 200 && !/[\u0000-\u001f\u007f-\u009f]/.test(id); }
function typedId(id) { return JSON.stringify([typeof id, id]); }
const JSON_CHUNK_CHARS = 64 * 1024;
function* textChunks(text) {
  for (let start = 0; start < text.length;) {
    let end = Math.min(start + JSON_CHUNK_CHARS, text.length);
    if (text.codePointAt(end - 1) > 0xffff) end--;
    yield text.slice(start, end);
    start = end;
  }
}
function* toolResultChunks(id, { content: [first, ...images], isError }) {
  yield '{"jsonrpc":"2.0","id":' + JSON.stringify(id) + ',"result":{"content":[{"type":"text","text":"';
  for (const chunk of textChunks(first.text)) yield JSON.stringify(chunk).slice(1, -1);
  yield '"}';
  for (const image of images) yield ',' + JSON.stringify(image);
  yield '],"structuredContent":';
  yield* textChunks(first.text);
  yield ',"isError":' + JSON.stringify(isError) + '}}';
}
class McpHttpHandler {
  constructor(server) {
    this.server = server; this.sessions = new Map(); this.active = 0;
    this.timer = setInterval(() => this.expire(), 1000); this.timer.unref();
  }
  expire() {
    const now = Date.now();
    for (const session of this.sessions.values()) {
      if (session.state === 'initializing' && now - session.createdAt >= 10000
        || session.state === 'ready' && !session.stream && !session.active.size && now - session.touched >= LIMITS.httpIdleMs) {
        this.remove(session, session.state === 'initializing' ? 'initialize_timeout' : 'idle_timeout');
      }
    }
  }
  remove(session, reason = 'closed') {
    if (session.state === 'closing') return;
    this.server.logConnection(reason === 'initialize_timeout' ? 'warn' : 'info', 'HTTP MCP 会话关闭', {
      transport: 'http', sessionId: session.id, address: session.address, reason: this.server.closing ? 'shutdown' : reason });
    session.state = 'closing'; for (const item of session.active.values()) item.controller.abort('HTTP session closed');
    session.stream?.end(); session.subscriptions.clear(); session.pending.clear();
    if (!session.active.size) this.sessions.delete(session.id);
  }
  resourceUpdated(canonical) {
    const uri = canonicalToMcpUri(canonical);
    for (const session of this.sessions.values()) {
      if (session.state !== 'ready' || !session.subscriptions.has(uri)) continue;
      session.pending.add(uri); this.flushNotifications(session);
    }
  }
  flushNotifications(session) {
    const stream = session.stream;
    if (!stream || stream.destroyed || stream.writableEnded || stream.writableNeedDrain) return;
    for (const uri of session.pending) {
      session.pending.delete(uri);
      if (!stream.write('event: message\ndata: ' + JSON.stringify({ jsonrpc: '2.0', method: 'notifications/resources/updated', params: { uri } }) + '\n\n')) break;
    }
  }
  async openStream(req, res, session) {
    if (!session || session.state !== 'ready') throw rpcError(-32600, 'An initialized MCP session is required', 400);
    if (!String(req.headers.accept || '').split(',').some(value => /^\s*text\/event-stream\s*(?:;|$)/i.test(value) && !/;\s*q=0(?:\.0*)?(?:;|$)/i.test(value))) {
      throw rpcError(-32600, 'Accept must include text/event-stream', 406);
    }
    session.stream?.end();
    session.stream = res;
    // Notifications invalidate snapshots. On every reconnect announce all active
    // subscriptions so clients can read durable history even if a notice was lost.
    for (const uri of session.subscriptions) session.pending.add(uri);
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store',
      Connection: 'keep-alive', 'X-Accel-Buffering': 'no', 'Mcp-Session-Id': session.id });
    res.write(': connected\n\n');
    const drain = () => this.flushNotifications(session);
    res.on('drain', drain); this.flushNotifications(session);
    const heartbeat = setInterval(() => {
      if (res.destroyed || res.writableEnded) return;
      session.touched = Date.now();
      if (!res.writableNeedDrain) res.write(': heartbeat\n\n');
    }, 15000);
    heartbeat.unref();
    await new Promise(resolve => {
      const finish = () => {
        clearInterval(heartbeat); res.removeListener('drain', drain);
        res.removeListener('close', finish); res.removeListener('finish', finish);
        if (session.stream === res) session.stream = null;
        resolve();
      };
      res.once('close', finish); res.once('finish', finish);
      if (res.destroyed || res.writableEnded) finish();
    });
  }
  target(req, query, session, argument) {
    if (query.getAll('mcpClientId').length > 1) throw rpcError(-32602, 'Duplicate target query', 400);
    const values = [req.headers['x-page-agent-mcp-client-id'], query.get('mcpClientId'), argument].filter(value => value !== undefined && value !== null && value !== '');
    if (values.some(value => typeof value !== 'string' || value.length > 200) || new Set(values).size > 1) throw rpcError(-32602, 'Conflicting target IDs', 400);
    const value = values[0] || null;
    if (session && session.target && value && session.target !== value) throw rpcError(-32602, 'Target differs from session binding', 400);
    return session && session.target || value;
  }
  async dispatch(message, options) {
    const params = message.params || {};
    const allowed = { ping: ['_meta'], 'tools/list': ['cursor', '_meta'], 'tools/call': ['name', 'arguments', '_meta'],
      'resources/list': ['cursor', '_meta'], 'resources/read': ['uri', '_meta'],
      'resources/subscribe': ['uri', '_meta'], 'resources/unsubscribe': ['uri', '_meta'] }[message.method];
    if (allowed && (Object.keys(params).some(key => !allowed.includes(key)) || params._meta !== undefined && !record(params._meta)
      || params.cursor !== undefined && (typeof params.cursor !== 'string' || !/^offset:\d+$/.test(params.cursor)))) throw rpcError(-32602, 'Invalid method parameters');
    if (message.method === 'ping') return {};
    if (message.method === 'resources/subscribe' || message.method === 'resources/unsubscribe') {
      const canonical = mcpToCanonicalUri(params.uri), uri = canonicalToMcpUri(canonical), session = options.session;
      if (message.method === 'resources/unsubscribe') {
        session.subscriptions.delete(uri); session.pending.delete(uri); return {};
      }
      if (canonical !== '/bots' && !/^\/bots\/accounts\/[^/]+\/events$/.test(canonical)) throw rpcError(-32602, 'Subscriptions support arp:///bots and bot account events resources');
      const envelope = await this.server.callArp('GET', { uri: canonical }, 30000, options);
      if (envelope.error) throw rpcError(-32002, envelope.error.message);
      if (session.state !== 'ready') throw rpcError(-32600, 'Session has closed', 404);
      if (session.subscriptions.size >= 256 && !session.subscriptions.has(uri)) throw rpcError(-32000, 'Subscription capacity reached', 429);
      session.subscriptions.add(uri); session.pending.add(uri); this.flushNotifications(session);
      return {};
    }
    if (message.method === 'tools/list') {
      const offset = params.cursor ? Number(params.cursor.slice(7)) : 0;
      if (!Number.isSafeInteger(offset)) throw rpcError(-32602, 'Invalid tool cursor');
      return { tools: this.server.toolDefinitions.slice(offset) };
    }
    if (message.method === 'tools/call') {
      if (!arp.METHODS.includes(params.name) || !record(params.arguments)) throw rpcError(-32602, 'Invalid tool or arguments');
      try {
        const responseSnapshots = new WeakMap();
        const envelope = await this.server.callMcpTool(params.name, { ...params.arguments, mcpClientId: options.target }, { ...options, responseSnapshots });
        return this.server.toolResult(envelope, responseSnapshots);
      } catch (error) {
        const failure = arp.arpError(error.code || 'UPSTREAM_FAILED', error.message, {
          performed: error.performed || 'no', retryable: false,
          details: { ...(error.details || {}), ...(error.reason ? { reason: error.reason } : {}) },
        });
        return this.server.toolResult(arp.createErrorResponse(randomUUID(), failure));
      }
    }
    if (message.method === 'resources/list') {
      const envelope = await this.server.callArp('OPTIONS', { uri: '/', ...(params.cursor ? { cursor: params.cursor } : {}) }, 30000, options);
      if (envelope.status.code >= 400) throw rpcError(-32000, 'Resource discovery failed');
      const discovered = envelope.capabilities && envelope.capabilities.resources || [];
      const botResources = params.cursor ? [] : this.server.bots.list({}).items.map(account => ({
        uri: canonicalToMcpUri('/bots/accounts/' + encodeURIComponent(account.id) + '/events'),
        name: account.name + ' 消息', description: '持久消息历史，可用 resources/subscribe 订阅变更', mimeType: 'application/json',
      }));
      return { ...(envelope.capabilities && envelope.capabilities.nextCursor ? { nextCursor: envelope.capabilities.nextCursor } : {}),
        resources: (params.cursor ? [] : [{ uri: 'arp:///', name: 'ARP/1 resources', mimeType: 'application/json' }]).concat(discovered.map(item => ({
        uri: canonicalToMcpUri(item.href), name: item.type || item.relation || item.href,
        description: item.relation || 'ARP resource', mimeType: 'application/json' }))).concat(botResources) };
    }
    if (message.method === 'resources/read') {
      const canonical = mcpToCanonicalUri(params.uri);
      const method = canonical === '/' || canonical === '/page' || canonical === '/browser' ? 'OPTIONS' : 'GET';
      const envelope = await this.server.callArp(method, { uri: canonical }, 30000, options);
      if (envelope.status.code >= 400) throw rpcError(-32002, envelope.error?.message || 'Resource unavailable');
      const images = this.server.inlineImageContents(envelope);
      return { contents: [{ uri: params.uri, mimeType: 'application/json', text: JSON.stringify(images.length ? this.server.stripInlineImageData(envelope) : envelope) }]
        .concat(images.map(image => ({ uri: params.uri, mimeType: image.mimeType, blob: image.data }))) };
    }
    throw rpcError(-32601, 'Method not found');
  }
  async handle(req, res, query, helpers) {
    const { sendJson, sendEmpty, readBody, signal } = helpers;
    let message, session;
    const auditContext = { transportSessionId: randomUUID(), requestId: randomUUID(), parentRequest: null,
      principal: { transport: 'http', id: 'http:operator', clientId: null, pairingId: null },
      caller: null, callerAssurance: 'server_verified', operation: 'http.mcp',
      executor: { ...this.server.environment.base.executor, pid: null },
      decision: 'allow', ruleIds: ['session.authenticated'], policyRevision: 1, grantRevision: null };
    const failure = error => {
      this.server.audit.bestEffort('authorization.denied', { ...auditContext, decision: 'deny',
        errorReason: Number.isSafeInteger(error.code) ? 'JSON_RPC_' + error.code : 'HTTP_REQUEST_FAILED' });
      if (record(message) && !Object.prototype.hasOwnProperty.call(message, 'id') && typeof message.method === 'string') {
        sendEmpty(req, res, error.statusCode && error.statusCode >= 400 ? error.statusCode : 400); return;
      }
      sendJson(req, res, error.statusCode || 200, { jsonrpc: '2.0', id: message && validId(message.id) ? message.id : null,
        error: { code: Number.isSafeInteger(error.code) ? error.code : -32603, message: error.message || 'MCP request failed' } });
    };
    try {
      if (req.headers['x-page-agent-mcp-source-id'] === this.server.serverId) throw rpcError(-32602, 'HTTP MCP 客户端不能连接当前服务自身', 400);
      const sessionId = req.headers['mcp-session-id'];
      if (sessionId) {
        session = this.sessions.get(sessionId);
        if (!session || session.state === 'closing') throw rpcError(-32600, 'Unknown or expired session', 404);
        auditContext.transportSessionId = session.id;
        if (req.headers['mcp-protocol-version'] && req.headers['mcp-protocol-version'] !== session.version) throw rpcError(-32600, 'Protocol version conflicts with session', 400);
        this.target(req, query, session);
        session.touched = Date.now();
      }
      if (req.method === 'GET') { await this.openStream(req, res, session); return; }
      if (req.method === 'DELETE') {
        if (!session) throw rpcError(-32600, 'Mcp-Session-Id required', 400);
        this.server.audit.bestEffort('cancel.requested', { ...auditContext, operation: 'http.session.delete' });
        this.remove(session); sendEmpty(req, res, 204); return;
      }
      if (req.method !== 'POST') { sendEmpty(req, res, 405); return; }
      if (!/^application\/json(?:\s*;|$)/i.test(String(req.headers['content-type'] || ''))) throw rpcError(-32600, 'Content-Type must be application/json', 415);
      const accepted = String(req.headers.accept || '').toLowerCase().split(',').filter(value => !/;\s*q\s*=\s*0(?:\.0*)?\s*(?:;|$)/.test(value)).map(value => value.split(';')[0].trim());
      if (!accepted.includes('application/json') || !accepted.includes('text/event-stream')) throw rpcError(-32600, 'Accept must include application/json and text/event-stream', 406);
      try { message = await readBody(req, signal, 32 * 1024 * 1024); } catch (error) { if (error.statusCode === 400) error.code = -32700; throw error; }
      if (!record(message) || message.jsonrpc !== '2.0' || typeof message.method !== 'string' || !message.method || message.method.length > 200
        || Object.keys(message).some(key => !['jsonrpc', 'id', 'method', 'params'].includes(key))) throw rpcError(-32600, 'Invalid JSON-RPC request', 400);
      const hasId = Object.prototype.hasOwnProperty.call(message, 'id');
      if (hasId && !validId(message.id)) throw rpcError(-32600, 'Invalid JSON-RPC ID', 400);
      if (message.params !== undefined && !record(message.params)) throw rpcError(-32602, 'Method parameters must be an object', 400);
      auditContext.operation = ['initialize', 'ping', 'tools/list', 'tools/call', 'resources/list', 'resources/read',
        'resources/subscribe', 'resources/unsubscribe', 'notifications/initialized', 'notifications/cancelled'].includes(message.method) ? 'mcp.' + message.method : 'mcp.unknown';
      auditContext.parameters = { rpcRequestId: hasId ? message.id : null };
      if (message.method === 'initialize') {
        if (sessionId || !hasId) throw rpcError(-32600, 'initialize requires ID and no previous session', 400);
        const params = message.params;
        if (!record(params) || Object.keys(params).some(key => !['protocolVersion', 'clientInfo', 'capabilities', '_meta'].includes(key))
          || typeof params.protocolVersion !== 'string' || !params.protocolVersion || params.protocolVersion.length > 100
          || !record(params.clientInfo) || typeof params.clientInfo.name !== 'string' || !params.clientInfo.name || params.clientInfo.name.length > 200
          || typeof params.clientInfo.version !== 'string' || !params.clientInfo.version || params.clientInfo.version.length > 100
          || !record(params.capabilities) || params._meta !== undefined && !record(params._meta)) throw rpcError(-32602, 'Invalid initialize parameters');
        if (this.sessions.size >= LIMITS.httpSessions) throw rpcError(-32000, 'HTTP session capacity reached', 429);
        const version = VERSIONS.includes(params.protocolVersion) ? params.protocolVersion : VERSIONS[0];
        session = { id: auditContext.transportSessionId, principal: 'http:operator', version, state: 'initializing', target: this.target(req, query),
          clientInfo: { name: params.clientInfo.name, version: params.clientInfo.version }, address: req.socket.remoteAddress,
          createdAt: Date.now(), touched: Date.now(), seen: new Set([typedId(message.id)]), active: new Map(),
          subscriptions: new Set(), pending: new Set(), stream: null };
        this.server.audit.bestEffort('auth.succeeded', { ...auditContext, parameters: {
          address: req.socket.remoteAddress, clientName: params.clientInfo.name, version: params.clientInfo.version } });
        this.sessions.set(session.id, session);
        this.server.logConnection('info', 'HTTP MCP 会话建立，等待初始化完成', {
          transport: 'http', sessionId: session.id, address: session.address });
        res.setHeader('Mcp-Session-Id', session.id); res.setHeader('MCP-Protocol-Version', version);
        sendJson(req, res, 200, { jsonrpc: '2.0', id: message.id, result: { protocolVersion: version,
          capabilities: { tools: { listChanged: false }, resources: { listChanged: false, subscribe: true } },
          instructions: this.server.instructions,
          serverInfo: { name: 'page-agent-arp', title: this.server.serverName, version: this.server.version } } }); return;
      }
      if (!session) throw rpcError(-32600, 'Mcp-Session-Id required', 400);
      if (!hasId) {
        if (message.method === 'notifications/initialized') {
          const params = message.params || {};
          if (Object.keys(params).some(key => key !== '_meta') || params._meta !== undefined && !record(params._meta)) throw rpcError(-32602, 'Invalid initialized parameters', 400);
          if (session.state !== 'initializing') throw rpcError(-32600, 'Already initialized', 400);
          session.state = 'ready';
          this.server.logConnection('success', 'HTTP MCP 会话就绪', {
            transport: 'http', sessionId: session.id, address: session.address });
        } else if (message.method === 'notifications/cancelled') {
          if (!record(message.params) || !validId(message.params.requestId)
            || Object.keys(message.params).some(key => !['requestId', 'reason', '_meta'].includes(key))
            || message.params.reason !== undefined && (typeof message.params.reason !== 'string' || message.params.reason.length > 1000)
            || message.params._meta !== undefined && !record(message.params._meta)) throw rpcError(-32602, 'Invalid cancellation parameters', 400);
          this.server.audit.bestEffort('cancel.requested', { ...auditContext, parameters: { rpcRequestId: message.params.requestId } });
          const item = session.active.get(typedId(message.params.requestId)); if (item) item.controller.abort('HTTP cancellation');
        } else if (['ping', 'tools/list', 'tools/call', 'resources/list', 'resources/read', 'resources/subscribe', 'resources/unsubscribe'].includes(message.method)) throw rpcError(-32600, 'Request method requires an ID', 400);
        sendEmpty(req, res, 202); return;
      }
      if (session.state !== 'ready') throw rpcError(-32600, 'Session not initialized', 400);
      const key = typedId(message.id);
      if (session.seen.has(key)) throw rpcError(-32600, 'Duplicate ID; original execution must not be replayed');
      if (session.seen.size >= LIMITS.seenRequests) throw rpcError(-32000, 'Session ID capacity reached; initialize a new session', 429);
      session.seen.add(key);
      const business = ['tools/call', 'resources/list', 'resources/read', 'resources/subscribe', 'resources/unsubscribe'].includes(message.method);
      const target = this.target(req, query, session, message.method === 'tools/call' && arp.METHODS.includes(message.params?.name) ? message.params.arguments?.mcpClientId : undefined);
      if (!business) { sendJson(req, res, 200, { jsonrpc: '2.0', id: message.id, result: await this.dispatch(message, { target }) }); return; }
      if (session.active.size >= LIMITS.httpSessionActive || this.active >= LIMITS.httpActive) throw rpcError(-32000, 'HTTP execution capacity reached', 429);
      const controller = new AbortController(); const lifecycle = { pending: new Set() };
      session.active.set(key, { controller }); this.active++;
      const abort = () => controller.abort('HTTP disconnected'); signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) abort();
      const timeout = setTimeout(() => controller.abort('HTTP response timeout'), message.method === 'tools/call' ? 180000 : 30000);
      const requestId = auditContext.requestId;
      const options = { target, signal: controller.signal, lifecycle, session,
        context: { sessionId: session.id, conversationId: session.id, parentRequest: { transportSessionId: session.id, requestId } },
        rpcRequestId: message.id };
      try {
        const result = await this.server.withClientTarget({ clientId: target }, () => this.dispatch(message, options), options);
        const stream = message.method === 'tools/call' && result.content[0].text?.length >= JSON_CHUNK_CHARS
          ? { chunks: toolResultChunks(message.id, result), signal: controller.signal.aborted ? signal : controller.signal } : undefined;
        await sendJson(req, res, 200, { jsonrpc: '2.0', id: message.id, result }, stream);
      } catch (error) {
        if (res.headersSent) res.destroy();
        else failure(error);
      }
      finally {
        clearTimeout(timeout); signal.removeEventListener('abort', abort);
        Promise.allSettled([...lifecycle.pending]).then(() => {
          session.active.delete(key); this.active--; session.touched = Date.now();
          if (session.state === 'closing' && !session.active.size) this.sessions.delete(session.id);
        });
      }
    } catch (error) { failure(error); }
  }
  close() { clearInterval(this.timer); for (const session of this.sessions.values()) this.remove(session); }
}
module.exports = { McpHttpHandler, canonicalToMcpUri, mcpToCanonicalUri };
