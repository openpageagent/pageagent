'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID, createHash } = require('node:crypto');
const { Context } = require('@koishijs/core');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');
const { ToolListChangedNotificationSchema, McpError, ErrorCode } = require('@modelcontextprotocol/sdk/types.js');
const arp = require('../resources/protocol');
const { atomicJson } = require('./state-lock');
const builtin = require('./builtin-http-mcp-servers.json');
const { version } = require('./package.json');
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const hash = value => createHash('sha256').update(value).digest('hex');
const fail = (code, message, performed = 'no') => { throw arp.arpError(code, message, { performed, retryable: false }); };
const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const RESERVED_HEADERS = /^(accept|content-type|content-length|host|connection|transfer-encoding|upgrade|mcp-session-id|mcp-protocol-version|x-page-agent-mcp-source-id)$/i;

function builtinProfile(entry) {
  if (!record(entry) || entry.headersText === undefined) return profile(entry);
  const { headersText, ...input } = entry;
  if (input.headers !== undefined || typeof headersText !== 'string' || headersText.length > 480000) fail('INVALID_REQUEST', '内置 HTTP MCP Header 配置无效');
  const text = headersText.trim();
  if (text.startsWith('{')) {
    try { input.headers = JSON.parse(text); } catch (_) { fail('INVALID_REQUEST', '内置 HTTP MCP Header JSON 无效'); }
  } else {
    input.headers = Object.create(null);
    for (const line of text.split(/\r?\n/).map(value => value.trim()).filter(value => value && !value.startsWith('#'))) {
      const split = line.includes(':') ? line.indexOf(':') : line.indexOf('=');
      if (split <= 0) fail('INVALID_REQUEST', '内置 HTTP MCP Header 需要名称和值');
      input.headers[line.slice(0, split).trim()] = line.slice(split + 1).trim();
    }
  }
  return profile(input);
}

function profile(input) {
  if (!record(input) || Object.keys(input).some(key => !['id', 'name', 'url', 'enabled', 'bearerToken', 'headers', 'timeoutMs', 'authorizedClientIds', 'protocolVersion'].includes(key))
    || typeof input.id !== 'string' || !ID.test(input.id) || typeof input.name !== 'string' || !input.name.trim() || input.name.length > 100
    || typeof input.url !== 'string' || input.url.length > 4000) fail('INVALID_REQUEST', 'HTTP MCP 客户端配置无效');
  let url;
  try { url = new URL(input.url); } catch (_) { fail('INVALID_REQUEST', 'HTTP MCP 地址无效'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash) fail('INVALID_REQUEST', 'MCP 地址必须为 HTTP / HTTPS，不能含用户名、密码或片段');
  const enabled = input.enabled ?? true, timeoutMs = input.timeoutMs ?? 30000, bearerToken = input.bearerToken ?? '', headers = input.headers ?? {};
  const authorizedClientIds = input.authorizedClientIds ?? [];
  if (typeof enabled !== 'boolean' || !Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 120000
    || typeof bearerToken !== 'string' || bearerToken.length > 16000 || /[\r\n\0]/.test(bearerToken)
    || !record(headers) || Object.keys(headers).length > 30
    || !Array.isArray(authorizedClientIds) || authorizedClientIds.length > 100 || new Set(authorizedClientIds).size !== authorizedClientIds.length
    || authorizedClientIds.some(id => typeof id !== 'string' || !id || id.length > 200)
    || input.protocolVersion !== undefined && !['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'].includes(input.protocolVersion)) fail('INVALID_REQUEST', 'HTTP MCP 参数无效');
  const names = new Set();
  for (const [key, value] of Object.entries(headers)) {
    const lower = key.toLowerCase();
    if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,100}$/.test(key) || RESERVED_HEADERS.test(key) || names.has(lower)
      || typeof value !== 'string' || value.length > 16000 || /[\r\n\0]/.test(value)) fail('INVALID_REQUEST', 'HTTP Header 无效或与 MCP 协议头冲突');
    names.add(lower);
  }
  if (bearerToken && names.has('authorization')) fail('INVALID_REQUEST', 'Bearer 令牌和 Authorization Header 只能填写一处');
  // protocolVersion in extension startup files is a preference; the SDK negotiates the actual version.
  return { id: input.id, name: input.name.trim(), url: url.href, enabled, timeoutMs, bearerToken, headers: { ...headers }, authorizedClientIds: [...authorizedClientIds] };
}

// Each configured endpoint is a reusable Koishi plugin instance. Its timers,
// session and in-flight requests follow the plugin's lifetime, independently of bots.
const httpMcpPlugin = {
  name: 'page-agent-http-mcp-client', reusable: true,
  apply(ctx, { service, item }) {
    const live = { item, state: 'connecting', tools: new Map(), controller: new AbortController(), active: new Set(), closed: false };
    service.live.set(item.id, live);
    ctx.on('ready', () => { service.connect(live).catch(() => {}); });
    ctx.setInterval(() => { if (live.state !== 'ready') service.connect(live).catch(() => {}); }, 60000);
    ctx.on('dispose', () => service.stopLive(live));
  },
};

class HttpMcpClients {
  constructor(server) {
    this.server = server; this.file = path.join(server.auth.directory, 'http-mcp-clients.json');
    this.items = new Map(); this.builtinIds = new Set(); this.builtinAuthorizations = {}; this.live = new Map(); this.forks = new Map();
    this.revision = 0; this.saving = false; this.closed = false;
  }
  async init() {
    let saved = { version: 1, revision: 0, items: [] };
    try { saved = JSON.parse(await fs.readFile(this.file, 'utf8')); }
    catch (error) { if (error.code !== 'ENOENT') throw new Error('无法读取 HTTP MCP 客户端配置'); }
    if (!record(saved) || saved.version !== 1 || !Number.isSafeInteger(saved.revision) || saved.revision < 0 || !Array.isArray(saved.items)) throw new Error('HTTP MCP 客户端配置格式无效');
    if (saved.builtinAuthorizations !== undefined && (!record(saved.builtinAuthorizations) || Object.keys(saved.builtinAuthorizations).length > 50)) throw new Error('内置 HTTP MCP 客户端授权格式无效');
    const source = this.server.options.httpMcpServersFile || process.env.PAGE_AGENT_HTTP_MCP_SERVERS_FILE;
    let defaults = builtin;
    if (source) {
      try { defaults = JSON.parse(await fs.readFile(source, 'utf8')); }
      catch (_) { throw new Error('无法读取内置 HTTP MCP 配置文件'); }
    }
    if (!record(defaults) || defaults.version !== 1 || !Array.isArray(defaults.servers) || defaults.servers.length + saved.items.length > 50) throw new Error('HTTP MCP 配置格式无效或超过 50 个连接');
    for (const [entries, builtIn] of [[defaults.servers, true], [saved.items, false]]) for (const entry of entries) {
      let item = builtIn ? builtinProfile(entry) : profile(entry);
      if (this.items.has(item.id)) throw new Error('HTTP MCP 客户端 ID 重复，请检查内置和页面配置');
      if (builtIn && Object.hasOwn(saved.builtinAuthorizations || {}, item.id)) {
        item = profile({ ...item, authorizedClientIds: saved.builtinAuthorizations[item.id] });
        this.builtinAuthorizations[item.id] = item.authorizedClientIds;
      }
      this.items.set(item.id, item); if (builtIn) this.builtinIds.add(item.id);
    }
    this.revision = saved.revision;
    this.ctx = new Context();
    for (const item of this.items.values()) this.mount(item);
    await this.ctx.start();
  }
  mount(item) {
    if (item.enabled && !this.closed) this.forks.set(item.id, this.ctx.plugin(httpMcpPlugin, { service: this, item }));
  }
  visible(item, context = {}) { return !context.sourceIdentity || item.authorizedClientIds.includes(context.sourceIdentity.clientId); }
  summary(item) {
    const live = this.live.get(item.id), address = new URL(item.url); address.search = '';
    return { clientId: 'http:' + item.id, clientName: item.name, name: item.name, type: 'mcp', transport: 'http',
      enabled: item.enabled, builtIn: this.builtinIds.has(item.id), state: !item.enabled ? 'disabled' : live?.state || 'offline',
      address: address.href, toolCount: live?.tools.size || 0, error: live?.error || '',
      connectedAt: live?.connectedAt || null, lastSeenAt: live?.lastSeenAt || null, version: live?.serverInfo?.version || '',
      pendingRequestCount: live?.active.size || 0 };
  }
  list(context = {}) { return [...this.items.values()].filter(item => this.visible(item, context)).map(item => this.summary(item)); }
  settings() {
    return { revision: this.revision, items: [...this.items.values()].map(item => ({ ...this.summary(item),
      id: item.id, url: item.url, timeoutMs: item.timeoutMs, authorizedClientIds: [...item.authorizedClientIds],
      hasBearerToken: !!item.bearerToken, headerNames: Object.keys(item.headers) })) };
  }
  authorize(clientId, context = {}) {
    const item = typeof clientId === 'string' && clientId.startsWith('http:') ? this.items.get(clientId.slice(5)) : null;
    if (!item || !this.visible(item, context)) fail('RESOURCE_NOT_FOUND', 'HTTP MCP 客户端不存在或未获授权');
    if (this.closed || !item.enabled) fail('TEMPORARILY_UNAVAILABLE', 'HTTP MCP 客户端已停用');
    return item;
  }
  async save(input, remove = false) {
    if (!record(input) || Object.keys(input).some(key => !(remove ? ['id', 'revision'] : ['id', 'revision', 'name', 'url', 'enabled', 'timeoutMs', 'bearerToken', 'headers', 'clearCredentials', 'authorizedClientIds']).includes(key))
      || !Number.isSafeInteger(input.revision) || input.clearCredentials !== undefined && typeof input.clearCredentials !== 'boolean') fail('INVALID_REQUEST', 'HTTP MCP 配置参数无效');
    if (this.closed || this.saving) fail('RESOURCE_BUSY', 'HTTP MCP 配置正在保存或服务正在关闭');
    if (input.revision !== this.revision) fail('PRECONDITION_FAILED', 'HTTP MCP 配置已变化，请刷新');
    const previous = input.id === undefined ? null : this.items.get(input.id);
    if ((input.id !== undefined || remove) && !previous) fail('RESOURCE_NOT_FOUND', 'HTTP MCP 客户端不存在');
    const builtIn = previous && this.builtinIds.has(previous.id);
    if (builtIn && (remove || Object.keys(input).some(key => !['id', 'revision', 'authorizedClientIds'].includes(key)))) {
      fail('FORBIDDEN', '此客户端的连接配置由内置文件管理，仅可修改扩展使用授权');
    }
    this.saving = true;
    try {
      const next = new Map(this.items);
      let item;
      if (remove) next.delete(input.id);
      else {
        const { revision, clearCredentials, ...values } = input;
        const keepCredentials = previous && (builtIn || !clearCredentials && values.url === previous.url);
        item = profile({ ...(keepCredentials ? previous : {}), ...values, id: previous?.id || randomUUID() });
        const paired = new Set((await this.server.auth.list()).filter(pairing => !pairing.revokedAt).map(pairing => pairing.clientId));
        if (item.authorizedClientIds.some(id => !paired.has(id))) fail('INVALID_REQUEST', '请选择有效的已配对扩展客户端');
        next.set(item.id, item);
      }
      if (next.size > 50) fail('RESOURCE_BUSY', '最多保存 50 个 HTTP MCP 客户端');
      const revision = this.revision + 1;
      const builtinAuthorizations = { ...this.builtinAuthorizations, ...(builtIn ? { [item.id]: item.authorizedClientIds } : {}) };
      await atomicJson(this.file, { version: 1, revision, items: [...next.values()].filter(entry => !this.builtinIds.has(entry.id)), builtinAuthorizations });
      this.items = next; this.revision = revision; this.builtinAuthorizations = builtinAuthorizations;
      if (previous) await this.unmount(previous.id);
      if (item) this.mount(item);
      return this.settings();
    } finally { this.saving = false; }
  }
  async reconnect(input) {
    if (!record(input) || Object.keys(input).some(key => !['id', 'revision'].includes(key)) || typeof input.id !== 'string') fail('INVALID_REQUEST', '重连参数无效');
    if (this.closed || this.saving) fail('RESOURCE_BUSY', 'HTTP MCP 配置正在保存或服务正在关闭');
    if (input.revision !== this.revision) fail('PRECONDITION_FAILED', 'HTTP MCP 配置已变化，请刷新');
    const item = this.authorize('http:' + input.id);
    this.saving = true;
    try { await this.unmount(item.id); this.mount(item); return this.settings(); }
    finally { this.saving = false; }
  }
  async unmount(id) {
    const live = this.live.get(id);
    this.forks.get(id)?.dispose(); this.forks.delete(id);
    if (live) await this.stopLive(live);
  }
  stopLive(live) {
    if (live.stopping) return live.stopping;
    live.closed = true; live.controller.abort(); live.tools.clear();
    if (this.live.get(live.item.id) === live) this.live.delete(live.item.id);
    live.stopping = Promise.allSettled([live.connecting, live.refreshing, this.disconnect(live), ...live.active]).then(() => {});
    return live.stopping;
  }
  async disconnect(live) {
    const client = live.client, transport = live.transport;
    await transport?.terminateSession().catch(() => {});
    await client?.close().catch(() => {});
  }
  connect(live) {
    if (this.closed || live.closed) return Promise.resolve();
    if (live.connecting) return live.connecting;
    live.connecting = (async () => {
      live.state = 'connecting'; live.error = ''; live.tools.clear();
      await this.disconnect(live);
      if (live.closed) return;
      const client = new Client({ name: 'page-agent-http-mcp-client', version }, { capabilities: {} });
      const headers = { ...live.item.headers, ...(live.item.bearerToken ? { Authorization: 'Bearer ' + live.item.bearerToken } : {}),
        'X-Page-Agent-MCP-Source-Id': this.server.serverId };
      const transport = new StreamableHTTPClientTransport(new URL(live.item.url), {
        requestInit: { headers },
        fetch: (url, init = {}) => fetch(url, { ...init, redirect: 'error', signal: init.method === 'DELETE' ? AbortSignal.timeout(3000) : AbortSignal.any([
          live.controller.signal, ...(init.signal ? [init.signal] : []),
          ...(init.method === 'GET' ? [] : [AbortSignal.timeout(live.item.timeoutMs)]),
        ]) }),
      });
      live.client = client; live.transport = transport;
      // Upstream errors can contain credentials and response bodies. Never log them verbatim.
      client.onerror = () => {};
      client.onclose = () => {
        if (live.closed || live.client !== client || live.state !== 'ready') return;
        live.state = 'offline'; live.tools.clear();
      };
      client.setNotificationHandler(ToolListChangedNotificationSchema, () => {
        if (!live.closed && live.client === client && (live.state === 'ready' || live.refreshing)) this.refreshTools(live).catch(() => {});
      });
      try {
        await client.connect(transport, { signal: live.controller.signal, timeout: live.item.timeoutMs });
        live.serverInfo = client.getServerVersion();
        if (!client.getServerCapabilities()?.tools) fail('UNSUPPORTED_CAPABILITY', '远端 MCP 未声明工具能力');
        await this.refreshTools(live);
        if (live.closed) return;
        live.state = 'ready'; live.connectedAt = Date.now(); live.error = '';
        this.server.logConnection('success', 'HTTP MCP 客户端已连接', { transport: 'http-mcp', clientId: 'http:' + live.item.id });
      } catch (_) {
        if (live.closed) return;
        live.state = 'failed'; live.tools.clear(); live.error = '连接或工具发现失败，请检查地址、认证及 Streamable HTTP 支持';
        await this.disconnect(live);
        this.server.logConnection('error', 'HTTP MCP 客户端连接失败', { transport: 'http-mcp', clientId: 'http:' + live.item.id });
      }
    })().finally(() => { live.connecting = null; });
    return live.connecting;
  }
  refreshTools(live) {
    if (live.refreshing) { live.refreshAgain = true; return live.refreshing; }
    live.refreshing = (async () => {
      do {
        live.refreshAgain = false;
        const tools = new Map(), cursors = new Set(); let cursor, size = 0;
        do {
          const page = await live.client.listTools(cursor ? { cursor } : {}, { signal: live.controller.signal, timeout: live.item.timeoutMs });
          for (const tool of page.tools) {
            const name = 'mcp_' + hash(live.item.id).slice(0, 12) + '_' + tool.name.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 24) + '_' + hash(tool.name).slice(0, 12);
            size += Buffer.byteLength(JSON.stringify(tool));
            if (tools.has(name) || tools.size >= 1000 || size > 4194304) fail('UPSTREAM_FAILED', '远端工具目录重复或超过限制');
            tools.set(name, { originalName: tool.name, definition: { ...tool, name,
              description: live.item.name + ' · ' + (tool.description || tool.name) } });
          }
          cursor = page.nextCursor;
          if (cursor && (cursors.has(cursor) || cursors.size >= 100)) fail('UPSTREAM_FAILED', '远端工具分页无效');
          if (cursor) cursors.add(cursor);
        } while (cursor);
        if (live.closed) return;
        live.tools = tools; live.lastSeenAt = Date.now();
      } while (live.refreshAgain && !live.closed);
    })().catch(error => {
      live.tools.clear();
      if (!live.closed && live.state === 'ready') { live.state = 'failed'; live.error = '工具目录更新失败，等待重新连接'; }
      throw error;
    }).finally(() => { live.refreshing = null; });
    return live.refreshing;
  }
  tools(clientId, context = {}, query = {}) {
    const item = this.authorize(clientId, context), live = this.live.get(item.id);
    if (!live || live.state !== 'ready') fail('TEMPORARILY_UNAVAILABLE', 'HTTP MCP 客户端尚未就绪');
    const terms = (query.q || '').toLowerCase().split(/\s+/).filter(Boolean);
    return { tools: [...live.tools.values()].filter(tool => {
      if (!terms.length) return true;
      const text = [tool.originalName, tool.definition.name, tool.definition.description || ''].join('\n').toLowerCase();
      return terms.some(term => text.includes(term));
    }).map(tool => tool.definition) };
  }
  async call(name, args, context = {}) {
    if (!record(args)) fail('INVALID_REQUEST', '工具参数必须为对象');
    const live = [...this.live.values()].find(entry => entry.tools.has(name));
    if (!live) fail('RESOURCE_NOT_FOUND', 'HTTP MCP 工具不存在或客户端尚未就绪');
    const clientId = 'http:' + live.item.id;
    if (context.target && context.target !== clientId) fail('INVALID_REQUEST', '工具不属于当前绑定的客户端');
    const item = this.authorize(clientId, context), tool = live.tools.get(name);
    if (live.state !== 'ready') fail('TEMPORARILY_UNAVAILABLE', 'HTTP MCP 客户端尚未就绪');
    if (live.active.size >= 8) fail('RESOURCE_BUSY', '此 HTTP MCP 客户端最多同时执行 8 个请求');
    const signal = context.abortSignal ? AbortSignal.any([context.abortSignal, live.controller.signal]) : live.controller.signal;
    const client = live.client;
    const audit = { requestId: randomUUID(), transportSessionId: context.sessionId || 'http-mcp', parentRequest: context.parentRequest || null,
      principal: { transport: context.sourceIdentity ? 'websocket' : 'http', id: context.sourceIdentity?.clientId || 'http:operator' },
      operation: 'mcp.client.call', parameters: { clientId, tool: tool.originalName, inputHash: hash(JSON.stringify(args)) } };
    let performed = 'no', finish;
    const pending = new Promise(resolve => { finish = resolve; }); live.active.add(pending);
    try {
      await this.server.audit.write('execution.intent', audit); signal.throwIfAborted();
      if (this.authorize(clientId, context) !== item || this.live.get(item.id) !== live || live.client !== client || live.state !== 'ready') {
        fail('PRECONDITION_FAILED', 'HTTP MCP 配置或连接已变化');
      }
      performed = 'unknown';
      const result = await client.callTool({ name: tool.originalName, arguments: args }, undefined, { signal, timeout: item.timeoutMs });
      performed = 'yes'; live.lastSeenAt = Date.now();
      await this.server.audit.bestEffort('execution.finished', { ...audit, receipt: { performed } });
      return result;
    } catch (error) {
      const timedOut = performed === 'unknown' && !signal.aborted && (error instanceof McpError && error.code === ErrorCode.RequestTimeout
        || error?.name === 'TimeoutError' || error?.cause?.name === 'TimeoutError');
      const errorReason = signal.aborted ? 'CANCELLED' : timedOut ? 'OPERATION_TIMEOUT' : 'UPSTREAM_FAILED';
      await this.server.audit.bestEffort('execution.unconfirmed', { ...audit, receipt: { performed }, errorReason });
      if (error instanceof arp.ArpError) throw error;
      if (timedOut) fail('OPERATION_TIMEOUT', 'HTTP MCP 工具调用超时，远端可能仍在执行；请先核对实际结果，勿重复提交', performed);
      // A tool-level JSON-RPC error does not invalidate the connection or its
      // other tools. Reconnect transport failures, never replay tools/call.
      const connectionFailed = !(error instanceof McpError) || error.code === ErrorCode.ConnectionClosed;
      if (performed === 'unknown' && !live.closed && live.client === client && !signal.aborted && connectionFailed) {
        live.state = 'failed'; live.error = '调用失败，等待重新连接；操作结果可能未确认'; live.tools.clear();
      }
      fail('UPSTREAM_FAILED', performed === 'no' ? 'HTTP MCP 调用未执行' : 'HTTP MCP 调用中断或失败，结果未确认；请核对远端状态后再决定是否重试', performed);
    } finally { finish(); live.active.delete(pending); }
  }
  async close() {
    this.closed = true;
    await Promise.allSettled([...this.live.values()].map(live => this.stopLive(live)));
    await this.ctx?.stop();
  }
}

module.exports = { HttpMcpClients, httpMcpPlugin };
